//go:build darwin

package osnet

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	scutilServiceID   = "usbmode"
	scutilServiceIPv4 = "State:/Network/Service/usbmode/IPv4"
	scutilServiceDNS  = "State:/Network/Service/usbmode/DNS"
	scutilGlobalIPv4  = "State:/Network/Global/IPv4"
	scutilGlobalDNS   = "State:/Network/Global/DNS"

	darwinIfconfig = "/sbin/ifconfig"
	darwinRoute    = "/sbin/route"
	darwinScutil   = "/usr/sbin/scutil"
)

// DefaultTUNName asks macOS to auto-allocate the next available native utun interface.
func DefaultTUNName() string {
	return "utun"
}

// CheckPrivileges verifies root privileges needed to open utun and add kernel routes on macOS.
func CheckPrivileges() error {
	if os.Geteuid() != 0 {
		return PrivilegeError{
			Hint: "run with `sudo ./bin/usbmode connect --mode tun` (or use `--mode proxy` without sudo)",
		}
	}
	return nil
}

// ConfigureTUN assigns IP/MTU to the macOS utun interface, installs split-default routes
// (plus a real default route whenever Wi-Fi/Ethernet is off), and registers IPv4 + DNS in
// macOS SystemConfiguration so browsers (Brave/Chrome/Safari) & mDNSResponder see macOS as ONLINE
// even with Wi-Fi completely turned off.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	cfg = cfg.WithDefaults()
	if err := validateTUNConfig(cfg); err != nil {
		return nil, err
	}
	iface := cfg.InterfaceName

	// 1. Configure point-to-point IP & MTU on utunX.
	if err := runCmd(darwinIfconfig, iface, "inet", cfg.LocalIP, cfg.PeerIP, "netmask", "255.255.255.255", "mtu", strconv.Itoa(cfg.MTU), "up"); err != nil {
		return nil, fmt.Errorf("configure %s ip/mtu: %w", iface, err)
	}

	// 2. Install split-default routes (overrides Wi-Fi when ON, leaves loopback & LAN intact).
	if err := runCmd(darwinRoute, "-n", "add", "-net", "0.0.0.0/1", "-interface", iface); err != nil {
		return nil, fmt.Errorf("add 0.0.0.0/1 route: %w", err)
	}
	if err := runCmd(darwinRoute, "-n", "add", "-net", "128.0.0.0/1", "-interface", iface); err != nil {
		_ = runCmd(darwinRoute, "-n", "delete", "-net", "0.0.0.0/1", "-interface", iface)
		return nil, fmt.Errorf("add 128.0.0.0/1 route: %w", err)
	}

	// 2b. Prevent IPv6 leaks over Wi-Fi while TUN is active (best-effort; kernel auto-cleans on utun close).
	ipv6Guarded := false
	if err := runCmd(darwinRoute, "-n", "add", "-inet6", "::/1", "-interface", iface); err == nil {
		if err2 := runCmd(darwinRoute, "-n", "add", "-inet6", "8000::/1", "-interface", iface); err2 == nil {
			ipv6Guarded = true
		} else {
			_ = runCmd(darwinRoute, "-n", "delete", "-inet6", "::/1", "-interface", iface)
		}
	}

	// 3. Ensure default route + macOS SystemConfiguration reachability & DNS (works with Wi-Fi ON or OFF).
	var stateMu sync.Mutex
	addedDefault := false
	setGlobal := false

	applyReachability := func(forceService bool) {
		stateMu.Lock()
		defer stateMu.Unlock()

		// Only write our isolated service keys on startup or if macOS cleared them.
		if forceService || !scutilHasKey(scutilServiceIPv4) || !scutilHasKey(scutilServiceDNS) {
			_ = setMacOSServiceState(iface, cfg.LocalIP, cfg.PeerIP, cfg.DNSServers)
		}

		// If no default route exists (e.g. Wi-Fi is OFF), add one on utunX so NWPathMonitor/apps go online.
		if !hasDefaultRoute() {
			if err := runCmd(darwinRoute, "-n", "add", "-net", "default", "-interface", iface); err == nil {
				addedDefault = true
			}
		}

		// If our service owns the Global state (for example after a previous hard crash left
		// stale utun references behind), rewrite it on startup or when DNS drifted.
		globalIPv4 := scutilShow(scutilGlobalIPv4)
		hasGlobal := strings.Contains(globalIPv4, "<dictionary>") && !strings.Contains(globalIPv4, "No such key")
		if !hasGlobal {
			if err := setMacOSGlobalState(iface, cfg.PeerIP, cfg.DNSServers); err == nil {
				setGlobal = true
			}
		} else if strings.Contains(globalIPv4, scutilServiceID) && (forceService || !scutilHasKey(scutilGlobalDNS)) {
			if err := setMacOSGlobalState(iface, cfg.PeerIP, cfg.DNSServers); err == nil {
				setGlobal = true
			}
		}
	}

	// Clear any stale service keys left behind by an earlier hard-killed daemon before
	// publishing fresh state so macOS never reads a dangling utun reference.
	_ = clearMacOSServiceState()
	applyReachability(true)

	// Lightweight watcher: polls every 5s and writes ONLY if Wi-Fi toggled / keys drifted.
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-stopCh:
				return
			case <-ticker.C:
				applyReachability(false)
			}
		}
	}()

	var cleanupOnce sync.Once
	var cleanupErr error

	return &RouteHandle{
		IfaceName: iface,
		cleanup: func() error {
			cleanupOnce.Do(func() {
				close(stopCh)
				<-doneCh

				stateMu.Lock()
				defer stateMu.Unlock()

				var errs []string
				if setGlobal && scutilValueContains(scutilGlobalIPv4, scutilServiceID) {
					if err := clearMacOSGlobalState(); err != nil {
						errs = append(errs, err.Error())
					}
				}
				if err := clearMacOSServiceState(); err != nil {
					errs = append(errs, err.Error())
				}
				if addedDefault {
					_ = runCmd(darwinRoute, "-n", "delete", "-net", "default", "-interface", iface)
				}
				if ipv6Guarded {
					_ = runCmd(darwinRoute, "-n", "delete", "-inet6", "::/1", "-interface", iface)
					_ = runCmd(darwinRoute, "-n", "delete", "-inet6", "8000::/1", "-interface", iface)
				}
				_ = runCmd(darwinRoute, "-n", "delete", "-net", "0.0.0.0/1", "-interface", iface)
				_ = runCmd(darwinRoute, "-n", "delete", "-net", "128.0.0.0/1", "-interface", iface)

				if len(errs) > 0 {
					cleanupErr = fmt.Errorf("teardown warnings: %s", strings.Join(errs, "; "))
				}
			})
			return cleanupErr
		},
	}, nil
}

func hasDefaultRoute() bool {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, darwinRoute, "-n", "get", "default").CombinedOutput()
	return err == nil && strings.Contains(string(out), "interface:")
}

func scutilShow(key string) string {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, darwinScutil)
	cmd.Stdin = bytes.NewBufferString(fmt.Sprintf("show %s\nquit\n", key))
	out, _ := cmd.CombinedOutput()
	return string(out)
}

func scutilHasKey(key string) bool {
	out := scutilShow(key)
	return strings.Contains(out, "<dictionary>") && !strings.Contains(out, "No such key")
}

func scutilValueContains(key, needle string) bool {
	return strings.Contains(scutilShow(key), needle)
}

func runScutil(script string) error {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, darwinScutil)
	cmd.Stdin = bytes.NewBufferString(script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("scutil: %w (%s)", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func setMacOSServiceState(iface, localIP, peerIP string, servers []string) error {
	script := fmt.Sprintf(`d.init
d.add Addresses * %s
d.add DestAddresses * %s
d.add InterfaceName %s
d.add Router %s
set %s
d.init
d.add ServerAddresses * %s
d.add SupplementalMatchDomains * ""
d.add SearchOrder # 1
set %s
quit
`, localIP, peerIP, iface, peerIP, scutilServiceIPv4, strings.Join(servers, " "), scutilServiceDNS)
	return runScutil(script)
}

func setMacOSGlobalState(iface, routerIP string, servers []string) error {
	script := fmt.Sprintf(`d.init
d.add PrimaryInterface %s
d.add PrimaryService %s
d.add Router %s
set %s
d.init
d.add ServerAddresses * %s
set %s
quit
`, iface, scutilServiceID, routerIP, scutilGlobalIPv4, strings.Join(servers, " "), scutilGlobalDNS)
	return runScutil(script)
}

func clearMacOSServiceState() error {
	script := fmt.Sprintf("remove %s\nremove %s\nquit\n", scutilServiceDNS, scutilServiceIPv4)
	return runScutil(script)
}

func clearMacOSGlobalState() error {
	script := fmt.Sprintf("remove %s\nremove %s\nquit\n", scutilGlobalDNS, scutilGlobalIPv4)
	return runScutil(script)
}

func runCmd(name string, args ...string) error {
	ctx, cancel := context.WithTimeout(context.Background(), cmdTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w (%s)", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}
