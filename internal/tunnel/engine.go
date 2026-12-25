package tunnel

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/agentbin"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/hashicorp/yamux"
)

// Config controls how a USBMode tunnel session is established.
type Config struct {
	Serial     string
	ListenAddr string
	ADBPath    string
}

// Engine manages a live USBMode tunnel between the host and a connected Android phone.
type Engine struct {
	adbClient   *adb.Client
	device      adb.Device
	listenAddr  string
	socketName  string
	forwardPort int

	agentProc *adb.AgentProcess
	session   *yamux.Session
	listener  net.Listener
	tracker   *metrics.Tracker

	closeOnce sync.Once
	closedCh  chan struct{}
}

// Start discovers the target Android device, deploys/starts usbmode-agent, establishes
// the yamux-multiplexed ADB stream, and opens the local unified SOCKS5+HTTP proxy listener.
func Start(ctx context.Context, cfg Config) (*Engine, error) {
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

	// Dial the forwarded abstract socket over USB/ADB and upgrade to yamux client.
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

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		_ = session.Close()
		client.RemoveForward(dev.Serial, forwardPort)
		agentProc.Stop()
		return nil, fmt.Errorf("listen on %s: %w", cfg.ListenAddr, err)
	}

	e := &Engine{
		adbClient:   client,
		device:      dev,
		listenAddr:  ln.Addr().String(),
		socketName:  socketName,
		forwardPort: forwardPort,
		agentProc:   agentProc,
		session:     session,
		listener:    ln,
		tracker:     metrics.NewTracker(),
		closedCh:    make(chan struct{}),
	}

	go e.acceptLoop()
	go e.watchHealth()

	return e, nil
}

func (e *Engine) Device() adb.Device { return e.device }
func (e *Engine) ListenAddr() string { return e.listenAddr }
func (e *Engine) Metrics() *metrics.Tracker { return e.tracker }
func (e *Engine) Closed() <-chan struct{} { return e.closedCh }

// Close cleanly tears down the local listener, yamux session, ADB forward, and Android agent.
func (e *Engine) Close() {
	e.closeOnce.Do(func() {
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
		go e.bridgeConn(clientConn)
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
