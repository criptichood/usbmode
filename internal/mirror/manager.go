package mirror

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/mirrorbin"
	"github.com/criptichood/usbmode/internal/mirrorproto"
)

// StartConfig controls how a scrcpy-server mirroring session is launched.
type StartConfig struct {
	Serial        string `json:"serial"`
	MaxSize       int    `json:"max_size"`
	MaxFPS        int    `json:"max_fps"`
	BitRate       int    `json:"bit_rate"`
	StayAwake     *bool  `json:"stay_awake"`
	ShowTouches   bool   `json:"show_touches"`
	Audio         *bool  `json:"audio,omitempty"`
	ClipboardSync *bool  `json:"clipboard_sync,omitempty"`
	// Camera mode (video_source=camera, Android 12+). Empty values mean screen mirroring.
	VideoSource     string `json:"video_source,omitempty"`
	CameraID        string `json:"camera_id,omitempty"`
	CameraFacing    string `json:"camera_facing,omitempty"`
	CameraSize      string `json:"camera_size,omitempty"`
	CameraFPS       int    `json:"camera_fps,omitempty"`
	CameraAR        string `json:"camera_ar,omitempty"`
	CameraHighSpeed bool   `json:"camera_high_speed,omitempty"`
	CameraTorch     bool   `json:"camera_torch,omitempty"`
}

// Status describes the current mirroring state exposed to the UI.
type Status struct {
	Running       bool             `json:"running"`
	Serial        string           `json:"serial,omitempty"`
	DeviceName    string           `json:"device_name,omitempty"`
	Width         uint32           `json:"width,omitempty"`
	Height        uint32           `json:"height,omitempty"`
	MaxSize       int              `json:"max_size,omitempty"`
	MaxFPS        int              `json:"max_fps,omitempty"`
	BitRate       int              `json:"bit_rate,omitempty"`
	StayAwake     bool             `json:"stay_awake"`
	ShowTouches   bool             `json:"show_touches"`
	Audio         bool             `json:"audio,omitempty"`
	ClipboardSync bool             `json:"clipboard_sync,omitempty"`
	VideoSource   string           `json:"video_source,omitempty"`
	CameraID      string           `json:"camera_id,omitempty"`
	CameraFacing  string           `json:"camera_facing,omitempty"`
	CameraSize    string           `json:"camera_size,omitempty"`
	CameraFPS     int              `json:"camera_fps,omitempty"`
	Recording     bool             `json:"recording,omitempty"`
	RecordingPath string           `json:"recording_path,omitempty"`
	RecordingAt   int64            `json:"recording_started_at,omitempty"`
	LastRecording *RecordingResult `json:"last_recording,omitempty"`
	Error         string           `json:"error,omitempty"`
	Warning       string           `json:"warning,omitempty"`
}

// AppInfo describes an installed launchable Android app for the quick launcher.
type AppInfo struct {
	Package string `json:"package"`
	Name    string `json:"name"`
	System  bool   `json:"system,omitempty"`
}

// CameraInfo describes an Android camera lens and its supported capture sizes.
type CameraInfo struct {
	ID      string   `json:"id"`
	Facing  string   `json:"facing"`
	Active  string   `json:"active,omitempty"`
	FPS     string   `json:"fps,omitempty"`
	ZoomMin float64  `json:"zoom_min,omitempty"`
	ZoomMax float64  `json:"zoom_max,omitempty"`
	Sizes   []string `json:"sizes,omitempty"`
}

// ReversePort describes an active `adb reverse tcp:<port> tcp:<port>` mapping.
type ReversePort struct {
	Serial string `json:"serial"`
	Port   int    `json:"port"`
}

type activeSession struct {
	seq           uint64
	serial        string
	deviceName    string
	maxSize       int
	maxFPS        int
	bitRate       int
	stayAwake     bool
	showTouches   bool
	audio         bool
	clipboardSync bool
	videoSource   string
	cameraID      string
	cameraFacing  string
	cameraSize    string
	cameraFPS     int
	localPort     int
	cmd           *exec.Cmd
	videoConn     net.Conn
	audioConn     net.Conn
	controlConn   net.Conn
	ctrlMu        sync.Mutex
	cancel        context.CancelFunc

	frameMu        sync.RWMutex
	width          uint32
	height         uint32
	lastSession    []byte
	lastConfig     []byte
	lastKey        []byte
	lastConfigData []byte
	lastKeyData    []byte
	lastKeyPTS     uint64
	lastKeyWall    time.Time

	recMu       sync.Mutex
	recorder    *mp4Recorder
	recordPath  string
	recordStart int64
	recordEnded bool
	recordLast  *RecordingResult
	recordErr   error
}

func (s *activeSession) close() {
	if s.cancel != nil {
		s.cancel()
	}
	if s.videoConn != nil {
		_ = s.videoConn.Close()
	}
	if s.audioConn != nil {
		_ = s.audioConn.Close()
	}
	if s.controlConn != nil {
		_ = s.controlConn.Close()
	}
	if s.cmd != nil && s.cmd.Process != nil {
		_ = s.cmd.Process.Kill()
	}
}

type subscriber struct {
	ch      chan []byte
	audioCh chan []byte
}

// Manager owns the unprivileged Android screen-mirroring session lifecycle.
type Manager struct {
	adbPath string

	mu            sync.Mutex
	seq           uint64
	session       *activeSession
	lastError     string
	lastWarn      string
	closed        bool
	lastRecording *RecordingResult

	subMu       sync.Mutex
	subscribers map[*subscriber]struct{}

	revMu        sync.Mutex
	reversePorts map[string]map[int]struct{}

	wg sync.WaitGroup
}

// NewManager creates a new screen-mirroring manager and cleans stale scrcpy ADB forwards.
func NewManager(adbPath string) *Manager {
	m := &Manager{
		adbPath:      adbPath,
		subscribers:  make(map[*subscriber]struct{}),
		reversePorts: make(map[string]map[int]struct{}),
	}
	if client, err := adb.NewClient(adbPath); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		if n := client.RemoveStaleForwardsWithPrefix(ctx, "localabstract:scrcpy_"); n > 0 {
			log.Printf("[mirror] cleaned up %d stale scrcpy ADB forward(s)", n)
		}
		cancel()
	}
	return m
}

// Status returns a snapshot of the current mirroring session.
func (m *Manager) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.session == nil {
		return Status{
			Running:       false,
			LastRecording: m.lastRecording,
			Error:         m.lastError,
			Warning:       m.lastWarn,
		}
	}
	s := m.session
	s.frameMu.RLock()
	w, h := s.width, s.height
	s.frameMu.RUnlock()
	s.recMu.Lock()
	rec := s.recorder
	recordPath := s.recordPath
	recordStart := s.recordStart
	s.recMu.Unlock()
	return Status{
		Running:       true,
		Serial:        s.serial,
		DeviceName:    s.deviceName,
		Width:         w,
		Height:        h,
		MaxSize:       s.maxSize,
		MaxFPS:        s.maxFPS,
		BitRate:       s.bitRate,
		StayAwake:     s.stayAwake,
		ShowTouches:   s.showTouches,
		Audio:         s.audio,
		ClipboardSync: s.clipboardSync,
		VideoSource:   s.videoSource,
		CameraID:      s.cameraID,
		CameraFacing:  s.cameraFacing,
		CameraSize:    s.cameraSize,
		CameraFPS:     s.cameraFPS,
		Recording:     rec != nil,
		RecordingPath: recordPath,
		RecordingAt:   recordStart,
		LastRecording: m.lastRecording,
		Error:         m.lastError,
		Warning:       m.lastWarn,
	}
}

func normalizeConfig(cfg StartConfig) (maxSize, maxFPS, bitRate int, stayAwake bool) {
	// Default max_size=0 streams the phone's full native resolution (e.g. 1080x2400).
	// 30fps + 16Mbps allocates far more bits per frame to small text than 60fps/12Mbps
	// (see docs/MIRROR_CLARITY_PLAN.md); clients can opt into the 60fps Motion preset.
	maxSize = cfg.MaxSize
	if maxSize < 0 {
		maxSize = 0
	} else if maxSize > 0 && maxSize < 320 {
		maxSize = 320
	} else if maxSize > 2560 {
		maxSize = 2560
	}
	maxFPS = cfg.MaxFPS
	if maxFPS == 0 {
		maxFPS = 30
	}
	if maxFPS < 15 {
		maxFPS = 15
	} else if maxFPS > 60 {
		maxFPS = 60
	}
	bitRate = cfg.BitRate
	if bitRate == 0 {
		bitRate = 16_000_000
	}
	if bitRate < 1_000_000 {
		bitRate = 1_000_000
	} else if bitRate > 24_000_000 {
		bitRate = 24_000_000
	}
	stayAwake = true
	if cfg.StayAwake != nil {
		stayAwake = *cfg.StayAwake
	}
	return maxSize, maxFPS, bitRate, stayAwake
}

func randomSCID() (string, error) {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	// Clear bit 31 so scid is always a positive signed 32-bit int in Java.
	val := binary.BigEndian.Uint32(b[:]) & 0x7FFFFFFF
	if val == 0 {
		val = 1
	}
	return fmt.Sprintf("%08x", val), nil
}

// Start launches scrcpy-server-v5.2 on the target Android device and begins streaming H.264 video.
func (m *Manager) Start(ctx context.Context, cfg StartConfig) (Status, error) {
	m.Stop()

	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		m.setError(err.Error())
		return m.Status(), err
	}

	targetSerial, err := resolveTargetSerial(ctx, client, cfg.Serial)
	if err != nil {
		m.setError(err.Error())
		return m.Status(), err
	}

	serverBytes, err := mirrorbin.ServerBinary()
	if err != nil {
		m.setError(err.Error())
		return m.Status(), err
	}

	pushCtx, pushCancel := context.WithTimeout(ctx, 20*time.Second)
	err = client.PushRemoteBinary(pushCtx, targetSerial, mirrorbin.RemoteServerPath, serverBytes)
	pushCancel()
	if err != nil {
		m.setError(err.Error())
		return m.Status(), err
	}

	scid, err := randomSCID()
	if err != nil {
		return m.Status(), err
	}
	maxSize, maxFPS, bitRate, stayAwake := normalizeConfig(cfg)
	audioEnabled := true
	if cfg.Audio != nil {
		audioEnabled = *cfg.Audio
	}
	clipboardSync := false
	if cfg.ClipboardSync != nil {
		clipboardSync = *cfg.ClipboardSync
	}
	videoSource := strings.ToLower(strings.TrimSpace(cfg.VideoSource))
	if videoSource == "" {
		videoSource = "display"
	}
	if videoSource != "display" && videoSource != "camera" {
		return m.Status(), fmt.Errorf("unsupported video_source %q", cfg.VideoSource)
	}

	socketName := "scrcpy_" + scid
	localPort, err := client.ForwardAbstract(ctx, targetSerial, socketName)
	if err != nil {
		m.setError(err.Error())
		return m.Status(), err
	}

	sessCtx, sessCancel := context.WithCancel(context.Background())
	audioArgs := "audio=false"
	if audioEnabled {
		audioSource := "output"
		if videoSource == "camera" {
			// Camera mirroring records the phone microphone tuned for camcorder audio.
			audioSource = "mic-camcorder"
		}
		audioArgs = "audio=true audio_codec=raw audio_source=" + audioSource
	}
	cameraArgs := ""
	if videoSource == "camera" {
		cameraArgs = " video_source=camera camera_high_speed=" + fmt.Sprintf("%t", cfg.CameraHighSpeed) +
			" camera_torch=" + fmt.Sprintf("%t", cfg.CameraTorch)
		if id := strings.TrimSpace(cfg.CameraID); id != "" {
			cameraArgs += " camera_id=" + id
		} else if facing := strings.TrimSpace(cfg.CameraFacing); facing != "" {
			cameraArgs += " camera_facing=" + facing
		}
		if size := strings.TrimSpace(cfg.CameraSize); size != "" {
			cameraArgs += " camera_size=" + size
		}
		if cfg.CameraFPS > 0 {
			cameraArgs += fmt.Sprintf(" camera_fps=%d", cfg.CameraFPS)
		}
		if ar := strings.TrimSpace(cfg.CameraAR); ar != "" {
			cameraArgs += " camera_ar=" + ar
		}
	}
	shellCmd := fmt.Sprintf(
		"CLASSPATH=%s app_process / com.genymobile.scrcpy.Server %s scid=%s tunnel_forward=true %s video=true control=true video_codec=h264 video_codec_options=i-frame-interval=1 max_size=%d max_fps=%d video_bit_rate=%d stay_awake=%t show_touches=%t clipboard_autosync=%t cleanup=true power_on=true%s",
		mirrorbin.RemoteServerPath,
		mirrorbin.ScrcpyVersion,
		scid,
		audioArgs,
		maxSize,
		maxFPS,
		bitRate,
		stayAwake,
		cfg.ShowTouches,
		clipboardSync,
		cameraArgs,
	)

	cmd, err := client.NewDeviceCommand(sessCtx, targetSerial, "shell", shellCmd)
	if err != nil {
		sessCancel()
		client.RemoveForward(targetSerial, localPort)
		m.setError(err.Error())
		return m.Status(), err
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		sessCancel()
		client.RemoveForward(targetSerial, localPort)
		return m.Status(), err
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		sessCancel()
		client.RemoveForward(targetSerial, localPort)
		return m.Status(), err
	}
	if err := cmd.Start(); err != nil {
		sessCancel()
		client.RemoveForward(targetSerial, localPort)
		m.setError(err.Error())
		return m.Status(), fmt.Errorf("launch scrcpy-server: %w", err)
	}

	m.mu.Lock()
	m.seq++
	seq := m.seq
	m.lastError = ""
	m.lastWarn = ""
	m.mu.Unlock()

	// Drain stdout & stderr concurrently so real-time scrcpy logs and INJECT_EVENTS warnings
	// are never blocked behind an open stdout pipe.
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		var pipeWG sync.WaitGroup
		pipeWG.Add(2)
		go func() {
			defer pipeWG.Done()
			m.watchServerOutput(seq, stdoutPipe)
		}()
		go func() {
			defer pipeWG.Done()
			m.watchServerOutput(seq, stderrPipe)
		}()
		pipeWG.Wait()
		_ = cmd.Wait()
	}()

	// Dial video socket (wait for 1 dummy byte), then audio (if enabled) and control sockets
	// BEFORE reading device/codec metadata — scrcpy-server accepts sockets in that order.
	addr := fmt.Sprintf("127.0.0.1:%d", localPort)
	videoConn, audioConn, controlConn, hs, _, err := dialScrcpyConnections(ctx, addr, audioEnabled)
	if err != nil {
		sessCancel()
		_ = cmd.Process.Kill()
		client.RemoveForward(targetSerial, localPort)
		m.setError(fmt.Sprintf("connect mirror stream: %v", err))
		return m.Status(), err
	}

	sess := &activeSession{
		seq:           seq,
		serial:        targetSerial,
		deviceName:    hs.DeviceName,
		maxSize:       maxSize,
		maxFPS:        maxFPS,
		bitRate:       bitRate,
		stayAwake:     stayAwake,
		showTouches:   cfg.ShowTouches,
		audio:         audioConn != nil,
		clipboardSync: clipboardSync,
		videoSource:   videoSource,
		cameraID:      cfg.CameraID,
		cameraFacing:  cfg.CameraFacing,
		cameraSize:    cfg.CameraSize,
		cameraFPS:     cfg.CameraFPS,
		localPort:     localPort,
		cmd:           cmd,
		videoConn:     videoConn,
		audioConn:     audioConn,
		controlConn:   controlConn,
		cancel:        sessCancel,
	}

	m.mu.Lock()
	if m.closed || m.seq != seq {
		m.mu.Unlock()
		sess.close()
		client.RemoveForward(targetSerial, localPort)
		return m.Status(), errors.New("mirror start superseded or shutting down")
	}
	m.session = sess
	m.mu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer client.RemoveForward(targetSerial, localPort)
		if sess.controlConn != nil {
			go m.readControlLoop(sess)
		}
		if sess.audioConn != nil {
			go m.readAudioLoop(sess)
		}
		m.readVideoLoop(sess)
	}()

	return m.Status(), nil
}

func dialScrcpyConnections(ctx context.Context, addr string, audio bool) (net.Conn, net.Conn, net.Conn, mirrorproto.VideoHandshake, uint32, error) {
	deadline := time.Now().Add(6 * time.Second)
	var lastErr error
	var videoConn net.Conn

	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return nil, nil, nil, mirrorproto.VideoHandshake{}, 0, ctx.Err()
		}
		conn, err := net.DialTimeout("tcp", addr, 600*time.Millisecond)
		if err != nil {
			lastErr = err
			time.Sleep(120 * time.Millisecond)
			continue
		}
		// Read ONLY the 1 dummy byte written immediately after scrcpy-server accepts videoSocket.
		// If scrcpy-server hasn't bound LocalServerSocket yet, adb forward immediately closes with EOF.
		var dummy [1]byte
		_ = conn.SetReadDeadline(time.Now().Add(1500 * time.Millisecond))
		_, err = io.ReadFull(conn, dummy[:])
		_ = conn.SetReadDeadline(time.Time{})
		if err != nil {
			_ = conn.Close()
			lastErr = err
			time.Sleep(120 * time.Millisecond)
			continue
		}
		videoConn = conn
		break
	}
	if videoConn == nil {
		if lastErr == nil {
			lastErr = errors.New("timed out waiting for scrcpy-server video socket")
		}
		return nil, nil, nil, mirrorproto.VideoHandshake{}, 0, lastErr
	}

	var audioConn net.Conn
	if audio {
		conn, err := net.DialTimeout("tcp", addr, 3*time.Second)
		if err != nil {
			_ = videoConn.Close()
			return nil, nil, nil, mirrorproto.VideoHandshake{}, 0, fmt.Errorf("dial audio socket: %w", err)
		}
		audioConn = conn
	}

	// Now connect controlSocket so scrcpy-server completes DesktopConnection.open()
	// and writes the 64-byte device name + 4-byte codec header on videoConn.
	controlConn, err := net.DialTimeout("tcp", addr, 3*time.Second)
	if err != nil {
		_ = videoConn.Close()
		if audioConn != nil {
			_ = audioConn.Close()
		}
		return nil, nil, nil, mirrorproto.VideoHandshake{}, 0, fmt.Errorf("dial control socket: %w", err)
	}

	_ = videoConn.SetReadDeadline(time.Now().Add(4 * time.Second))
	hs, err := mirrorproto.ReadVideoHandshake(videoConn, false)
	_ = videoConn.SetReadDeadline(time.Time{})
	if err != nil {
		_ = videoConn.Close()
		if audioConn != nil {
			_ = audioConn.Close()
		}
		_ = controlConn.Close()
		return nil, nil, nil, mirrorproto.VideoHandshake{}, 0, err
	}

	var audioCodec uint32
	if audioConn != nil {
		_ = audioConn.SetReadDeadline(time.Now().Add(5 * time.Second))
		audioCodec, err = mirrorproto.ReadAudioHandshake(audioConn)
		_ = audioConn.SetReadDeadline(time.Time{})
		if err != nil || (audioCodec != mirrorproto.AudioCodecRaw && audioCodec != mirrorproto.CodecDisabled && audioCodec != mirrorproto.CodecConfigError) {
			if err != nil {
				log.Printf("[mirror] audio unavailable: %v", err)
			} else {
				log.Printf("[mirror] unexpected audio codec 0x%08x; continuing video-only", audioCodec)
			}
			_ = audioConn.Close()
			audioConn = nil
			audioCodec = 0
		} else if audioCodec != mirrorproto.AudioCodecRaw {
			log.Printf("[mirror] audio disabled/codec error (0x%08x); continuing video-only", audioCodec)
			_ = audioConn.Close()
			audioConn = nil
		}
	}
	return videoConn, audioConn, controlConn, hs, audioCodec, nil
}

// readControlLoop parses scrcpy DeviceMessages (clipboard updates, acks, UHID output) from the control socket.
func (m *Manager) readControlLoop(sess *activeSession) {
	r := bufio.NewReader(sess.controlConn)
	for {
		typ, err := r.ReadByte()
		if err != nil {
			return
		}
		switch typ {
		case mirrorproto.DeviceMessageClipboard:
			var lenBuf [4]byte
			if _, err := io.ReadFull(r, lenBuf[:]); err != nil {
				return
			}
			n := binary.BigEndian.Uint32(lenBuf[:])
			if n > 256*1024 {
				return
			}
			text := make([]byte, n)
			if n > 0 {
				if _, err := io.ReadFull(r, text); err != nil {
					return
				}
			}
			m.broadcastFrame(mirrorproto.EncodeWSClipboardFrame(string(text)), true)
		case mirrorproto.DeviceMessageAckClipboard:
			var seq [8]byte
			if _, err := io.ReadFull(r, seq[:]); err != nil {
				return
			}
		case mirrorproto.DeviceMessageUhidOutput:
			var hdr [4]byte
			if _, err := io.ReadFull(r, hdr[:]); err != nil {
				return
			}
			size := int(binary.BigEndian.Uint16(hdr[2:4]))
			if size < 0 || size > 64*1024 {
				return
			}
			if _, err := io.CopyN(io.Discard, r, int64(size)); err != nil {
				return
			}
		default:
			return
		}
	}
}

// readAudioLoop forwards raw PCM (s16le, 48 kHz, stereo) packets from scrcpy-server.
func (m *Manager) readAudioLoop(sess *activeSession) {
	for {
		pcm, err := mirrorproto.ReadAudioPacket(sess.audioConn)
		if err != nil {
			return
		}
		if len(pcm) == 0 {
			continue
		}
		sess.recMu.Lock()
		if rec := sess.recorder; rec != nil {
			rec.WriteAudio(pcm)
		}
		sess.recMu.Unlock()
		m.broadcastAudio(mirrorproto.EncodeWSAudioFrame(pcm))
	}
}

func (m *Manager) broadcastAudio(frame []byte) {
	m.subMu.Lock()
	defer m.subMu.Unlock()
	for sub := range m.subscribers {
		select {
		case sub.audioCh <- frame:
		default:
			// Keep latency low: drop the oldest queued audio chunk, then enqueue the newest.
			select {
			case <-sub.audioCh:
			default:
			}
			select {
			case sub.audioCh <- frame:
			default:
			}
		}
	}
}

func (m *Manager) watchServerOutput(seq uint64, r io.Reader) {
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		log.Printf("[scrcpy] %s", line)
		if strings.Contains(line, "INJECT_EVENTS") {
			m.mu.Lock()
			if m.seq == seq {
				m.lastWarn = "Touch/keyboard input blocked by OEM security (on Xiaomi/MIUI/HyperOS, enable Developer Options → USB debugging (Security settings) & Disable permission monitoring, then reconnect)."
			}
			m.mu.Unlock()
		}
	}
}

func (m *Manager) readVideoLoop(sess *activeSession) {
	defer func() {
		sess.close()
		var result *RecordingResult
		var recErr error
		sess.recMu.Lock()
		sess.recordEnded = true
		if rec := sess.recorder; rec != nil {
			sess.recorder = nil
			sess.recordPath = ""
			sess.recordStart = 0
			result, recErr = rec.Stop()
			sess.recordLast = result
			sess.recordErr = recErr
		}
		sess.recMu.Unlock()
		m.mu.Lock()
		if result != nil {
			m.lastRecording = result
		}
		if recErr != nil {
			m.lastWarn = "Recording could not be finalized: " + recErr.Error()
		}
		if m.session == sess {
			m.session = nil
		}
		m.mu.Unlock()
	}()

	for {
		pkt, err := mirrorproto.ReadVideoPacket(sess.videoConn)
		if err != nil {
			if !errors.Is(err, io.EOF) && !errors.Is(err, net.ErrClosed) {
				m.mu.Lock()
				if m.session == sess {
					m.lastError = fmt.Sprintf("Mirror stream ended: %v", err)
				}
				m.mu.Unlock()
			}
			return
		}
		frame := mirrorproto.EncodeWSFrame(pkt)

		sess.frameMu.Lock()
		switch pkt.Kind {
		case mirrorproto.PacketKindSession:
			sess.width = pkt.Width
			sess.height = pkt.Height
			sess.lastSession = frame
		case mirrorproto.PacketKindConfig:
			sess.lastConfig = frame
			sess.lastConfigData = append([]byte(nil), pkt.Data...)
		case mirrorproto.PacketKindKeyFrame:
			sess.lastKey = frame
			sess.lastKeyData = append([]byte(nil), pkt.Data...)
			sess.lastKeyPTS = pkt.PTSUs
		}
		sess.frameMu.Unlock()

		if pkt.Kind == mirrorproto.PacketKindConfig || pkt.Kind == mirrorproto.PacketKindKeyFrame || pkt.Kind == mirrorproto.PacketKindDelta {
			sess.recMu.Lock()
			if rec := sess.recorder; rec != nil {
				kind := byte(4)
				switch pkt.Kind {
				case mirrorproto.PacketKindConfig:
					kind = 2
				case mirrorproto.PacketKindKeyFrame:
					kind = 3
				}
				rec.WritePacket(kind, pkt.PTSUs, pkt.Data)
			}
			sess.recMu.Unlock()
		}

		m.broadcastFrame(frame, pkt.Kind != mirrorproto.PacketKindDelta)
	}
}

func (m *Manager) broadcastFrame(frame []byte, critical bool) {
	m.subMu.Lock()
	defer m.subMu.Unlock()
	for sub := range m.subscribers {
		select {
		case sub.ch <- frame:
		default:
			if critical {
				// Evict oldest queued delta so session/config/keyframe never gets dropped.
				select {
				case <-sub.ch:
				default:
				}
				select {
				case sub.ch <- frame:
				default:
				}
			}
		}
	}
}

// SubscribeFrames attaches a WebSocket consumer and immediately seeds it with the latest
// session dimensions, H.264 SPS/PPS config, and keyframe if a session is running.
func (m *Manager) SubscribeFrames() (<-chan []byte, <-chan []byte, func()) {
	sub := &subscriber{ch: make(chan []byte, 32), audioCh: make(chan []byte, 64)}
	m.mu.Lock()
	sess := m.session
	m.mu.Unlock()
	if sess != nil {
		sess.frameMu.RLock()
		if len(sess.lastSession) > 0 {
			sub.ch <- sess.lastSession
		}
		if len(sess.lastConfig) > 0 {
			sub.ch <- sess.lastConfig
		}
		if len(sess.lastKey) > 0 {
			sub.ch <- sess.lastKey
		}
		sess.frameMu.RUnlock()
	}

	m.subMu.Lock()
	m.subscribers[sub] = struct{}{}
	m.subMu.Unlock()

	unsub := func() {
		m.subMu.Lock()
		if _, ok := m.subscribers[sub]; ok {
			delete(m.subscribers, sub)
			close(sub.ch)
			close(sub.audioCh)
		}
		m.subMu.Unlock()
	}
	return sub.ch, sub.audioCh, unsub
}

// VideoDimensions returns the authoritative video width and height reported by scrcpy-server.
func (m *Manager) VideoDimensions() (uint32, uint32) {
	m.mu.Lock()
	sess := m.session
	m.mu.Unlock()
	if sess == nil {
		return 0, 0
	}
	sess.frameMu.RLock()
	w, h := sess.width, sess.height
	sess.frameMu.RUnlock()
	return w, h
}

// SendControl writes a binary scrcpy control message to the active session's control socket.
func (m *Manager) SendControl(msg []byte) error {
	m.mu.Lock()
	sess := m.session
	m.mu.Unlock()
	if sess == nil || sess.controlConn == nil {
		return errors.New("mirror session is not running")
	}
	sess.ctrlMu.Lock()
	defer sess.ctrlMu.Unlock()
	_ = sess.controlConn.SetWriteDeadline(time.Now().Add(3 * time.Second))
	_, err := sess.controlConn.Write(msg)
	_ = sess.controlConn.SetWriteDeadline(time.Time{})
	return err
}

// StartRecording begins muxing the active session's H.264 stream into an MP4 file.
func (m *Manager) StartRecording(targetPath string) (Status, error) {
	m.mu.Lock()
	sess := m.session
	closed := m.closed
	m.mu.Unlock()
	if closed {
		return m.Status(), errors.New("mirror service is shutting down")
	}
	if sess == nil {
		return m.Status(), errors.New("no active camera or mirror session to record")
	}

	sess.recMu.Lock()
	if sess.recordEnded {
		sess.recMu.Unlock()
		return m.Status(), errors.New("camera session is closing")
	}
	if sess.recorder != nil {
		sess.recMu.Unlock()
		return m.Status(), errors.New("a recording is already in progress")
	}
	sess.recMu.Unlock()

	sess.frameMu.RLock()
	width, height := int(sess.width), int(sess.height)
	configData := append([]byte(nil), sess.lastConfigData...)
	keyData := append([]byte(nil), sess.lastKeyData...)
	keyPTS := sess.lastKeyPTS
	keyWall := sess.lastKeyWall
	sess.frameMu.RUnlock()

	rec, err := newMP4Recorder(targetPath, width, height, configData)
	if err != nil {
		return m.Status(), err
	}
	sess.recMu.Lock()
	if sess.recordEnded || sess.recorder != nil {
		sess.recMu.Unlock()
		rec.Abort()
		if sess.recordEnded {
			return m.Status(), errors.New("camera session is closing")
		}
		return m.Status(), errors.New("a recording is already in progress")
	}
	if len(keyData) > 0 {
		rec.SeedKeyframe(keyPTS, keyData)
		if !keyWall.IsZero() {
			// The seeded keyframe predates "now" by up to ~1s; pad audio with
			// silence for that gap so the microphone stays in sync with video.
			rec.SetAudioDelay(time.Since(keyWall))
		}
	}
	sess.recorder = rec
	sess.recordPath = rec.targetPath
	sess.recordStart = time.Now().UnixMilli()
	sess.recMu.Unlock()
	return m.Status(), nil
}

// StopRecording finalizes the current recording and returns the saved MP4 details.
func (m *Manager) StopRecording() (Status, *RecordingResult, error) {
	m.mu.Lock()
	sess := m.session
	m.mu.Unlock()
	if sess == nil {
		if m.lastRecording != nil {
			return m.Status(), m.lastRecording, nil
		}
		return m.Status(), nil, errors.New("no active recording")
	}

	sess.recMu.Lock()
	rec := sess.recorder
	last := sess.recordLast
	if rec != nil {
		sess.recorder = nil
		sess.recordPath = ""
		sess.recordStart = 0
	}
	sess.recMu.Unlock()

	if rec == nil {
		if last != nil {
			return m.Status(), last, nil
		}
		if m.lastRecording != nil {
			return m.Status(), m.lastRecording, nil
		}
		return m.Status(), nil, errors.New("no active recording")
	}

	result, err := rec.Stop()
	if err != nil {
		return m.Status(), nil, err
	}
	sess.recMu.Lock()
	sess.recordLast = result
	sess.recMu.Unlock()
	m.mu.Lock()
	m.lastRecording = result
	m.mu.Unlock()
	return m.Status(), result, nil
}

// LastRecording returns the most recently finalized recording, if any.
func (m *Manager) LastRecording() *RecordingResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastRecording == nil {
		return nil
	}
	copy := *m.lastRecording
	return &copy
}

// Stop tears down any active mirroring session.
func (m *Manager) Stop() {
	m.mu.Lock()
	sess := m.session
	m.session = nil
	m.mu.Unlock()
	if sess != nil {
		sess.close()
	}
}

// Close shuts down the manager, removes managed reverse port forwards, and waits for goroutines.
func (m *Manager) Close() {
	m.cleanupAllReversePorts()
	m.mu.Lock()
	m.closed = true
	sess := m.session
	m.session = nil
	m.mu.Unlock()
	if sess != nil {
		sess.close()
	}
	m.wg.Wait()
}

var appPackageRe = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$`)

// ensureServerPushed uploads the embedded scrcpy-server binary to /data/local/tmp if missing.
func (m *Manager) ensureServerPushed(ctx context.Context, client *adb.Client, serial string) error {
	serverBytes, err := mirrorbin.ServerBinary()
	if err != nil {
		return err
	}
	pushCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	return client.PushRemoteBinary(pushCtx, serial, mirrorbin.RemoteServerPath, serverBytes)
}

// ListApps returns launchable apps with human-readable labels for the quick launcher.
func (m *Manager) ListApps(ctx context.Context, serial string) ([]AppInfo, error) {
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return nil, err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return nil, err
	}
	if err := m.ensureServerPushed(ctx, client, target); err != nil {
		return nil, err
	}
	listCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()
	cmdStr := fmt.Sprintf("CLASSPATH=%s app_process / com.genymobile.scrcpy.Server %s list_apps=true cleanup=true",
		mirrorbin.RemoteServerPath, mirrorbin.ScrcpyVersion)
	out, err := client.ShellOutput(listCtx, target, cmdStr)
	if err != nil {
		return nil, fmt.Errorf("list Android apps: %w", err)
	}
	apps := parseAppList(out)
	if len(apps) == 0 {
		return nil, errors.New("no launchable Android apps found")
	}
	return apps, nil
}

func parseAppList(raw string) []AppInfo {
	var apps []AppInfo
	seen := make(map[string]struct{})
	lines := strings.Split(raw, "\n")
	pendingName := ""
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "[server]") || strings.HasPrefix(trimmed, "List of apps") {
			continue
		}
		isEntry := strings.HasPrefix(strings.TrimLeft(line, " "), "- ") || strings.HasPrefix(strings.TrimLeft(line, " "), "* ")
		if isEntry {
			system := strings.HasPrefix(strings.TrimLeft(line, " "), "* ")
			body := strings.TrimSpace(strings.TrimLeft(line, " ")[2:])
			fields := strings.Fields(body)
			if len(fields) >= 2 && appPackageRe.MatchString(fields[len(fields)-1]) {
				pkg := fields[len(fields)-1]
				name := strings.TrimSpace(strings.TrimSuffix(body, pkg))
				if name != "" {
					if _, ok := seen[pkg]; !ok {
						apps = append(apps, AppInfo{Package: pkg, Name: name, System: system})
						seen[pkg] = struct{}{}
					}
				}
				pendingName = ""
			} else {
				pendingName = body
			}
			continue
		}
		if pendingName != "" {
			fields := strings.Fields(trimmed)
			if len(fields) > 0 && appPackageRe.MatchString(fields[len(fields)-1]) {
				pkg := fields[len(fields)-1]
				if _, ok := seen[pkg]; !ok {
					apps = append(apps, AppInfo{Package: pkg, Name: pendingName})
					seen[pkg] = struct{}{}
				}
				pendingName = ""
			}
		}
	}
	return apps
}

// LaunchApp starts an installed app on the phone by package name.
func (m *Manager) LaunchApp(ctx context.Context, serial, pkg string) error {
	pkg = strings.TrimSpace(pkg)
	if !appPackageRe.MatchString(pkg) {
		return errors.New("invalid Android package name")
	}
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return err
	}
	launchCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	out, err := client.ShellOutput(launchCtx, target, fmt.Sprintf("monkey -p %s -c android.intent.category.LAUNCHER 1", pkg))
	if err != nil {
		return fmt.Errorf("launch %s: %w (%s)", pkg, err, strings.TrimSpace(out))
	}
	return nil
}

// ListCameras returns available Android camera lenses and supported capture sizes.
func (m *Manager) ListCameras(ctx context.Context, serial string) ([]CameraInfo, error) {
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return nil, err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return nil, err
	}
	if err := m.ensureServerPushed(ctx, client, target); err != nil {
		return nil, err
	}
	listCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmdStr := fmt.Sprintf("CLASSPATH=%s app_process / com.genymobile.scrcpy.Server %s list_cameras=true list_camera_sizes=true cleanup=true",
		mirrorbin.RemoteServerPath, mirrorbin.ScrcpyVersion)
	out, err := client.ShellOutput(listCtx, target, cmdStr)
	if err != nil {
		return nil, fmt.Errorf("list Android cameras: %w", err)
	}
	cams := parseCameraList(out)
	if len(cams) == 0 {
		return nil, errors.New("no cameras found (camera capture requires Android 12+)")
	}
	return cams, nil
}

func parseCameraList(raw string) []CameraInfo {
	var cams []CameraInfo
	var current *CameraInfo
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if idx := strings.Index(trimmed, "--camera-id="); idx >= 0 {
			rest := trimmed[idx+len("--camera-id="):]
			parts := strings.Fields(rest)
			if len(parts) == 0 {
				continue
			}
			cam := CameraInfo{ID: parts[0]}
			if i := strings.Index(rest, "("); i >= 0 {
				meta := strings.TrimSuffix(strings.TrimSpace(rest[i+1:]), ")")
				fields := strings.Split(meta, ",")
				for j := range fields {
					fields[j] = strings.TrimSpace(fields[j])
				}
				if len(fields) > 0 {
					cam.Facing = fields[0]
				}
				if len(fields) > 1 && strings.Contains(fields[1], "x") {
					cam.Active = fields[1]
				}
				for _, f := range fields[2:] {
					if strings.HasPrefix(f, "fps=") {
						cam.FPS = strings.TrimPrefix(f, "fps=")
					}
					if strings.HasPrefix(f, "zoom-range=") {
						zr := strings.TrimPrefix(f, "zoom-range=")
						zr = strings.TrimPrefix(zr, "[")
						zr = strings.TrimSuffix(zr, "]")
						parts := strings.Split(zr, ",")
						if len(parts) == 2 {
							if v, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64); err == nil {
								cam.ZoomMin = v
							}
							if v, err := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64); err == nil {
								cam.ZoomMax = v
							}
						}
					}
				}
			}
			cams = append(cams, cam)
			current = &cams[len(cams)-1]
			continue
		}
		if current != nil && strings.HasPrefix(trimmed, "- ") && strings.Contains(trimmed, "x") && !strings.Contains(trimmed, "fps=") {
			size := strings.TrimSpace(strings.TrimPrefix(trimmed, "- "))
			if fields := strings.Fields(size); len(fields) > 0 && strings.Contains(fields[0], "x") {
				size = fields[0]
			}
			current.Sizes = append(current.Sizes, size)
		}
	}
	return cams
}

// ValidateOpenURL enforces strictly http:// or https:// URLs without control characters or whitespace.
func ValidateOpenURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 {
		return "", errors.New("URL must be non-empty and at most 2048 characters")
	}
	if strings.ContainsAny(trimmed, " \t\r\n\x00'\"`$;|&<>") {
		return "", errors.New("URL contains unsupported whitespace or shell characters")
	}
	lower := strings.ToLower(trimmed)
	if !strings.HasPrefix(lower, "http://") && !strings.HasPrefix(lower, "https://") {
		return "", errors.New("only http:// and https:// URLs are allowed")
	}
	return trimmed, nil
}

// OpenURL launches the Android device's browser to the validated http/https URL.
func (m *Manager) OpenURL(ctx context.Context, serial, rawURL string) error {
	cleanURL, err := ValidateOpenURL(rawURL)
	if err != nil {
		return err
	}
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return err
	}
	openCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	quoted := "'" + strings.ReplaceAll(cleanURL, "'", `'\''`) + "'"
	_, err = client.ShellOutput(openCtx, target, fmt.Sprintf("am start -a android.intent.action.VIEW -d %s", quoted))
	return err
}

// SetSoftwareKeyboardMode toggles Android's `show_ime_with_hard_keyboard` setting so
// users can force the on-screen software keyboard (IME) visible for UI/UX testing or hide it.
func (m *Manager) SetSoftwareKeyboardMode(ctx context.Context, serial string, showIME bool) error {
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return err
	}
	val := "0"
	if showIME {
		val = "1"
	}
	cmdCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	_, err = client.ShellOutput(cmdCtx, target, "settings put secure show_ime_with_hard_keyboard "+val)
	return err
}

// AddReversePort maps phone loopback tcp:<port> -> host loopback tcp:<port> for real-device dev testing.
func (m *Manager) AddReversePort(ctx context.Context, serial string, port int) (ReversePort, error) {
	if port < 1 || port > 65535 {
		return ReversePort{}, errors.New("port must be between 1 and 65535")
	}
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return ReversePort{}, err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return ReversePort{}, err
	}
	spec := fmt.Sprintf("tcp:%d", port)
	cmdCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd, err := client.NewDeviceCommand(cmdCtx, target, "reverse", spec, spec)
	if err != nil {
		return ReversePort{}, err
	}
	if out, err := cmd.CombinedOutput(); err != nil {
		return ReversePort{}, fmt.Errorf("adb reverse %s: %w (%s)", spec, err, strings.TrimSpace(string(out)))
	}
	m.revMu.Lock()
	if m.reversePorts[target] == nil {
		m.reversePorts[target] = make(map[int]struct{})
	}
	m.reversePorts[target][port] = struct{}{}
	m.revMu.Unlock()
	return ReversePort{Serial: target, Port: port}, nil
}

// RemoveReversePort removes a previously added `adb reverse tcp:<port>` mapping.
func (m *Manager) RemoveReversePort(ctx context.Context, serial string, port int) error {
	if port < 1 || port > 65535 {
		return errors.New("port must be between 1 and 65535")
	}
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return err
	}
	spec := fmt.Sprintf("tcp:%d", port)
	cmdCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd, err := client.NewDeviceCommand(cmdCtx, target, "reverse", "--remove", spec)
	if err == nil {
		_, _ = cmd.CombinedOutput()
	}
	m.revMu.Lock()
	if set := m.reversePorts[target]; set != nil {
		delete(set, port)
	}
	m.revMu.Unlock()
	return nil
}

// ListReversePorts returns all USBMode-managed reverse port mappings.
func (m *Manager) ListReversePorts() []ReversePort {
	m.revMu.Lock()
	defer m.revMu.Unlock()
	out := make([]ReversePort, 0)
	for serial, ports := range m.reversePorts {
		for port := range ports {
			out = append(out, ReversePort{Serial: serial, Port: port})
		}
	}
	return out
}

func (m *Manager) cleanupAllReversePorts() {
	m.revMu.Lock()
	snapshot := make([]ReversePort, 0)
	for serial, ports := range m.reversePorts {
		for port := range ports {
			snapshot = append(snapshot, ReversePort{Serial: serial, Port: port})
		}
	}
	m.reversePorts = make(map[string]map[int]struct{})
	m.revMu.Unlock()

	if len(snapshot) == 0 {
		return
	}
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return
	}
	for _, rp := range snapshot {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		cmd, err := client.NewDeviceCommand(ctx, rp.Serial, "reverse", "--remove", fmt.Sprintf("tcp:%d", rp.Port))
		if err == nil {
			_, _ = cmd.CombinedOutput()
		}
		cancel()
	}
}

// CaptureScreenshot grabs a full-resolution PNG directly from the Android device via `adb exec-out screencap -p`.
func (m *Manager) CaptureScreenshot(ctx context.Context, serial string) ([]byte, error) {
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return nil, err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return nil, err
	}
	capCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	pngBytes, err := client.ExecOut(capCtx, target, "screencap", "-p")
	if err != nil {
		return nil, err
	}
	pngMagic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	if !bytes.HasPrefix(pngBytes, pngMagic) {
		return nil, errors.New("device did not return a valid PNG screenshot (screen may be protected by FLAG_SECURE)")
	}
	return pngBytes, nil
}

// ScanMediaFile notifies Android's MediaStore about a newly pushed file so Gallery / TikTok pickers see it immediately.
func (m *Manager) ScanMediaFile(ctx context.Context, serial, remotePath string) error {
	cleanPath, err := adb.SanitizeRemotePath(remotePath)
	if err != nil {
		return err
	}

	// 1. If a scrcpy v5.2 session is active on this device, send TYPE_SCAN_FILE directly (instant, zero adb fork).
	m.mu.Lock()
	sess := m.session
	m.mu.Unlock()
	if sess != nil && (serial == "" || sess.serial == serial) {
		if msg, err := mirrorproto.EncodeScanFile(cleanPath); err == nil {
			if err := m.SendControl(msg); err == nil {
				return nil
			}
		}
	}

	// 2. Fallback: Android 10+ MediaStore content call with legacy MEDIA_SCANNER_SCAN_FILE broadcast fallback.
	client, err := adb.NewClient(m.adbPath)
	if err != nil {
		return err
	}
	target, err := resolveTargetSerial(ctx, client, serial)
	if err != nil {
		return err
	}
	scanCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	quoted := "'" + strings.ReplaceAll(cleanPath, "'", `'\''`) + "'"
	cmdStr := fmt.Sprintf(
		"content call --uri content://media --method scan_file --arg %s 2>/dev/null || am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d %s >/dev/null 2>&1",
		quoted,
		"'file://"+strings.ReplaceAll(cleanPath, "'", `'\''`)+"'",
	)
	_, err = client.ShellOutput(scanCtx, target, cmdStr)
	return err
}

func (m *Manager) setError(msg string) {
	m.mu.Lock()
	m.lastError = msg
	m.mu.Unlock()
}

func resolveTargetSerial(ctx context.Context, client *adb.Client, requested string) (string, error) {
	listCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	devices, err := client.ListDevicesLight(listCtx)
	if err != nil {
		return "", err
	}
	requested = strings.TrimSpace(requested)
	for _, d := range devices {
		if d.State != "device" {
			continue
		}
		if requested == "" || d.Serial == requested {
			return d.Serial, nil
		}
	}
	if requested != "" {
		return "", fmt.Errorf("Android device %q is not connected or unauthorized", requested)
	}
	return "", errors.New("no authorized Android device connected over USB")
}
