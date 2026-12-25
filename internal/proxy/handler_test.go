package proxy

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"
)

func TestSOCKS5AndHTTPConnectRelay(t *testing.T) {
	// Start a local echo server to act as the remote upstream target.
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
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

	h := NewHandler(func(ctx context.Context, network, addr string) (net.Conn, error) {
		return net.Dial(network, addr)
	})

	t.Run("SOCKS5 CONNECT", func(t *testing.T) {
		client, server := net.Pipe()
		go h.ServeConn(server)
		defer client.Close()

		// Greeting
		_, _ = client.Write([]byte{0x05, 0x01, 0x00})
		resp := make([]byte, 2)
		if _, err := io.ReadFull(client, resp); err != nil || resp[0] != 0x05 || resp[1] != 0x00 {
			t.Fatalf("bad greeting reply: %v %x", err, resp)
		}

		// Connect request to echoLn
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
		// Read trailing blank line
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
}
