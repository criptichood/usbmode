package mirror

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func testAnnexB(nalType byte, payload ...byte) []byte {
	out := []byte{0, 0, 0, 1, nalType}
	return append(out, payload...)
}

func findBox(data []byte, typ string) []byte {
	off := 0
	for off+8 <= len(data) {
		size := uint64(binary.BigEndian.Uint32(data[off : off+4]))
		header := 8
		if size == 1 {
			if off+16 > len(data) {
				return nil
			}
			size = binary.BigEndian.Uint64(data[off+8 : off+16])
			header = 16
		} else if size == 0 {
			size = uint64(len(data) - off)
		}
		if size < uint64(header) || uint64(off)+size > uint64(len(data)) {
			return nil
		}
		if string(data[off+4:off+8]) == typ {
			return data[off : off+int(size)]
		}
		off += int(size)
	}
	return nil
}

func iterBoxes(data []byte, visit func(typ string, payload []byte, box []byte) bool) bool {
	off := 0
	for off+8 <= len(data) {
		size := uint64(binary.BigEndian.Uint32(data[off : off+4]))
		header := 8
		if size == 1 {
			if off+16 > len(data) {
				return false
			}
			size = binary.BigEndian.Uint64(data[off+8 : off+16])
			header = 16
		} else if size == 0 {
			size = uint64(len(data) - off)
		}
		if size < uint64(header) || uint64(off)+size > uint64(len(data)) {
			return false
		}
		typ := string(data[off+4 : off+8])
		box := data[off : off+int(size)]
		if visit(typ, data[off+header:off+int(size)], box) {
			return true
		}
		off += int(size)
	}
	return false
}

func findDeepBox(data []byte, typ string) []byte {
	var found []byte
	iterBoxes(data, func(t string, payload []byte, box []byte) bool {
		if t == typ {
			found = box
			return true
		}
		switch t {
		case "moov", "trak", "mdia", "minf", "stbl", "dinf":
			if sub := findDeepBox(payload, typ); sub != nil {
				found = sub
				return true
			}
		case "stsd":
			if len(payload) >= 8 {
				if sub := findDeepBox(payload[8:], typ); sub != nil {
					found = sub
					return true
				}
			}
		case "avc1":
			if len(payload) >= 78 {
				if sub := findDeepBox(payload[78:], typ); sub != nil {
					found = sub
					return true
				}
			}
		}
		return false
	})
	return found
}

func TestSplitAnnexBAndAVCCConversion(t *testing.T) {
	stream := append(testAnnexB(7, 0x42, 0xe0, 0x1f, 0xaa), testAnnexB(8, 0xce, 0x3c, 0x80)...)
	nals := splitAnnexB(stream)
	if len(nals) != 2 {
		t.Fatalf("splitAnnexB len = %d, want 2", len(nals))
	}
	key := testAnnexB(5, 0x88, 0x84, 0x21)
	avcc, hasIDR, err := annexBToAVCC(key)
	if err != nil || !hasIDR {
		t.Fatalf("annexBToAVCC err=%v hasIDR=%v", err, hasIDR)
	}
	if len(avcc) != 4+len(key)-4 {
		t.Fatalf("avcc len = %d", len(avcc))
	}
	if binary.BigEndian.Uint32(avcc[:4]) != uint32(len(key)-4) {
		t.Fatalf("avcc NAL length prefix = %d", binary.BigEndian.Uint32(avcc[:4]))
	}
}

func TestMP4RecorderWritesPlayableStructure(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "capture.mp4")
	config := append(testAnnexB(7, 0x67, 0x42, 0xc0, 0x29, 0xaa), testAnnexB(8, 0x68, 0xce, 0x3c, 0x80)...)
	rec, err := newMP4Recorder(target, 1280, 720, config)
	if err != nil {
		t.Fatalf("newMP4Recorder: %v", err)
	}
	// 2 frames at 30fps, starting mid-stream at 5s.
	rec.WritePacket(3, 5_000_000, testAnnexB(5, 0x88, 0x84, 0x21))
	rec.WritePacket(4, 5_033_333, testAnnexB(1, 0x9a, 0x01, 0x02))
	res, err := rec.Stop()
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if res.Path != target || res.Width != 1280 || res.Height != 720 || res.Format != "mp4" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.DurationMs < 60 || res.DurationMs > 70 {
		t.Fatalf("duration = %d ms, want ~67 (two 30fps frame slots)", res.DurationMs)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read recording: %v", err)
	}
	if len(data) != int(res.Bytes) {
		t.Fatalf("reported bytes %d != actual %d", res.Bytes, len(data))
	}
	if findBox(data, "ftyp") == nil || findBox(data, "mdat") == nil || findBox(data, "moov") == nil {
		t.Fatalf("missing required MP4 boxes")
	}
	mdat := findBox(data, "mdat")
	if mdat == nil || len(mdat) <= 16+4 {
		t.Fatalf("invalid mdat box")
	}
	moov := findBox(data, "moov")
	if findDeepBox(moov, "avcC") == nil {
		t.Fatalf("moov missing avcC config")
	}
	stsz := findDeepBox(moov, "stsz")
	if stsz == nil || binary.BigEndian.Uint32(stsz[16:20]) != 2 {
		t.Fatalf("stsz sample count not 2: %v", stsz)
	}
	stss := findDeepBox(moov, "stss")
	if stss == nil || binary.BigEndian.Uint32(stss[12:16]) != 1 {
		t.Fatalf("stss sync sample count not 1")
	}
	if _, err := os.Stat(target + ".part"); err == nil {
		t.Fatalf("temp file should be renamed away")
	}
}

func TestMP4RecorderRejectsEmptyAndDuplicate(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "empty.mp4")
	rec, err := newMP4Recorder(target, 640, 480, nil)
	if err != nil {
		t.Fatalf("newMP4Recorder: %v", err)
	}
	if _, err := rec.Stop(); err == nil {
		t.Fatalf("Stop without frames should fail")
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatalf("failed recording should not leave final file")
	}
	if err := os.WriteFile(target, []byte("existing"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := newMP4Recorder(target, 640, 480, nil); err == nil {
		t.Fatalf("existing target should be rejected")
	}
}

func TestManagerRecordingEndpoints(t *testing.T) {
	// A Manager with an attached recorder but no live scrcpy session exercises StopRecording.
	dir := t.TempDir()
	target := filepath.Join(dir, "api.mp4")
	config := append(testAnnexB(7, 0x67, 0x42, 0xc0, 0x29, 0xaa), testAnnexB(8, 0x68, 0xce, 0x3c, 0x80)...)
	rec, err := newMP4Recorder(target, 640, 480, config)
	if err != nil {
		t.Fatal(err)
	}
	rec.SeedKeyframe(1_000_000, testAnnexB(5, 0x88, 0x84, 0x21))
	rec.WritePacket(4, 1_033_333, testAnnexB(1, 0x9a, 0x01))
	sess := &activeSession{recorder: rec, recordPath: target, recordStart: 1000}
	mgr := &Manager{
		subscribers: make(map[*subscriber]struct{}),
		session:     sess,
	}
	st, _, err := mgr.StopRecording()
	if err != nil {
		t.Fatalf("StopRecording: %v", err)
	}
	if st.Recording {
		t.Fatalf("status still recording")
	}
	if mgr.LastRecording() == nil || mgr.LastRecording().Path != target {
		t.Fatalf("last recording not retained: %+v", mgr.LastRecording())
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("recording file missing: %v", err)
	}
}

func TestMP4RecorderMuxesMicrophoneAudio(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "with-audio.mp4")
	config := append(testAnnexB(7, 0x67, 0x42, 0xc0, 0x29, 0xaa), testAnnexB(8, 0x68, 0xce, 0x3c, 0x80)...)
	rec, err := newMP4Recorder(target, 1280, 720, config)
	if err != nil {
		t.Fatalf("newMP4Recorder: %v", err)
	}
	rec.SeedKeyframe(5_000_000, testAnnexB(5, 0x88, 0x84, 0x21))
	rec.SetAudioDelay(100 * 1e6) // 100ms -> 4800 frames of stereo 16-bit silence
	rec.WriteAudio(make([]byte, 4096))
	rec.WriteAudio(make([]byte, 4096))
	rec.WritePacket(4, 5_033_333, testAnnexB(1, 0x9a, 0x01, 0x02))
	res, err := rec.Stop()
	if err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if !res.HasAudio || res.Format != "mp4" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if res.DurationMs < 140 || res.DurationMs > 150 {
		t.Fatalf("duration = %d ms, want ~143 (audio longer than video)", res.DurationMs)
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	moov := findBox(data, "moov")
	if moov == nil {
		t.Fatal("moov missing")
	}
	if findDeepBox(moov, "sowt") == nil {
		t.Fatal("audio sample entry sowt missing")
	}
	if !bytes.Contains(moov, []byte("soun")) || !bytes.Contains(moov, []byte("SoundHandler")) {
		t.Fatal("audio handler soun/SoundHandler missing")
	}
	var trakCount int
	iterBoxes(moov[8:], func(typ string, _ []byte, _ []byte) bool {
		if typ == "trak" {
			trakCount++
		}
		return false
	})
	// iterBoxes only visits direct children, which includes both traks.
	if trakCount != 2 {
		t.Fatalf("trak count = %d, want 2", trakCount)
	}
}
