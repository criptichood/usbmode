package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/proxy"
	"github.com/hashicorp/yamux"
)

func main() {
	socketName := flag.String("socket", "usbmode_default", "abstract Unix socket name")
	dnsOverride := flag.String("dns", "", "optional comma-separated DNS servers (e.g. 1.1.1.1:53,8.8.8.8:53)")
	flag.Parse()

	log.SetOutput(os.Stderr)
	log.SetPrefix("[usbmode-agent] ")

	// Android has no /etc/resolv.conf; configure an Android-safe Go resolver
	// that queries phone/public DNS over UDP with automatic TCP fallback through tun0.
	dnsServers := discoverDNSServers(*dnsOverride)
	resolver := newAndroidResolver(dnsServers)
	net.DefaultResolver = resolver

	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 30 * time.Second,
		Resolver:  resolver,
	}

	// Bind Linux abstract Unix domain socket (@<socketName>) so no TCP ports are exposed on the phone.
	ln, err := net.Listen("unix", "@"+*socketName)
	if err != nil {
		log.Fatalf("listen abstract socket @%s failed: %v", *socketName, err)
	}
	defer ln.Close()

	// Shutdown cleanly on signal OR when stdin hits EOF (scrcpy pattern: desktop disconnected or USB unplugged).
	done := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		close(done)
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)

	go func() {
		select {
		case <-done:
			log.Println("stdin closed (desktop disconnected); shutting down")
		case sig := <-sigCh:
			log.Printf("received signal %v; shutting down", sig)
		}
		_ = ln.Close()
		os.Exit(0)
	}()

	// Signal readiness to the desktop controller on stdout.
	fmt.Println(protocol.ReadyMarker)

	handler := proxy.NewHandler(dialer.DialContext)

	for {
		conn, err := ln.Accept()
		if err != nil {
			select {
			case <-done:
				return
			default:
				log.Printf("accept error: %v", err)
				return
			}
		}

		if err := verifyUnixPeerAllowed(conn); err != nil {
			log.Printf("security: %v", err)
			_ = conn.Close()
			continue
		}

		go serveYamuxSession(conn, handler)
	}
}

func serveYamuxSession(conn net.Conn, handler *proxy.Handler) {
	defer conn.Close()

	session, err := yamux.Server(conn, protocol.YamuxConfig())
	if err != nil {
		log.Printf("yamux server init error: %v", err)
		return
	}
	defer session.Close()

	sem := make(chan struct{}, protocol.DefaultMaxStreams)
	for {
		stream, err := session.Accept()
		if err != nil {
			return
		}
		select {
		case sem <- struct{}{}:
			go func(s net.Conn) {
				defer func() { <-sem }()
				handler.ServeConn(s)
			}(stream)
		default:
			// Stream cap reached; reject instead of exhausting phone memory/fds.
			_ = stream.Close()
		}
	}
}

func discoverDNSServers(override string) []string {
	var servers []string
	seen := map[string]bool{}
	add := func(raw string) {
		s := strings.TrimSpace(raw)
		if s == "" {
			return
		}
		if _, _, err := net.SplitHostPort(s); err != nil {
			s = net.JoinHostPort(s, "53")
		}
		if !seen[s] {
			seen[s] = true
			servers = append(servers, s)
		}
	}

	if override != "" {
		for _, part := range strings.Split(override, ",") {
			add(part)
		}
	}

	for _, prop := range []string{"net.dns1", "net.dns2"} {
		out, err := exec.Command("getprop", prop).Output()
		if err == nil {
			ip := strings.TrimSpace(string(out))
			if net.ParseIP(ip) != nil {
				add(ip)
			}
		}
	}

	// Reliable public fallbacks routed through tun0 VPN.
	add("8.8.8.8:53")
	add("1.1.1.1:53")
	add("8.8.4.4:53")
	return servers
}

func newAndroidResolver(servers []string) *net.Resolver {
	return &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			d := &net.Dialer{Timeout: 3 * time.Second}
			var lastErr error

			// Try requested network (usually udp) across configured DNS servers,
			// then fall back to TCP DNS for VPNs that only tunnel TCP cleanly.
			networks := []string{network}
			if strings.HasPrefix(network, "udp") {
				networks = append(networks, "tcp")
			}

			for _, netProto := range networks {
				for _, srv := range servers {
					c, err := d.DialContext(ctx, netProto, srv)
					if err == nil {
						return c, nil
					}
					lastErr = err
				}
			}
			return nil, lastErr
		},
	}
}
