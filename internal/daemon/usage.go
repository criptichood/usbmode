package daemon

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// UsageSession is a single tunnel connection recorded for data-usage history.
// RxBytes is download (phone -> host) and TxBytes is upload (host -> phone),
// matching the live speed cards in the UI.
type UsageSession struct {
	ID           string `json:"id"`
	DeviceSerial string `json:"device_serial,omitempty"`
	DeviceModel  string `json:"device_model,omitempty"`
	Mode         string `json:"mode"`
	StartedAt    int64  `json:"started_at"` // Unix milliseconds
	EndedAt      int64  `json:"ended_at"`   // Unix milliseconds (live value while active)
	DurationSec  int64  `json:"duration_sec"`
	RxBytes      uint64 `json:"rx_bytes"`
	TxBytes      uint64 `json:"tx_bytes"`
	Active       bool   `json:"active,omitempty"`
}

// UsageData is the persisted usage ledger format.
type UsageData struct {
	Version  int            `json:"version"`
	Sessions []UsageSession `json:"sessions"`
	Active   *UsageSession  `json:"active,omitempty"`
}

// UsageSnapshot is the API response returned by /api/usage.
type UsageSnapshot struct {
	Sessions []UsageSession `json:"sessions"`
	Active   *UsageSession  `json:"active,omitempty"`
	TotalRx  uint64         `json:"total_rx_bytes"`
	TotalTx  uint64         `json:"total_tx_bytes"`
}

// UsageStore persists data-usage sessions to a JSON file. All methods are safe
// for concurrent use and nil-safe so the service can run without a store.
type UsageStore struct {
	path string

	mu   sync.Mutex
	data UsageData
}

// DefaultUsagePath resolves a per-user usage ledger path even when running under
// sudo by preferring the invoking SUDO_USER's home directory.
func DefaultUsagePath() string {
	home := os.Getenv("HOME")
	if sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER")); sudoUser != "" && sudoUser != "root" {
		if u, err := user.Lookup(sudoUser); err == nil && u.HomeDir != "" {
			home = u.HomeDir
		}
	}
	if home == "" {
		if h, err := os.UserHomeDir(); err == nil {
			home = h
		}
	}
	if home == "" {
		return ""
	}
	switch runtime.GOOS {
	case "windows":
		return filepath.Join(home, "AppData", "Roaming", "usbmode", "usage.json")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "usbmode", "usage.json")
	default:
		return filepath.Join(home, ".config", "usbmode", "usage.json")
	}
}

// NewUsageStore loads the usage ledger from path (or starts empty on first run).
func NewUsageStore(path string) *UsageStore {
	s := &UsageStore{
		path: path,
		data: UsageData{Version: 1, Sessions: []UsageSession{}},
	}
	s.load()
	return s
}

func (s *UsageStore) load() {
	if s == nil || s.path == "" {
		return
	}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	var parsed UsageData
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return
	}
	if parsed.Version <= 0 {
		parsed.Version = 1
	}
	if parsed.Sessions == nil {
		parsed.Sessions = []UsageSession{}
	}
	// A previous daemon may have been hard-killed mid-session. Salvage the last
	// checkpoint as a completed session instead of losing it.
	if parsed.Active != nil {
		crashed := *parsed.Active
		crashed.Active = false
		if crashed.EndedAt <= crashed.StartedAt {
			crashed.EndedAt = crashed.StartedAt + crashed.DurationSec*1000
		}
		if crashed.DurationSec <= 0 && crashed.EndedAt > crashed.StartedAt {
			crashed.DurationSec = (crashed.EndedAt - crashed.StartedAt) / 1000
		}
		if crashed.RxBytes > 0 || crashed.TxBytes > 0 || crashed.DurationSec > 0 {
			parsed.Sessions = append(parsed.Sessions, crashed)
		}
		parsed.Active = nil
	}
	s.data = parsed
}

func newUsageSessionID(started time.Time) string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("usage_%d", started.UnixMilli())
	}
	return fmt.Sprintf("usage_%d_%s", started.UnixMilli(), hex.EncodeToString(b[:]))
}

// StartSession opens a new active usage session. Replaces any stale active session.
func (s *UsageStore) StartSession(serial, model, mode string, startedAt time.Time) {
	if s == nil {
		return
	}
	if strings.TrimSpace(model) == "" {
		model = serial
	}
	sess := UsageSession{
		ID:           newUsageSessionID(startedAt),
		DeviceSerial: serial,
		DeviceModel:  model,
		Mode:         mode,
		StartedAt:    startedAt.UnixMilli(),
		EndedAt:      startedAt.UnixMilli(),
		Active:       true,
	}
	s.mu.Lock()
	s.data.Active = &sess
	s.saveLocked()
	s.mu.Unlock()
}

// UpdateActive updates live byte counters and duration for the active session in memory.
func (s *UsageStore) UpdateActive(rx, tx uint64, now time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.data.Active == nil {
		return
	}
	s.data.Active.RxBytes = rx
	s.data.Active.TxBytes = tx
	s.data.Active.EndedAt = now.UnixMilli()
	if d := now.UnixMilli() - s.data.Active.StartedAt; d > 0 {
		s.data.Active.DurationSec = d / 1000
	}
}

// FinishSession closes the active session with final counters and persists it.
func (s *UsageStore) FinishSession(rx, tx uint64, now time.Time) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	active := s.data.Active
	if active == nil {
		return
	}
	active.RxBytes = rx
	active.TxBytes = tx
	active.EndedAt = now.UnixMilli()
	if d := active.EndedAt - active.StartedAt; d > 0 {
		active.DurationSec = d / 1000
	}
	active.Active = false
	if active.RxBytes > 0 || active.TxBytes > 0 || active.DurationSec > 0 {
		s.data.Sessions = append(s.data.Sessions, *active)
	}
	s.data.Active = nil
	s.saveLocked()
}

// Flush writes the active session checkpoint to disk.
func (s *UsageStore) Flush() {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.saveLocked()
	s.mu.Unlock()
}

// Snapshot returns a copy of completed sessions plus the live active session and totals.
func (s *UsageStore) Snapshot() UsageSnapshot {
	if s == nil {
		return UsageSnapshot{Sessions: []UsageSession{}}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := UsageSnapshot{
		Sessions: make([]UsageSession, len(s.data.Sessions)),
	}
	copy(out.Sessions, s.data.Sessions)
	for _, sess := range out.Sessions {
		out.TotalRx += sess.RxBytes
		out.TotalTx += sess.TxBytes
	}
	if s.data.Active != nil {
		active := *s.data.Active
		out.Active = &active
		out.TotalRx += active.RxBytes
		out.TotalTx += active.TxBytes
	}
	return out
}

func (s *UsageStore) saveLocked() {
	if s.path == "" {
		return
	}
	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return
	}
	chownToInvokingUser(dir)

	payload, err := json.MarshalIndent(s.data, "", "  ")
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, ".usage-*.tmp")
	if err != nil {
		return
	}
	tmpName := tmp.Name()
	fail := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(payload); err != nil {
		fail()
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	_ = os.Chmod(tmpName, 0o600)
	// When the daemon runs elevated, hand the ledger to the real user so the
	// unprivileged daemon can read and update it during normal runs.
	chownToInvokingUser(tmpName)
	if err := os.Rename(tmpName, s.path); err != nil {
		_ = os.Remove(tmpName)
		return
	}
	_ = os.Chmod(s.path, 0o600)
	chownToInvokingUser(s.path)
}

// chownToInvokingUser best-effort chowns path to SUDO_USER when running as root.
func chownToInvokingUser(path string) {
	if os.Geteuid() != 0 {
		return
	}
	sudoUser := strings.TrimSpace(os.Getenv("SUDO_USER"))
	if sudoUser == "" || sudoUser == "root" {
		return
	}
	u, err := user.Lookup(sudoUser)
	if err != nil || u == nil {
		return
	}
	uid, err1 := strconv.Atoi(u.Uid)
	gid, err2 := strconv.Atoi(u.Gid)
	if err1 != nil || err2 != nil {
		return
	}
	_ = os.Chown(path, uid, gid)
}
