package tunnel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/agentbin"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/tunstack"
	"github.com/hashicorp/yamux"
)

// Mode determines how desktop traffic enters the USBMode tunnel.
type Mode string

const (
	// ModeProxy exposes a local unified SOCKS5+HTTP proxy without requiring root/sudo.
	ModeProxy Mode = "proxy"
	// ModeTUN creates a dedicated OS virtual network card (utun/tun0/Wintun) that routes
	// all system traffic transparently through the phone without touching System Proxy settings.
	ModeTUN Mode = "tun"
)

// Config controls how a USBMode tunnel session is established.
type Config struct {
	Mode       Mode
	Serial     string
	ListenAddr string
	ADBPath    string
	TUNName    string
	MTU        int
	// DNSServers optionally overrides the host DNS configured in TUN mode.
	// When empty, the phone's active DNS (net.dns1..4) is used with public fallback.
	DNSServers []string
}

// Engine manages a live USBMode tunnel between the host and a connected Android phone.
type Engine struct {
	mode        Mode
	adbClient   *adb.Client
	device      adb.Device
	listenAddr  string
	socketName  string
	forwardPort int

	agentProc *adb.AgentProcess
	session   *yamux.Session
	listener  net.Listener
	tunStk    *tunstack.Stack
	tracker   *metrics.Tracker

	streamSem chan struct{}

	closeOnce sync.Once
	closedCh  chan struct{}
}

// Start discovers the target Android device, deploys/starts usbmode-agent, establishes
// the yamux-multiplexed ADB stream, and starts the selected routing mode (TUN or Proxy).
func Start(ctx context.Context, cfg Config) (*Engine, error) {
	mode := Mode(strings.ToLower(strings.TrimSpace(string(cfg.Mode))))
	if mode == "" {
		mode = ModeProxy
	}
	if mode != ModeProxy && mode != ModeTUN {
		return nil, fmt.Errorf("invalid mode %q (expected %q or %q)", cfg.Mode, ModeTUN, ModeProxy)
	}

	// Fail fast on privileges before pushing/launching anything on the phone.
	if mode == ModeTUN {
		if err := osnet.CheckPrivileges(); err != nil {
			return nil, err
		}
	}

	if cfg.ListenAddr == "" {
		cfg.ListenAddr = protocol.DefaultListenAddr
	}

	client, err := adb.NewClient(cfg.ADBPath)
	if err != nil {
		return nil, err
	}

	devices, err := client.ListDevices(ctx)
	if err != nil {
		return nil, err
	}

	dev, err := selectDevice(devices, cfg.Serial)
	if err != nil {
		return nil, err
	}

	if dev.ABI == "" {
		return nil, fmt.Errorf("could not detect CPU ABI for device %s", dev.Serial)
	}

	binData, _, err := agentbin.ForABI(dev.ABI)
	if err != nil {
		return nil, err
	}

	if _, err := client.PushAgent(ctx, dev.Serial, binData); err != nil {
		return nil, err
	}

	socketName := protocol.NewSessionID()
	agentProc, err := client.StartAgent(ctx, dev.Serial, socketName)
	if err != nil {
		return nil, err
	}

	forwardPort, err := client.ForwardAbstract(ctx, dev.Serial, socketName)
	if err != nil {
		agentProc.Stop()
		return nil, err
	}

	adbConn, err := dialWithRetry(ctx, fmt.Sprintf("127.0.0.1:%d", forwardPort), 10, 150*time.Millisecond)
	if err != nil {
		client.RemoveForward(dev.Serial, forwardPort)
		agentProc.Stop()
		return nil, fmt.Errorf("connect to usbmode-agent over ADB: %w", err)
	}

	session, err := yamux.Client(adbConn, protocol.YamuxConfig())
	if err != nil {
		_ = adbConn.Close()
		client.RemoveForward(dev.Serial, forwardPort)
		agentProc.Stop()
		return nil, fmt.Errorf("init yamux client: %w", err)
	}

	tracker := metrics.NewTracker()

	// Always expose the local unified SOCKS5+HTTP listener (useful in both modes).
	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		_ = session.Close()
		client.RemoveForward(dev.Serial, forwardPort)
		agentProc.Stop()
		return nil, fmt.Errorf("listen on %s: %w", cfg.ListenAddr, err)
	}

	var tunStk *tunstack.Stack
	if mode == ModeTUN {
		dnsServers := cfg.DNSServers
		if len(dnsServers) == 0 {
			dnsServers = client.PhoneDNSServers(ctx, dev.Serial)
		}
		tunStk, err = tunstack.Start(session, tracker, cfg.TUNName, cfg.MTU, dnsServers)
		if err != nil {
			_ = ln.Close()
			_ = session.Close()
			client.RemoveForward(dev.Serial, forwardPort)
			agentProc.Stop()
			return nil, err
		}
	}

	e := &Engine{
		mode:        mode,
		adbClient:   client,
		device:      dev,
		listenAddr:  ln.Addr().String(),
		socketName:  socketName,
		forwardPort: forwardPort,
		agentProc:   agentProc,
		session:     session,
		listener:    ln,
		tunStk:      tunStk,
		tracker:     tracker,
		streamSem:   make(chan struct{}, protocol.DefaultMaxStreams),
		closedCh:    make(chan struct{}),
	}

	go e.acceptLoop()
	go e.watchHealth()

	return e, nil
}

func (e *Engine) Mode() Mode                { return e.mode }
func (e *Engine) Device() adb.Device        { return e.device }
func (e *Engine) ListenAddr() string        { return e.listenAddr }
func (e *Engine) Metrics() *metrics.Tracker { return e.tracker }
func (e *Engine) Closed() <-chan struct{}   { return e.closedCh }

// TUNInterface returns the OS virtual network interface name (e.g. "utun5" or "usbmode0") when in TUN mode.
func (e *Engine) TUNInterface() string {
	if e.tunStk == nil {
		return ""
	}
	return e.tunStk.InterfaceName()
}

// Close cleanly tears down TUN routes/DNS first, then listener, yamux session, ADB forward, and agent.
func (e *Engine) Close() {
	e.closeOnce.Do(func() {
		if e.tunStk != nil {
			e.tunStk.Close()
		}
		if e.listener != nil {
			_ = e.listener.Close()
		}
		if e.session != nil {
			_ = e.session.Close()
		}
		if e.adbClient != nil && e.forwardPort > 0 {
			e.adbClient.RemoveForward(e.device.Serial, e.forwardPort)
		}
		if e.agentProc != nil {
			e.agentProc.Stop()
		}
		close(e.closedCh)
	})
}

func (e *Engine) acceptLoop() {
	defer e.Close()
	for {
		clientConn, err := e.listener.Accept()
		if err != nil {
			return
		}
		select {
		case e.streamSem <- struct{}{}:
			go func() {
				defer func() { <-e.streamSem }()
				e.bridgeConn(clientConn)
			}()
		default:
			// Stream cap reached; refuse new local connections instead of exhausting resources.
			_ = clientConn.Close()
		}
	}
}

func (e *Engine) watchHealth() {
	select {
	case <-e.closedCh:
		return
	case <-e.agentProc.Done():
		e.Close()
	case <-e.session.CloseChan():
		e.Close()
	}
}

func (e *Engine) bridgeConn(local net.Conn) {
	defer local.Close()

	stream, err := e.session.Open()
	if err != nil {
		return
	}
	defer stream.Close()

	e.tracker.StreamOpened()
	defer e.tracker.StreamClosed()

	var wg sync.WaitGroup
	wg.Add(2)

	// Host -> Phone (Upload / Tx)
	go func() {
		defer wg.Done()
		copyCounted(stream, local, e.tracker.AddTx)
		_ = stream.Close()
	}()

	// Phone -> Host (Download / Rx)
	go func() {
		defer wg.Done()
		copyCounted(local, stream, e.tracker.AddRx)
		if tc, ok := local.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
			// Bound half-open peer lifetime so local clients that never send FIN don't leak goroutines.
			_ = local.SetReadDeadline(time.Now().Add(30 * time.Second))
		} else {
			_ = local.Close()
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

func selectDevice(devices []adb.Device, serial string) (adb.Device, error) {
	var ready []adb.Device
	for _, d := range devices {
		if serial != "" && d.Serial == serial {
			if d.State != "device" {
				return adb.Device{}, fmt.Errorf("device %s is in state %q (unlock phone and allow USB debugging)", d.Serial, d.State)
			}
			return d, nil
		}
		if d.State == "device" {
			ready = append(ready, d)
		}
	}
	if serial != "" {
		return adb.Device{}, fmt.Errorf("device %q not found", serial)
	}
	if len(ready) == 0 {
		if len(devices) > 0 {
			return adb.Device{}, fmt.Errorf("found %d USB device(s), but none authorized (check RSA prompt on phone)", len(devices))
		}
		return adb.Device{}, errors.New("no Android USB devices detected (enable USB Debugging and reconnect cable)")
	}
	if len(ready) > 1 {
		return adb.Device{}, fmt.Errorf("multiple devices connected (%d); specify --serial", len(ready))
	}
	return ready[0], nil
}

func dialWithRetry(ctx context.Context, addr string, attempts int, delay time.Duration) (net.Conn, error) {
	var lastErr error
	d := &net.Dialer{Timeout: 3 * time.Second}
	for i := 0; i < attempts; i++ {
		conn, err := d.DialContext(ctx, "tcp", addr)
		if err == nil {
			return conn, nil
		}
		lastErr = err
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(delay):
		}
	}
	return nil, lastErr
}
