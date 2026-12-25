//go:build linux

package osnet

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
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

// ConfigureTUN assigns IP/MTU to the Linux TUN device, installs crash-safe split-default
// routes (0.0.0.0/1 + 128.0.0.0/1), and configures systemd-resolved DNS if available.
func ConfigureTUN(cfg Config) (*RouteHandle, error) {
	cfg = cfg.WithDefaults()
	iface := cfg.InterfaceName
	if iface == "" {
		return nil, fmt.Errorf("empty linux tun interface name")
	}

	if err := runCmd("ip", "addr", "replace", cfg.LocalIP+"/30", "dev", iface); err != nil {
		return nil, fmt.Errorf("assign ip on %s: %w", iface, err)
	}
	if err := runCmd("ip", "link", "set", "dev", iface, "mtu", strconv.Itoa(cfg.MTU), "up"); err != nil {
		return nil, fmt.Errorf("bring up %s: %w", iface, err)
	}
	if err := runCmd("ip", "route", "replace", "0.0.0.0/1", "dev", iface); err != nil {
		return nil, fmt.Errorf("add 0.0.0.0/1 route: %w", err)
	}
	if err := runCmd("ip", "route", "replace", "128.0.0.0/1", "dev", iface); err != nil {
		_ = runCmd("ip", "route", "del", "0.0.0.0/1", "dev", iface)
		return nil, fmt.Errorf("add 128.0.0.0/1 route: %w", err)
	}

	// Best-effort IPv6 leak prevention so IPv6 traffic doesn't bypass the IPv4 TUN over Wi-Fi.
	ipv6Guarded := false
	if err := runCmd("ip", "-6", "route", "replace", "::/1", "dev", iface); err == nil {
		if err2 := runCmd("ip", "-6", "route", "replace", "8000::/1", "dev", iface); err2 == nil {
			ipv6Guarded = true
		} else {
			_ = runCmd("ip", "-6", "route", "del", "::/1", "dev", iface)
		}
	}

	dnsViaResolvectl := false
	if _, err := exec.LookPath("resolvectl"); err == nil {
		args := append([]string{"dns", iface}, cfg.DNSServers...)
		if err := runCmd("resolvectl", args...); err == nil {
			_ = runCmd("resolvectl", "domain", iface, "~.")
			_ = runCmd("resolvectl", "default-route", iface, "true")
			dnsViaResolvectl = true
		}
	}

	return &RouteHandle{
		IfaceName: iface,
		cleanup: func() error {
			if dnsViaResolvectl {
				_ = runCmd("resolvectl", "revert", iface)
			}
			if ipv6Guarded {
				_ = runCmd("ip", "-6", "route", "del", "::/1", "dev", iface)
				_ = runCmd("ip", "-6", "route", "del", "8000::/1", "dev", iface)
			}
			_ = runCmd("ip", "route", "del", "0.0.0.0/1", "dev", iface)
			_ = runCmd("ip", "route", "del", "128.0.0.0/1", "dev", iface)
			return nil
		},
	}, nil
}

func runCmd(name string, args ...string) error {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w (%s)", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}
