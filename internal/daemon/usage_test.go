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

func TestUsageStoreRefusesSymlinkDirAndFile(t *testing.T) {
	base := t.TempDir()
	victimDir := filepath.Join(base, "victim-dir")
	if err := os.MkdirAll(victimDir, 0o700); err != nil {
		t.Fatalf("mkdir victim: %v", err)
	}
	linkDir := filepath.Join(base, "link-dir")
	if err := os.Symlink(victimDir, linkDir); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	// 1. Symlinked parent directory must not be written through.
	store := NewUsageStore(filepath.Join(linkDir, "usage.json"))
	t0 := time.UnixMilli(1_700_000_000_000)
	store.StartSession("SER1", "Phone", "tun", t0)
	store.FinishSession(100, 200, t0.Add(5*time.Second))
	if _, err := os.Stat(filepath.Join(victimDir, "usage.json")); !os.IsNotExist(err) {
		t.Fatalf("expected saveLocked to refuse symlinked directory, but file exists in victim dir")
	}

	// 2. Symlinked usage.json must neither be read nor overwritten.
	realDir := filepath.Join(base, "real-dir")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatalf("mkdir real: %v", err)
	}
	victimFile := filepath.Join(base, "victim.json")
	const sentinel = `{"version":1,"sessions":[{"id":"s1","device_serial":"X","device_model":"Y","mode":"tun","started_at":1,"ended_at":2,"duration_sec":1,"rx_bytes":99,"tx_bytes":88}]}`
	if err := os.WriteFile(victimFile, []byte(sentinel), 0o600); err != nil {
		t.Fatalf("write victim: %v", err)
	}
	linkFile := filepath.Join(realDir, "usage.json")
	if err := os.Symlink(victimFile, linkFile); err != nil {
		t.Fatalf("symlink file: %v", err)
	}

	store2 := NewUsageStore(linkFile)
	if snap := store2.Snapshot(); len(snap.Sessions) != 0 {
		t.Fatalf("expected load() to refuse symlinked usage.json, got %d sessions", len(snap.Sessions))
	}
	store2.StartSession("SER2", "Phone", "tun", t0)
	store2.FinishSession(500, 600, t0.Add(10*time.Second))

	gotVictim, err := os.ReadFile(victimFile)
	if err != nil {
		t.Fatalf("read victim: %v", err)
	}
	if string(gotVictim) != sentinel {
		t.Fatalf("victim file was modified through symlink")
	}
	fi, err := os.Lstat(linkFile)
	if err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("expected symlink to remain untouched, got err=%v mode=%v", err, fi.Mode())
	}
}

func TestUsageStoreBacksUpCorruptJSON(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "usage.json")
	if err := os.WriteFile(path, []byte("{corrupt-json"), 0o600); err != nil {
		t.Fatalf("write corrupt: %v", err)
	}
	store := NewUsageStore(path)
	if snap := store.Snapshot(); len(snap.Sessions) != 0 {
		t.Fatalf("expected empty snapshot on corrupt ledger, got %d", len(snap.Sessions))
	}
	matches, err := filepath.Glob(path + ".corrupt-*")
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected 1 corrupt backup file, got matches=%v err=%v", matches, err)
	}
}
