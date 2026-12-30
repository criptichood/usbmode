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

	"github.com/criptichood/usbmode/internal/protocol"
)

// DialFunc dials an outbound TCP or UDP connection on the phone (routed through tun0 VPN if active).
type DialFunc func(ctx context.Context, network, address string) (net.Conn, error)

// Handler handles multiplexed proxy streams on the Android agent side,
// auto-detecting USBMode Direct Stream (0x01), SOCKS5 (0x05), or HTTP/HTTP CONNECT.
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

// ServeConn serves a single multiplexed stream (Direct 0x01, SOCKS5 0x05, or HTTP/CONNECT).
func (h *Handler) ServeConn(conn net.Conn) {
	defer conn.Close()

	// Bound initial protocol sniffing and handshake against slow/stalled clients.
	_ = conn.SetReadDeadline(time.Now().Add(15 * time.Second))

	br := bufio.NewReaderSize(conn, 32*1024)
	first, err := br.Peek(1)
	if err != nil {
		return
	}

	switch first[0] {
	case protocol.StreamMagic:
		h.handleDirectStream(conn, br)
	case 0x05:
		h.handleSOCKS5(conn, br)
	default:
		h.handleHTTP(conn, br)
	}
}

// handleDirectStream serves USBMode's 0-RTT framed TCP/UDP stream protocol used by TUN mode.
func (h *Handler) handleDirectStream(conn net.Conn, br *bufio.Reader) {
	cmd, host, port, err := protocol.ReadStreamHeader(br)
	if err != nil {
		return
	}

	targetAddr := protocol.JoinHostPortUint16(host, port)

	switch cmd {
	case protocol.CmdTCP:
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		upstream, err := h.Dial(ctx, "tcp", targetAddr)
		cancel()
		if err != nil {
			_, _ = conn.Write([]byte{protocol.StatusFail})
			return
		}
		defer upstream.Close()

		if _, err := conn.Write([]byte{protocol.StatusOK}); err != nil {
			return
		}
		_ = conn.SetReadDeadline(time.Time{})
		relayBidirectional(conn, br, upstream)

	case protocol.CmdUDP:
		_ = conn.SetReadDeadline(time.Time{})
		if port == 53 {
			h.handleDirectDNS(conn, br, targetAddr)
			return
		}
		h.handleDirectUDP(conn, br, targetAddr)

	default:
		_, _ = conn.Write([]byte{protocol.StatusFail})
	}
}

// handleDirectDNS relays UDP:53 DNS queries over the phone's network/VPN, automatically
// falling back to TCP:53 (RFC 1035) if the active mobile VPN drops raw UDP DNS packets.
func (h *Handler) handleDirectDNS(conn net.Conn, br *bufio.Reader, targetAddr string) {
	if _, err := conn.Write([]byte{protocol.StatusOK}); err != nil {
		return
	}

	var buf []byte
	for {
		_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
		query, err := protocol.ReadUDPFrame(br, buf)
		if err != nil {
			return
		}
		buf = query

		resp, err := h.exchangeDNS(targetAddr, query)
		if err != nil {
			continue
		}
		if err := protocol.WriteUDPFrame(conn, resp); err != nil {
			return
		}
	}
}

func (h *Handler) exchangeDNS(targetAddr string, query []byte) ([]byte, error) {
	// 1. Fast path: UDP DNS directly to target.
	if resp, err := h.exchangeDNSUDP(targetAddr, query, 1200*time.Millisecond); err == nil {
		return resp, nil
	}
	// 2. Fallback: deduplicated TCP DNS (RFC 1035) keeping total budget < 8s TUN DNS timeout.
	rawCandidates := []string{targetAddr, "1.1.1.1:53", "8.8.8.8:53"}
	seen := make(map[string]struct{}, len(rawCandidates))
	var lastErr error
	for _, srv := range rawCandidates {
		if _, dup := seen[srv]; dup {
			continue
		}
		seen[srv] = struct{}{}
		resp, err := h.exchangeDNSTCP(srv, query, 2200*time.Millisecond)
		if err == nil {
			return resp, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

func (h *Handler) exchangeDNSUDP(server string, query []byte, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	c, err := h.Dial(ctx, "udp", server)
	if err != nil {
		return nil, err
	}
	defer c.Close()

	_ = c.SetDeadline(time.Now().Add(timeout))
	if _, err := c.Write(query); err != nil {
		return nil, err
	}
	resp := make([]byte, 4096)
	n, err := c.Read(resp)
	if err != nil {
		return nil, err
	}
	return resp[:n], nil
}

func (h *Handler) exchangeDNSTCP(server string, query []byte, timeout time.Duration) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	c, err := h.Dial(ctx, "tcp", server)
	if err != nil {
		return nil, err
	}
	defer c.Close()

	_ = c.SetDeadline(time.Now().Add(timeout))
	var lenBuf [2]byte
	binary.BigEndian.PutUint16(lenBuf[:], uint16(len(query)))
	if _, err := c.Write(lenBuf[:]); err != nil {
		return nil, err
	}
	if _, err := c.Write(query); err != nil {
		return nil, err
	}
	if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
		return nil, err
	}
	respLen := int(binary.BigEndian.Uint16(lenBuf[:]))
	if respLen == 0 || respLen > protocol.MaxUDPPayload {
		return nil, errors.New("invalid TCP DNS response length")
	}
	resp := make([]byte, respLen)
	if _, err := io.ReadFull(c, resp); err != nil {
		return nil, err
	}
	return resp, nil
}

// handleDirectUDP relays framed UDP datagrams over a real phone UDP socket routed through tun0.
func (h *Handler) handleDirectUDP(conn net.Conn, br *bufio.Reader, targetAddr string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	upstream, err := h.Dial(ctx, "udp", targetAddr)
	cancel()
	if err != nil {
		_, _ = conn.Write([]byte{protocol.StatusFail})
		return
	}
	defer upstream.Close()

	if _, err := conn.Write([]byte{protocol.StatusOK}); err != nil {
		return
	}

	var wg sync.WaitGroup
	wg.Add(2)

	// Stream -> Upstream UDP
	go func() {
		defer wg.Done()
		var buf []byte
		for {
			_ = conn.SetReadDeadline(time.Now().Add(60 * time.Second))
			pkt, err := protocol.ReadUDPFrame(br, buf)
			if err != nil {
				_ = upstream.Close()
				return
			}
			buf = pkt
			if _, err := upstream.Write(pkt); err != nil {
				_ = upstream.Close()
				_ = conn.Close()
				return
			}
		}
	}()

	// Upstream UDP -> Stream
	go func() {
		defer wg.Done()
		buf := make([]byte, 64*1024)
		for {
			_ = upstream.SetReadDeadline(time.Now().Add(60 * time.Second))
			n, err := upstream.Read(buf)
			if err != nil {
				_ = conn.Close()
				return
			}
			if err := protocol.WriteUDPFrame(conn, buf[:n]); err != nil {
				_ = conn.Close()
				_ = upstream.Close()
				return
			}
		}
	}()

	wg.Wait()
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
	hasNoAuth := false
	for _, m := range methods {
		if m == 0x00 {
			hasNoAuth = true
			break
		}
	}
	if !hasNoAuth {
		_, _ = conn.Write([]byte{0x05, 0xFF})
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
		_ = conn.SetReadDeadline(time.Time{})
		relayBidirectional(conn, br, upstream)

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

	// Plain HTTP proxy request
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

	req.RequestURI = ""
	req.Header.Del("Proxy-Connection")
	req.Header.Del("Proxy-Authenticate")
	req.Header.Del("Proxy-Authorization")
	// Clear the initial protocol-sniff read deadline before streaming req.Body so
	// plain HTTP POST/PUT uploads taking >15s do not abort mid-transfer.
	_ = conn.SetReadDeadline(time.Time{})
	if err := req.Write(upstream); err != nil {
		return
	}

	relayBidirectional(conn, br, upstream)
}

type closeWriter interface {
	CloseWrite() error
}

func relayBidirectional(client net.Conn, clientReader io.Reader, upstream net.Conn) {
	_ = client.SetReadDeadline(time.Time{})
	var wg sync.WaitGroup
	wg.Add(2)

	go func() {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(upstream, clientReader, buf)
		if cw, ok := upstream.(closeWriter); ok {
			_ = cw.CloseWrite()
			_ = upstream.SetReadDeadline(time.Now().Add(30 * time.Second))
		} else {
			_ = upstream.Close()
		}
	}()

	go func() {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		_, _ = io.CopyBuffer(client, upstream, buf)
		// *yamux.Stream implements Close() (half-close FIN) rather than CloseWrite();
		// falling back to Close() prevents permanent stream/goroutine leaks on remote-first close.
		if cw, ok := client.(closeWriter); ok {
			_ = cw.CloseWrite()
			_ = client.SetReadDeadline(time.Now().Add(30 * time.Second))
		} else {
			_ = client.Close()
		}
	}()

	wg.Wait()
}

// ParseTargetError formats a clean error string if needed by callers.
func ParseTargetError(target string, err error) error {
	return fmt.Errorf("dial %s: %w", target, err)
}
