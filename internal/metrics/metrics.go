package metrics

import (
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// Snapshot represents a point-in-time view of tunnel throughput and totals.
type Snapshot struct {
	BytesRxTotal  uint64    `json:"bytes_rx_total"`
	BytesTxTotal  uint64    `json:"bytes_tx_total"`
	RxBytesPerSec float64   `json:"rx_bytes_per_sec"`
	TxBytesPerSec float64   `json:"tx_bytes_per_sec"`
	ActiveStreams int64     `json:"active_streams"`
	TotalStreams  uint64    `json:"total_streams"`
	Timestamp     time.Time `json:"timestamp"`
}

// Tracker tracks real-time upload/download throughput and stream counts thread-safely.
type Tracker struct {
	rxTotal       atomic.Uint64
	txTotal       atomic.Uint64
	activeStreams atomic.Int64
	totalStreams  atomic.Uint64

	mu       sync.Mutex
	lastRx   uint64
	lastTx   uint64
	lastTime time.Time
}

// NewTracker creates a new metrics tracker initialized at the current timestamp.
func NewTracker() *Tracker {
	return &Tracker{
		lastTime: time.Now(),
	}
}

func (t *Tracker) AddRx(n uint64) { t.rxTotal.Add(n) }
func (t *Tracker) AddTx(n uint64) { t.txTotal.Add(n) }

func (t *Tracker) StreamOpened() {
	t.activeStreams.Add(1)
	t.totalStreams.Add(1)
}

func (t *Tracker) StreamClosed() {
	t.activeStreams.Add(-1)
}

// Sample computes instantaneous Rx/Tx rates since the previous Sample call.
func (t *Tracker) Sample() Snapshot {
	t.mu.Lock()
	now := time.Now()
	rx := t.rxTotal.Load()
	tx := t.txTotal.Load()

	dt := now.Sub(t.lastTime).Seconds()
	var rxRate, txRate float64
	if dt > 0 {
		if rx >= t.lastRx {
			rxRate = float64(rx-t.lastRx) / dt
		}
		if tx >= t.lastTx {
			txRate = float64(tx-t.lastTx) / dt
		}
	}
	t.lastRx = rx
	t.lastTx = tx
	t.lastTime = now
	t.mu.Unlock()

	return Snapshot{
		BytesRxTotal:  rx,
		BytesTxTotal:  tx,
		RxBytesPerSec: rxRate,
		TxBytesPerSec: txRate,
		ActiveStreams: t.activeStreams.Load(),
		TotalStreams:  t.totalStreams.Load(),
		Timestamp:     now,
	}
}

// FormatBytes formats a byte count into human-readable units.
func FormatBytes(b uint64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := uint64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.2f %ciB", float64(b)/float64(div), "KMGTPE"[exp])
}

// FormatRate formats bytes/sec into a clean speed string.
func FormatRate(bps float64) string {
	if bps < 1024 {
		return fmt.Sprintf("%.0f B/s", bps)
	}
	if bps < 1024*1024 {
		return fmt.Sprintf("%.1f KB/s", bps/1024)
	}
	return fmt.Sprintf("%.2f MB/s", bps/(1024*1024))
}
