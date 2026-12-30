package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/criptichood/usbmode/internal/mirror"
	"github.com/criptichood/usbmode/internal/protocol"
)

func main() {
	addr := flag.String("addr", mirror.DefaultAddr, "Loopback HTTP/WS bind address")
	adbPath := flag.String("adb", "", "Optional explicit path to adb binary")
	tokenFile := flag.String("token-file", "", "Path to 0600 file containing per-session Bearer auth token")
	logFile := flag.String("log-file", "", "Optional path to 0600 log file opened safely without following symlinks")
	parentPID := flag.Int("parent-pid", 0, "Optional parent PID to watch; helper exits cleanly if parent dies")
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

	if !isLoopbackAddr(*addr) {
		log.Fatalf("refusing non-loopback bind address %q", *addr)
	}

	var authToken string
	if *tokenFile != "" {
		raw, err := os.ReadFile(*tokenFile)
		if err != nil {
			log.Fatalf("failed to read --token-file %s: %v", *tokenFile, err)
		}
		authToken = strings.TrimSpace(string(raw))
		if len(authToken) < 32 {
			log.Fatalf("auth token in %s is too short", *tokenFile)
		}
	}

	mgr := mirror.NewManager(*adbPath)

	stopCh := make(chan struct{})
	var stopOnce sync.Once
	var srv *mirror.Server
	triggerShutdown := func() {
		stopOnce.Do(func() {
			close(stopCh)
			mgr.Close()
			if srv != nil {
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				_ = srv.Shutdown(ctx)
				cancel()
			}
		})
	}

	srv = mirror.NewServer(*addr, mgr, authToken, triggerShutdown)

	if *parentPID > 0 {
		go watchParentPID(*parentPID, stopCh, triggerShutdown)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		select {
		case <-sigCh:
			triggerShutdown()
		case <-stopCh:
		}
	}()

	log.Printf("usbmode-mirror-helper %s listening on http://%s (auth=%v, ppid=%d)", protocol.Version, *addr, authToken != "", *parentPID)
	if err := srv.Start(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("mirror helper server error: %v", err)
	}
}

func isLoopbackAddr(addr string) bool {
	return strings.HasPrefix(addr, "127.0.0.1:") || strings.HasPrefix(addr, "[::1]:") || strings.HasPrefix(addr, "localhost:")
}
