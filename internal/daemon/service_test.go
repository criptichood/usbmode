package daemon

import (
	"testing"
	"time"
)

func TestReconnectBackoffCapsAtThirtySeconds(t *testing.T) {
	want := []time.Duration{
		3 * time.Second,
		6 * time.Second,
		12 * time.Second,
		24 * time.Second,
		30 * time.Second,
		30 * time.Second,
	}
	for i, w := range want {
		if got := reconnectBackoff(i + 1); got != w {
			t.Fatalf("reconnectBackoff(%d) = %v, want %v", i+1, got, w)
		}
	}
	if got := reconnectBackoff(0); got != 3*time.Second {
		t.Fatalf("reconnectBackoff(0) = %v, want 3s", got)
	}
}

func TestAddLogDeduplicatesConsecutiveEntries(t *testing.T) {
	svc := &Service{logs: make([]LogEntry, 0, maxLogEntries)}
	svc.addLog("warn", "same message")
	svc.addLog("warn", "same message")
	svc.addLog("error", "same message")
	svc.addLog("warn", "other message")
	svc.addLog("warn", "other message")

	if len(svc.logs) != 3 {
		t.Fatalf("expected 3 deduplicated log entries, got %d: %+v", len(svc.logs), svc.logs)
	}
}
