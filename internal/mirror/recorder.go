package mirror

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	mp4VideoTimescale     = 90000
	mp4MovieTimescale     = 1000
	mp4AudioTimescale     = 48000
	mp4AudioBytesPerFrame = 4 // stereo, 16-bit little-endian PCM
)

// RecordingResult describes a finished camera/mirror recording file.
type RecordingResult struct {
	Path       string `json:"path"`
	Bytes      int64  `json:"bytes"`
	DurationMs int64  `json:"duration_ms"`
	Width      int    `json:"width,omitempty"`
	Height     int    `json:"height,omitempty"`
	Format     string `json:"format"`
	HasAudio   bool   `json:"has_audio,omitempty"`
	Error      string `json:"error,omitempty"`
}

// RecordingStatus tracks the active recording for the current mirror/camera session.
type RecordingStatus struct {
	Recording  bool             `json:"recording"`
	Path       string           `json:"path,omitempty"`
	StartedAt  int64            `json:"started_at,omitempty"`
	Bytes      int64            `json:"bytes,omitempty"`
	LastResult *RecordingResult `json:"last_result,omitempty"`
	LastError  string           `json:"error,omitempty"`
}

type mp4Sample struct {
	ptsUs uint64
	size  uint32
	sync  bool
}

type mp4AudioSample struct {
	size   uint32
	frames uint32
}

// mp4Recorder muxes scrcpy's raw H.264 Annex-B packets into a progressive MP4
// (ftyp + mdat + moov). moov is written on Stop so recording works while streaming
// without buffering the full video in memory.
type mp4Recorder struct {
	mu sync.Mutex

	targetPath string
	tempPath   string
	file       *os.File

	width  int
	height int

	sps []byte
	pps []byte

	waitingKey bool
	started    bool
	writeErr   error
	closed     bool

	samples   []mp4Sample
	mdatBytes uint64
	firstPts  uint64
	lastPts   uint64

	audioTemp        *os.File
	audioTempPath    string
	audioDelayFrames uint32
	audioSamples     []mp4AudioSample
	audioBytes       uint64
}

func newMP4Recorder(targetPath string, width, height int, config []byte) (*mp4Recorder, error) {
	targetPath = strings.TrimSpace(targetPath)
	if targetPath == "" {
		return nil, errors.New("recording path is empty")
	}
	if !filepath.IsAbs(targetPath) {
		abs, err := filepath.Abs(targetPath)
		if err != nil {
			return nil, fmt.Errorf("resolve recording path: %w", err)
		}
		targetPath = abs
	}
	if !strings.EqualFold(filepath.Ext(targetPath), ".mp4") {
		targetPath += ".mp4"
	}
	if _, err := os.Stat(targetPath); err == nil {
		return nil, fmt.Errorf("recording file already exists: %s", targetPath)
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("inspect recording target: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o755); err != nil {
		return nil, fmt.Errorf("create recording folder: %w", err)
	}
	f, err := os.CreateTemp(filepath.Dir(targetPath), "."+filepath.Base(targetPath)+".*.part")
	if err != nil {
		return nil, fmt.Errorf("create recording file: %w", err)
	}
	r := &mp4Recorder{
		targetPath: targetPath,
		tempPath:   f.Name(),
		file:       f,
		width:      width,
		height:     height,
		waitingKey: true,
	}
	if err := r.writeHeader(); err != nil {
		_ = f.Close()
		_ = os.Remove(r.tempPath)
		return nil, err
	}
	if len(config) > 0 {
		r.absorbConfig(config)
	}
	return r, nil
}

func (r *mp4Recorder) writeHeader() error {
	ftyp := buildFtypBox()
	// 64-bit mdat header: size32=1, 'mdat', largesize placeholder patched on Stop.
	header := make([]byte, 0, len(ftyp)+16)
	header = append(header, ftyp...)
	var mdat [16]byte
	binary.BigEndian.PutUint32(mdat[0:4], 1)
	copy(mdat[4:8], "mdat")
	binary.BigEndian.PutUint64(mdat[8:16], 0)
	header = append(header, mdat[:]...)
	_, err := r.file.Write(header)
	if err != nil {
		return fmt.Errorf("write MP4 header: %w", err)
	}
	return nil
}

func buildFtypBox() []byte {
	// ftyp: major_brand isom, minor_version 512, compatible isom/iso2/avc1/mp41
	payload := make([]byte, 0, 32)
	var major [4]byte
	copy(major[:], "isom")
	payload = append(payload, major[:]...)
	var minor [4]byte
	binary.BigEndian.PutUint32(minor[:], 512)
	payload = append(payload, minor[:]...)
	for _, brand := range []string{"isom", "iso2", "avc1", "mp41"} {
		payload = append(payload, []byte(brand)...)
	}
	return makeBox([]byte("ftyp"), payload)
}

// StartPTS seeds the recorder with the session's cached keyframe so recording begins
// immediately instead of waiting for the next IDR (timestamp in microseconds).
func (r *mp4Recorder) SeedKeyframe(ptsUs uint64, data []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || !r.waitingKey || len(data) == 0 {
		return
	}
	r.waitingKey = false
	r.writeErr = r.writeSampleLocked(ptsUs, true, data)
}

func (r *mp4Recorder) WritePacket(kind byte, ptsUs uint64, data []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.writeErr != nil || len(data) == 0 {
		return
	}
	switch kind {
	case 2: // config
		r.absorbConfig(data)
	case 3: // keyframe
		r.waitingKey = false
		r.writeErr = r.writeSampleLocked(ptsUs, true, data)
	case 4: // delta
		if r.waitingKey {
			return
		}
		r.writeErr = r.writeSampleLocked(ptsUs, false, data)
	}
}

// SetAudioDelay shifts the first microphone packet so audio stays aligned with a
// seeded video keyframe captured slightly before recording started.
func (r *mp4Recorder) SetAudioDelay(d time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if d <= 0 || r.closed {
		return
	}
	frames := uint64(math.Round(d.Seconds() * float64(mp4AudioTimescale)))
	if frames > mp4AudioTimescale*5 { // clamp pathological delays to 5s
		frames = mp4AudioTimescale * 5
	}
	r.audioDelayFrames = uint32(frames)
}

// WriteAudio appends a raw PCM s16le 48kHz stereo packet (scrcpy audio=true) to
// the recording's temporary audio spool. The audio chunk is added to mdat on Stop.
func (r *mp4Recorder) WriteAudio(pcm []byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed || r.writeErr != nil || !r.started || len(pcm) == 0 {
		return
	}
	n := len(pcm) - len(pcm)%mp4AudioBytesPerFrame
	if n <= 0 {
		return
	}
	pcm = pcm[:n]
	if r.audioTemp == nil {
		f, err := os.CreateTemp(filepath.Dir(r.targetPath), "."+filepath.Base(r.targetPath)+".audio-*.part")
		if err != nil {
			r.writeErr = fmt.Errorf("create audio spool: %w", err)
			return
		}
		r.audioTemp = f
		r.audioTempPath = f.Name()
	}
	if _, err := r.audioTemp.Write(pcm); err != nil {
		r.writeErr = fmt.Errorf("write recording audio: %w", err)
		return
	}
	frames := uint32(n / mp4AudioBytesPerFrame)
	r.audioSamples = append(r.audioSamples, mp4AudioSample{size: uint32(n), frames: frames})
	r.audioBytes += uint64(n)
}

func (r *mp4Recorder) absorbConfig(data []byte) {
	nests := splitAnnexB(data)
	if len(nests) == 0 {
		return
	}
	for _, nal := range nests {
		if len(nal) == 0 {
			continue
		}
		switch nal[0] & 0x1f {
		case 7:
			r.sps = append([]byte(nil), nal...)
		case 8:
			r.pps = append([]byte(nil), nal...)
		}
	}
}

func (r *mp4Recorder) writeSampleLocked(ptsUs uint64, sync bool, data []byte) error {
	avcc, hasIDR, err := annexBToAVCC(data)
	if err != nil {
		return err
	}
	if len(avcc) == 0 {
		return nil
	}
	if !r.started {
		r.started = true
		r.firstPts = ptsUs
		r.lastPts = ptsUs
	} else if ptsUs < r.lastPts {
		// Defensive: keep timestamps monotonic if a device sends jitter.
		ptsUs = r.lastPts
	}
	if hasIDR {
		sync = true
	}
	if _, err := r.file.Write(avcc); err != nil {
		return fmt.Errorf("write recording frame: %w", err)
	}
	r.samples = append(r.samples, mp4Sample{
		ptsUs: ptsUs,
		size:  uint32(len(avcc)),
		sync:  sync,
	})
	r.mdatBytes += uint64(len(avcc))
	r.lastPts = ptsUs
	return nil
}

// Stop finalizes the MP4 and renames the hidden temp file into place.
func (r *mp4Recorder) Stop() (*RecordingResult, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return nil, errors.New("recorder already stopped")
	}
	r.closed = true

	cleanup := func() {
		if r.file != nil {
			_ = r.file.Close()
			r.file = nil
		}
		_ = os.Remove(r.tempPath)
		if r.audioTemp != nil {
			_ = r.audioTemp.Close()
			r.audioTemp = nil
		}
		if r.audioTempPath != "" {
			_ = os.Remove(r.audioTempPath)
		}
	}

	if r.writeErr != nil {
		cleanup()
		return nil, r.writeErr
	}
	if len(r.samples) == 0 {
		cleanup()
		return nil, errors.New("no video frames were captured")
	}
	if len(r.sps) == 0 || len(r.pps) == 0 {
		cleanup()
		return nil, errors.New("H.264 decoder configuration missing from camera stream")
	}

	// Append the spooled microphone audio after all video samples so each track
	// lives in one contiguous mdat chunk.
	dataStart := uint64(len(buildFtypBox()) + 16)
	audioOffset := dataStart + r.mdatBytes
	hasAudio := false
	if r.audioTemp != nil && len(r.audioSamples) > 0 {
		if _, err := r.audioTemp.Seek(0, 0); err != nil {
			cleanup()
			return nil, fmt.Errorf("rewind audio spool: %w", err)
		}
		if _, err := r.file.Seek(0, 2); err != nil {
			cleanup()
			return nil, fmt.Errorf("seek recording tail: %w", err)
		}
		if r.audioDelayFrames > 0 {
			silenceBytes := int(r.audioDelayFrames) * mp4AudioBytesPerFrame
			if err := writeZeroBytes(r.file, silenceBytes); err != nil {
				cleanup()
				return nil, fmt.Errorf("write audio lead-in: %w", err)
			}
			r.audioSamples = append([]mp4AudioSample{{
				size:   uint32(silenceBytes),
				frames: r.audioDelayFrames,
			}}, r.audioSamples...)
			r.audioBytes += uint64(silenceBytes)
		}
		if _, err := io.Copy(r.file, r.audioTemp); err != nil {
			cleanup()
			return nil, fmt.Errorf("append recording audio: %w", err)
		}
		r.mdatBytes += r.audioBytes
		hasAudio = true
		_ = r.audioTemp.Close()
		r.audioTemp = nil
		_ = os.Remove(r.audioTempPath)
		r.audioTempPath = ""
	}

	moov, durationMs, err := r.buildMoovLocked(audioOffset, hasAudio)
	if err != nil {
		cleanup()
		return nil, err
	}
	// Patch mdat largesize (offset 8 in the 16-byte mdat header + ftyp length).
	ftypLen := int64(len(buildFtypBox()))
	if _, err := r.file.Seek(ftypLen+8, 0); err != nil {
		cleanup()
		return nil, fmt.Errorf("seek recording header: %w", err)
	}
	var large [8]byte
	binary.BigEndian.PutUint64(large[:], 16+r.mdatBytes)
	if _, err := r.file.Write(large[:]); err != nil {
		cleanup()
		return nil, fmt.Errorf("patch recording header: %w", err)
	}
	if _, err := r.file.Seek(0, 2); err != nil {
		cleanup()
		return nil, fmt.Errorf("seek recording tail: %w", err)
	}
	if _, err := r.file.Write(moov); err != nil {
		cleanup()
		return nil, fmt.Errorf("write MP4 index: %w", err)
	}
	info, err := r.file.Stat()
	if err != nil {
		cleanup()
		return nil, fmt.Errorf("inspect recording: %w", err)
	}
	if err := r.file.Close(); err != nil {
		r.file = nil
		_ = os.Remove(r.tempPath)
		return nil, fmt.Errorf("close recording: %w", err)
	}
	r.file = nil
	if err := os.Rename(r.tempPath, r.targetPath); err != nil {
		_ = os.Remove(r.tempPath)
		return nil, fmt.Errorf("finish recording file: %w", err)
	}
	return &RecordingResult{
		Path:       r.targetPath,
		Bytes:      info.Size(),
		DurationMs: durationMs,
		Width:      r.width,
		Height:     r.height,
		Format:     "mp4",
		HasAudio:   hasAudio,
	}, nil
}

func (r *mp4Recorder) Abort() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return
	}
	r.closed = true
	if r.file != nil {
		_ = r.file.Close()
		r.file = nil
	}
	_ = os.Remove(r.tempPath)
	if r.audioTemp != nil {
		_ = r.audioTemp.Close()
		r.audioTemp = nil
	}
	if r.audioTempPath != "" {
		_ = os.Remove(r.audioTempPath)
		r.audioTempPath = ""
	}
}

func (r *mp4Recorder) buildMoovLocked(audioOffset uint64, hasAudio bool) ([]byte, int64, error) {
	// ---- video timing ----
	n := len(r.samples)
	deltas := make([]uint32, n)
	var totalTicks uint64
	for i := 0; i < n-1; i++ {
		dtUs := int64(r.samples[i+1].ptsUs) - int64(r.samples[i].ptsUs)
		if dtUs < 0 {
			dtUs = 0
		}
		ticks := uint32(math.Round(float64(dtUs) * float64(mp4VideoTimescale) / 1e6))
		if ticks == 0 {
			ticks = 1
		}
		deltas[i] = ticks
		totalTicks += uint64(ticks)
	}
	lastDelta := uint32(mp4VideoTimescale / 30)
	if n > 1 {
		lastDelta = deltas[n-2]
	}
	deltas[n-1] = lastDelta
	totalTicks += uint64(lastDelta)
	videoDurationMs := int64(math.Round(float64(totalTicks) * float64(mp4MovieTimescale) / float64(mp4VideoTimescale)))

	// ---- audio timing ----
	var totalAudioFrames uint64
	if hasAudio {
		for _, s := range r.audioSamples {
			totalAudioFrames += uint64(s.frames)
		}
	}
	audioDurationMs := int64(0)
	if hasAudio {
		audioDurationMs = int64(math.Round(float64(totalAudioFrames) * float64(mp4MovieTimescale) / float64(mp4AudioTimescale)))
	}
	durationMs := videoDurationMs
	if audioDurationMs > durationMs {
		durationMs = audioDurationMs
	}

	mvhd := makeFullBox([]byte("mvhd"), 0, 0, buildMvhdPayload(uint32(durationMs)))
	videoTrak := buildVideoTrak(r, deltas, totalTicks, uint32(videoDurationMs))
	children := [][]byte{mvhd, videoTrak}
	if hasAudio {
		audioTrak := buildAudioTrak(r, totalAudioFrames, uint32(audioDurationMs), audioOffset)
		children = append(children, audioTrak)
	}
	moov := makeBox([]byte("moov"), children...)
	return moov, durationMs, nil
}

func buildVideoTrak(r *mp4Recorder, deltas []uint32, totalTicks uint64, durationMs uint32) []byte {
	n := len(r.samples)
	tkhd := buildTkhd(1, durationMs, 0, r.width, r.height)
	mdhd := buildMdhd(mp4VideoTimescale, uint32(totalTicks))
	hdlr := buildHdlr([]byte("vide"), "VideoHandler")
	vmhd := makeFullBox([]byte("vmhd"), 0, 1, make([]byte, 8))
	dinf := buildDinf()

	stsdPayload := make([]byte, 4)
	binary.BigEndian.PutUint32(stsdPayload, 1)
	stsdPayload = append(stsdPayload, buildAVC1Entry(r.width, r.height, r.sps, r.pps)...)
	stsd := makeFullBox([]byte("stsd"), 0, 0, stsdPayload)

	stts := makeSttsBox(deltas)

	var syncSamples []uint32
	for i, s := range r.samples {
		if s.sync {
			syncSamples = append(syncSamples, uint32(i+1))
		}
	}
	if len(syncSamples) == 0 {
		syncSamples = append(syncSamples, 1)
	}
	stssPayload := make([]byte, 4)
	binary.BigEndian.PutUint32(stssPayload, uint32(len(syncSamples)))
	var b4 [4]byte
	for _, idx := range syncSamples {
		binary.BigEndian.PutUint32(b4[:], idx)
		stssPayload = append(stssPayload, b4[:]...)
	}
	stss := makeFullBox([]byte("stss"), 0, 0, stssPayload)

	sizes := make([]uint32, n)
	for i, s := range r.samples {
		sizes[i] = s.size
	}
	stbl := makeBox([]byte("stbl"),
		stsd,
		stts,
		stss,
		buildStscOneChunk(uint32(n)),
		makeStszBox(sizes),
		buildChunkOffsetBox(uint64(len(buildFtypBox())+16)),
	)
	minf := makeBox([]byte("minf"), vmhd, dinf, stbl)
	mdia := makeBox([]byte("mdia"), mdhd, hdlr, minf)
	return makeBox([]byte("trak"), tkhd, mdia)
}

func buildAudioTrak(r *mp4Recorder, totalFrames uint64, durationMs uint32, audioOffset uint64) []byte {
	n := len(r.audioSamples)
	tkhd := buildTkhd(2, durationMs, 0x0100, 0, 0)
	mdhd := buildMdhd(mp4AudioTimescale, uint32(totalFrames))
	hdlr := buildHdlr([]byte("soun"), "SoundHandler")
	smhd := makeFullBox([]byte("smhd"), 0, 0, make([]byte, 4))
	dinf := buildDinf()

	stsdPayload := make([]byte, 4)
	binary.BigEndian.PutUint32(stsdPayload, 1)
	stsdPayload = append(stsdPayload, buildSowtEntry()...)
	stsd := makeFullBox([]byte("stsd"), 0, 0, stsdPayload)

	deltas := make([]uint32, n)
	sizes := make([]uint32, n)
	for i, s := range r.audioSamples {
		deltas[i] = s.frames
		sizes[i] = s.size
	}
	stbl := makeBox([]byte("stbl"),
		stsd,
		makeSttsBox(deltas),
		buildStscOneChunk(uint32(n)),
		makeStszBox(sizes),
		buildChunkOffsetBox(audioOffset),
	)
	minf := makeBox([]byte("minf"), smhd, dinf, stbl)
	mdia := makeBox([]byte("mdia"), mdhd, hdlr, minf)
	return makeBox([]byte("trak"), tkhd, mdia)
}

func buildTkhd(trackID uint32, durationMs uint32, volume uint16, width, height int) []byte {
	p := make([]byte, 0, 84)
	p = append(p, make([]byte, 8)...) // creation/modification
	var b4 [4]byte
	binary.BigEndian.PutUint32(b4[:], trackID)
	p = append(p, b4[:]...)
	p = append(p, make([]byte, 4)...) // reserved
	binary.BigEndian.PutUint32(b4[:], durationMs)
	p = append(p, b4[:]...)
	p = append(p, make([]byte, 8)...) // reserved
	p = append(p, 0, 0, 0, 0)         // layer, alternate_group
	var b2 [2]byte
	binary.BigEndian.PutUint16(b2[:], volume)
	p = append(p, b2[:]...)
	p = append(p, 0, 0) // reserved
	p = appendIdentityMatrix(p)
	for _, dim := range []int{width, height} {
		if dim > 0 {
			binary.BigEndian.PutUint32(b4[:], uint32(dim)<<16)
			p = append(p, b4[:]...)
		} else {
			p = append(p, make([]byte, 4)...)
		}
	}
	return makeFullBox([]byte("tkhd"), 0, 0x000007, p)
}

func buildMdhd(timescale, duration uint32) []byte {
	p := make([]byte, 0, 24)
	p = append(p, make([]byte, 8)...)
	var b4 [4]byte
	binary.BigEndian.PutUint32(b4[:], timescale)
	p = append(p, b4[:]...)
	binary.BigEndian.PutUint32(b4[:], duration)
	p = append(p, b4[:]...)
	p = append(p, 0x55, 0xc4, 0, 0)
	return makeFullBox([]byte("mdhd"), 0, 0, p)
}

func buildHdlr(handlerType []byte, name string) []byte {
	p := make([]byte, 0, 24+len(name))
	p = append(p, make([]byte, 4)...)
	p = append(p, handlerType...)
	p = append(p, make([]byte, 12)...)
	p = append(p, []byte(name)...)
	p = append(p, 0)
	return makeFullBox([]byte("hdlr"), 0, 0, p)
}

func buildDinf() []byte {
	urlBox := makeFullBox([]byte("url "), 0, 1, nil)
	drefPayload := make([]byte, 4)
	binary.BigEndian.PutUint32(drefPayload, 1)
	drefPayload = append(drefPayload, urlBox...)
	dref := makeFullBox([]byte("dref"), 0, 0, drefPayload)
	return makeBox([]byte("dinf"), dref)
}

func makeSttsBox(deltas []uint32) []byte {
	type runEntry struct {
		count, delta uint32
	}
	runs := make([]runEntry, 0, 16)
	for _, d := range deltas {
		if len(runs) > 0 && runs[len(runs)-1].delta == d {
			runs[len(runs)-1].count++
		} else {
			runs = append(runs, runEntry{count: 1, delta: d})
		}
	}
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, uint32(len(runs)))
	var b4 [4]byte
	for _, run := range runs {
		binary.BigEndian.PutUint32(b4[:], run.count)
		payload = append(payload, b4[:]...)
		binary.BigEndian.PutUint32(b4[:], run.delta)
		payload = append(payload, b4[:]...)
	}
	return makeFullBox([]byte("stts"), 0, 0, payload)
}

func buildStscOneChunk(sampleCount uint32) []byte {
	payload := make([]byte, 16)
	binary.BigEndian.PutUint32(payload[0:4], 1)
	binary.BigEndian.PutUint32(payload[4:8], 1)
	binary.BigEndian.PutUint32(payload[8:12], sampleCount)
	binary.BigEndian.PutUint32(payload[12:16], 1)
	return makeFullBox([]byte("stsc"), 0, 0, payload)
}

func makeStszBox(sizes []uint32) []byte {
	payload := make([]byte, 8)
	binary.BigEndian.PutUint32(payload[0:4], 0)
	binary.BigEndian.PutUint32(payload[4:8], uint32(len(sizes)))
	var b4 [4]byte
	for _, size := range sizes {
		binary.BigEndian.PutUint32(b4[:], size)
		payload = append(payload, b4[:]...)
	}
	return makeFullBox([]byte("stsz"), 0, 0, payload)
}

func buildChunkOffsetBox(offset uint64) []byte {
	if offset <= math.MaxUint32 {
		payload := make([]byte, 8)
		binary.BigEndian.PutUint32(payload[0:4], 1)
		binary.BigEndian.PutUint32(payload[4:8], uint32(offset))
		return makeFullBox([]byte("stco"), 0, 0, payload)
	}
	payload := make([]byte, 12)
	binary.BigEndian.PutUint32(payload[0:4], 1)
	binary.BigEndian.PutUint64(payload[4:12], offset)
	return makeFullBox([]byte("co64"), 0, 0, payload)
}

func buildSowtEntry() []byte {
	// QuickTime/ISO AudioSampleEntry v0 with sowt = 16-bit little-endian PCM.
	p := make([]byte, 0, 36)
	p = append(p, make([]byte, 6)...)
	p = append(p, 0, 1)               // data_reference_index = 1
	p = append(p, make([]byte, 8)...) // version, revision, vendor
	var b2 [2]byte
	binary.BigEndian.PutUint16(b2[:], 2) // channel count
	p = append(p, b2[:]...)
	binary.BigEndian.PutUint16(b2[:], 16) // sample size bits
	p = append(p, b2[:]...)
	p = append(p, 0, 0, 0, 0) // pre_defined + reserved
	var sr [4]byte
	binary.BigEndian.PutUint32(sr[:], uint32(mp4AudioTimescale)<<16)
	p = append(p, sr[:]...)
	return makeBox([]byte("sowt"), p)
}

func writeZeroBytes(f *os.File, n int) error {
	if n <= 0 {
		return nil
	}
	const chunk = 32 * 1024
	buf := make([]byte, chunk)
	for n > 0 {
		size := n
		if size > chunk {
			size = chunk
		}
		if _, err := f.Write(buf[:size]); err != nil {
			return err
		}
		n -= size
	}
	return nil
}

func buildMvhdPayload(durationMs uint32) []byte {
	p := make([]byte, 0, 96)
	p = append(p, make([]byte, 8)...) // creation/modification
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], mp4MovieTimescale)
	p = append(p, b[:]...)
	binary.BigEndian.PutUint32(b[:], durationMs)
	p = append(p, b[:]...)
	binary.BigEndian.PutUint32(b[:], 0x00010000) // rate 1.0
	p = append(p, b[:]...)
	p = append(p, 0x01, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) // volume + reserved
	p = appendIdentityMatrix(p)
	p = append(p, make([]byte, 24)...)  // pre_defined
	binary.BigEndian.PutUint32(b[:], 2) // next_track_ID
	p = append(p, b[:]...)
	return p
}

func appendIdentityMatrix(p []byte) []byte {
	matrix := []uint32{0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000}
	var b [4]byte
	for _, v := range matrix {
		binary.BigEndian.PutUint32(b[:], v)
		p = append(p, b[:]...)
	}
	return p
}

func buildAVC1Entry(width, height int, sps, pps []byte) []byte {
	// VisualSampleEntry
	p := make([]byte, 0, 120)
	p = append(p, make([]byte, 6)...)
	p = append(p, 0, 1) // data_reference_index = 1
	p = append(p, make([]byte, 16)...)
	var b [2]byte
	binary.BigEndian.PutUint16(b[:], uint16(width))
	p = append(p, b[:]...)
	binary.BigEndian.PutUint16(b[:], uint16(height))
	p = append(p, b[:]...)
	p = append(p, 0x00, 0x48, 0x00, 0x00) // horizresolution 72dpi
	p = append(p, 0x00, 0x48, 0x00, 0x00) // vertresolution 72dpi
	p = append(p, make([]byte, 4)...)     // reserved
	binary.BigEndian.PutUint16(b[:], 1)   // frame_count
	p = append(p, b[:]...)
	p = append(p, make([]byte, 32)...)       // compressorname
	binary.BigEndian.PutUint16(b[:], 0x0018) // depth 24
	p = append(p, b[:]...)
	p = append(p, 0xff, 0xff) // pre_defined = -1
	p = append(p, buildAvcCBox(sps, pps)...)
	return makeBox([]byte("avc1"), p)
}

func buildAvcCBox(sps, pps []byte) []byte {
	profile := byte(0x42)
	compat := byte(0x00)
	level := byte(0x1f)
	if len(sps) >= 4 {
		profile = sps[1]
		compat = sps[2]
		level = sps[3]
	}
	payload := []byte{
		1, profile, compat, level,
		0xff, // lengthSizeMinusOne = 3 (4-byte lengths)
		0xe1, // one SPS
	}
	var len2 [2]byte
	binary.BigEndian.PutUint16(len2[:], uint16(len(sps)))
	payload = append(payload, len2[:]...)
	payload = append(payload, sps...)
	payload = append(payload, 1) // one PPS
	binary.BigEndian.PutUint16(len2[:], uint16(len(pps)))
	payload = append(payload, len2[:]...)
	payload = append(payload, pps...)
	return makeBox([]byte("avcC"), payload)
}

func makeBox(typ []byte, payload ...[]byte) []byte {
	total := 8
	for _, p := range payload {
		total += len(p)
	}
	out := make([]byte, total)
	binary.BigEndian.PutUint32(out[0:4], uint32(total))
	copy(out[4:8], typ)
	off := 8
	for _, p := range payload {
		copy(out[off:], p)
		off += len(p)
	}
	return out
}

func makeFullBox(typ []byte, version byte, flags uint32, payload []byte) []byte {
	full := make([]byte, 4+len(payload))
	full[0] = version
	full[1] = byte(flags >> 16)
	full[2] = byte(flags >> 8)
	full[3] = byte(flags)
	copy(full[4:], payload)
	return makeBox(typ, full)
}

// splitAnnexB extracts NAL units from an Annex-B byte stream. If the payload is
// already AVCC (4-byte length prefixed), it falls back to parsing those lengths.
func splitAnnexB(data []byte) [][]byte {
	if len(data) == 0 {
		return nil
	}
	// Locate Annex-B start codes.
	type span struct{ start, end int }
	var codes []int
	for i := 0; i+3 <= len(data); i++ {
		if data[i] == 0 && data[i+1] == 0 {
			if i+2 < len(data) && data[i+2] == 1 {
				codes = append(codes, i)
				i += 2
			} else if i+3 < len(data) && data[i+2] == 0 && data[i+3] == 1 {
				codes = append(codes, i)
				i += 3
			}
		}
	}
	if len(codes) > 0 {
		var nals [][]byte
		for idx, c := range codes {
			prefix := 3
			if c+3 < len(data) && data[c+2] == 0 && data[c+3] == 1 {
				prefix = 4
			}
			start := c + prefix
			end := len(data)
			if idx+1 < len(codes) {
				end = codes[idx+1]
			}
			if end > start {
				nal := data[start:end]
				// Trim trailing zero padding before next start code.
				for len(nal) > 0 && nal[len(nal)-1] == 0 {
					nal = nal[:len(nal)-1]
				}
				if len(nal) > 0 {
					nals = append(nals, nal)
				}
			}
		}
		return nals
	}
	// Fallback: 4-byte length-prefixed AVCC.
	var nals [][]byte
	off := 0
	for off+4 <= len(data) {
		n := int(binary.BigEndian.Uint32(data[off : off+4]))
		if n <= 0 || off+4+n > len(data) {
			return nil
		}
		nals = append(nals, data[off+4:off+4+n])
		off += 4 + n
	}
	return nals
}

func annexBToAVCC(data []byte) (out []byte, hasIDR bool, err error) {
	nals := splitAnnexB(data)
	if len(nals) == 0 {
		return nil, false, errors.New("empty H.264 packet")
	}
	total := 0
	for _, nal := range nals {
		total += 4 + len(nal)
		if len(nal) > 0 && (nal[0]&0x1f) == 5 {
			hasIDR = true
		}
	}
	out = make([]byte, 0, total)
	var len4 [4]byte
	for _, nal := range nals {
		binary.BigEndian.PutUint32(len4[:], uint32(len(nal)))
		out = append(out, len4[:]...)
		out = append(out, nal...)
	}
	return out, hasIDR, nil
}
