package daemon

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/tunhelper"
	"github.com/criptichood/usbmode/internal/tunnel"
)

const (
	DaemonVersion  = protocol.Version
	maxHistoryPts  = 60
	maxLogEntries  = 200
	maxSubscribers = 16
)

// Service owns the tunnel Engine lifecycle, device polling, rolling speed history, and logs.
type Service struct {
	adbPath   string
	tunHelper *tunhelper.Client
	usage     *UsageStore

	elevatedFlag atomic.Bool

	adbMu     sync.Mutex
	adbClient *adb.Client

	mu              sync.RWMutex
	state           ConnectionState
	mode            tunnel.Mode
	autoReconnect   bool
	wantReconnect   bool
	lastConnectReq  ConnectRequest
	engine          *tunnel.Engine
	helperConnected bool
	helperDevice    adb.Device
	helperTunIface  string
	helperListen    string
	helperMetrics   metrics.Snapshot
	connectCancel   context.CancelFunc
	connectSeq      uint64
	closed          bool
	connectedAt     time.Time
	lastError       string
	lastErrorCode   string
	adbError        string
	lastMetrics     metrics.Snapshot
	history         []SpeedPoint
	devices         []adb.Device
	logs            []LogEntry
	nextLogID       uint64

	// Auto-reconnect backoff so a persistent failure (e.g. phone authorized but
	// agent cannot start) does not hammer adb or flood the error log every poll tick.
	reconnectAttempts int
	nextReconnectAt   time.Time

	subMu       sync.Mutex
	subscribers map[chan StatusSnapshot]struct{}

	baseCtx    context.Context
	baseCancel context.CancelFunc
	stopCh     chan struct{}
	closeOnce  sync.Once
	closedDone chan struct{}
	wg         sync.WaitGroup
}

// NewService creates a new USBMode daemon controller and starts background device/telemetry loops.
// When tunHelper is provided, TUN mode is delegated to the narrow privileged helper and the
// daemon itself can remain unprivileged for files/usage/logs/API.
func NewService(adbPath string, usage *UsageStore, helpers ...*tunhelper.Client) *Service {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	var helper *tunhelper.Client
	for _, h := range helpers {
		if h != nil {
			helper = h
			break
		}
	}
	s := &Service{
		adbPath:       adbPath,
		tunHelper:     helper,
		usage:         usage,
		state:         StateDisconnected,
		mode:          tunnel.ModeTUN,
		autoReconnect: true,
		history:       make([]SpeedPoint, 0, maxHistoryPts),
		devices:       []adb.Device{},
		logs:          make([]LogEntry, 0, maxLogEntries),
		subscribers:   make(map[chan StatusSnapshot]struct{}),
		baseCtx:       baseCtx,
		baseCancel:    baseCancel,
		stopCh:        make(chan struct{}),
		closedDone:    make(chan struct{}),
	}

	if helper == nil {
		s.elevatedFlag.Store(osnet.CheckPrivileges() == nil)
	}
	s.addLog("info", fmt.Sprintf("usbmode-daemon %s started (os=%s/%s elevated=%v helper=%v)", DaemonVersion, runtime.GOOS, runtime.GOARCH, s.isElevated(), helper != nil))

	// Device discovery runs inside devicePollLoop instead of synchronously here so a slow
	// or missing adb never delays the HTTP API becoming ready (which previously could make
	// the desktop app time out waiting for the daemon at startup).
	s.wg.Add(2)
	go s.telemetryLoop()
	go s.devicePollLoop()

	return s
}

func (s *Service) isElevated() bool {
	return s.elevatedFlag.Load()
}

func (s *Service) getADBClient() (*adb.Client, error) {
	s.adbMu.Lock()
	defer s.adbMu.Unlock()
	if s.adbClient != nil {
		return s.adbClient, nil
	}
	client, err := adb.NewClient(s.adbPath)
	if err != nil {
		return nil, err
	}
	s.adbClient = client
	return client, nil
}

// Done returns a channel closed when the service begins shutting down.
func (s *Service) Done() <-chan struct{} {
	return s.stopCh
}

// Close shuts down any active tunnel and stops background goroutines cleanly.
// Safe to call concurrently; all callers wait until teardown completes.
func (s *Service) Close() {
	s.closeOnce.Do(func() {
		defer close(s.closedDone)
		s.mu.Lock()
		s.closed = true
		cancelConnect := s.connectCancel
		s.mu.Unlock()
		if cancelConnect != nil {
			cancelConnect()
		}
		s.baseCancel()
		close(s.stopCh)
		_ = s.Disconnect()
		s.wg.Wait()
	})
	<-s.closedDone
}

var validTUNNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$`)

// ValidateConnectRequest enforces loopback-only proxy binding and safe TUN/MTU parameters.
func ValidateConnectRequest(req ConnectRequest) error {
	if req.Mode != "" && req.Mode != tunnel.ModeTUN && req.Mode != tunnel.ModeProxy {
		return fmt.Errorf("invalid tunnel mode %q (must be %q or %q)", req.Mode, tunnel.ModeTUN, tunnel.ModeProxy)
	}
	if req.ListenAddr != "" {
		host, portStr, err := net.SplitHostPort(req.ListenAddr)
		if err != nil {
			return fmt.Errorf("invalid listen_addr %q: %w", req.ListenAddr, err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return fmt.Errorf("invalid listen_addr port %q", portStr)
		}
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return fmt.Errorf("listen_addr %q must bind to a loopback IP (127.0.0.1 or ::1)", req.ListenAddr)
		}
	}
	if req.MTU != 0 && (req.MTU < 576 || req.MTU > 9000) {
		return fmt.Errorf("invalid mtu %d (must be between 576 and 9000)", req.MTU)
	}
	if req.TUNName != "" && !validTUNNameRe.MatchString(req.TUNName) {
		return fmt.Errorf("invalid tun_name %q", req.TUNName)
	}
	return nil
}

// Connect establishes a new USBMode tunnel (TUN or Proxy) to the selected Android device.
func (s *Service) Connect(ctx context.Context, req ConnectRequest) (StatusSnapshot, error) {
	return s.connect(ctx, req, false)
}

func (s *Service) connect(ctx context.Context, req ConnectRequest, quietFailure bool) (StatusSnapshot, error) {
	if req.Mode == "" {
		if s.isElevated() {
			req.Mode = tunnel.ModeTUN
		} else {
			req.Mode = tunnel.ModeProxy
		}
	}
	if req.ListenAddr == "" {
		req.ListenAddr = protocol.DefaultListenAddr
	}
	if err := ValidateConnectRequest(req); err != nil {
		return s.Status(), err
	}

	startCtx, cancel := context.WithTimeout(ctx, 20*time.Second)

	s.mu.Lock()
	if s.closed {
		snap := s.snapshotLocked()
		s.mu.Unlock()
		cancel()
		return snap, errors.New("daemon is shutting down")
	}
	if s.state == StateConnected || s.state == StateConnecting {
		snap := s.snapshotLocked()
		s.mu.Unlock()
		cancel()
		return snap, errors.New("tunnel is already active or connecting")
	}
	s.connectSeq++
	seq := s.connectSeq
	s.state = StateConnecting
	s.mode = req.Mode
	s.lastConnectReq = req
	s.wantReconnect = false
	s.lastError = ""
	s.lastErrorCode = ""
	s.history = s.history[:0]
	s.connectCancel = cancel
	s.mu.Unlock()

	defer func() {
		cancel()
		s.mu.Lock()
		if s.connectSeq == seq {
			s.connectCancel = nil
		}
		s.mu.Unlock()
	}()

	s.addLog("info", fmt.Sprintf("Connecting in %s mode (serial=%q)...", req.Mode, req.Serial))
	s.broadcast()

	handleError := func(err error) (StatusSnapshot, error) {
		s.mu.Lock()
		if s.connectSeq == seq && s.state == StateConnecting {
			if errors.Is(err, context.Canceled) {
				s.state = StateDisconnected
				s.lastError = ""
				s.lastErrorCode = ""
			} else {
				s.state = StateError
				s.lastError = err.Error()
				s.lastErrorCode = classifyError(err)
			}
		}
		snap := s.snapshotLocked()
		s.mu.Unlock()
		if !errors.Is(err, context.Canceled) && !quietFailure {
			s.addLog("error", fmt.Sprintf("Connect failed: %v", err))
		}
		s.broadcast()
		return snap, err
	}

	// TUN mode with a configured privileged helper: the unprivileged daemon delegates
	// only TUN start/stop/status to usbmode-tun-helper, keeping all file/usage/API
	// handlers out of the privileged process.
	if req.Mode == tunnel.ModeTUN && s.tunHelper != nil {
		st, err := s.tunHelper.Start(startCtx, tunhelper.StartRequest{
			Serial:     req.Serial,
			ListenAddr: req.ListenAddr,
			TUNName:    req.TUNName,
			MTU:        req.MTU,
			ADBPath:    s.adbPath,
		})
		if err != nil {
			return handleError(err)
		}
		s.elevatedFlag.Store(true)
		var dev adb.Device
		if st.Device != nil {
			dev = *st.Device
		}
		s.mu.Lock()
		if s.closed || s.connectSeq != seq || s.state != StateConnecting {
			snap := s.snapshotLocked()
			s.mu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_, _ = s.tunHelper.Stop(ctx)
			cancel()
			return snap, errors.New("connection cancelled during startup")
		}
		connectedAt := time.Now()
		if st.ConnectedAt > 0 {
			connectedAt = time.UnixMilli(st.ConnectedAt)
		}
		if st.Metrics.Timestamp.IsZero() {
			st.Metrics.Timestamp = connectedAt
		}
		s.engine = nil
		s.helperConnected = true
		s.helperDevice = dev
		s.helperTunIface = st.TUNInterface
		s.helperListen = st.ListenAddr
		s.helperMetrics = st.Metrics
		s.state = StateConnected
		s.mode = tunnel.ModeTUN
		s.connectedAt = connectedAt
		s.lastError = ""
		s.lastErrorCode = ""
		s.reconnectAttempts = 0
		s.nextReconnectAt = time.Time{}
		s.lastMetrics = st.Metrics
		snap := s.snapshotLocked()
		s.mu.Unlock()

		s.usage.StartSession(dev.Serial, dev.Model, string(tunnel.ModeTUN), connectedAt)
		s.addLog("info", fmt.Sprintf("Connected to %s (%s) — Virtual NIC %s active via privileged helper (VPN=%v)", dev.Model, dev.Serial, st.TUNInterface, dev.VPNActive))
		s.broadcast()
		return snap, nil
	}

	eng, err := tunnel.Start(startCtx, tunnel.Config{
		Mode:       req.Mode,
		Serial:     req.Serial,
		ListenAddr: req.ListenAddr,
		TUNName:    req.TUNName,
		MTU:        req.MTU,
		ADBPath:    s.adbPath,
	})
	if err != nil {
		return handleError(err)
	}

	dev := eng.Device()
	s.mu.Lock()
	if s.closed || s.connectSeq != seq || s.state != StateConnecting {
		snap := s.snapshotLocked()
		s.mu.Unlock()
		eng.Close()
		return snap, errors.New("connection cancelled during startup")
	}
	connectedAt := time.Now()
	s.engine = eng
	s.helperConnected = false
	s.state = StateConnected
	s.mode = eng.Mode()
	s.connectedAt = connectedAt
	s.lastError = ""
	s.lastErrorCode = ""
	s.reconnectAttempts = 0
	s.nextReconnectAt = time.Time{}
	s.lastMetrics = metrics.Snapshot{Timestamp: connectedAt}
	snap := s.snapshotLocked()
	s.mu.Unlock()

	s.usage.StartSession(dev.Serial, dev.Model, string(eng.Mode()), connectedAt)

	if eng.Mode() == tunnel.ModeTUN {
		s.addLog("info", fmt.Sprintf("Connected to %s (%s) — Virtual NIC %s active (VPN=%v)", dev.Model, dev.Serial, eng.TUNInterface(), dev.VPNActive))
	} else {
		s.addLog("info", fmt.Sprintf("Connected to %s (%s) — Proxy %s active (VPN=%v)", dev.Model, dev.Serial, eng.ListenAddr(), dev.VPNActive))
	}
	s.broadcast()

	// Watch for unexpected USB disconnect / agent exit (tracked by s.wg so Close waits cleanly).
	s.wg.Add(1)
	go func(active *tunnel.Engine) {
		defer s.wg.Done()
		<-active.Closed()
		endSnap := active.Metrics().Sample()
		s.mu.Lock()
		if s.engine == active {
			wasDisconnecting := s.state == StateDisconnecting
			s.engine = nil
			s.state = StateDisconnected
			s.connectedAt = time.Time{}
			if !wasDisconnecting {
				s.lastError = "USB device disconnected or agent stopped"
				s.lastErrorCode = ErrCodeDeviceDisconnected
				if s.autoReconnect {
					s.wantReconnect = true
				}
			}
			s.mu.Unlock()
			s.usage.FinishSession(endSnap.BytesRxTotal, endSnap.BytesTxTotal, time.Now())
			if !wasDisconnecting {
				if s.AutoReconnectEnabled() {
					s.addLog("warn", "Tunnel closed unexpectedly — waiting for USB device to reconnect automatically")
				} else {
					s.addLog("warn", "Tunnel closed unexpectedly (USB unplugged or phone agent exited)")
				}
			}
			s.broadcast()
			s.refreshDevices(true)
			return
		}
		s.mu.Unlock()
	}(eng)

	return snap, nil
}

// Disconnect cleanly tears down the active tunnel and restores OS routes/DNS.
func (s *Service) Disconnect() error {
	s.mu.Lock()
	s.wantReconnect = false
	s.reconnectAttempts = 0
	s.nextReconnectAt = time.Time{}
	cancelConnect := s.connectCancel
	eng := s.engine
	helperConnected := s.helperConnected
	helper := s.tunHelper
	if eng == nil && !helperConnected {
		if s.state == StateError || s.state == StateConnecting {
			s.state = StateDisconnected
			s.lastError = ""
			s.lastErrorCode = ""
		}
		s.mu.Unlock()
		if cancelConnect != nil {
			cancelConnect()
		}
		s.broadcast()
		return nil
	}

	if helperConnected && helper != nil {
		s.state = StateDisconnecting
		s.mu.Unlock()
		if cancelConnect != nil {
			cancelConnect()
		}
		s.addLog("info", "Disconnecting USBMode tunnel and restoring network routes...")
		s.broadcast()

		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		st, stopErr := helper.Stop(ctx)
		cancel()

		s.mu.Lock()
		metricsSnap := s.helperMetrics
		if stopErr == nil && st.Metrics.BytesRxTotal >= metricsSnap.BytesRxTotal && st.Metrics.BytesTxTotal >= metricsSnap.BytesTxTotal {
			metricsSnap = st.Metrics
		}
		if s.helperConnected {
			s.helperConnected = false
			s.clearHelperLocked()
		}
		s.state = StateDisconnected
		s.connectedAt = time.Time{}
		s.lastError = ""
		s.lastErrorCode = ""
		s.mu.Unlock()

		s.usage.FinishSession(metricsSnap.BytesRxTotal, metricsSnap.BytesTxTotal, time.Now())
		if stopErr != nil {
			s.addLog("warn", fmt.Sprintf("Disconnect helper warning: %v", stopErr))
		}
		s.addLog("info", "Disconnected cleanly.")
		s.broadcast()
		return nil
	}

	s.state = StateDisconnecting
	s.mu.Unlock()
	if cancelConnect != nil {
		cancelConnect()
	}

	s.addLog("info", "Disconnecting USBMode tunnel and restoring network routes...")
	s.broadcast()

	eng.Close()
	endSnap := eng.Metrics().Sample()
	s.usage.FinishSession(endSnap.BytesRxTotal, endSnap.BytesTxTotal, time.Now())

	s.mu.Lock()
	if s.engine == eng {
		s.engine = nil
		s.state = StateDisconnected
		s.connectedAt = time.Time{}
		s.lastError = ""
		s.lastErrorCode = ""
	}
	s.mu.Unlock()

	s.addLog("info", "Disconnected cleanly.")
	s.broadcast()
	return nil
}

// SetAutoReconnect updates whether USBMode should automatically restore the tunnel after USB replug.
func (s *Service) SetAutoReconnect(enabled bool) StatusSnapshot {
	s.mu.Lock()
	s.autoReconnect = enabled
	if !enabled {
		s.wantReconnect = false
	}
	snap := s.snapshotLocked()
	s.mu.Unlock()
	s.addLog("info", fmt.Sprintf("Auto-reconnect on USB replug set to %v", enabled))
	s.broadcast()
	return snap
}

// AutoReconnectEnabled returns the current auto-reconnect setting.
func (s *Service) AutoReconnectEnabled() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.autoReconnect
}

// Status returns the latest immutable snapshot of daemon state, metrics, history, and devices.
func (s *Service) Status() StatusSnapshot {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.snapshotLocked()
}

// Devices returns the latest polled USB devices list (refreshing immediately if requested).
func (s *Service) Devices(refresh bool) []adb.Device {
	if refresh {
		s.refreshDevices(true)
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]adb.Device, len(s.devices))
	copy(out, s.devices)
	return out
}

// Logs returns a copy of recent diagnostic log entries.
func (s *Service) Logs() []LogEntry {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]LogEntry, len(s.logs))
	copy(out, s.logs)
	return out
}

// Usage returns the persisted data-usage snapshot including the live active session.
func (s *Service) Usage() UsageSnapshot {
	return s.usage.Snapshot()
}

// Subscribe registers a listener channel for real-time status & telemetry snapshots.
func (s *Service) Subscribe() (<-chan StatusSnapshot, func()) {
	ch := make(chan StatusSnapshot, 8)
	// Enqueue initial snapshot BEFORE registering so concurrent broadcasts cannot fill & deadlock ch.
	ch <- s.Status()

	s.subMu.Lock()
	if len(s.subscribers) >= maxSubscribers {
		// Evict one existing stale slot and close its channel so its SSE handler exits cleanly.
		for old := range s.subscribers {
			delete(s.subscribers, old)
			close(old)
			break
		}
	}
	s.subscribers[ch] = struct{}{}
	s.subMu.Unlock()

	unsubscribe := func() {
		s.subMu.Lock()
		if _, ok := s.subscribers[ch]; ok {
			delete(s.subscribers, ch)
			close(ch)
		}
		s.subMu.Unlock()
	}
	return ch, unsubscribe
}

func (s *Service) broadcast() {
	snap := s.Status()
	s.subMu.Lock()
	for ch := range s.subscribers {
		select {
		case ch <- snap:
		default:
			// Drop stale frame if slow consumer falls behind.
		}
	}
	s.subMu.Unlock()
}

func (s *Service) telemetryLoop() {
	defer s.wg.Done()
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()
	ticks := 0

	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			s.mu.RLock()
			eng := s.engine
			connectedLocal := eng != nil && s.state == StateConnected
			helperConnected := s.helperConnected && s.state == StateConnected && s.tunHelper != nil
			helper := s.tunHelper
			s.mu.RUnlock()

			if helperConnected && helper != nil {
				ctx, cancel := context.WithTimeout(s.baseCtx, 2*time.Second)
				st, err := helper.Status(ctx)
				cancel()
				if s.baseCtx.Err() != nil {
					return
				}
				if err != nil {
					s.handleHelperClosed("TUN helper unavailable: "+err.Error(), ErrCodeConnectFailed, false)
					continue
				}
				if !st.Running {
					msg := st.LastError
					if msg == "" {
						msg = "USB device disconnected or agent stopped"
					}
					code := st.LastErrorCode
					if code == "" {
						code = ErrCodeDeviceDisconnected
					}
					s.handleHelperClosed(msg, code, true)
					continue
				}
				s.mu.Lock()
				if s.helperConnected && s.state == StateConnected && s.tunHelper == helper {
					s.helperMetrics = st.Metrics
					s.lastMetrics = st.Metrics
					if st.Device != nil {
						s.helperDevice = *st.Device
					}
					s.helperTunIface = st.TUNInterface
					s.helperListen = st.ListenAddr
					s.appendHistoryLocked(st.Metrics)
				}
				s.mu.Unlock()
				ticks++
				s.usage.UpdateActive(st.Metrics.BytesRxTotal, st.Metrics.BytesTxTotal, time.Now())
				if ticks%30 == 0 {
					s.usage.Flush()
				}
				s.broadcast()
				continue
			}

			if connectedLocal && eng != nil {
				s.mu.Lock()
				snap := eng.Metrics().Sample()
				s.lastMetrics = snap
				s.appendHistoryLocked(snap)
				s.mu.Unlock()
				ticks++
				s.usage.UpdateActive(snap.BytesRxTotal, snap.BytesTxTotal, time.Now())
				if ticks%30 == 0 {
					s.usage.Flush()
				}
				s.broadcast()
			}
		}
	}
}

func (s *Service) devicePollLoop() {
	defer s.wg.Done()
	if client, err := s.getADBClient(); err == nil {
		ctx, cancel := context.WithTimeout(s.baseCtx, 3*time.Second)
		if n := client.RemoveStaleForwards(ctx); n > 0 {
			s.addLog("info", fmt.Sprintf("Cleaned up %d stale ADB port forward(s)", n))
		}
		cancel()
	}
	if s.refreshDevices(true) {
		s.broadcast()
	}
	if s.refreshHelperReady() {
		s.broadcast()
	}
	ticker := time.NewTicker(4 * time.Second)
	defer ticker.Stop()

	pollCount := 0
	for {
		select {
		case <-s.stopCh:
			return
		case <-ticker.C:
			pollCount++
			// Full enrichment (VPN state + ABI) every other tick; lightweight listing in between.
			if s.refreshDevices(pollCount%2 == 0) {
				s.broadcast()
			}
			if s.refreshHelperReady() {
				s.broadcast()
			}
			s.maybeAutoReconnect()
		}
	}
}

func reconnectBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	// 3s, 6s, 12s, 24s, then capped at 30s.
	shift := attempt - 1
	if shift > 4 {
		shift = 4
	}
	delay := 3 * time.Second * time.Duration(1<<shift)
	if delay > 30*time.Second {
		delay = 30 * time.Second
	}
	return delay
}

func (s *Service) maybeAutoReconnect() {
	s.mu.RLock()
	shouldTry := s.autoReconnect && s.wantReconnect &&
		(s.state == StateDisconnected || s.state == StateError) &&
		!time.Now().Before(s.nextReconnectAt)
	req := s.lastConnectReq
	attempts := s.reconnectAttempts
	var matched bool
	for _, d := range s.devices {
		if d.State != "device" {
			continue
		}
		if req.Serial == "" || d.Serial == req.Serial {
			matched = true
			break
		}
	}
	s.mu.RUnlock()

	if !matched {
		// Device is absent or unauthorized; reset backoff so replugging retries promptly.
		s.mu.Lock()
		if s.autoReconnect && s.wantReconnect && s.reconnectAttempts > 0 {
			s.reconnectAttempts = 0
			s.nextReconnectAt = time.Time{}
		}
		s.mu.Unlock()
		return
	}
	if !shouldTry {
		return
	}

	if attempts == 0 {
		s.addLog("info", "USB device re-detected — auto-reconnecting tunnel...")
	}
	if _, err := s.connect(s.baseCtx, req, attempts > 0); err != nil {
		s.mu.Lock()
		// Only re-arm when the attempt genuinely failed (not when the user clicked
		// Disconnect or the daemon is shutting down, both of which cancel the context).
		if s.autoReconnect && !s.closed && s.state == StateError && !errors.Is(err, context.Canceled) {
			s.wantReconnect = true
			s.reconnectAttempts++
			s.nextReconnectAt = time.Now().Add(reconnectBackoff(s.reconnectAttempts))
		}
		s.mu.Unlock()
	}
}

func (s *Service) refreshDevices(full bool) bool {
	client, err := s.getADBClient()
	if err != nil {
		return s.recordAdbError(fmt.Sprintf("ADB unavailable: %v", err))
	}
	ctx, cancel := context.WithTimeout(s.baseCtx, 4*time.Second)
	defer cancel()

	var list []adb.Device
	if full {
		list, err = client.ListDevices(ctx)
	} else {
		list, err = client.ListDevicesLight(ctx)
		if err == nil {
			// Preserve previously discovered ABI / VPN state across lightweight polls.
			s.mu.RLock()
			prev := make(map[string]adb.Device, len(s.devices))
			for _, d := range s.devices {
				prev[d.Serial] = d
			}
			s.mu.RUnlock()
			for i := range list {
				if old, ok := prev[list[i].Serial]; ok {
					list[i].ABI = old.ABI
					list[i].VPNActive = old.VPNActive
				}
			}
		}
	}
	if err != nil {
		if s.baseCtx.Err() == nil {
			return s.recordAdbError(fmt.Sprintf("ADB device scan failed: %v", err))
		}
		return false
	}
	if list == nil {
		list = []adb.Device{}
	}

	s.mu.Lock()
	changed := !devicesEqual(s.devices, list) || s.adbError != ""
	s.devices = list
	s.adbError = ""
	s.mu.Unlock()
	return changed
}

// recordAdbError stores the current ADB failure for UI display and logs it once
// (duplicate consecutive log lines are collapsed by addLog).
func (s *Service) recordAdbError(logMsg string) bool {
	s.addLog("warn", logMsg)
	errMsg := strings.TrimPrefix(strings.TrimPrefix(logMsg, "ADB unavailable: "), "ADB device scan failed: ")
	s.mu.Lock()
	changed := s.adbError != errMsg
	s.adbError = errMsg
	s.mu.Unlock()
	return changed
}

func (s *Service) addLog(level, msg string) {
	s.mu.Lock()
	// Collapse consecutive identical entries (e.g. repeated auto-reconnect failures)
	// instead of filling the 200-entry ring buffer with duplicates.
	if n := len(s.logs); n > 0 && s.logs[n-1].Level == level && s.logs[n-1].Message == msg {
		s.mu.Unlock()
		return
	}
	s.nextLogID++
	entry := LogEntry{
		ID:        s.nextLogID,
		Timestamp: time.Now().UnixMilli(),
		Level:     level,
		Message:   msg,
	}
	if len(s.logs) >= maxLogEntries {
		copy(s.logs, s.logs[1:])
		s.logs[len(s.logs)-1] = entry
	} else {
		s.logs = append(s.logs, entry)
	}
	s.mu.Unlock()
}

func (s *Service) snapshotLocked() StatusSnapshot {
	history := make([]SpeedPoint, len(s.history))
	copy(history, s.history)
	devices := make([]adb.Device, len(s.devices))
	copy(devices, s.devices)

	snap := StatusSnapshot{
		Version:       DaemonVersion,
		PID:           os.Getpid(),
		OS:            runtime.GOOS,
		Arch:          runtime.GOARCH,
		Elevated:      s.isElevated(),
		AutoReconnect: s.autoReconnect,
		State:         s.state,
		Mode:          s.mode,
		LastError:     s.lastError,
		LastErrorCode: s.lastErrorCode,
		AdbError:      s.adbError,
		Metrics:       s.lastMetrics,
		History:       history,
		Devices:       devices,
	}
	if s.engine != nil {
		dev := s.engine.Device()
		snap.Device = &dev
		snap.TUNInterface = s.engine.TUNInterface()
		snap.ListenAddr = s.engine.ListenAddr()
	} else if s.helperConnected {
		dev := s.helperDevice
		snap.Device = &dev
		snap.TUNInterface = s.helperTunIface
		snap.ListenAddr = s.helperListen
		snap.Metrics = s.helperMetrics
	}
	if !s.connectedAt.IsZero() && s.state == StateConnected {
		snap.ConnectedAt = s.connectedAt.UnixMilli()
		snap.UptimeSec = int64(time.Since(s.connectedAt).Seconds())
	}
	return snap
}

func devicesEqual(a, b []adb.Device) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
