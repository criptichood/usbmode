package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/criptichood/usbmode/internal/tunnel"
)

const testAuthToken = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func TestDaemonOriginSecurityAndEndpoints(t *testing.T) {
	svc := NewService("", nil)
	defer svc.Close()

	srv := NewServer("127.0.0.1:0", svc, testAuthToken, nil)
	handler := srv.httpServer.Handler

	t.Run("Rejects foreign and prefix-spoofed Origins (SEC-02)", func(t *testing.T) {
		badOrigins := []string{
			"https://evil.example.com",
			"https://tauri.localhost.attacker.example",
			"http://tauri.localhost.attacker.example",
			"http://localhost.attacker.example",
			"http://127.0.0.1.attacker.example",
			"tauri://localhost:1234",
			"http://user@localhost:1420",
			"javascript://localhost",
		}
		for _, origin := range badOrigins {
			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47192/api/status", nil)
			req.Header.Set("Origin", origin)
			req.Header.Set("Authorization", "Bearer "+testAuthToken)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("expected 403 for origin %q, got %d", origin, rec.Code)
			}
		}
	})

	t.Run("Rejects DNS rebinding Host header (SEC-02)", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://evil.rebind.example:47192/api/status", nil)
		req.Header.Set("Authorization", "Bearer "+testAuthToken)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for rebind Host, got %d", rec.Code)
		}
	})

	t.Run("Rejects missing or invalid Bearer token (SEC-01)", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47192/api/status", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 without token, got %d", rec.Code)
		}

		req2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47192/api/status", nil)
		req2.Header.Set("Authorization", "Bearer wrong-token")
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 with wrong token, got %d", rec2.Code)
		}
	})

	t.Run("Rejects non-JSON Content-Type on JSON POST routes (SEC-02)", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47192/api/settings", bytes.NewBufferString(`{"auto_reconnect":false}`))
		req.Header.Set("Authorization", "Bearer "+testAuthToken)
		req.Header.Set("Content-Type", "text/plain")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415 for text/plain POST, got %d", rec.Code)
		}
	})

	t.Run("Allows authenticated Tauri Origin and returns health + status + settings", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47192/api/health", nil)
		req.Header.Set("Origin", "tauri://localhost")
		req.Header.Set("Authorization", "Bearer "+testAuthToken)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d", rec.Code)
		}

		var health map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if health["ok"] != true {
			t.Fatalf("expected ok=true, got %v", health)
		}

		req2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:47192/api/status", nil)
		req2.Header.Set("Authorization", "Bearer "+testAuthToken)
		rec2 := httptest.NewRecorder()
		handler.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusOK {
			t.Fatalf("expected 200 for status, got %d", rec2.Code)
		}

		var status StatusSnapshot
		if err := json.Unmarshal(rec2.Body.Bytes(), &status); err != nil {
			t.Fatalf("decode status: %v", err)
		}
		if status.State != StateDisconnected {
			t.Fatalf("expected disconnected state, got %q", status.State)
		}
		if status.History == nil || status.Devices == nil {
			t.Fatalf("expected non-nil empty JSON arrays for history/devices, got history=%v devices=%v", status.History, status.Devices)
		}

		req3 := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:47192/api/settings", bytes.NewBufferString(`{"auto_reconnect":false}`))
		req3.Header.Set("Authorization", "Bearer "+testAuthToken)
		req3.Header.Set("Content-Type", "application/json")
		rec3 := httptest.NewRecorder()
		handler.ServeHTTP(rec3, req3)
		if rec3.Code != http.StatusOK {
			t.Fatalf("expected 200 for settings, got %d (%s)", rec3.Code, rec3.Body.String())
		}
		var updated StatusSnapshot
		if err := json.Unmarshal(rec3.Body.Bytes(), &updated); err != nil {
			t.Fatalf("decode settings response: %v", err)
		}
		if updated.AutoReconnect {
			t.Fatalf("expected auto_reconnect=false after update")
		}
	})
}

func TestValidateConnectRequest(t *testing.T) {
	valid := []ConnectRequest{
		{Mode: tunnel.ModeProxy, ListenAddr: "127.0.0.1:1080"},
		{Mode: tunnel.ModeTUN, ListenAddr: "[::1]:1080", MTU: 1500, TUNName: "usbmode0"},
		{},
	}
	for _, req := range valid {
		if err := ValidateConnectRequest(req); err != nil {
			t.Fatalf("expected valid ConnectRequest %+v, got error: %v", req, err)
		}
	}

	invalid := []ConnectRequest{
		{ListenAddr: "0.0.0.0:1080"},
		{ListenAddr: "[::]:1080"},
		{ListenAddr: "192.168.1.50:1080"},
		{ListenAddr: "127.0.0.1:99999"},
		{Mode: "arbitrary"},
		{MTU: 100},
		{MTU: 99999},
		{TUNName: "tun0; rm -rf /"},
	}
	for _, req := range invalid {
		if err := ValidateConnectRequest(req); err == nil {
			t.Fatalf("expected error for invalid ConnectRequest %+v", req)
		}
	}
}

func TestConcurrentServiceCloseDoesNotPanic(t *testing.T) {
	svc := NewService("", nil)
	done := make(chan struct{}, 4)
	for i := 0; i < 4; i++ {
		go func() {
			svc.Close()
			done <- struct{}{}
		}()
	}
	for i := 0; i < 4; i++ {
		<-done
	}
}
