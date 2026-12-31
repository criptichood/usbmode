package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/tunhelper"
)

const defaultAddr = "127.0.0.1:47194"

func isLoopbackAddr(addr string) bool {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func main() {
	addr := flag.String("addr", defaultAddr, "Loopback HTTP bind address for the privileged TUN helper")
	adbPath := flag.String("adb", "", "Optional explicit path to adb binary")
	tokenFile := flag.String("token-file", "", "Path to per-session Bearer token file (required)")
	logFile := flag.String("log-file", "", "Optional path for helper log file (opened O_NOFOLLOW 0600)")
	parentPID := flag.Int("parent-pid", 0, "Optional desktop parent PID to watch; exits cleanly when parent terminates")
	flag.Parse()

	if *logFile != "" {
		f, err := openSafeLogFile(*logFile)
		if err != nil {
			fmt.Fprintf(os.Stderr, "failed to open log file: %v\n", err)
			os.Exit(1)
		}
		defer f.Close()
		log.SetOutput(f)
	}
	log.SetPrefix("[usbmode-tun-helper] ")

	if !isLoopbackAddr(*addr) {
		log.Fatalf("refusing non-loopback bind address %q", *addr)
	}
	if strings.TrimSpace(*tokenFile) == "" {
		log.Fatalf("refusing to start privileged TUN helper without --token-file")
	}
	raw, err := os.ReadFile(strings.TrimSpace(*tokenFile))
	if err != nil {
		log.Fatalf("failed to read --token-file: %v", err)
	}
	token := strings.TrimSpace(string(raw))
	if len(token) < 32 {
		log.Fatalf("invalid --token-file: bearer token must be at least 32 characters")
	}
	if osnet.CheckPrivileges() == nil {
		_ = osnet.HealStaleState()
	}

	stopCh := make(chan struct{})
	var stopOnce sync.Once
	var srv *tunhelper.Server
	triggerShutdown := func() {
		stopOnce.Do(func() {
			close(stopCh)
			if srv != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
				_ = srv.Shutdown(ctx)
				cancel()
			}
		})
	}

	srv = tunhelper.NewServer(*addr, token, *adbPath, triggerShutdown)
	if *parentPID > 0 {
		go watchParentPID(*parentPID, stopCh, triggerShutdown)
	}
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		select {
		case sig := <-sigCh:
			log.Printf("received signal %v; shutting down cleanly...", sig)
			triggerShutdown()
		case <-stopCh:
		}
	}()

	log.Printf("usbmode-tun-helper %s listening on http://%s (ppid=%d)", protocol.Version, *addr, *parentPID)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Printf("tun helper server error: %v", err)
		triggerShutdown()
		os.Exit(1)
	}
}
