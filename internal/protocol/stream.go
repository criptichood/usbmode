package protocol

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
)

const (
	// StreamMagic distinguishes USBMode's 0-RTT binary stream protocol from SOCKS5 (0x05) and HTTP (ASCII).
	StreamMagic byte = 0x01

	CmdTCP byte = 0x01
	CmdUDP byte = 0x02

	AddrIPv4   byte = 0x01
	AddrDomain byte = 0x03
	AddrIPv6   byte = 0x04

	StatusOK   byte = 0x00
	StatusFail byte = 0x01

	// MaxUDPPayload is the maximum framed UDP packet size carried over a yamux stream.
	MaxUDPPayload = 65507
)

// WriteStreamHeader writes a USBMode direct stream request header (TCP or UDP).
func WriteStreamHeader(w io.Writer, cmd byte, host string, port uint16) error {
	var buf []byte
	buf = append(buf, StreamMagic, cmd)

	if ip := net.ParseIP(host); ip != nil {
		if ip4 := ip.To4(); ip4 != nil {
			buf = append(buf, AddrIPv4)
			buf = append(buf, ip4...)
		} else {
			buf = append(buf, AddrIPv6)
			buf = append(buf, ip.To16()...)
		}
	} else {
		if len(host) == 0 || len(host) > 255 {
			return fmt.Errorf("invalid host length: %d", len(host))
		}
		buf = append(buf, AddrDomain, byte(len(host)))
		buf = append(buf, host...)
	}

	var portBuf [2]byte
	binary.BigEndian.PutUint16(portBuf[:], port)
	buf = append(buf, portBuf[:]...)

	_, err := w.Write(buf)
	return err
}

// ReadStreamHeader reads a USBMode direct stream request header.
func ReadStreamHeader(r io.Reader) (cmd byte, host string, port uint16, err error) {
	var hdr [3]byte
	if _, err = io.ReadFull(r, hdr[:]); err != nil {
		return 0, "", 0, err
	}
	if hdr[0] != StreamMagic {
		return 0, "", 0, fmt.Errorf("unexpected stream magic: 0x%02x", hdr[0])
	}
	cmd = hdr[1]
	atyp := hdr[2]

	switch atyp {
	case AddrIPv4:
		var b [4]byte
		if _, err = io.ReadFull(r, b[:]); err != nil {
			return 0, "", 0, err
		}
		host = net.IP(b[:]).String()
	case AddrDomain:
		var l [1]byte
		if _, err = io.ReadFull(r, l[:]); err != nil {
			return 0, "", 0, err
		}
		dom := make([]byte, int(l[0]))
		if _, err = io.ReadFull(r, dom); err != nil {
			return 0, "", 0, err
		}
		host = string(dom)
	case AddrIPv6:
		var b [16]byte
		if _, err = io.ReadFull(r, b[:]); err != nil {
			return 0, "", 0, err
		}
		host = net.IP(b[:]).String()
	default:
		return 0, "", 0, fmt.Errorf("unsupported address type: 0x%02x", atyp)
	}

	var p [2]byte
	if _, err = io.ReadFull(r, p[:]); err != nil {
		return 0, "", 0, err
	}
	port = binary.BigEndian.Uint16(p[:])
	return cmd, host, port, nil
}

// WriteUDPFrame writes a length-prefixed UDP datagram onto a stream.
func WriteUDPFrame(w io.Writer, payload []byte) error {
	if len(payload) > MaxUDPPayload {
		return errors.New("udp payload exceeds maximum length")
	}
	var hdr [2]byte
	binary.BigEndian.PutUint16(hdr[:], uint16(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) == 0 {
		return nil
	}
	_, err := w.Write(payload)
	return err
}

// ReadUDPFrame reads a length-prefixed UDP datagram into dst (or allocates if dst is nil/too small).
func ReadUDPFrame(r io.Reader, dst []byte) ([]byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint16(hdr[:]))
	if n > MaxUDPPayload {
		return nil, errors.New("udp frame too large")
	}
	if cap(dst) < n {
		dst = make([]byte, n)
	} else {
		dst = dst[:n]
	}
	if n == 0 {
		return dst, nil
	}
	if _, err := io.ReadFull(r, dst); err != nil {
		return nil, err
	}
	return dst, nil
}

// JoinHostPortUint16 formats host and uint16 port cleanly.
func JoinHostPortUint16(host string, port uint16) string {
	return net.JoinHostPort(host, strconv.Itoa(int(port)))
}
