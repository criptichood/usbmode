package mirror

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/mirrorproto"
)

const (
	// DefaultAddr is the dedicated unprivileged loopback address for usbmode-mirror-helper.
	DefaultAddr = "127.0.0.1:47193"

	ticketTTL        = 10 * time.Second
	maxJSONBodyBytes = 64 * 1024
)

type wsTicket struct {
	expiresAt time.Time
}

// Server exposes the loopback-only HTTP + WebSocket API for unprivileged Android screen mirroring.
type Server struct {
	mgr        *Manager
	httpServer *http.Server
	authToken  string
	onShutdown func()

	ticketMu sync.Mutex
	tickets  map[string]wsTicket
}

// NewServer creates a secured loopback HTTP + WebSocket server for screen mirroring.
func NewServer(addr string, mgr *Manager, authToken string, onShutdown func()) *Server {
	s := &Server{
		mgr:        mgr,
		authToken:  strings.TrimSpace(authToken),
		onShutdown: onShutdown,
		tickets:    make(map[string]wsTicket),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/mirror/health", s.handleHealth)
	mux.HandleFunc("/api/mirror/status", s.handleStatus)
	mux.HandleFunc("/api/mirror/start", s.handleStart)
	mux.HandleFunc("/api/mirror/stop", s.handleStop)
	mux.HandleFunc("/api/mirror/ticket", s.handleTicket)
	mux.HandleFunc("/api/mirror/screenshot", s.handleScreenshot)
	mux.HandleFunc("/api/mirror/scan", s.handleScan)
	mux.HandleFunc("/api/mirror/display-power", s.handleDisplayPower)
	mux.HandleFunc("/api/mirror/open-url", s.handleOpenURL)
	mux.HandleFunc("/api/mirror/keyboard-mode", s.handleKeyboardMode)
	mux.HandleFunc("/api/mirror/reverse", s.handleReverse)
	mux.HandleFunc("/api/mirror/apps", s.handleApps)
	mux.HandleFunc("/api/mirror/apps/launch", s.handleLaunchApp)
	mux.HandleFunc("/api/mirror/cameras", s.handleCameras)
	mux.HandleFunc("/api/mirror/recording/start", s.handleRecordingStart)
	mux.HandleFunc("/api/mirror/recording/stop", s.handleRecordingStop)
	mux.HandleFunc("/api/mirror/shutdown", s.handleShutdown)
	mux.HandleFunc("/ws/mirror", s.handleWS)

	s.httpServer = &http.Server{
		Addr:              addr,
		Handler:           s.withLocalSecurity(mux),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	return s
}

// Start binds to loopback and serves HTTP + WebSocket requests.
func (s *Server) Start() error {
	ln, err := net.Listen("tcp", s.httpServer.Addr)
	if err != nil {
		return err
	}
	return s.httpServer.Serve(ln)
}

// Shutdown gracefully stops the HTTP server.
func (s *Server) Shutdown(ctx context.Context) error {
	return s.httpServer.Shutdown(ctx)
}

func (s *Server) withLocalSecurity(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isAllowedLocalHost(r.Host) {
			writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden host"})
			return
		}

		origin := r.Header.Get("Origin")
		if origin != "" {
			if !isAllowedOrigin(origin) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden origin"})
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-USBMode-Client")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		// WebSocket upgrade authenticates via single-use ticket (validated inside handleWS)
		// because browser WebSocket APIs cannot send custom Authorization headers.
		if r.URL.Path != "/ws/mirror" && s.authToken != "" {
			auth := r.Header.Get("Authorization")
			const prefix = "Bearer "
			if !strings.HasPrefix(auth, prefix) ||
				subtle.ConstantTimeCompare([]byte(auth[len(prefix):]), []byte(s.authToken)) != 1 {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
				return
			}
		}

		if r.Method == http.MethodPost && r.ContentLength != 0 {
			mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if err != nil || mediaType != "application/json" {
				writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "Content-Type must be application/json"})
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
	if h, _, err := net.SplitHostPort(hostHeader); err == nil {
		host = h
	}
	host = strings.ToLower(strings.TrimSpace(host))
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func isAllowedOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	switch u.Scheme {
	case "tauri":
		return host == "localhost"
	case "http", "https":
		if host == "tauri.localhost" {
			return true
		}
		if host == "127.0.0.1" || host == "localhost" || host == "::1" {
			portStr := u.Port()
			if portStr == "" {
				return true
			}
			port, err := strconv.Atoi(portStr)
			return err == nil && port > 0 && port <= 65535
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
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET required"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "usbmode-mirror-helper"})
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET required"})
		return
	}
	writeJSON(w, http.StatusOK, s.mgr.Status())
}

func (s *Server) handleStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var cfg StartConfig
	if r.ContentLength != 0 {
		if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil && err != io.EOF {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	st, err := s.mgr.Start(ctx, cfg)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	s.mgr.Stop()
	writeJSON(w, http.StatusOK, s.mgr.Status())
}

func (s *Server) handleTicket(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to mint ticket"})
		return
	}
	ticket := hex.EncodeToString(raw[:])
	now := time.Now()

	s.ticketMu.Lock()
	for k, v := range s.tickets {
		if now.After(v.expiresAt) {
			delete(s.tickets, k)
		}
	}
	if len(s.tickets) > 64 {
		s.tickets = make(map[string]wsTicket)
	}
	s.tickets[ticket] = wsTicket{expiresAt: now.Add(ticketTTL)}
	s.ticketMu.Unlock()

	writeJSON(w, http.StatusOK, map[string]string{"ticket": ticket})
}

func (s *Server) consumeTicket(ticket string) bool {
	if s.authToken == "" {
		return true
	}
	ticket = strings.TrimSpace(ticket)
	if ticket == "" {
		return false
	}
	now := time.Now()
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	t, ok := s.tickets[ticket]
	if !ok {
		return false
	}
	delete(s.tickets, ticket)
	return now.Before(t.expiresAt)
}

func (s *Server) handleScreenshot(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
	}
	if r.ContentLength != 0 {
		_ = json.NewDecoder(r.Body).Decode(&req)
	}
	pngBytes, err := s.mgr.CaptureScreenshot(r.Context(), req.Serial)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "image/png")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(pngBytes)
}

func (s *Server) handleRecordingStart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Path string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	st, err := s.mgr.StartRecording(req.Path)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": st})
}

func (s *Server) handleRecordingStop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	st, result, err := s.mgr.StopRecording()
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "status": st, "result": result})
}

func (s *Server) handleScan(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
		Path   string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.mgr.ScanMediaFile(r.Context(), req.Serial, req.Path); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDisplayPower(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		On bool `json:"on"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.mgr.SendControl(mirrorproto.EncodeSetDisplayPower(req.On)); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "on": req.On})
}

func (s *Server) handleOpenURL(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial string `json:"serial"`
		URL    string `json:"url"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.mgr.OpenURL(r.Context(), req.Serial, req.URL); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleKeyboardMode(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial  string `json:"serial"`
		ShowIME bool   `json:"show_ime"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.mgr.SetSoftwareKeyboardMode(r.Context(), req.Serial, req.ShowIME); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "show_ime": req.ShowIME})
}

func (s *Server) handleReverse(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"ports": s.mgr.ListReversePorts()})
	case http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
		var req struct {
			Serial string `json:"serial"`
			Port   int    `json:"port"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		rp, err := s.mgr.AddReversePort(r.Context(), req.Serial, req.Port)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"port": rp, "ports": s.mgr.ListReversePorts()})
	case http.MethodDelete:
		portStr := strings.TrimSpace(r.URL.Query().Get("port"))
		serial := strings.TrimSpace(r.URL.Query().Get("serial"))
		port, err := strconv.Atoi(portStr)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "valid port query param required"})
			return
		}
		if err := s.mgr.RemoveReversePort(r.Context(), serial, port); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ports": s.mgr.ListReversePorts()})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET, POST, or DELETE required"})
	}
}

func (s *Server) handleShutdown(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	if s.onShutdown != nil {
		go func() {
			time.Sleep(100 * time.Millisecond)
			s.onShutdown()
		}()
	}
}

func (s *Server) handleApps(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET required"})
		return
	}
	apps, err := s.mgr.ListApps(r.Context(), r.URL.Query().Get("serial"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"apps": apps})
}

func (s *Server) handleLaunchApp(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "POST required"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	var req struct {
		Serial  string `json:"serial"`
		Package string `json:"package"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
		return
	}
	if err := s.mgr.LaunchApp(r.Context(), req.Serial, req.Package); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleCameras(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET required"})
		return
	}
	cams, err := s.mgr.ListCameras(r.Context(), r.URL.Query().Get("serial"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"cameras": cams})
}

type wsControlRequest struct {
	Type         string  `json:"type"`
	Action       byte    `json:"action"`
	X            int32   `json:"x"`
	Y            int32   `json:"y"`
	NX           float64 `json:"nx"`
	NY           float64 `json:"ny"`
	HasNorm      bool    `json:"has_norm"`
	ScreenWidth  uint16  `json:"screen_width"`
	ScreenHeight uint16  `json:"screen_height"`
	Pressure     float32 `json:"pressure"`
	HScroll      float32 `json:"hscroll"`
	VScroll      float32 `json:"vscroll"`
	Keycode      int32   `json:"keycode"`
	Repeat       int32   `json:"repeat"`
	MetaState    int32   `json:"meta_state"`
	Text         string  `json:"text"`
	Path         string  `json:"path"`
	On           bool    `json:"on"`
	PointerID    int64   `json:"pointer_id"`
	Sequence     uint64  `json:"sequence"`
	Paste        bool    `json:"paste"`
	CopyKey      byte    `json:"copy_key"`
	Package      string  `json:"package"`
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "GET required"})
		return
	}
	if !s.consumeTicket(r.URL.Query().Get("ticket")) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid or expired websocket ticket"})
		return
	}

	ws, err := UpgradeWebSocket(w, r)
	if err != nil {
		return
	}
	defer ws.Close()

	frameCh, audioCh, unsub := s.mgr.SubscribeFrames()
	defer unsub()

	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			op, payload, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if op != wsOpText {
				continue
			}
			var ctrl wsControlRequest
			if err := json.Unmarshal(payload, &ctrl); err != nil {
				continue
			}
			s.dispatchControl(ctrl)
		}
	}()

	for {
		select {
		case <-done:
			return
		case frame, ok := <-frameCh:
			if !ok {
				return
			}
			if err := ws.WriteBinary(frame); err != nil {
				return
			}
		case audio, ok := <-audioCh:
			if !ok {
				return
			}
			if err := ws.WriteBinary(audio); err != nil {
				return
			}
		}
	}
}

func (s *Server) resolveControlPoint(ctrl wsControlRequest) (int32, int32, uint16, uint16, bool) {
	vw, vh := s.mgr.VideoDimensions()
	if vw == 0 || vh == 0 {
		if ctrl.ScreenWidth == 0 || ctrl.ScreenHeight == 0 {
			return 0, 0, 0, 0, false
		}
		vw, vh = uint32(ctrl.ScreenWidth), uint32(ctrl.ScreenHeight)
	}
	w16, h16 := uint16(vw), uint16(vh)
	if ctrl.HasNorm {
		nx := ctrl.NX
		ny := ctrl.NY
		if nx < 0 {
			nx = 0
		} else if nx > 1 {
			nx = 1
		}
		if ny < 0 {
			ny = 0
		} else if ny > 1 {
			ny = 1
		}
		x := int32(nx * float64(vw-1))
		y := int32(ny * float64(vh-1))
		return x, y, w16, h16, true
	}
	return ctrl.X, ctrl.Y, w16, h16, true
}

func (s *Server) dispatchControl(ctrl wsControlRequest) {
	var msg []byte
	var err error
	switch ctrl.Type {
	case "touch":
		x, y, w16, h16, ok := s.resolveControlPoint(ctrl)
		if !ok {
			return
		}
		pressure := ctrl.Pressure
		if ctrl.Action != mirrorproto.ActionUp && pressure == 0 {
			pressure = 1.0
		}
		// Use PointerIDGenericFinger (-2) for primary pointers and unique negative IDs for
		// additional simultaneous fingers (multi-touch / pinch); buttons=0 injects real touchscreen events.
		pointerID := mirrorproto.PointerIDGenericFinger
		if ctrl.PointerID < -1 {
			pointerID = ctrl.PointerID
		}
		msg = mirrorproto.EncodeTouch(
			ctrl.Action,
			pointerID,
			x,
			y,
			w16,
			h16,
			pressure,
			0,
			0,
		)
	case "scroll":
		x, y, w16, h16, ok := s.resolveControlPoint(ctrl)
		if !ok {
			return
		}
		msg = mirrorproto.EncodeScroll(
			x,
			y,
			w16,
			h16,
			ctrl.HScroll,
			ctrl.VScroll,
			0,
		)
	case "key":
		msg = mirrorproto.EncodeKeycode(ctrl.Action, ctrl.Keycode, ctrl.Repeat, ctrl.MetaState)
	case "text":
		msg, err = mirrorproto.EncodeText(ctrl.Text)
	case "back":
		msg = mirrorproto.EncodeBackOrScreenOn(ctrl.Action)
	case "rotate":
		msg = mirrorproto.EncodeRotateDevice()
	case "display_power":
		msg = mirrorproto.EncodeSetDisplayPower(ctrl.On)
	case "scan_file":
		msg, err = mirrorproto.EncodeScanFile(ctrl.Path)
	case "clipboard_set":
		msg, err = mirrorproto.EncodeSetClipboard(ctrl.Sequence, ctrl.Text, ctrl.Paste)
	case "clipboard_get":
		msg = mirrorproto.EncodeGetClipboard(ctrl.CopyKey)
	case "start_app":
		msg, err = mirrorproto.EncodeStartApp(ctrl.Package)
	case "camera_torch":
		msg = mirrorproto.EncodeCameraSetTorch(ctrl.On)
	case "camera_zoom_in":
		msg = mirrorproto.EncodeCameraZoomIn()
	case "camera_zoom_out":
		msg = mirrorproto.EncodeCameraZoomOut()
	default:
		return
	}
	if err == nil && len(msg) > 0 {
		if sendErr := s.mgr.SendControl(msg); sendErr != nil {
			log.Printf("[mirror] SendControl(%s) error: %v", ctrl.Type, sendErr)
		}
	}
}

func (s *Server) Handler() http.Handler {
	return s.httpServer.Handler
}

var _ = fmt.Sprintf
