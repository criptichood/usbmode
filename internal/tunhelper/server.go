package tunhelper

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/tunnel"
)

const maxJSONBodyBytes = 64 * 1024

var validTUNNameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,14}$`)

// Server is the narrow privileged helper that owns only TUN tunnel start/stop/status.
// It deliberately exposes no file, usage, log, or settings endpoints.
type Server struct {
	adbPath    string
	authToken  string
	onShutdown func()

	httpServer *http.Server

	mu            sync.Mutex
	seq           uint64
	state         string
	engine        *tunnel.Engine
	device        *adb.Device
	tunInterface  string
	listenAddr    string
	connectedAt   time.Time
	lastError     string
	lastErrorCode string
	lastMetrics   metrics.Snapshot
	shuttingDown  bool
}

// NewServer creates a secured loopback HTTP server for the privileged TUN helper.
func NewServer(addr, authToken, adbPath string, onShutdown func()) *Server {
	s := &Server{
		adbPath:    adbPath,
		authToken:  strings.TrimSpace(authToken),
		onShutdown: onShutdown,
		state:      "disconnected",
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/tun/health", s.handleHealth)
	mux.HandleFunc("/api/tun/status", s.handleStatus)
	mux.HandleFunc("/api/tun/start", s.handleStart)
	mux.HandleFunc("/api/tun/stop", s.handleStop)
	mux.HandleFunc("/api/tun/shutdown", s.handleShutdown)
	s.httpServer = &http.Server{
		Addr:              addr,
		Handler:           s.withSecurity(mux),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	return s
}

// ListenAndServe binds loopback and serves requests.
func (s *Server) ListenAndServe() error { return s.httpServer.ListenAndServe() }

// Shutdown gracefully stops the HTTP server and closes any active tunnel.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.shuttingDown = true
	s.mu.Unlock()
	s.closeActiveTunnel()
	return s.httpServer.Shutdown(ctx)
}

// Close stops any active tunnel (used during process shutdown).
func (s *Server) Close() { s.closeActiveTunnel() }

func (s *Server) closeActiveTunnel() {
	s.mu.Lock()
	s.seq++
	eng := s.engine
	s.engine = nil
	s.device = nil
	s.tunInterface = ""
	s.listenAddr = ""
	s.connectedAt = time.Time{}
	s.state = "disconnected"
	s.mu.Unlock()
	if eng != nil {
		eng.Close()
	}
}

func (s *Server) withSecurity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isLoopbackHost(r.Host) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden host"})
			return
		}
		if origin := r.Header.Get("Origin"); origin != "" {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "browser origins are not allowed"})
			return
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if s.authToken == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "helper requires a bearer token"})
			return
		}
		auth := r.Header.Get("Authorization")
		const prefix = "Bearer "
		if !strings.HasPrefix(auth, prefix) ||
			subtle.ConstantTimeCompare([]byte(auth[len(prefix):]), []byte(s.authToken)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
			return
		}
		if r.Method == http.MethodPost && r.ContentLength != 0 {
			mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mediaType != "application/json" {
				writeJSON(w, http.StatusUnsupportedMediaType, map[string]any{"error": "Content-Type must be application/json"})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

func isLoopbackHost(hostHeader string) bool {
	if hostHeader == "" {
		return false
	}
	host := hostHeader
	if h, _, err := net.SplitHostPort(hostHeader); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "GET required"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"service":  "usbmode-tun-helper",
		"version":  protocol.Version,
		"pid":      os.Getpid(),
		"os":       runtime.GOOS,
		"arch":     runtime.GOARCH,
		"elevated": true,
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "GET required"})
		return
	}
	writeJSON(w, http.StatusOK, s.Status())
}

// Status returns a locked snapshot, sampling metrics from the active tunnel.
func (s *Server) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.statusLocked()
}

func (s *Server) statusLocked() Status {
	st := Status{
		Version:       protocol.Version,
		Running:       s.engine != nil,
		State:         s.state,
		TUNInterface:  s.tunInterface,
		ListenAddr:    s.listenAddr,
		LastError:     s.lastError,
		LastErrorCode: s.lastErrorCode,
		Metrics:       s.lastMetrics,
	}
	if s.engine != nil {
		dev := s.engine.Device()
		st.Device = &dev
		st.Metrics = s.engine.Metrics().Sample()
		s.lastMetrics = st.Metrics
	}
	if !s.connectedAt.IsZero() && s.engine != nil {
		st.ConnectedAt = s.connectedAt.UnixMilli()
	}
	return st
}

func validateStartRequest(req StartRequest) error {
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
			return fmt.Errorf("listen_addr %q must bind to a loopback IP", req.ListenAddr)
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

func (s *Server) handleStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req StartRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON body"})
		return
	}
	if err := validateStartRequest(req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if req.ListenAddr == "" {
		req.ListenAddr = protocol.DefaultListenAddr
	}

	s.mu.Lock()
	if s.shuttingDown {
		s.mu.Unlock()
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "helper is shutting down"})
		return
	}
	if s.engine != nil || s.state == "connecting" {
		st := s.statusLocked()
		s.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "tunnel is already active or connecting", "status": st})
		return
	}
	s.seq++
	seq := s.seq
	s.state = "connecting"
	s.lastError = ""
	s.lastErrorCode = ""
	s.lastMetrics = metrics.Snapshot{}
	s.mu.Unlock()

	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	eng, err := tunnel.Start(ctx, tunnel.Config{
		Mode:       tunnel.ModeTUN,
		Serial:     req.Serial,
		ListenAddr: req.ListenAddr,
		TUNName:    req.TUNName,
		MTU:        req.MTU,
		ADBPath:    req.ADBPath,
	})
	cancel()
	if err != nil {
		s.mu.Lock()
		if s.seq == seq {
			s.state = "error"
			s.lastError = err.Error()
			s.lastErrorCode = classifyHelperError(err)
		}
		st := s.statusLocked()
		s.mu.Unlock()
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "status": st})
		return
	}

	dev := eng.Device()
	now := time.Now()
	s.mu.Lock()
	if s.seq != seq || s.shuttingDown {
		s.mu.Unlock()
		eng.Close()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "tunnel start superseded or helper shutting down"})
		return
	}
	s.engine = eng
	s.state = "connected"
	s.device = &dev
	s.tunInterface = eng.TUNInterface()
	s.listenAddr = eng.ListenAddr()
	s.connectedAt = now
	s.lastError = ""
	s.lastErrorCode = ""
	st := s.statusLocked()
	s.mu.Unlock()

	go s.watchEngine(eng, seq)
	writeJSON(w, http.StatusOK, st)
}

func classifyHelperError(err error) string {
	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "no android usb devices") || strings.Contains(lower, "no authorized android"):
		return "NO_DEVICE"
	case strings.Contains(lower, "multiple devices"):
		return "MULTIPLE_DEVICES"
	case strings.Contains(lower, "unauthorized"):
		return "USB_UNAUTHORIZED"
	case strings.Contains(lower, "privilege") || strings.Contains(lower, "root") || strings.Contains(lower, "administrator"):
		return "ADMIN_REQUIRED"
	case strings.Contains(lower, "timeout") || strings.Contains(lower, "deadline"):
		return "TIMEOUT"
	default:
		return "CONNECT_FAILED"
	}
}

func (s *Server) watchEngine(eng *tunnel.Engine, seq uint64) {
	<-eng.Closed()
	s.mu.Lock()
	if s.seq == seq && s.engine == eng {
		s.engine = nil
		s.device = nil
		s.tunInterface = ""
		s.listenAddr = ""
		s.connectedAt = time.Time{}
		s.state = "error"
		s.lastError = "USB device disconnected or agent stopped"
		s.lastErrorCode = "DEVICE_DISCONNECTED"
	}
	s.mu.Unlock()
}

func (s *Server) stopTunnel() Status {
	s.mu.Lock()
	s.seq++
	seq := s.seq
	eng := s.engine
	if eng == nil {
		s.state = "disconnected"
		s.device = nil
		s.tunInterface = ""
		s.listenAddr = ""
		s.connectedAt = time.Time{}
		s.lastError = ""
		s.lastErrorCode = ""
		st := s.statusLocked()
		s.mu.Unlock()
		return st
	}
	s.state = "disconnecting"
	s.mu.Unlock()

	if eng != nil {
		eng.Close()
	}

	s.mu.Lock()
	if s.seq == seq {
		s.engine = nil
		s.state = "disconnected"
		s.device = nil
		s.tunInterface = ""
		s.listenAddr = ""
		s.connectedAt = time.Time{}
		s.lastError = ""
		s.lastErrorCode = ""
	}
	st := s.statusLocked()
	s.mu.Unlock()
	return st
}

func (s *Server) handleStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "POST required"})
		return
	}
	writeJSON(w, http.StatusOK, s.stopTunnel())
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "POST required"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	go func() {
		time.Sleep(100 * time.Millisecond)
		s.closeActiveTunnel()
		if s.onShutdown != nil {
			s.onShutdown()
		}
	}()
}

// Logf helper reserved for future diagnostics.
func (s *Server) Logf(format string, args ...any) { log.Printf(format, args...) }
