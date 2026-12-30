package mirrorproto

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
)

const (
	// CodecIDH264 is the 4-byte ASCII codec identifier ("h264") sent by scrcpy-server.
	CodecIDH264 uint32 = 0x68323634

	// Video packet header flag bits (scrcpy v5.2 Streamer.java).
	PacketFlagSession  uint64 = 1 << 63
	PacketFlagConfig   uint64 = 1 << 62
	PacketFlagKeyFrame uint64 = 1 << 61
	PacketPTSMask      uint64 = ^(PacketFlagSession | PacketFlagConfig | PacketFlagKeyFrame)

	// Maximum single video packet size accepted from scrcpy-server (16 MiB).
	MaxVideoPacketBytes = 16 << 20

	// scrcpy v5.2 control message types (ControlMessage.java).
	TypeInjectKeycode     byte = 0
	TypeInjectText        byte = 1
	TypeInjectTouchEvent  byte = 2
	TypeInjectScrollEvent byte = 3
	TypeBackOrScreenOn    byte = 4
	TypeSetDisplayPower   byte = 10
	TypeRotateDevice      byte = 11
	TypeResetVideo        byte = 17
	TypeScanFile          byte = 22

	// Android MotionEvent / KeyEvent actions.
	ActionDown byte = 0
	ActionUp   byte = 1
	ActionMove byte = 2

	// PointerIDMouse (-1) and PointerIDGenericFinger (-2) from scrcpy Pointer.java.
	PointerIDMouse         int64 = -1
	PointerIDGenericFinger int64 = -2

	// MaxInjectTextBytes matches scrcpy ControlMessageReader.INJECT_TEXT_MAX_LENGTH.
	MaxInjectTextBytes = 300
)

// VideoHandshake holds the initial metadata read from scrcpy-server's video socket.
type VideoHandshake struct {
	DeviceName string
	CodecID    uint32
}

// PacketKind classifies a packet read from scrcpy-server's video stream.
type PacketKind uint8

const (
	PacketKindSession  PacketKind = 1
	PacketKindConfig   PacketKind = 2
	PacketKindKeyFrame PacketKind = 3
	PacketKindDelta    PacketKind = 4
)

// VideoPacket is a parsed packet from scrcpy-server v5.2's video stream.
type VideoPacket struct {
	Kind           PacketKind
	Width          uint32
	Height         uint32
	IsClientResize bool
	PTSUs          uint64
	Data           []byte
}

// ReadVideoHandshake reads the dummy byte (if expectDummy), 64-byte device name,
// and 4-byte codec ID from the scrcpy-server v5.2 video socket.
func ReadVideoHandshake(r io.Reader, expectDummy bool) (VideoHandshake, error) {
	if expectDummy {
		var dummy [1]byte
		if _, err := io.ReadFull(r, dummy[:]); err != nil {
			return VideoHandshake{}, fmt.Errorf("read dummy byte: %w", err)
		}
	}
	var nameBuf [64]byte
	if _, err := io.ReadFull(r, nameBuf[:]); err != nil {
		return VideoHandshake{}, fmt.Errorf("read device meta: %w", err)
	}
	name := string(bytes.TrimRight(nameBuf[:], "\x00"))

	var codecBuf [4]byte
	if _, err := io.ReadFull(r, codecBuf[:]); err != nil {
		return VideoHandshake{}, fmt.Errorf("read video codec header: %w", err)
	}
	codecID := binary.BigEndian.Uint32(codecBuf[:])
	if codecID == 0 {
		return VideoHandshake{}, errors.New("scrcpy-server disabled the video stream")
	}
	if codecID == 1 {
		return VideoHandshake{}, errors.New("scrcpy-server reported a video configuration error")
	}
	return VideoHandshake{
		DeviceName: name,
		CodecID:    codecID,
	}, nil
}

// ReadVideoPacket reads a single scrcpy v5.2 video stream packet (either a 12-byte
// session dimension header or a 12-byte frame header followed by H.264 payload bytes).
func ReadVideoPacket(r io.Reader) (VideoPacket, error) {
	var hdr [12]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return VideoPacket{}, err
	}
	ptsAndFlags := binary.BigEndian.Uint64(hdr[0:8])
	if ptsAndFlags&PacketFlagSession != 0 {
		flags := binary.BigEndian.Uint32(hdr[0:4])
		width := binary.BigEndian.Uint32(hdr[4:8])
		height := binary.BigEndian.Uint32(hdr[8:12])
		return VideoPacket{
			Kind:           PacketKindSession,
			Width:          width,
			Height:         height,
			IsClientResize: (flags & 1) != 0,
		}, nil
	}

	size := binary.BigEndian.Uint32(hdr[8:12])
	if size > MaxVideoPacketBytes {
		return VideoPacket{}, fmt.Errorf("video packet size %d exceeds max %d", size, MaxVideoPacketBytes)
	}
	data := make([]byte, size)
	if size > 0 {
		if _, err := io.ReadFull(r, data); err != nil {
			return VideoPacket{}, err
		}
	}

	kind := PacketKindDelta
	var pts uint64
	if ptsAndFlags&PacketFlagConfig != 0 {
		kind = PacketKindConfig
	} else {
		pts = ptsAndFlags & PacketPTSMask
		if ptsAndFlags&PacketFlagKeyFrame != 0 {
			kind = PacketKindKeyFrame
		}
	}

	return VideoPacket{
		Kind:  kind,
		PTSUs: pts,
		Data:  data,
	}, nil
}

// EncodeKeycode encodes a scrcpy TYPE_INJECT_KEYCODE control message (14 bytes).
func EncodeKeycode(action byte, keycode, repeat, metaState int32) []byte {
	buf := make([]byte, 14)
	buf[0] = TypeInjectKeycode
	buf[1] = action
	binary.BigEndian.PutUint32(buf[2:6], uint32(keycode))
	binary.BigEndian.PutUint32(buf[6:10], uint32(repeat))
	binary.BigEndian.PutUint32(buf[10:14], uint32(metaState))
	return buf
}

// EncodeText encodes a scrcpy TYPE_INJECT_TEXT control message.
func EncodeText(text string) ([]byte, error) {
	b := []byte(text)
	if len(b) == 0 {
		return nil, errors.New("empty text")
	}
	if len(b) > MaxInjectTextBytes {
		b = b[:MaxInjectTextBytes]
	}
	buf := make([]byte, 5+len(b))
	buf[0] = TypeInjectText
	binary.BigEndian.PutUint32(buf[1:5], uint32(len(b)))
	copy(buf[5:], b)
	return buf, nil
}

// EncodeTouch encodes a scrcpy TYPE_INJECT_TOUCH_EVENT control message (32 bytes).
func EncodeTouch(action byte, pointerID int64, x, y int32, screenW, screenH uint16, pressure float32, actionButton, buttons int32) []byte {
	if x < 0 {
		x = 0
	}
	if y < 0 {
		y = 0
	}
	if screenW > 0 && x >= int32(screenW) {
		x = int32(screenW) - 1
	}
	if screenH > 0 && y >= int32(screenH) {
		y = int32(screenH) - 1
	}

	buf := make([]byte, 32)
	buf[0] = TypeInjectTouchEvent
	buf[1] = action
	binary.BigEndian.PutUint64(buf[2:10], uint64(pointerID))
	binary.BigEndian.PutUint32(buf[10:14], uint32(x))
	binary.BigEndian.PutUint32(buf[14:18], uint32(y))
	binary.BigEndian.PutUint16(buf[18:20], screenW)
	binary.BigEndian.PutUint16(buf[20:22], screenH)
	binary.BigEndian.PutUint16(buf[22:24], floatToU16FixedPoint(pressure))
	binary.BigEndian.PutUint32(buf[24:28], uint32(actionButton))
	binary.BigEndian.PutUint32(buf[28:32], uint32(buttons))
	return buf
}

// EncodeScroll encodes a scrcpy TYPE_INJECT_SCROLL_EVENT control message (21 bytes).
// hScroll and vScroll are in [-16, 16] (clamped).
func EncodeScroll(x, y int32, screenW, screenH uint16, hScroll, vScroll float32, buttons int32) []byte {
	buf := make([]byte, 21)
	buf[0] = TypeInjectScrollEvent
	binary.BigEndian.PutUint32(buf[1:5], uint32(x))
	binary.BigEndian.PutUint32(buf[5:9], uint32(y))
	binary.BigEndian.PutUint16(buf[9:11], screenW)
	binary.BigEndian.PutUint16(buf[11:13], screenH)
	binary.BigEndian.PutUint16(buf[13:15], uint16(floatToI16FixedPoint(hScroll/16.0)))
	binary.BigEndian.PutUint16(buf[15:17], uint16(floatToI16FixedPoint(vScroll/16.0)))
	binary.BigEndian.PutUint32(buf[17:21], uint32(buttons))
	return buf
}

// EncodeBackOrScreenOn encodes a scrcpy TYPE_BACK_OR_SCREEN_ON control message (2 bytes).
func EncodeBackOrScreenOn(action byte) []byte {
	return []byte{TypeBackOrScreenOn, action}
}

// EncodeSetDisplayPower encodes a scrcpy TYPE_SET_DISPLAY_POWER control message (2 bytes).
// Passing on=false turns off the physical phone display while mirroring remains live.
func EncodeSetDisplayPower(on bool) []byte {
	v := byte(0)
	if on {
		v = 1
	}
	return []byte{TypeSetDisplayPower, v}
}

// EncodeRotateDevice encodes a scrcpy TYPE_ROTATE_DEVICE control message (1 byte).
func EncodeRotateDevice() []byte {
	return []byte{TypeRotateDevice}
}

// EncodeScanFile encodes a scrcpy TYPE_SCAN_FILE control message.
func EncodeScanFile(remotePath string) ([]byte, error) {
	b := []byte(remotePath)
	if len(b) == 0 || len(b) > 4096 {
		return nil, errors.New("invalid scan file path length")
	}
	buf := make([]byte, 5+len(b))
	buf[0] = TypeScanFile
	binary.BigEndian.PutUint32(buf[1:5], uint32(len(b)))
	copy(buf[5:], b)
	return buf, nil
}

// EncodeWSFrame builds the compact binary WebSocket frame sent from usbmode-mirror-helper to the UI:
// - Session:  [1, width(u32), height(u32)] (9 bytes)
// - Config:   [2, payload...]
// - KeyFrame: [3, ptsUs(u64), payload...]
// - Delta:    [4, ptsUs(u64), payload...]
func EncodeWSFrame(pkt VideoPacket) []byte {
	switch pkt.Kind {
	case PacketKindSession:
		out := make([]byte, 9)
		out[0] = byte(PacketKindSession)
		binary.BigEndian.PutUint32(out[1:5], pkt.Width)
		binary.BigEndian.PutUint32(out[5:9], pkt.Height)
		return out
	case PacketKindConfig:
		out := make([]byte, 1+len(pkt.Data))
		out[0] = byte(PacketKindConfig)
		copy(out[1:], pkt.Data)
		return out
	default:
		out := make([]byte, 9+len(pkt.Data))
		out[0] = byte(pkt.Kind)
		binary.BigEndian.PutUint64(out[1:9], pkt.PTSUs)
		copy(out[9:], pkt.Data)
		return out
	}
}

func floatToU16FixedPoint(v float32) uint16 {
	if v <= 0 {
		return 0
	}
	if v >= 1 {
		return 0xFFFF
	}
	return uint16(math.Round(float64(v) * 65535.0))
}

func floatToI16FixedPoint(v float32) int16 {
	if v <= -1 {
		return -32768
	}
	if v >= 1 {
		return 32767
	}
	return int16(math.Round(float64(v) * 32767.0))
}
