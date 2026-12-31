package mirrorproto

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestReadVideoHandshakeAndPackets(t *testing.T) {
	var wire bytes.Buffer
	// Dummy byte
	wire.WriteByte(0x00)
	// 64-byte device name
	var name [64]byte
	copy(name[:], "Pixel 8 Pro")
	wire.Write(name[:])
	// 4-byte codec ID ("h264")
	var codec [4]byte
	binary.BigEndian.PutUint32(codec[:], CodecIDH264)
	wire.Write(codec[:])

	// 1. Session meta packet (1080x2400)
	var sess [12]byte
	binary.BigEndian.PutUint32(sess[0:4], uint32(PacketFlagSession>>32))
	binary.BigEndian.PutUint32(sess[4:8], 1080)
	binary.BigEndian.PutUint32(sess[8:12], 2400)
	wire.Write(sess[:])

	// 2. Config packet (SPS/PPS)
	cfgPayload := []byte{0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e}
	var cfgHdr [12]byte
	binary.BigEndian.PutUint64(cfgHdr[0:8], PacketFlagConfig)
	binary.BigEndian.PutUint32(cfgHdr[8:12], uint32(len(cfgPayload)))
	wire.Write(cfgHdr[:])
	wire.Write(cfgPayload)

	// 3. Keyframe packet (pts = 123456)
	kfPayload := []byte{0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84}
	var kfHdr [12]byte
	binary.BigEndian.PutUint64(kfHdr[0:8], PacketFlagKeyFrame|123456)
	binary.BigEndian.PutUint32(kfHdr[8:12], uint32(len(kfPayload)))
	wire.Write(kfHdr[:])
	wire.Write(kfPayload)

	hs, err := ReadVideoHandshake(&wire, true)
	if err != nil {
		t.Fatalf("ReadVideoHandshake: %v", err)
	}
	if hs.DeviceName != "Pixel 8 Pro" || hs.CodecID != CodecIDH264 {
		t.Fatalf("unexpected handshake: %+v", hs)
	}

	p1, err := ReadVideoPacket(&wire)
	if err != nil {
		t.Fatalf("ReadVideoPacket session: %v", err)
	}
	if p1.Kind != PacketKindSession || p1.Width != 1080 || p1.Height != 2400 {
		t.Fatalf("unexpected session packet: %+v", p1)
	}

	p2, err := ReadVideoPacket(&wire)
	if err != nil {
		t.Fatalf("ReadVideoPacket config: %v", err)
	}
	if p2.Kind != PacketKindConfig || !bytes.Equal(p2.Data, cfgPayload) {
		t.Fatalf("unexpected config packet: %+v", p2)
	}

	p3, err := ReadVideoPacket(&wire)
	if err != nil {
		t.Fatalf("ReadVideoPacket keyframe: %v", err)
	}
	if p3.Kind != PacketKindKeyFrame || p3.PTSUs != 123456 || !bytes.Equal(p3.Data, kfPayload) {
		t.Fatalf("unexpected keyframe packet: %+v", p3)
	}
}

func TestControlMessageEncoding(t *testing.T) {
	touch := EncodeTouch(ActionDown, PointerIDMouse, 500, 900, 1080, 2400, 1.0, 1, 1)
	if len(touch) != 32 || touch[0] != TypeInjectTouchEvent || touch[1] != ActionDown {
		t.Fatalf("unexpected touch frame: len=%d type=%d", len(touch), touch[0])
	}
	if got := binary.BigEndian.Uint16(touch[22:24]); got != 0xFFFF {
		t.Fatalf("pressure fixed-point = 0x%x, want 0xFFFF", got)
	}

	key := EncodeKeycode(ActionDown, 3, 0, 0)
	if len(key) != 14 || key[0] != TypeInjectKeycode {
		t.Fatalf("unexpected key frame: len=%d", len(key))
	}

	txt, err := EncodeText("hello")
	if err != nil || len(txt) != 10 || txt[0] != TypeInjectText {
		t.Fatalf("unexpected text frame: len=%d err=%v", len(txt), err)
	}

	scan, err := EncodeScanFile("/storage/emulated/0/DCIM/Camera/clip.mp4")
	if err != nil || scan[0] != TypeScanFile {
		t.Fatalf("unexpected scan frame: err=%v", err)
	}

	off := EncodeSetDisplayPower(false)
	on := EncodeSetDisplayPower(true)
	if len(off) != 2 || off[0] != TypeSetDisplayPower || off[1] != 0 {
		t.Fatalf("unexpected display power off frame: %v", off)
	}
	if len(on) != 2 || on[0] != TypeSetDisplayPower || on[1] != 1 {
		t.Fatalf("unexpected display power on frame: %v", on)
	}
}

func TestClipboardAudioAndStartAppEncoders(t *testing.T) {
	get := EncodeGetClipboard(1)
	if got := []byte{0x08, 0x01}; !bytes.Equal(get, got) {
		t.Fatalf("EncodeGetClipboard = %x, want %x", get, got)
	}
	set, err := EncodeSetClipboard(42, "hello ✓", true)
	if err != nil {
		t.Fatalf("EncodeSetClipboard: %v", err)
	}
	if set[0] != TypeSetClipboard || binary.BigEndian.Uint64(set[1:9]) != 42 || set[9] != 1 {
		t.Fatalf("unexpected clipboard header: %x", set[:14])
	}
	if binary.BigEndian.Uint32(set[10:14]) != uint32(len("hello ✓")) || string(set[14:]) != "hello ✓" {
		t.Fatalf("unexpected clipboard payload: %q", set[14:])
	}
	if got := EncodeCameraZoomIn(); !bytes.Equal(got, []byte{TypeCameraZoomIn}) {
		t.Fatalf("EncodeCameraZoomIn = %x", got)
	}
	if got := EncodeCameraZoomOut(); !bytes.Equal(got, []byte{TypeCameraZoomOut}) {
		t.Fatalf("EncodeCameraZoomOut = %x", got)
	}
	if got := EncodeCameraSetTorch(true); !bytes.Equal(got, []byte{TypeCameraSetTorch, 1}) {
		t.Fatalf("EncodeCameraSetTorch = %x", got)
	}
	start, err := EncodeStartApp("com.zhiliaoapp.musically")
	if err != nil || start[0] != 16 || int(start[1]) != len("com.zhiliaoapp.musically") || string(start[2:]) != "com.zhiliaoapp.musically" {
		t.Fatalf("EncodeStartApp = %x, %v", start, err)
	}

	// Audio handshake + raw PCM package.
	codec, err := ReadAudioHandshake(bytes.NewReader([]byte{0x00, 'r', 'a', 'w'}))
	if err != nil || codec != AudioCodecRaw {
		t.Fatalf("ReadAudioHandshake = %x, %v", codec, err)
	}
	payload := []byte{0x01, 0x00, 0x02, 0x00}
	hdr := make([]byte, 12)
	hdr[7] = 0x40 // arbitrary PTS bits (not CONFIG/KEY flags)
	binary.BigEndian.PutUint32(hdr[8:12], uint32(len(payload)))
	got, err := ReadAudioPacket(bytes.NewReader(append(hdr, payload...)))
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("ReadAudioPacket = %x, %v", got, err)
	}

	audioFrame := EncodeWSAudioFrame(payload)
	if audioFrame[0] != WSKindAudio || !bytes.Equal(audioFrame[1:], payload) {
		t.Fatalf("EncodeWSAudioFrame = %x", audioFrame)
	}
	clipFrame := EncodeWSClipboardFrame("abc")
	if clipFrame[0] != WSKindClipboard || string(clipFrame[1:]) != "abc" {
		t.Fatalf("EncodeWSClipboardFrame = %x", clipFrame)
	}
}
