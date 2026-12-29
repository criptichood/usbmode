package protocol

import (
	"crypto/rand"
	"encoding/hex"
	"io"
	"time"

	"github.com/hashicorp/yamux"
)

const (
	// Version is the single SemVer source of truth shared by usbmode-cli, usbmode-daemon, and usbmode-agent.
	Version = "0.7.0"

	// AgentRemotePath is the path on Android where usbmode-agent is uploaded and executed.
	AgentRemotePath = "/data/local/tmp/usbmode-agent"

	// ReadyMarker is printed by usbmode-agent to stdout once its abstract socket is listening.
	ReadyMarker = "USBMODE_AGENT_READY"

	// DefaultListenAddr is the default local address for the unified SOCKS5 + HTTP proxy.
	DefaultListenAddr = "127.0.0.1:1080"

	// DefaultMaxStreams caps concurrent proxied streams per component so a runaway local
	// app cannot exhaust file descriptors, memory, or phone resources.
	DefaultMaxStreams = 512
)

// NewSessionID creates a short unique identifier for abstract Unix socket isolation.
// 128 bits of entropy keeps the unauthenticated abstract socket unguessable by other
// processes on the phone.
func NewSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("usbmode: crypto/rand failed: " + err.Error())
	}
	return "usbmode_" + hex.EncodeToString(b[:])
}

// YamuxConfig returns tuned yamux settings optimized for high-throughput USB/ADB streams
// with fast dead-link detection.
func YamuxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.AcceptBacklog = 512
	cfg.EnableKeepAlive = true
	cfg.KeepAliveInterval = 10 * time.Second
	cfg.ConnectionWriteTimeout = 10 * time.Second
	cfg.MaxStreamWindowSize = 1024 * 1024 // 1 MiB window for high-speed USB throughput
	cfg.LogOutput = io.Discard
	return cfg
}
