package proxy

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"

	"github.com/criptichood/usbmode/internal/protocol"
)

func TestSOCKS5HTTPAndDirectRelay(t *testing.T) {
	// Local TCP echo server
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp echo: %v", err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// Local UDP echo server
	udpLn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen udp echo: %v", err)
	}
	defer udpLn.Close()
	go func() {
		buf := make([]byte, 4096)
		for {
			n, addr, err := udpLn.ReadFrom(buf)
			if err != nil {
				return
			}
			_, _ = udpLn.WriteTo(buf[:n], addr)
		}
	}()

	h := NewHandler(func(ctx context.Context, network, addr string) (net.Conn, error) {
		return net.Dial(network, addr)
	})

	t.Run("SOCKS5 CONNECT", func(t *testing.T) {
		client, server := net.Pipe()
		go h.ServeConn(server)
		defer client.Close()

		_, _ = client.Write([]byte{0x05, 0x01, 0x00})
		resp := make([]byte, 2)
		if _, err := io.ReadFull(client, resp); err != nil || resp[0] != 0x05 || resp[1] != 0x00 {
			t.Fatalf("bad greeting reply: %v %x", err, resp)
		}

		addr := echoLn.Addr().(*net.TCPAddr)
		ip4 := addr.IP.To4()
		req := []byte{
			0x05, 0x01, 0x00, 0x01,
			ip4[0], ip4[1], ip4[2], ip4[3],
			byte(addr.Port >> 8), byte(addr.Port & 0xff),
		}
		_, _ = client.Write(req)

		rep := make([]byte, 10)
		if _, err := io.ReadFull(client, rep); err != nil || rep[1] != 0x00 {
			t.Fatalf("bad connect reply: %v %x", err, rep)
		}

		msg := "hello-over-socks5"
		_, _ = client.Write([]byte(msg))
		got := make([]byte, len(msg))
		if _, err := io.ReadFull(client, got); err != nil || string(got) != msg {
			t.Fatalf("echo mismatch: got %q err=%v", string(got), err)
		}
	})

	t.Run("HTTP CONNECT", func(t *testing.T) {
		client, server := net.Pipe()
		go h.ServeConn(server)
		defer client.Close()

		target := echoLn.Addr().String()
		_, _ = io.WriteString(client, "CONNECT "+target+" HTTP/1.1\r\nHost: "+target+"\r\n\r\n")

		br := bufio.NewReader(client)
		statusLine, err := br.ReadString('\n')
		if err != nil || !strings.Contains(statusLine, "200") {
			t.Fatalf("unexpected CONNECT status: %q err=%v", statusLine, err)
		}
		if _, err := br.ReadString('\n'); err != nil {
			t.Fatalf("read header terminator: %v", err)
		}

		msg := "hello-over-http-connect"
		_, _ = io.WriteString(client, msg)
		got := make([]byte, len(msg))
		if _, err := io.ReadFull(br, got); err != nil || string(got) != msg {
			t.Fatalf("echo mismatch: got %q err=%v", string(got), err)
		}
	})

	t.Run("Direct 0-RTT TCP", func(t *testing.T) {
		client, server := net.Pipe()
		go h.ServeConn(server)
		defer client.Close()

		addr := echoLn.Addr().(*net.TCPAddr)
		if err := protocol.WriteStreamHeader(client, protocol.CmdTCP, addr.IP.String(), uint16(addr.Port)); err != nil {
			t.Fatalf("write header: %v", err)
		}
		var status [1]byte
		if _, err := io.ReadFull(client, status[:]); err != nil || status[0] != protocol.StatusOK {
			t.Fatalf("bad direct tcp status: %v %x", err, status)
		}

		msg := "hello-direct-tcp"
		_, _ = client.Write([]byte(msg))
		got := make([]byte, len(msg))
		if _, err := io.ReadFull(client, got); err != nil || string(got) != msg {
			t.Fatalf("echo mismatch: got %q err=%v", string(got), err)
		}
	})

	t.Run("Direct Framed UDP", func(t *testing.T) {
		client, server := net.Pipe()
		go h.ServeConn(server)
		defer client.Close()

		addr := udpLn.LocalAddr().(*net.UDPAddr)
		if err := protocol.WriteStreamHeader(client, protocol.CmdUDP, addr.IP.String(), uint16(addr.Port)); err != nil {
			t.Fatalf("write header: %v", err)
		}
		var status [1]byte
		if _, err := io.ReadFull(client, status[:]); err != nil || status[0] != protocol.StatusOK {
			t.Fatalf("bad direct udp status: %v %x", err, status)
		}

		msg := []byte("hello-direct-udp-datagram")
		if err := protocol.WriteUDPFrame(client, msg); err != nil {
			t.Fatalf("write udp frame: %v", err)
		}
		got, err := protocol.ReadUDPFrame(client, nil)
		if err != nil || string(got) != string(msg) {
			t.Fatalf("udp echo mismatch: got %q err=%v", string(got), err)
		}
	})
}
