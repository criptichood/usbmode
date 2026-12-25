package osnet

import "testing"

func TestValidateTUNConfig(t *testing.T) {
	valid := Config{
		InterfaceName: "utun4",
		LocalIP:       "198.18.0.1",
		PeerIP:        "198.18.0.2",
		MTU:           1500,
		DNSServers:    []string{"1.1.1.1", "8.8.8.8"},
	}
	if err := validateTUNConfig(valid); err != nil {
		t.Fatalf("expected valid config, got: %v", err)
	}

	badCases := []Config{
		{InterfaceName: "utun4\nremove State:/Network/Global/IPv4", LocalIP: "198.18.0.1", PeerIP: "198.18.0.2", MTU: 1500},
		{InterfaceName: "-flag", LocalIP: "198.18.0.1", PeerIP: "198.18.0.2", MTU: 1500},
		{InterfaceName: "utun4", LocalIP: "not-an-ip", PeerIP: "198.18.0.2", MTU: 1500},
		{InterfaceName: "utun4", LocalIP: "198.18.0.1", PeerIP: "198.18.0.2", MTU: 100},
		{InterfaceName: "utun4", LocalIP: "198.18.0.1", PeerIP: "198.18.0.2", MTU: 1500, DNSServers: []string{"1.1.1.1\nquit"}},
	}
	for _, cfg := range badCases {
		if err := validateTUNConfig(cfg); err == nil {
			t.Fatalf("expected error for invalid config %+v", cfg)
		}
	}
}
