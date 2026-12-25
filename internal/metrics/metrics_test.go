package metrics

import (
	"testing"
	"time"
)

func TestTrackerCountsAndRates(t *testing.T) {
	tr := NewTracker()
	tr.StreamOpened()
	tr.StreamOpened()
	tr.StreamClosed()

	tr.AddRx(2048)
	tr.AddTx(1024)
	time.Sleep(15 * time.Millisecond)

	snap := tr.Sample()
	if snap.BytesRxTotal != 2048 {
		t.Fatalf("expected rx 2048, got %d", snap.BytesRxTotal)
	}
	if snap.BytesTxTotal != 1024 {
		t.Fatalf("expected tx 1024, got %d", snap.BytesTxTotal)
	}
	if snap.ActiveStreams != 1 || snap.TotalStreams != 2 {
		t.Fatalf("unexpected stream counts: active=%d total=%d", snap.ActiveStreams, snap.TotalStreams)
	}
	if snap.RxBytesPerSec <= 0 || snap.TxBytesPerSec <= 0 {
		t.Fatalf("expected positive rates, got rx=%f tx=%f", snap.RxBytesPerSec, snap.TxBytesPerSec)
	}
}

func TestFormatHelpers(t *testing.T) {
	if got := FormatBytes(512); got != "512 B" {
		t.Fatalf("FormatBytes(512) = %q", got)
	}
	if got := FormatBytes(1024 * 1024); got != "1.00 MiB" {
		t.Fatalf("FormatBytes(1MiB) = %q", got)
	}
	if got := FormatRate(2048); got != "2.0 KB/s" {
		t.Fatalf("FormatRate(2048) = %q", got)
	}
}
