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

// ListDevices returns all devices visible to `adb devices -l`.
func (c *Client) ListDevices(ctx context.Context) ([]Device, error) {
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
		if dev.State == "device" {
			dev.ABI, _ = c.GetABI(ctx, dev.Serial)
			dev.VPNActive = c.HasActiveVPN(ctx, dev.Serial)
		}
		devices = append(devices, dev)
	}
	return devices, nil
}

// GetABI returns the primary CPU ABI of the Android device (e.g., "arm64-v8a").
func (c *Client) GetABI(ctx context.Context, serial string) (string, error) {
	out, err := c.runDevice(ctx, serial, "shell", "getprop", "ro.product.cpu.abi")
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// HasActiveVPN returns true if Android currently has an active tun0 VPN interface.
func (c *Client) HasActiveVPN(ctx context.Context, serial string) bool {
	out, err := c.runDevice(ctx, serial, "shell", "ip", "-br", "addr", "show", "tun0")
	if err != nil {
		return false
	}
	return strings.Contains(out, "tun0")
}

// PushAgent uploads the static usbmode-agent binary to /data/local/tmp if missing or changed.
func (c *Client) PushAgent(ctx context.Context, serial string, binaryData []byte) (bool, error) {
	sum := sha256.Sum256(binaryData)
	wantHash := hex.EncodeToString(sum[:])

	// Check if identical binary is already on the phone.
	remoteCheck, err := c.runDevice(ctx, serial, "shell", fmt.Sprintf("sha256sum %s 2>/dev/null || true", protocol.AgentRemotePath))
	if err == nil && strings.HasPrefix(strings.TrimSpace(remoteCheck), wantHash) {
		_, _ = c.runDevice(ctx, serial, "shell", "chmod", "755", protocol.AgentRemotePath)
		return false, nil
	}

	tmpFile, err := os.CreateTemp("", "usbmode-agent-*")
	if err != nil {
		return false, fmt.Errorf("create temp agent file: %w", err)
	}
	tmpPath := tmpFile.Name()
	defer os.Remove(tmpPath)

	if _, err := tmpFile.Write(binaryData); err != nil {
		_ = tmpFile.Close()
		return false, fmt.Errorf("write temp agent file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return false, err
	}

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
