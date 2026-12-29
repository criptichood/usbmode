package daemon

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestUsageStorePersistsCompletedSession(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.json")
	store := NewUsageStore(path)
	t0 := time.UnixMilli(1_700_000_000_000)

	store.StartSession("SER123", "Pixel 8", "tun", t0)
	store.UpdateActive(4096, 2048, t0.Add(30*time.Second))
	store.Flush()
	store.FinishSession(8192, 4096, t0.Add(65*time.Second))

	snap := store.Snapshot()
	if snap.Active != nil {
		t.Fatalf("expected no active session after finish, got %+v", snap.Active)
	}
	if len(snap.Sessions) != 1 {
		t.Fatalf("expected 1 session, got %d", len(snap.Sessions))
	}
	got := snap.Sessions[0]
	if got.DeviceSerial != "SER123" || got.DeviceModel != "Pixel 8" || got.Mode != "tun" {
		t.Fatalf("unexpected session metadata: %+v", got)
	}
	if got.RxBytes != 8192 || got.TxBytes != 4096 || got.DurationSec != 65 {
		t.Fatalf("unexpected session counters: %+v", got)
	}
	if snap.TotalRx != 8192 || snap.TotalTx != 4096 {
		t.Fatalf("unexpected totals: rx=%d tx=%d", snap.TotalRx, snap.TotalTx)
	}

	reloaded := NewUsageStore(path)
	rs := reloaded.Snapshot()
	if len(rs.Sessions) != 1 || rs.Sessions[0].RxBytes != 8192 || rs.Active != nil {
		t.Fatalf("reloaded snapshot mismatch: %+v", rs)
	}
}

func TestUsageStoreSalvagesActiveSessionAfterCrash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.json")
	store := NewUsageStore(path)
	t0 := time.UnixMilli(1_700_000_000_000)

	store.StartSession("SER-A", "Pixel 8", "proxy", t0)
	store.UpdateActive(1234, 5678, t0.Add(20*time.Second))
	store.Flush()

	// Simulate a hard-killed daemon by loading the same file fresh while the
	// previously active session was only checkpointed.
	reloaded := NewUsageStore(path)
	snap := reloaded.Snapshot()
	if snap.Active != nil {
		t.Fatalf("expected stale active session to be promoted, still active=%+v", snap.Active)
	}
	if len(snap.Sessions) != 1 {
		t.Fatalf("expected 1 salvaged session, got %d", len(snap.Sessions))
	}
	if snap.Sessions[0].Active {
		t.Fatalf("salvaged session should not be marked active")
	}
	if snap.Sessions[0].RxBytes != 1234 || snap.Sessions[0].TxBytes != 5678 {
		t.Fatalf("salvaged bytes mismatch: %+v", snap.Sessions[0])
	}
	if snap.TotalRx != 1234 || snap.TotalTx != 5678 {
		t.Fatalf("totals should include salvaged session: %+v", snap)
	}
}

func TestUsageStoreDropsEmptySessionsAndHandlesNil(t *testing.T) {
	var nilStore *UsageStore
	nilStore.StartSession("x", "y", "tun", time.Now())
	nilStore.UpdateActive(1, 2, time.Now())
	nilStore.Flush()
	nilStore.FinishSession(1, 2, time.Now())
	if snap := nilStore.Snapshot(); len(snap.Sessions) != 0 || snap.Active != nil {
		t.Fatalf("nil store should return empty snapshot, got %+v", snap)
	}

	path := filepath.Join(t.TempDir(), "usage.json")
	store := NewUsageStore(path)
	t0 := time.UnixMilli(1_700_000_000_000)
	store.StartSession("SER", "Phone", "tun", t0)
	store.FinishSession(0, 0, t0)
	if snap := store.Snapshot(); len(snap.Sessions) != 0 {
		t.Fatalf("expected empty session to be dropped, got %+v", snap.Sessions)
	}
	if _, err := os.Stat(path); err != nil && !os.IsNotExist(err) {
		t.Fatalf("unexpected stat error: %v", err)
	}
}
