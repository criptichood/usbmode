//go:build linux

package osnet

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
)

// DefaultTUNName returns the Linux TUN device name created under /dev/net/tun.
func DefaultTUNName() string {
	return "usbmode0"
}

// CheckPrivileges verifies root/CAP_NET_ADMIN access needed for /dev/net/tun and routing.
func CheckPrivileges() error {
	if os.Geteuid() != 0 {
		return PrivilegeError{
			Hint: "run with `sudo ./bin/usbmode connect --mode tun` (or grant CAP_NET_ADMIN / use `--mode proxy`)",
		}
	}
	return nil
}

func resolveSystemBin(candidates ...string) string {
	for _, p := range candidates {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return candidates[len(candidates)-1]
}

// ConfigureTUN assigns IP/MTU to the Linux TUN device, installs crash-safe split-default
// routes (0.0.0.0/1 + 128.0.0.0/1), and configures systemd-resolved DNS if available.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	cfg = cfg.WithDefaults()
	if err := validateTUNConfig(cfg); err != nil {
		return nil, err
	}
	iface := cfg.InterfaceName
	ipBin := resolveSystemBin("/sbin/ip", "/usr/sbin/ip", "/bin/ip", "/usr/bin/ip")
	resolvectlBin := resolveSystemBin("/usr/bin/resolvectl", "/bin/resolvectl")

	if err := runCmd(ipBin, "addr", "replace", cfg.LocalIP+"/30", "dev", iface); err != nil {
		return nil, fmt.Errorf("assign ip on %s: %w", iface, err)
	}
	if err := runCmd(ipBin, "link", "set", "dev", iface, "mtu", strconv.Itoa(cfg.MTU), "up"); err != nil {
		return nil, fmt.Errorf("bring up %s: %w", iface, err)
	}
	if err := runCmd(ipBin, "route", "replace", "0.0.0.0/1", "dev", iface); err != nil {
		return nil, fmt.Errorf("add 0.0.0.0/1 route: %w", err)
	}
	if err := runCmd(ipBin, "route", "replace", "128.0.0.0/1", "dev", iface); err != nil {
		_ = runCmd(ipBin, "route", "del", "0.0.0.0/1", "dev", iface)
		return nil, fmt.Errorf("add 128.0.0.0/1 route: %w", err)
	}

	// Best-effort IPv6 leak prevention so IPv6 traffic doesn't bypass the IPv4 TUN over Wi-Fi.
	ipv6Guarded := false
	if err := runCmd(ipBin, "-6", "route", "replace", "::/1", "dev", iface); err == nil {
		if err2 := runCmd(ipBin, "-6", "route", "replace", "8000::/1", "dev", iface); err2 == nil {
			ipv6Guarded = true
		} else {
			_ = runCmd(ipBin, "-6", "route", "del", "::/1", "dev", iface)
		}
	}

	dnsViaResolvectl := false
	if st, err := os.Stat(resolvectlBin); err == nil && !st.IsDir() {
		args := append([]string{"dns", "--", iface}, cfg.DNSServers...)
		if err := runCmd(resolvectlBin, args...); err == nil {
			_ = runCmd(resolvectlBin, "domain", "--", iface, "~.")
			_ = runCmd(resolvectlBin, "default-route", "--", iface, "true")
			dnsViaResolvectl = true
		}
	}

	var cleanupOnce sync.Once
	return &RouteHandle{
		IfaceName: iface,
		cleanup: func() error {
			cleanupOnce.Do(func() {
				if dnsViaResolvectl {
					_ = runCmd(resolvectlBin, "revert", "--", iface)
				}
				if ipv6Guarded {
					_ = runCmd(ipBin, "-6", "route", "del", "::/1", "dev", iface)
					_ = runCmd(ipBin, "-6", "route", "del", "8000::/1", "dev", iface)
				}
				_ = runCmd(ipBin, "route", "del", "0.0.0.0/1", "dev", iface)
				_ = runCmd(ipBin, "route", "del", "128.0.0.0/1", "dev", iface)
			})
			return nil
		},
	}, nil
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
