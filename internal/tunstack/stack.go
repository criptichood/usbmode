package tunstack

import (
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/hashicorp/yamux"
	"github.com/xjasonlyu/tun2socks/v2/core"
	"github.com/xjasonlyu/tun2socks/v2/core/adapter"
	"github.com/xjasonlyu/tun2socks/v2/core/device"
	"github.com/xjasonlyu/tun2socks/v2/core/device/tun"
	"gvisor.dev/gvisor/pkg/tcpip/stack"
)

// Stack wraps a native OS TUN virtual network card + gVisor TCP/IP stack that forwards
// all system TCP & UDP/DNS traffic directly into USBMode's yamux USB session.
type Stack struct {
	dev     device.Device
	netStk  *stack.Stack
	routes  *osnet.RouteHandle
	iface   string
	closeMu sync.Mutex
	closed  bool
}

// Start opens the OS virtual network card, attaches gVisor netstack, and configures OS routes/DNS.
func Start(session *yamux.Session, tracker *metrics.Tracker, tunName string, mtu int, dnsServers []string) (*Stack, error) {
	if err := osnet.CheckPrivileges(); err != nil {
		return nil, err
	}
	if tunName == "" {
		tunName = osnet.DefaultTUNName()
	}
	if mtu <= 0 {
		mtu = osnet.DefaultMTU
	}

	dev, err := tun.Open(tunName, uint32(mtu))
	if err != nil {
		return nil, fmt.Errorf("open virtual network card (%s): %w", tunName, err)
	}

	handler := &yamuxTransportHandler{
		session: session,
		tracker: tracker,
		limiter: make(chan struct{}, protocol.DefaultMaxStreams),
	}

	netStk, err := core.CreateStack(&core.Config{
		LinkEndpoint:     dev,
		TransportHandler: handler,
	})
	if err != nil {
		dev.Close()
		return nil, fmt.Errorf("create gVisor TCP/IP stack: %w", err)
	}

	ifaceName := dev.Name()
	routes, err := osnet.ConfigureTUN(osnet.Config{
		InterfaceName: ifaceName,
		MTU:           mtu,
		DNSServers:    dnsServers,
	})
	if err != nil {
		netStk.Close()
		dev.Close()
		return nil, fmt.Errorf("configure OS routing on %s: %w", ifaceName, err)
	}

	return &Stack{
		dev:    dev,
		netStk: netStk,
		routes: routes,
		iface:  ifaceName,
	}, nil
}

// InterfaceName returns the actual OS interface name (e.g., "utun5" on macOS, "usbmode0" on Linux).
func (s *Stack) InterfaceName() string {
	return s.iface
}

// Close tears down OS routes/DNS, gVisor stack, and the TUN device cleanly.
func (s *Stack) Close() {
	s.closeMu.Lock()
	defer s.closeMu.Unlock()
	if s.closed {
		return
	}
	s.closed = true

	if s.routes != nil {
		_ = s.routes.Teardown()
	}
	if s.netStk != nil {
		s.netStk.Close()
	}
	if s.dev != nil {
		s.dev.Close()
	}
}

type yamuxTransportHandler struct {
	session *yamux.Session
	tracker *metrics.Tracker
	limiter chan struct{}
}

// HandleTCP MUST return immediately so gVisor's TCP forwarder completes the handshake
// and continues dispatching packets for other connections.
func (h *yamuxTransportHandler) HandleTCP(conn adapter.TCPConn) {
	if h.limiter != nil {
		select {
		case h.limiter <- struct{}{}:
		default:
			_ = conn.Close()
			return
		}
	}
	go func() {
		if h.limiter != nil {
			defer func() { <-h.limiter }()
		}
		h.serveTCP(conn)
	}()
}

// HandleUDP MUST return immediately so gVisor's UDP forwarder never blocks packet dispatch.
func (h *yamuxTransportHandler) HandleUDP(conn adapter.UDPConn) {
	if h.limiter != nil {
		select {
		case h.limiter <- struct{}{}:
		default:
			_ = conn.Close()
			return
		}
	}
	go func() {
		if h.limiter != nil {
			defer func() { <-h.limiter }()
		}
		h.serveUDP(conn)
	}()
}

func (h *yamuxTransportHandler) serveTCP(conn adapter.TCPConn) {
	defer conn.Close()

	id := conn.ID()
	dstHost := id.LocalAddress.String()
	dstPort := id.LocalPort

	stream, err := h.session.Open()
	if err != nil {
		return
	}
	defer stream.Close()

	_ = stream.SetWriteDeadline(time.Now().Add(10 * time.Second))
	if err := protocol.WriteStreamHeader(stream, protocol.CmdTCP, dstHost, dstPort); err != nil {
		return
	}
	_ = stream.SetWriteDeadline(time.Time{})

	var status [1]byte
	_ = stream.SetReadDeadline(time.Now().Add(15 * time.Second))
	if _, err := io.ReadFull(stream, status[:]); err != nil || status[0] != protocol.StatusOK {
		return
	}
	_ = stream.SetReadDeadline(time.Time{})

	h.tracker.StreamOpened()
	defer h.tracker.StreamClosed()

	var wg sync.WaitGroup
	wg.Add(2)

	// Host TUN -> Phone (Upload / Tx)
	go func() {
		defer wg.Done()
		copyCounted(stream, conn, h.tracker.AddTx)
		_ = stream.Close()
	}()

	// Phone -> Host TUN (Download / Rx)
	go func() {
		defer wg.Done()
		copyCounted(conn, stream, h.tracker.AddRx)
		if cw, ok := conn.(interface{ CloseWrite() error }); ok {
			_ = cw.CloseWrite()
			_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
		} else {
			_ = conn.Close()
		}
	}()

	wg.Wait()
}

func (h *yamuxTransportHandler) serveUDP(conn adapter.UDPConn) {
	defer conn.Close()

	id := conn.ID()
	dstHost := id.LocalAddress.String()
	dstPort := id.LocalPort

	stream, err := h.session.Open()
	if err != nil {
		return
	}
	defer stream.Close()

	if err := protocol.WriteStreamHeader(stream, protocol.CmdUDP, dstHost, dstPort); err != nil {
		return
	}

	var status [1]byte
	_ = stream.SetReadDeadline(time.Now().Add(10 * time.Second))
	if _, err := io.ReadFull(stream, status[:]); err != nil || status[0] != protocol.StatusOK {
		return
	}
	_ = stream.SetReadDeadline(time.Time{})

	idleTimeout := 45 * time.Second
	if dstPort == 53 {
		idleTimeout = 8 * time.Second
	}

	h.tracker.StreamOpened()
	defer h.tracker.StreamClosed()

	var wg sync.WaitGroup
	wg.Add(2)

	// Host TUN UDP -> Framed yamux stream (Upload / Tx)
	go func() {
		defer wg.Done()
		buf := make([]byte, 64*1024)
		for {
			_ = conn.SetReadDeadline(time.Now().Add(idleTimeout))
			n, err := conn.Read(buf)
			if err != nil {
				_ = stream.Close()
				return
			}
			if err := protocol.WriteUDPFrame(stream, buf[:n]); err != nil {
				_ = stream.Close()
				_ = conn.Close()
				return
			}
			h.tracker.AddTx(uint64(n))
		}
	}()

	// Framed yamux stream -> Host TUN UDP (Download / Rx)
	go func() {
		defer wg.Done()
		var pkt []byte
		for {
			_ = stream.SetReadDeadline(time.Now().Add(idleTimeout))
			var err error
			pkt, err = protocol.ReadUDPFrame(stream, pkt)
			if err != nil {
				_ = conn.Close()
				return
			}
			if _, err := conn.Write(pkt); err != nil {
				_ = conn.Close()
				_ = stream.Close()
				return
			}
			h.tracker.AddRx(uint64(len(pkt)))
		}
	}()

	wg.Wait()
}

func copyCounted(dst io.Writer, src io.Reader, add func(uint64)) {
	buf := make([]byte, 32*1024)
	for {
		n, rerr := src.Read(buf)
		if n > 0 {
			written, werr := dst.Write(buf[:n])
			if written > 0 {
				add(uint64(written))
			}
			if werr != nil {
				return
			}
		}
		if rerr != nil {
			return
		}
	}
}

var _ net.Conn
