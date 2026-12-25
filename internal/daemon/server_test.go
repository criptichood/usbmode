package daemon

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDaemonOriginSecurityAndEndpoints(t *testing.T) {
	svc := NewService("")
	defer svc.Close()

	srv := NewServer("127.0.0.1:0", svc, nil)
	handler := srv.httpServer.Handler

	t.Run("Rejects foreign Origin", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/status", nil)
		req.Header.Set("Origin", "https://evil.example.com")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for foreign origin, got %d", rec.Code)
		}
	})

	t.Run("Allows Tauri Origin and returns health + status + logs", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/health", nil)
		req.Header.Set("Origin", "tauri://localhost")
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

		req2 := httptest.NewRequest(http.MethodGet, "/api/status", nil)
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

		// Verify settings update endpoint toggles auto_reconnect cleanly
		req3 := httptest.NewRequest(http.MethodPost, "/api/settings", bytes.NewBufferString(`{"auto_reconnect":false}`))
		rec3 := httptest.NewRecorder()
		handler.ServeHTTP(rec3, req3)
		if rec3.Code != http.StatusOK {
			t.Fatalf("expected 200 for settings, got %d", rec3.Code)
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
