package daemon

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Server exposes USBMode's local HTTP + SSE control API strictly on loopback.
type Server struct {
	svc        *Service
	httpServer *http.Server
	authToken  string
	onShutdown func()
	fileSem    chan struct{}
}

// NewServer constructs an HTTP control server bound to loopback (e.g. 127.0.0.1:47192).
// When authToken is non-empty, every non-OPTIONS request must present `Authorization: Bearer <authToken>`.
func NewServer(addr string, svc *Service, authToken string, onShutdown func()) *Server {
	s := &Server{
		svc:        svc,
		authToken:  strings.TrimSpace(authToken),
		onShutdown: onShutdown,
		fileSem:    make(chan struct{}, 2), // Cap concurrent heavy file transfers
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", s.handleHealth)
	mux.HandleFunc("/api/status", s.handleStatus)
	mux.HandleFunc("/api/devices", s.handleDevices)
	mux.HandleFunc("/api/logs", s.handleLogs)
	mux.HandleFunc("/api/usage", s.handleUsage)
	mux.HandleFunc("/api/connect", s.handleConnect)
	mux.HandleFunc("/api/disconnect", s.handleDisconnect)
	mux.HandleFunc("/api/settings", s.handleSettings)
	mux.HandleFunc("/api/files", s.handleListFiles)
	mux.HandleFunc("/api/files/upload", s.handleUploadFile)
	mux.HandleFunc("/api/files/push-paths", s.handlePushPaths)
	mux.HandleFunc("/api/files/download", s.handleDownloadFile)
	mux.HandleFunc("/api/files/download-bulk", s.handleDownloadBulk)
	mux.HandleFunc("/api/files/mkdir", s.handleMakeDir)
	mux.HandleFunc("/api/files/delete", s.handleDeleteFile)
	mux.HandleFunc("/api/files/delete-bulk", s.handleDeleteBulk)
	mux.HandleFunc("/api/events", s.handleEvents)
	mux.HandleFunc("/api/shutdown", s.handleShutdown)

	s.httpServer = &http.Server{
		Addr:              addr,
		Handler:           s.withLocalSecurity(mux),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	return s
}

// ListenAndServe starts serving the local control API.
func (s *Server) ListenAndServe() error {
	return s.httpServer.ListenAndServe()
}

// Shutdown gracefully drains active HTTP requests.
func (s *Server) Shutdown(ctx context.Context) error {
	return s.httpServer.Shutdown(ctx)
}

// withLocalSecurity enforces strict Host, Origin, per-session bearer token,
// and Content-Type checks so neither browser tabs nor rogue local processes can hijack the daemon.
func (s *Server) withLocalSecurity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 1. Block DNS rebinding via strict Host validation.
		if !isAllowedLocalHost(r.Host) {
			writeAPIError(w, http.StatusForbidden, ErrCodeDaemonForbidden, "forbidden host")
			return
		}

		// 2. Strict parsed Origin validation (no prefix-matching bypasses).
		origin := r.Header.Get("Origin")
		if origin != "" {
			if !isAllowedLocalOrigin(origin) {
				writeAPIError(w, http.StatusForbidden, ErrCodeDaemonForbidden, "forbidden origin")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-USBMode-Client")
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		// 3. Per-session bearer token check (blocks unprivileged local process hijacking).
		if s.authToken != "" {
			auth := r.Header.Get("Authorization")
			const prefix = "Bearer "
			if !strings.HasPrefix(auth, prefix) {
				writeAPIError(w, http.StatusUnauthorized, ErrCodeDaemonUnauthorized, "unauthorized")
				return
			}
			provided := auth[len(prefix):]
			if subtle.ConstantTimeCompare([]byte(provided), []byte(s.authToken)) != 1 {
				writeAPIError(w, http.StatusUnauthorized, ErrCodeDaemonUnauthorized, "unauthorized")
				return
			}
		}

		// 4. Enforce Content-Type on JSON POST endpoints (including chunked requests where ContentLength == -1).
		if r.Method == http.MethodPost && r.URL.Path != "/api/files/upload" && r.ContentLength != 0 {
			ct := r.Header.Get("Content-Type")
			mediaType, _, err := mime.ParseMediaType(ct)
			if err != nil || mediaType != "application/json" {
				writeAPIError(w, http.StatusUnsupportedMediaType, ErrCodeInvalidRequest, "Content-Type must be application/json")
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

func isAllowedLocalHost(hostHeader string) bool {
	if hostHeader == "" {
		return false
	}
	host := hostHeader
	if strings.Contains(hostHeader, ":") {
		h, portStr, err := net.SplitHostPort(hostHeader)
		if err != nil {
			return false
		}
		p, err := strconv.Atoi(portStr)
		if err != nil || p < 1 || p > 65535 {
			return false
		}
		host = h
	}
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func isAllowedLocalOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	if u.Path != "" && u.Path != "/" {
		return false
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()

	switch scheme {
	case "tauri":
		return host == "localhost" && port == ""
	case "https":
		return host == "tauri.localhost" && port == ""
	case "http":
		if host == "tauri.localhost" && port == "" {
			return true
		}
		if host == "localhost" || host == "127.0.0.1" {
			if port == "" {
				return true
			}
			p, err := strconv.Atoi(port)
			return err == nil && p >= 1 && p <= 65535
		}
		return false
	default:
		return false
	}
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	snap := s.svc.Status()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"version":  snap.Version,
		"pid":      snap.PID,
		"os":       snap.OS,
		"arch":     snap.Arch,
		"elevated": snap.Elevated,
		"state":    snap.State,
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	writeJSON(w, http.StatusOK, s.svc.Status())
}

func (s *Server) handleDevices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	refresh := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	writeJSON(w, http.StatusOK, map[string]any{
		"devices": s.svc.Devices(refresh),
	})
}

func (s *Server) handleLogs(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"logs": s.svc.Logs(),
	})
}

func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	writeJSON(w, http.StatusOK, s.svc.Usage())
}

func (s *Server) handleConnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	var req ConnectRequest
	if r.Body != nil && r.ContentLength != 0 {
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
			return
		}
	}
	snap, err := s.svc.Connect(r.Context(), req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error":  err.Error(),
			"code":   classifyError(err),
			"status": snap,
		})
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handleDisconnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	_ = s.svc.Disconnect()
	writeJSON(w, http.StatusOK, s.svc.Status())
}

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	var payload struct {
		AutoReconnect *bool `json:"auto_reconnect"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
		writeAPIError(w, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON settings body")
		return
	}
	if payload.AutoReconnect != nil {
		writeJSON(w, http.StatusOK, s.svc.SetAutoReconnect(*payload.AutoReconnect))
		return
	}
	writeJSON(w, http.StatusOK, s.svc.Status())
}

func (s *Server) handleEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "GET required")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeAPIError(w, http.StatusInternalServerError, ErrCodeOperationFailed, "streaming unsupported")
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	// Bound each SSE write so a stalled client cannot pin this goroutine forever.
	rc := http.NewResponseController(w)

	ch, unsub := s.svc.Subscribe()
	defer unsub()

	ctx := r.Context()
	done := s.svc.Done()
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-done:
			return
		case <-heartbeat.C:
			_ = rc.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
			_ = rc.SetWriteDeadline(time.Time{})
		case snap, ok := <-ch:
			if !ok {
				return
			}
			payload, err := json.Marshal(snap)
			if err != nil {
				continue
			}
			_ = rc.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, err := fmt.Fprintf(w, "event: status\ndata: %s\n\n", payload); err != nil {
				return
			}
			flusher.Flush()
			_ = rc.SetWriteDeadline(time.Time{})
		}
	}
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeAPIError(w, http.StatusMethodNotAllowed, ErrCodeInvalidRequest, "POST required")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "message": "shutting down"})
	if s.onShutdown != nil {
		go func() {
			time.Sleep(150 * time.Millisecond)
			s.onShutdown()
		}()
	}
}
