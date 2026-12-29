package osnet

import (
	"fmt"
	"sync"
)

const (
	// DefaultLocalIP and DefaultPeerIP use RFC 2544 benchmark space (198.18.0.0/15)
	// so the virtual network card never collides with home/corporate LANs.
	DefaultLocalIP = "198.18.0.1"
	DefaultPeerIP  = "198.18.0.2"
	DefaultMTU     = 1500
)

// DefaultDNSServers are routed directly through the TUN interface into the phone's VPN.
var DefaultDNSServers = []string{"1.1.1.1", "8.8.8.8"}

// Config controls how the OS virtual network card and routing table are configured.
type Config struct {
	InterfaceName string
	LocalIP       string
	PeerIP        string
	MTU           int
	DNSServers    []string
}

// Defaults fills zero fields with safe USBMode defaults.
func (c Config) WithDefaults() Config {
	if c.LocalIP == "" {
		c.LocalIP = DefaultLocalIP
	}
	if c.PeerIP == "" {
		c.PeerIP = DefaultPeerIP
	}
	if c.MTU <= 0 {
		c.MTU = DefaultMTU
	}
	if len(c.DNSServers) == 0 {
		c.DNSServers = DefaultDNSServers
	}
	return c
}

// RouteHandle tracks configured OS routes/DNS so Teardown restores everything cleanly.
type RouteHandle struct {
	IfaceName string
	cleanup   func() error
	once      sync.Once
	err       error
}

// Teardown removes USBMode routes and DNS configuration cleanly.
// Safe to call multiple times; the underlying cleanup runs at most once.
func (h *RouteHandle) Teardown() error {
	if h == nil || h.cleanup == nil {
		return nil
	}
	h.once.Do(func() {
		h.err = h.cleanup()
	})
	return h.err
}

// PrivilegeError indicates TUN mode needs elevated permissions.
type PrivilegeError struct {
	Hint string
}

func (e PrivilegeError) Error() string {
	return fmt.Sprintf("virtual network card (TUN) mode requires elevated privileges: %s", e.Hint)
}
