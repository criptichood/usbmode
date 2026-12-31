package tunhelper

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTunHelperAuthHostAndValidation(t *testing.T) {
	const tok = "0123456789abcdef0123456789abcdef"
	srv := NewServer("127.0.0.1:0", tok, "", nil)
	h := srv.httpServer.Handler

	// Missing auth -> 401.
	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47194/api/tun/health", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth health = %d, want 401", rec.Code)
	}

	// Browser Origin rejected even with token.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47194/api/tun/health", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Origin", "https://evil.example")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("origin health = %d, want 403", rec.Code)
	}

	// Non-loopback Host rejected.
	req = httptest.NewRequest(http.MethodGet, "http://evil.rebind:47194/api/tun/health", nil)
	req.Host = "evil.rebind:47194"
	req.Header.Set("Authorization", "Bearer "+tok)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bad host health = %d, want 403", rec.Code)
	}

	// Authenticated health + status.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47194/api/tun/health", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("auth health = %d, want 200", rec.Code)
	}
	var health map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil || health["service"] != "usbmode-tun-helper" {
		t.Fatalf("unexpected health: %s", rec.Body.String())
	}

	// Invalid start requests are rejected before touching tunnel/adb.
	for _, body := range []string{
		`{"listen_addr":"0.0.0.0:1080"}`,
		`{"tun_name":"tun0; rm -rf /"}`,
		`{"mtu":10}`,
	} {
		req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47194/api/tun/start", bytes.NewBufferString(body))
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("start %s = %d, want 400 (%s)", body, rec.Code, rec.Body.String())
		}
	}

	// Wrong content type rejected.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47194/api/tun/stop", bytes.NewBufferString(`{}`))
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Content-Type", "text/plain")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("text/plain stop = %d, want 415", rec.Code)
	}

	// Status when idle.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47194/api/tun/status", nil)
	req.Header.Set("Authorization", "Bearer "+tok)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	var st Status
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil || st.Running || st.State != "disconnected" {
		t.Fatalf("unexpected idle status: %+v err=%v", st, err)
	}
}
