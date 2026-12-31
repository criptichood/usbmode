package tunhelper

import (
	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
)

// Status is the narrow status payload exposed by usbmode-tun-helper and consumed by the daemon.
type Status struct {
	Version       string           `json:"version"`
	Running       bool             `json:"running"`
	State         string           `json:"state"`
	Device        *adb.Device      `json:"device,omitempty"`
	TUNInterface  string           `json:"tun_interface,omitempty"`
	ListenAddr    string           `json:"listen_addr,omitempty"`
	ConnectedAt   int64            `json:"connected_at,omitempty"`
	LastError     string           `json:"last_error,omitempty"`
	LastErrorCode string           `json:"last_error_code,omitempty"`
	Metrics       metrics.Snapshot `json:"metrics"`
}

// StartRequest is the only tunnel operation accepted by the privileged helper.
// The helper always runs in TUN mode; proxy/file/usage endpoints are intentionally absent.
type StartRequest struct {
	Serial     string `json:"serial,omitempty"`
	ListenAddr string `json:"listen_addr,omitempty"`
	TUNName    string `json:"tun_name,omitempty"`
	MTU        int    `json:"mtu,omitempty"`
	ADBPath    string `json:"adb_path,omitempty"`
}
