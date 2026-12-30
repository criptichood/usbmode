package mirror

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/criptichood/usbmode/internal/mirrorproto"
)

func TestMirrorServerAuthAndSingleUseTicket(t *testing.T) {
	const tok = "0123456789abcdef0123456789abcdef"
	srv := NewServer("127.0.0.1:0", &Manager{subscribers: make(map[*subscriber]struct{})}, tok, nil)

	// 1. Unauthenticated health check fails with 401.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47193/api/mirror/health", nil)
	req.Host = "127.0.0.1:47193"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth status = %d, want 401", rec.Code)
	}

	// 2. Spoofed Origin is rejected with 403.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47193/api/mirror/health", nil)
	req.Host = "127.0.0.1:47193"
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Origin", "https://tauri.localhost.attacker.example")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("spoofed origin status = %d, want 403", rec.Code)
	}

	// 3. Authenticated ticket mint succeeds, and ticket is single-use.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47193/api/mirror/ticket", nil)
	req.Host = "127.0.0.1:47193"
	req.Header.Set("Authorization", "Bearer "+tok)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("ticket status = %d, want 200", rec.Code)
	}
	var resp struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || len(resp.Ticket) != 64 {
		t.Fatalf("unexpected ticket response: %s", rec.Body.String())
	}
	if !srv.consumeTicket(resp.Ticket) {
		t.Fatalf("first consumeTicket should succeed")
	}
	if srv.consumeTicket(resp.Ticket) {
		t.Fatalf("second consumeTicket must fail (single-use)")
	}

	// 4. CORS preflight must allow X-USBMode-Client header used by the Tauri WebView.
	req = httptest.NewRequest(http.MethodOptions, "http://127.0.0.1:47193/api/mirror/start", nil)
	req.Host = "127.0.0.1:47193"
	req.Header.Set("Origin", "tauri://localhost")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want 204", rec.Code)
	}
	allowHdrs := rec.Header().Get("Access-Control-Allow-Headers")
	if allowHdrs != "Authorization, Content-Type, X-USBMode-Client" {
		t.Fatalf("Access-Control-Allow-Headers = %q, want X-USBMode-Client included", allowHdrs)
	}
}

func TestRFC6455AcceptVector(t *testing.T) {
	// RFC 6455 Section 1.3 canonical test vector:
	// Sec-WebSocket-Key "dGhlIHNhbXBsZSBub25jZQ==" -> "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	got := computeWSAccept("dGhlIHNhbXBsZSBub25jZQ==")
	const want = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
	if got != want {
		t.Fatalf("computeWSAccept = %q, want %q", got, want)
	}
}

func TestValidateOpenURL(t *testing.T) {
	valid := []string{
		"http://127.0.0.1:3000",
		"https://staging.example.com/login?next=/home",
	}
	for _, u := range valid {
		if _, err := ValidateOpenURL(u); err != nil {
			t.Fatalf("expected valid URL %q, got err=%v", u, err)
		}
	}
	invalid := []string{
		"",
		"file:///etc/passwd",
		"intent://scan/#Intent;end",
		"javascript:alert(1)",
		"http://127.0.0.1:3000;rm -rf /",
		"https://example.com/$(whoami)",
	}
	for _, u := range invalid {
		if _, err := ValidateOpenURL(u); err == nil {
			t.Fatalf("expected invalid URL %q to be rejected", u)
		}
	}
}

func writeMaskedClientTextFrame(w io.Writer, payload []byte) error {
	mask := [4]byte{0x12, 0x34, 0x56, 0x78}
	var hdr []byte
	hdr = append(hdr, 0x81) // FIN + text opcode
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, 0x80|byte(n))
	default:
		hdr = append(hdr, 0x80|126, byte(n>>8), byte(n))
	}
	hdr = append(hdr, mask[:]...)
	masked := make([]byte, n)
	for i := range payload {
		masked[i] = payload[i] ^ mask[i%4]
	}
	if _, err := w.Write(hdr); err != nil {
		return err
	}
	_, err := w.Write(masked)
	return err
}

func TestWSControlDispatchRoundtrip(t *testing.T) {
	const tok = "fedcba9876543210fedcba9876543210"
	ctrlClient, ctrlServer := net.Pipe()
	defer ctrlClient.Close()
	defer ctrlServer.Close()

	mgr := &Manager{
		subscribers: make(map[*subscriber]struct{}),
		session: &activeSession{
			controlConn: ctrlClient,
			width:       576,
			height:      1280,
		},
	}
	srv := NewServer("127.0.0.1:0", mgr, tok, nil)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Mint a single-use ticket.
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/mirror/ticket", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("ticket request failed: %v", err)
	}
	defer resp.Body.Close()
	var tk struct {
		Ticket string `json:"ticket"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tk); err != nil || tk.Ticket == "" {
		t.Fatalf("failed to decode ticket: %v", err)
	}

	// Open raw TCP WebSocket upgrade.
	addr := strings.TrimPrefix(ts.URL, "http://")
	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial ws failed: %v", err)
	}
	defer conn.Close()

	upgrade := "GET /ws/mirror?ticket=" + tk.Ticket + " HTTP/1.1\r\n" +
		"Host: " + addr + "\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
		"Sec-WebSocket-Version: 13\r\n\r\n"
	if _, err := conn.Write([]byte(upgrade)); err != nil {
		t.Fatalf("write upgrade: %v", err)
	}
	br := bufio.NewReader(conn)
	statusLine, err := br.ReadString('\n')
	if err != nil || !strings.Contains(statusLine, "101") {
		t.Fatalf("unexpected upgrade status: %q err=%v", statusLine, err)
	}
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatalf("read upgrade header: %v", err)
		}
		if line == "\r\n" {
			break
		}
	}

	// Send touch, scroll, key, back, rotate, display_power over WebSocket.
	frames := []string{
		`{"type":"touch","action":0,"has_norm":true,"nx":0.5,"ny":0.5,"pressure":1}`,
		`{"type":"scroll","has_norm":true,"nx":0.5,"ny":0.5,"hscroll":0,"vscroll":-2}`,
		`{"type":"key","action":0,"keycode":24,"repeat":0,"meta_state":0}`,
		`{"type":"back","action":0}`,
		`{"type":"rotate"}`,
		`{"type":"display_power","on":false}`,
	}
	go func() {
		for _, f := range frames {
			_ = writeMaskedClientTextFrame(conn, []byte(f))
		}
	}()

	_ = ctrlServer.SetReadDeadline(time.Now().Add(3 * time.Second))

	// 1. Touch (32 bytes)
	touchBuf := make([]byte, 32)
	if _, err := io.ReadFull(ctrlServer, touchBuf); err != nil {
		t.Fatalf("read touch: %v", err)
	}
	if touchBuf[0] != mirrorproto.TypeInjectTouchEvent || touchBuf[1] != 0 {
		t.Fatalf("unexpected touch header: %v", touchBuf[:2])
	}
	if gotW := binary.BigEndian.Uint16(touchBuf[18:20]); gotW != 576 {
		t.Fatalf("touch screenW = %d, want 576", gotW)
	}

	// 2. Scroll (21 bytes)
	scrollBuf := make([]byte, 21)
	if _, err := io.ReadFull(ctrlServer, scrollBuf); err != nil {
		t.Fatalf("read scroll: %v", err)
	}
	if scrollBuf[0] != mirrorproto.TypeInjectScrollEvent {
		t.Fatalf("unexpected scroll type: %d", scrollBuf[0])
	}

	// 3. Keycode (14 bytes)
	keyBuf := make([]byte, 14)
	if _, err := io.ReadFull(ctrlServer, keyBuf); err != nil {
		t.Fatalf("read key: %v", err)
	}
	if keyBuf[0] != mirrorproto.TypeInjectKeycode || binary.BigEndian.Uint32(keyBuf[2:6]) != 24 {
		t.Fatalf("unexpected key frame: %v", keyBuf)
	}

	// 4. Back (2 bytes)
	backBuf := make([]byte, 2)
	if _, err := io.ReadFull(ctrlServer, backBuf); err != nil {
		t.Fatalf("read back: %v", err)
	}
	if backBuf[0] != mirrorproto.TypeBackOrScreenOn {
		t.Fatalf("unexpected back frame: %v", backBuf)
	}

	// 5. Rotate (1 byte)
	rotBuf := make([]byte, 1)
	if _, err := io.ReadFull(ctrlServer, rotBuf); err != nil {
		t.Fatalf("read rotate: %v", err)
	}
	if rotBuf[0] != mirrorproto.TypeRotateDevice {
		t.Fatalf("unexpected rotate frame: %v", rotBuf)
	}

	// 6. Display power (2 bytes)
	dpBuf := make([]byte, 2)
	if _, err := io.ReadFull(ctrlServer, dpBuf); err != nil {
		t.Fatalf("read display_power: %v", err)
	}
	if dpBuf[0] != mirrorproto.TypeSetDisplayPower || dpBuf[1] != 0 {
		t.Fatalf("unexpected display_power frame: %v", dpBuf)
	}
}
