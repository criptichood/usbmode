package proxy

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DialFunc dials an outbound TCP connection on the phone (routed through tun0 VPN if active).
type DialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// Handler handles multiplexed proxy streams on the Android agent side,
// auto-detecting SOCKS5 (0x05) vs HTTP / HTTP CONNECT on the same stream.
type Handler struct {
	Dial DialFunc
}

// NewHandler creates a Handler using the given DialFunc (or a default net.Dialer).
func NewHandler(dial DialFunc) *Handler {
	if dial == nil {
		d := &net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		dial = d.DialContext
	}
	return &Handler{Dial: dial}
}

// ServeConn serves a single multiplexed stream (SOCKS5 or HTTP/CONNECT).
func (h *Handler) ServeConn(conn net.Conn) {
	defer conn.Close()

	br := bufio.NewReaderSize(conn, 32*1024)
	first, err := br.Peek(1)
	if err != nil {
		return
	}

	if first[0] == 0x05 {
		h.handleSOCKS5(conn, br)
		return
	}
	h.handleHTTP(conn, br)
}

func (h *Handler) handleSOCKS5(conn net.Conn, br *bufio.Reader) {
	// 1. Greeting: VER(1) NMETHODS(1) METHODS(NMETHODS)
	hdr := make([]byte, 2)
	if _, err := io.ReadFull(br, hdr); err != nil {
		return
	}
	if hdr[0] != 0x05 {
		return
	}
	nMethods := int(hdr[1])
	methods := make([]byte, nMethods)
	if _, err := io.ReadFull(br, methods); err != nil {
		return
	}
	// Reply: VER=5, METHOD=0 (No Auth)
	if _, err := conn.Write([]byte{0x05, 0x00}); err != nil {
		return
	}

	// 2. Request: VER(1) CMD(1) RSV(1) ATYP(1) DST.ADDR DST.PORT(2)
	req := make([]byte, 4)
	if _, err := io.ReadFull(br, req); err != nil {
		return
	}
	if req[0] != 0x05 {
		return
	}
	cmd := req[1]
	atyp := req[3]

	host, port, err := readSOCKS5Addr(br, atyp)
	if err != nil {
		writeSOCKS5Reply(conn, 0x08) // Address type not supported
		return
	}

	switch cmd {
	case 0x01: // CONNECT (TCP)
		targetAddr := net.JoinHostPort(host, strconv.Itoa(int(port)))
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		upstream, err := h.Dial(ctx, "tcp", targetAddr)
		cancel()
		if err != nil {
			writeSOCKS5Reply(conn, 0x05) // Connection refused / unreachable
			return
		}
		defer upstream.Close()

		if err := writeSOCKS5Success(conn, upstream.LocalAddr()); err != nil {
			return
		}
		relayBidirectional(conn, br, upstream)

	case 0x03: // UDP ASSOCIATE (for DNS/UDP over tun2socks later)
		// Note: Standard SOCKS5 UDP ASSOCIATE uses an out-of-band UDP socket which cannot
		// cross ADB directly; Phase 1b tun2socks will use framed UDP-over-stream or DNS-over-TCP.
		writeSOCKS5Reply(conn, 0x07) // Command not supported over raw stream yet

	default:
		writeSOCKS5Reply(conn, 0x07) // Command not supported
	}
}

func readSOCKS5Addr(r io.Reader, atyp byte) (string, uint16, error) {
	var host string
	switch atyp {
	case 0x01: // IPv4
		buf := make([]byte, 4)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", 0, err
		}
		host = net.IP(buf).String()
	case 0x03: // Domain
		lenBuf := make([]byte, 1)
		if _, err := io.ReadFull(r, lenBuf); err != nil {
			return "", 0, err
		}
		dom := make([]byte, int(lenBuf[0]))
		if _, err := io.ReadFull(r, dom); err != nil {
			return "", 0, err
		}
		host = string(dom)
	case 0x04: // IPv6
		buf := make([]byte, 16)
		if _, err := io.ReadFull(r, buf); err != nil {
			return "", 0, err
		}
		host = net.IP(buf).String()
	default:
		return "", 0, errors.New("unsupported address type")
	}

	portBuf := make([]byte, 2)
	if _, err := io.ReadFull(r, portBuf); err != nil {
		return "", 0, err
	}
	port := binary.BigEndian.Uint16(portBuf)
	return host, port, nil
}

func writeSOCKS5Reply(w io.Writer, rep byte) error {
	_, err := w.Write([]byte{0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
	return err
}

func writeSOCKS5Success(w io.Writer, localAddr net.Addr) error {
	reply := []byte{0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0}
	if tcpAddr, ok := localAddr.(*net.TCPAddr); ok {
		if ip4 := tcpAddr.IP.To4(); ip4 != nil {
			copy(reply[4:8], ip4)
		}
		binary.BigEndian.PutUint16(reply[8:10], uint16(tcpAddr.Port))
	}
	_, err := w.Write(reply)
	return err
}

func (h *Handler) handleHTTP(conn net.Conn, br *bufio.Reader) {
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}

	if strings.EqualFold(req.Method, http.MethodConnect) {
		targetAddr := req.Host
		if _, _, err := net.SplitHostPort(targetAddr); err != nil {
			targetAddr = net.JoinHostPort(targetAddr, "443")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		upstream, err := h.Dial(ctx, "tcp", targetAddr)
		cancel()
		if err != nil {
			_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
			return
		}
		defer upstream.Close()

		if _, err := io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
			return
		}
		relayBidirectional(conn, br, upstream)
		return
	}

	// Plain HTTP proxy request (e.g., GET http://example.com/ HTTP/1.1)
	targetAddr := req.Host
	if targetAddr == "" {
		targetAddr = req.URL.Host
	}
	if targetAddr == "" {
		_, _ = io.WriteString(conn, "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
		return
	}
	if _, _, err := net.SplitHostPort(targetAddr); err != nil {
		targetAddr = net.JoinHostPort(targetAddr, "80")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	upstream, err := h.Dial(ctx, "tcp", targetAddr)
	cancel()
	if err != nil {
		_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
		return
	}
	defer upstream.Close()

	// Strip hop-by-hop proxy headers and write normalized origin-form request.
	req.RequestURI = ""
	req.Header.Del("Proxy-Connection")
	req.Header.Del("Proxy-Authenticate")
	req.Header.Del("Proxy-Authorization")
	if err := req.Write(upstream); err != nil {
		return
	}

	relayBidirectional(conn, br, upstream)
}

type closeWriter interface {
	CloseWrite() error
}

func relayBidirectional(client net.Conn, clientReader io.Reader, upstream net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(upstream, clientReader, buf)
		if cw, ok := upstream.(closeWriter); ok {
			_ = cw.CloseWrite()
		}
	}()

	go func() {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(client, upstream, buf)
		if cw, ok := client.(closeWriter); ok {
			_ = cw.CloseWrite()
		}
	}()

	wg.Wait()
}

// ParseTargetError formats a clean error string if needed by callers.
func ParseTargetError(target string, err error) error {
	return fmt.Errorf("dial %s: %w", target, err)
}
