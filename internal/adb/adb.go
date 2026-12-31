package adb

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/protocol"
)

// Device describes an Android device attached over USB/ADB.
type Device struct {
	Serial     string `json:"serial"`
	State      string `json:"state"`
	Product    string `json:"product,omitempty"`
	Model      string `json:"model,omitempty"`
	DeviceName string `json:"device_name,omitempty"`
	ABI        string `json:"abi,omitempty"`
	VPNActive  bool   `json:"vpn_active"`
}

// Client wraps ADB operations for discovering devices and launching usbmode-agent.
type Client struct {
	BinaryPath string
	userHome   string

	abiMu    sync.Mutex
	abiCache map[string]string
}

func resolveRealUserHome() string {
	if sudoUser := os.Getenv("SUDO_USER"); sudoUser != "" && sudoUser != "root" {
		if u, err := user.Lookup(sudoUser); err == nil && u.HomeDir != "" {
			return u.HomeDir
		}
	}
	home, _ := os.UserHomeDir()
	return home
}

// NewClient finds a usable adb binary on the host machine (including under sudo).
func NewClient(explicitPath string) (*Client, error) {
	realHome := resolveRealUserHome()
	if explicitPath != "" {
		if _, err := os.Stat(explicitPath); err != nil {
			return nil, fmt.Errorf("adb binary not found at %s: %w", explicitPath, err)
		}
		return &Client{BinaryPath: explicitPath, userHome: realHome}, nil
	}

	binName := "adb"
	if runtime.GOOS == "windows" {
		binName = "adb.exe"
	}

	if p, err := exec.LookPath(binName); err == nil {
		return &Client{BinaryPath: p, userHome: realHome}, nil
	}

	var candidates []string
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), binName))
	}

	if runtime.GOOS == "windows" {
		localAppData := os.Getenv("LOCALAPPDATA")
		if localAppData != "" {
			candidates = append(candidates, filepath.Join(localAppData, "Android", "Sdk", "platform-tools", "adb.exe"))
		}
		candidates = append(candidates,
			filepath.Join(realHome, ".local", "opt", "platform-tools", "adb.exe"),
			filepath.Join(realHome, "AppData", "Local", "Android", "Sdk", "platform-tools", "adb.exe"),
			`C:\platform-tools\adb.exe`,
			`C:\Program Files\Android\platform-tools\adb.exe`,
		)
	} else {
		candidates = append(candidates,
			filepath.Join(realHome, ".local", "opt", "platform-tools", "adb"),
			filepath.Join(realHome, "Library", "Android", "sdk", "platform-tools", "adb"),
			filepath.Join(realHome, "Android", "Sdk", "platform-tools", "adb"),
			"/opt/homebrew/bin/adb",
			"/usr/local/bin/adb",
			"/usr/bin/adb",
		)
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return &Client{BinaryPath: c, userHome: realHome}, nil
		}
	}

	return nil, errors.New("adb binary not found in PATH or standard platform-tools locations")
}

func (c *Client) adbEnv() []string {
	env := os.Environ()
	if c.userHome != "" {
		// Preserve the invoking user's HOME & ADB RSA keys when running under sudo.
		env = append(env, "HOME="+c.userHome, "ADB_VENDOR_KEYS="+filepath.Join(c.userHome, ".android"))
	}
	return env
}

func (c *Client) command(ctx context.Context, args ...string) (*exec.Cmd, error) {
	var cmd *exec.Cmd
	if ctx != nil {
		cmd = exec.CommandContext(ctx, c.BinaryPath, args...)
	} else {
		cmd = exec.Command(c.BinaryPath, args...)
	}
	cmd.Env = c.adbEnv()
	if err := applySubprocessSecurity(cmd); err != nil {
		return nil, err
	}
	return cmd, nil
}

// ListDevices returns all devices visible to `adb devices -l`, enriched with CPU ABI
// and active VPN state queried over adb shell.
func (c *Client) ListDevices(ctx context.Context) ([]Device, error) {
	devices, err := c.ListDevicesLight(ctx)
	if err != nil {
		return nil, err
	}
	for i := range devices {
		dev := &devices[i]
		if dev.State != "device" {
			continue
		}
		if abi, ok := c.cachedABI(dev.Serial); ok {
			dev.ABI = abi
		} else if abi, err := c.GetABI(ctx, dev.Serial); err == nil && abi != "" {
			dev.ABI = abi
			c.storeABI(dev.Serial, abi)
		}
		dev.VPNActive = c.HasActiveVPN(ctx, dev.Serial)
	}
	return devices, nil
}

// ListDevicesLight returns devices from `adb devices -l` without spawning per-device
// adb shell commands. Used by the regular poll loop and file operations that only need
// serial/state/model metadata.
func (c *Client) ListDevicesLight(ctx context.Context) ([]Device, error) {
	cmd, err := c.command(ctx, "devices", "-l")
	if err != nil {
		return nil, err
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("adb devices failed: %w (%s)", err, strings.TrimSpace(string(out)))
	}

	var devices []Device
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "List of devices") || strings.HasPrefix(line, "*") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		dev := Device{
			Serial: fields[0],
			State:  fields[1],
		}
		for _, kv := range fields[2:] {
			parts := strings.SplitN(kv, ":", 2)
			if len(parts) != 2 {
				continue
			}
			switch parts[0] {
			case "product":
				dev.Product = parts[1]
			case "model":
				dev.Model = strings.ReplaceAll(parts[1], "_", " ")
			case "device":
				dev.DeviceName = parts[1]
			}
		}
		devices = append(devices, dev)
	}
	return devices, nil
}

// cachedABI returns a previously detected CPU ABI for serial so the 2.5s device poll
// does not spawn an extra adb shell process on every tick.
func (c *Client) cachedABI(serial string) (string, bool) {
	c.abiMu.Lock()
	defer c.abiMu.Unlock()
	abi, ok := c.abiCache[serial]
	return abi, ok && abi != ""
}

func (c *Client) storeABI(serial, abi string) {
	c.abiMu.Lock()
	defer c.abiMu.Unlock()
	if c.abiCache == nil {
		c.abiCache = make(map[string]string)
	}
	c.abiCache[serial] = abi
}

// GetABI returns the primary CPU ABI of the Android device (e.g., "arm64-v8a").
func (c *Client) GetABI(ctx context.Context, serial string) (string, error) {
	out, err := c.runDevice(ctx, serial, "shell", "getprop", "ro.product.cpu.abi")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// PhoneDNSServers reads Android's advertised DNS servers (net.dns1..4) so TUN mode can
// configure the host with the phone/VPN's DNS instead of hardcoded public resolvers.
func (c *Client) PhoneDNSServers(ctx context.Context, serial string) []string {
	seen := make(map[string]struct{})
	var out []string
	for _, prop := range []string{"net.dns1", "net.dns2", "net.dns3", "net.dns4"} {
		raw, err := c.runDevice(ctx, serial, "shell", "getprop", prop)
		if err != nil {
			continue
		}
		ip := strings.TrimSpace(raw)
		if ip == "" || net.ParseIP(ip) == nil {
			continue
		}
		if _, dup := seen[ip]; dup {
			continue
		}
		seen[ip] = struct{}{}
		out = append(out, ip)
	}
	return out
}

// HasActiveVPN returns true if Android currently has an active tun0 VPN interface.
func (c *Client) HasActiveVPN(ctx context.Context, serial string) bool {
	out, err := c.runDevice(ctx, serial, "shell", "ip", "-br", "addr", "show", "tun0")
	if err != nil {
		return false
	}
	return strings.Contains(out, "tun0")
}

// WriteTempFileForRealUser creates a temp file, writes data, hands ownership via fchown(2)
// on the open descriptor to the unprivileged SUDO_USER, and then closes it. Calling fchown
// before close eliminates both the post-write and symlink-swap TOCTOU windows.
func WriteTempFileForRealUser(pattern string, data []byte) (string, error) {
	f, err := os.CreateTemp("", pattern)
	if err != nil {
		return "", err
	}
	name := f.Name()
	fail := func(err error) (string, error) {
		_ = f.Close()
		_ = os.Remove(name)
		return "", err
	}
	if _, err := f.Write(data); err != nil {
		return fail(err)
	}
	if err := chownFileToRealUser(f); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

// FinalizeTempFileForRealUser hands an already-written open temp file to the invoking user
// via fchown(2) before the caller closes it, preventing symlink-following chown TOCTOU.
func FinalizeTempFileForRealUser(f *os.File) error {
	return chownFileToRealUser(f)
}

// PushAgent uploads the static usbmode-agent binary to /data/local/tmp if missing or changed.
func (c *Client) PushAgent(ctx context.Context, serial string, binaryData []byte) (bool, error) {
	sum := sha256.Sum256(binaryData)
	wantHash := hex.EncodeToString(sum[:])

	// Check if identical binary is already on the phone.
	remoteCheck, err := c.runDevice(ctx, serial, "shell", fmt.Sprintf("sha256sum %s 2>/dev/null || true", protocol.AgentRemotePath))
	if err == nil && strings.HasPrefix(strings.TrimSpace(remoteCheck), wantHash) {
		if _, chmodErr := c.runDevice(ctx, serial, "shell", "chmod", "755", protocol.AgentRemotePath); chmodErr != nil {
			return false, fmt.Errorf("chmod existing agent: %w", chmodErr)
		}
		return false, nil
	}

	tmpPath, err := WriteTempFileForRealUser("usbmode-agent-*", binaryData)
	if err != nil {
		return false, fmt.Errorf("create temp agent file: %w", err)
	}
	defer os.Remove(tmpPath)

	if _, err := c.runDevice(ctx, serial, "push", tmpPath, protocol.AgentRemotePath); err != nil {
		return false, fmt.Errorf("adb push agent: %w", err)
	}
	if _, err := c.runDevice(ctx, serial, "shell", "chmod", "755", protocol.AgentRemotePath); err != nil {
		return false, fmt.Errorf("chmod agent: %w", err)
	}
	return true, nil
}

// AgentProcess represents a running usbmode-agent over `adb shell`.
type AgentProcess struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	done  chan error
}

// Done returns a channel that receives the process exit error when the agent terminates.
func (p *AgentProcess) Done() <-chan error {
	return p.done
}

// Stop closes stdin (triggering clean agent exit) and kills the adb shell wrapper if needed.
func (p *AgentProcess) Stop() {
	if p.stdin != nil {
		_ = p.stdin.Close()
	}
	select {
	case <-p.done:
		return
	case <-time.After(1500 * time.Millisecond):
		if p.cmd != nil && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
	}
}

// StartAgent launches usbmode-agent on the phone and waits until it signals USBMODE_AGENT_READY.
func (c *Client) StartAgent(ctx context.Context, serial, socketName string) (*AgentProcess, error) {
	cmd, err := c.command(nil, "-s", serial, "shell", protocol.AgentRemotePath, "--socket", socketName)
	if err != nil {
		return nil, err
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("open agent stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("open agent stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("open agent stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start adb shell agent: %w", err)
	}

	done := make(chan error, 1)
	readyCh := make(chan error, 1)
	errBuf := &cappedBuffer{max: 32 * 1024}
	stderrDone := make(chan struct{})

	go func() {
		defer close(stderrDone)
		_, _ = io.Copy(errBuf, stderr)
	}()

	go func() {
		scanner := bufio.NewScanner(stdout)
		signaled := false
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if !signaled && strings.Contains(line, protocol.ReadyMarker) {
				signaled = true
				readyCh <- nil
			}
		}
		<-stderrDone
		waitErr := cmd.Wait()
		if !signaled {
			msg := strings.TrimSpace(errBuf.String())
			if msg != "" {
				readyCh <- fmt.Errorf("agent exited before ready (%v): %s", waitErr, msg)
			} else {
				readyCh <- fmt.Errorf("agent exited before ready: %v", waitErr)
			}
		}
		done <- waitErr
		close(done)
	}()

	proc := &AgentProcess{
		cmd:   cmd,
		stdin: stdin,
		done:  done,
	}

	select {
	case err := <-readyCh:
		if err != nil {
			proc.Stop()
			return nil, err
		}
		return proc, nil
	case <-time.After(10 * time.Second):
		proc.Stop()
		return nil, fmt.Errorf("timed out waiting for usbmode-agent ready signal (stderr: %s)", strings.TrimSpace(errBuf.String()))
	case <-ctx.Done():
		proc.Stop()
		return nil, ctx.Err()
	}
}

type cappedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
	max int
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	rem := c.max - c.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = c.buf.Write(p[:rem])
		} else {
			_, _ = c.buf.Write(p)
		}
	}
	// Always report full write so io.Copy continues draining stderr without blocking child.
	return len(p), nil
}

func (c *cappedBuffer) String() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.buf.String()
}

// ForwardAbstract maps a free loopback port on the host to localabstract:<socketName> on the phone.
func (c *Client) ForwardAbstract(ctx context.Context, serial, socketName string) (int, error) {
	out, err := c.runDevice(ctx, serial, "forward", "tcp:0", "localabstract:"+socketName)
	if err != nil {
		return 0, fmt.Errorf("adb forward failed: %w", err)
	}
	port, err := strconv.Atoi(strings.TrimSpace(out))
	if err != nil || port <= 0 {
		return 0, fmt.Errorf("unexpected adb forward port output %q: %w", out, err)
	}
	return port, nil
}

// RemoveForward cleans up a previously created ADB port forward.
func (c *Client) RemoveForward(serial string, localPort int) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, _ = c.runDevice(ctx, serial, "forward", "--remove", fmt.Sprintf("tcp:%d", localPort))
}

type staleForward struct {
	Serial string
	Local  string
	Remote string
}

// parseStaleForwards extracts USBMode-owned forward specs from `adb forward --list`
// output, ignoring forwards created by other tools or by the user.
func parseStaleForwards(output string) []staleForward {
	var out []staleForward
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 3 {
			continue
		}
		if !strings.HasPrefix(fields[2], "localabstract:usbmode_") {
			continue
		}
		out = append(out, staleForward{Serial: fields[0], Local: fields[1], Remote: fields[2]})
	}
	return out
}

// RemoveStaleForwards removes orphaned ADB port forwards left behind when a previous
// USBMode daemon was hard-killed before its normal cleanup ran. Returns the count removed.
func (c *Client) RemoveStaleForwards(ctx context.Context) int {
	cmd, err := c.command(ctx, "forward", "--list")
	if err != nil {
		return 0
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return 0
	}
	removed := 0
	for _, f := range parseStaleForwards(string(out)) {
		if _, err := c.runDevice(ctx, f.Serial, "forward", "--remove", f.Local); err == nil {
			removed++
		}
	}
	return removed
}

// RemoveStaleForwardsWithPrefix removes orphaned ADB port forwards whose remote spec
// starts with prefix (e.g. "localabstract:usbmode_" or "localabstract:scrcpy_").
func (c *Client) RemoveStaleForwardsWithPrefix(ctx context.Context, prefix string) int {
	cmd, err := c.command(ctx, "forward", "--list")
	if err != nil {
		return 0
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return 0
	}
	removed := 0
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) < 3 || !strings.HasPrefix(fields[2], prefix) {
			continue
		}
		if _, err := c.runDevice(ctx, fields[0], "forward", "--remove", fields[1]); err == nil {
			removed++
		}
	}
	return removed
}

// PushRemoteBinary uploads binaryData to remotePath (under /data/local/tmp/) if missing
// or if its SHA-256 differs, using WriteTempFileForRealUser for safe staging.
func (c *Client) PushRemoteBinary(ctx context.Context, serial, remotePath string, binaryData []byte) error {
	if !strings.HasPrefix(remotePath, "/data/local/tmp/") {
		return fmt.Errorf("refusing remote binary path outside /data/local/tmp: %q", remotePath)
	}
	sum := sha256.Sum256(binaryData)
	expectedHex := hex.EncodeToString(sum[:])

	out, err := c.runDevice(ctx, serial, "shell", fmt.Sprintf("sha256sum %s 2>/dev/null || true", shellSingleQuote(remotePath)))
	if err == nil && strings.HasPrefix(strings.TrimSpace(out), expectedHex) {
		return nil
	}

	tmpPath, err := WriteTempFileForRealUser("usbmode-bin-*", binaryData)
	if err != nil {
		return fmt.Errorf("stage remote binary: %w", err)
	}
	defer os.Remove(tmpPath)

	if _, err := c.runDevice(ctx, serial, "push", tmpPath, remotePath); err != nil {
		return fmt.Errorf("adb push %s: %w", remotePath, err)
	}
	_, _ = c.runDevice(ctx, serial, "shell", fmt.Sprintf("chmod 644 %s", shellSingleQuote(remotePath)))
	return nil
}

// ExecOut runs `adb -s <serial> exec-out <args...>` and returns raw stdout bytes.
func (c *Client) ExecOut(ctx context.Context, serial string, args ...string) ([]byte, error) {
	fullArgs := append([]string{"-s", serial, "exec-out"}, args...)
	cmd, err := c.command(ctx, fullArgs...)
	if err != nil {
		return nil, err
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("adb exec-out %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return stdout.Bytes(), nil
}

// ShellOutput runs a single `adb -s <serial> shell <cmdStr>` command and returns combined output.
func (c *Client) ShellOutput(ctx context.Context, serial, cmdStr string) (string, error) {
	return c.runDevice(ctx, serial, "shell", cmdStr)
}

// NewDeviceCommand creates an *exec.Cmd targeting `adb -s <serial> <args...>` with OS security attributes applied.
func (c *Client) NewDeviceCommand(ctx context.Context, serial string, args ...string) (*exec.Cmd, error) {
	fullArgs := append([]string{"-s", serial}, args...)
	return c.command(ctx, fullArgs...)
}

func (c *Client) runDevice(ctx context.Context, serial string, args ...string) (string, error) {
	fullArgs := append([]string{"-s", serial}, args...)
	cmd, err := c.command(ctx, fullArgs...)
	if err != nil {
		return "", err
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("adb %s: %w (%s)", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}
