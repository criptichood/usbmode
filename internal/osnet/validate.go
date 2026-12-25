package osnet

import (
	"fmt"
	"net"
	"regexp"
	"time"
)

const cmdTimeout = 5 * time.Second

var validIfaceNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$`)

// validateTUNConfig verifies interface name, IP addresses, DNS servers, and MTU before
// passing parameters into privileged OS networking tools (scutil, ifconfig, ip, netsh, route).
func validateTUNConfig(cfg Config) error {
	if !validIfaceNameRe.MatchString(cfg.InterfaceName) {
		return fmt.Errorf("invalid TUN interface name %q", cfg.InterfaceName)
	}
	if ip := net.ParseIP(cfg.LocalIP); ip == nil || ip.To4() == nil {
		return fmt.Errorf("invalid IPv4 local address %q", cfg.LocalIP)
	}
	if ip := net.ParseIP(cfg.PeerIP); ip == nil || ip.To4() == nil {
		return fmt.Errorf("invalid IPv4 peer address %q", cfg.PeerIP)
	}
	if cfg.MTU < 576 || cfg.MTU > 9000 {
		return fmt.Errorf("invalid MTU %d", cfg.MTU)
	}
	for _, s := range cfg.DNSServers {
		if net.ParseIP(s) == nil {
			return fmt.Errorf("invalid DNS server IP %q", s)
		}
	}
	return nil
}
