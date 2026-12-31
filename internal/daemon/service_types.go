package daemon

import (
	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/tunnel"
)

// ConnectionState represents the current lifecycle state of the USBMode tunnel.
type ConnectionState string

const (
	StateDisconnected  ConnectionState = "disconnected"
	StateConnecting    ConnectionState = "connecting"
	StateConnected     ConnectionState = "connected"
	StateDisconnecting ConnectionState = "disconnecting"
	StateError         ConnectionState = "error"
)

// SpeedPoint is a single 1-second bandwidth sample for UI sparklines/charts.
type SpeedPoint struct {
	Timestamp     int64   `json:"timestamp"`
	RxBytesPerSec float64 `json:"rx_bytes_per_sec"`
	TxBytesPerSec float64 `json:"tx_bytes_per_sec"`
	ActiveStreams int64   `json:"active_streams"`
}

// LogEntry is a structured diagnostic event streamed to the UI.
type LogEntry struct {
	ID        uint64 `json:"id"`
	Timestamp int64  `json:"timestamp"`
	Level     string `json:"level"`
	Message   string `json:"message"`
}

// StatusSnapshot is the full daemon status payload returned by /api/status and SSE events.
type StatusSnapshot struct {
	Version       string           `json:"version"`
	PID           int              `json:"pid"`
	OS            string           `json:"os"`
	Arch          string           `json:"arch"`
	Elevated      bool             `json:"elevated"`
	AutoReconnect bool             `json:"auto_reconnect"`
	State         ConnectionState  `json:"state"`
	Mode          tunnel.Mode      `json:"mode"`
	Device        *adb.Device      `json:"device,omitempty"`
	TUNInterface  string           `json:"tun_interface,omitempty"`
	ListenAddr    string           `json:"listen_addr,omitempty"`
	ConnectedAt   int64            `json:"connected_at,omitempty"`
	UptimeSec     int64            `json:"uptime_sec"`
	LastError     string           `json:"last_error,omitempty"`
	LastErrorCode string           `json:"last_error_code,omitempty"`
	AdbError      string           `json:"adb_error,omitempty"`
	Metrics       metrics.Snapshot `json:"metrics"`
	History       []SpeedPoint     `json:"history"`
	Devices       []adb.Device     `json:"devices"`
}

// ConnectRequest configures a tunnel connection initiated over IPC.
type ConnectRequest struct {
	Mode       tunnel.Mode `json:"mode"`
	Serial     string      `json:"serial,omitempty"`
	ListenAddr string      `json:"listen_addr,omitempty"`
	TUNName    string      `json:"tun_name,omitempty"`
	MTU        int         `json:"mtu,omitempty"`
}
