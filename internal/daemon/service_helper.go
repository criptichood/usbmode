package daemon

import (
	"context"
	"fmt"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
)

// refreshHelperReady probes the privileged TUN helper health and returns true when it changed.
func (s *Service) refreshHelperReady() bool {
	if s.tunHelper == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(s.baseCtx, 900*time.Millisecond)
	defer cancel()
	old := s.elevatedFlag.Swap(s.tunHelper.Health(ctx) == nil)
	return old != s.elevatedFlag.Load()
}

func (s *Service) clearHelperLocked() {
	s.helperDevice = adb.Device{}
	s.helperTunIface = ""
	s.helperListen = ""
	s.helperMetrics = metrics.Snapshot{}
}

func (s *Service) appendHistoryLocked(snap metrics.Snapshot) {
	pt := SpeedPoint{
		Timestamp:     snap.Timestamp.UnixMilli(),
		RxBytesPerSec: snap.RxBytesPerSec,
		TxBytesPerSec: snap.TxBytesPerSec,
		ActiveStreams: snap.ActiveStreams,
	}
	if len(s.history) >= maxHistoryPts {
		copy(s.history, s.history[1:])
		s.history[len(s.history)-1] = pt
	} else {
		s.history = append(s.history, pt)
	}
}

// handleHelperClosed converts an unexpected helper tunnel stop into the same disconnected
// state/usage/log handling used by the local engine watcher.
func (s *Service) handleHelperClosed(reason, code string, helperAlive bool) {
	s.mu.Lock()
	if !s.helperConnected || s.state != StateConnected {
		s.mu.Unlock()
		return
	}
	endSnap := s.helperMetrics
	s.helperConnected = false
	s.clearHelperLocked()
	s.state = StateDisconnected
	s.connectedAt = time.Time{}
	s.lastError = reason
	s.lastErrorCode = code
	auto := s.autoReconnect
	if helperAlive && auto {
		s.wantReconnect = true
	}
	s.mu.Unlock()
	if !helperAlive {
		s.elevatedFlag.Store(false)
	}
	s.usage.FinishSession(endSnap.BytesRxTotal, endSnap.BytesTxTotal, time.Now())
	if auto && helperAlive {
		s.addLog("warn", "Tunnel closed unexpectedly — waiting for USB device to reconnect automatically")
	} else {
		s.addLog("warn", fmt.Sprintf("Tunnel closed unexpectedly: %s", reason))
	}
	s.broadcast()
	s.refreshDevices(true)
}
