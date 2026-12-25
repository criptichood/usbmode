//go:build windows

package osnet

import (
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

// DefaultTUNName returns the virtual adapter name shown in Windows Network Connections.
func DefaultTUNName() string {
	return "USBMode"
}

func windowsSystem32() string {
	sysRoot := os.Getenv("SystemRoot")
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	return filepath.Join(sysRoot, "System32")
}

// CheckPrivileges verifies Administrator elevation (UAC) and wintun.dll availability on Windows.
func CheckPrivileges() error {
	if !windows.GetCurrentProcessToken().IsElevated() {
		return PrivilegeError{
			Hint: "run as Administrator (or click Connect in USBMode Desktop to accept the Windows UAC prompt)",
		}
	}
	if !hasWintunDLL() {
		return fmt.Errorf("wintun.dll not found next to executable or in System32 (download official Wintun amd64 DLL from https://www.wintun.net)")
	}
	return nil
}

// hasWintunDLL strictly checks the executable directory and System32 (never CWD) to avoid DLL hijacking.
func hasWintunDLL() bool {
	if exe, err := os.Executable(); err == nil {
		if _, err := os.Stat(filepath.Join(filepath.Dir(exe), "wintun.dll")); err == nil {
			return true
		}
	}
	if _, err := os.Stat(filepath.Join(windowsSystem32(), "wintun.dll")); err == nil {
		return true
	}
	return false
}

// ConfigureTUN configures IPv4, MTU, low metric, static DNS, split-default IPv4 routes,
// and IPv6 leak guard on the Windows Wintun virtual adapter without altering Wi-Fi settings.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	cfg = cfg.WithDefaults()
	if cfg.InterfaceName == "" {
		cfg.InterfaceName = DefaultTUNName()
	}
	if err := validateTUNConfig(cfg); err != nil {
		return nil, err
	}
	iface := cfg.InterfaceName

	sys32 := windowsSystem32()
	netshBin := filepath.Join(sys32, "netsh.exe")
	routeBin := filepath.Join(sys32, "route.exe")

	// 1. Wait briefly for Windows IP Helper to register the fresh Wintun interface.
	ifIdx, err := waitForInterfaceIndex(iface, 5*time.Second)
	if err != nil {
		return nil, fmt.Errorf("locate Wintun adapter %q: %w", iface, err)
	}

	// 2. Assign point-to-point subnet IP (198.18.0.1/30) and MTU.
	if err := runHiddenCmd(netshBin, "interface", "ipv4", "set", "address",
		fmt.Sprintf("name=%s", iface), "source=static",
		fmt.Sprintf("addr=%s", cfg.LocalIP), "mask=255.255.255.252"); err != nil {
		return nil, fmt.Errorf("configure %s IPv4 address: %w", iface, err)
	}

	_ = runHiddenCmd(netshBin, "interface", "ipv4", "set", "subinterface",
		iface, fmt.Sprintf("mtu=%d", cfg.MTU), "store=active")
	_ = runHiddenCmd(netshBin, "interface", "ipv4", "set", "interface",
		iface, "metric=5")

	// 3. Configure DNS directly on the USBMode virtual adapter (leaves Wi-Fi DNS untouched).
	if len(cfg.DNSServers) > 0 {
		_ = runHiddenCmd(netshBin, "interface", "ipv4", "set", "dns",
			fmt.Sprintf("name=%s", iface), "source=static",
			fmt.Sprintf("addr=%s", cfg.DNSServers[0]), "register=none")
		for i := 1; i < len(cfg.DNSServers); i++ {
			_ = runHiddenCmd(netshBin, "interface", "ipv4", "add", "dns",
				fmt.Sprintf("name=%s", iface),
				fmt.Sprintf("addr=%s", cfg.DNSServers[i]),
				fmt.Sprintf("index=%d", i+1))
		}
	}

	// 4. Install crash-safe split-default routes (overrides Wi-Fi without deleting its default route).
	idxStr := strconv.Itoa(ifIdx)
	if err := runHiddenCmd(routeBin, "ADD", "0.0.0.0", "MASK", "128.0.0.0", cfg.PeerIP, "METRIC", "5", "IF", idxStr); err != nil {
		return nil, fmt.Errorf("add 0.0.0.0/1 route: %w", err)
	}
	if err := runHiddenCmd(routeBin, "ADD", "128.0.0.0", "MASK", "128.0.0.0", cfg.PeerIP, "METRIC", "5", "IF", idxStr); err != nil {
		_ = runHiddenCmd(routeBin, "DELETE", "0.0.0.0", "MASK", "128.0.0.0", cfg.PeerIP, "IF", idxStr)
		return nil, fmt.Errorf("add 128.0.0.0/1 route: %w", err)
	}

	// 5. Best-effort IPv6 leak guard on the USBMode virtual adapter.
	ipv6Guarded := false
	if err := runHiddenCmd(netshBin, "interface", "ipv6", "add", "route", "::/1", iface, "store=active"); err == nil {
		if err2 := runHiddenCmd(netshBin, "interface", "ipv6", "add", "route", "8000::/1", iface, "store=active"); err2 == nil {
			ipv6Guarded = true
		} else {
			_ = runHiddenCmd(netshBin, "interface", "ipv6", "delete", "route", "::/1", iface, "store=active")
		}
	}

	var cleanupOnce sync.Once
	return &RouteHandle{
		IfaceName: iface,
		cleanup: func() error {
			cleanupOnce.Do(func() {
				if ipv6Guarded {
					_ = runHiddenCmd(netshBin, "interface", "ipv6", "delete", "route", "::/1", iface, "store=active")
					_ = runHiddenCmd(netshBin, "interface", "ipv6", "delete", "route", "8000::/1", iface, "store=active")
				}
				_ = runHiddenCmd(routeBin, "DELETE", "0.0.0.0", "MASK", "128.0.0.0", cfg.PeerIP, "IF", idxStr)
				_ = runHiddenCmd(routeBin, "DELETE", "128.0.0.0", "MASK", "128.0.0.0", cfg.PeerIP, "IF", idxStr)
			})
			return nil
		},
	}, nil
}

func waitForInterfaceIndex(name string, timeout time.Duration) (int, error) {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for time.Now().Before(deadline) {
		ifi, err := net.InterfaceByName(name)
		if err == nil && ifi.Index > 0 {
			return ifi.Index, nil
		}
		lastErr = err
		time.Sleep(150 * time.Millisecond)
	}
	if lastErr != nil {
		return 0, lastErr
	}
	return 0, fmt.Errorf("interface %q not found", name)
}

func runHiddenCmd(name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w (%s)", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}
