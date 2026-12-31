package main

import (
	"context"
	"errors"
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

	"github.com/criptichood/usbmode/internal/daemon"
	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/tunhelper"
)

const defaultDaemonAddr = "127.0.0.1:47192"

func validateLoopbackAddr(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid --addr %q: %w", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return fmt.Errorf("invalid --addr port %q", portStr)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("--addr %q must bind strictly to a loopback IP (127.0.0.1 or ::1)", addr)
	}
	return nil
}

func main() {
	addr := flag.String("addr", defaultDaemonAddr, "loopback HTTP/SSE control API bind address")
	adbPath := flag.String("adb", "", "optional explicit path to adb binary")
	tokenFile := flag.String("token-file", "", "path to file containing per-session API bearer token")
	logFile := flag.String("log-file", "", "optional path for daemon log file (opened with O_NOFOLLOW 0600)")
	usageFile := flag.String("usage-file", "", "path to persistent data-usage ledger JSON (defaults to per-user config dir)")
	tunHelperAddr := flag.String("tun-helper-addr", "", "optional loopback address of privileged usbmode-tun-helper (e.g. 127.0.0.1:47194)")
	parentPID := flag.Int("parent-pid", 0, "optional desktop parent PID to watch; auto-exits when parent terminates")
	allowUnauth := flag.Bool("allow-unauthenticated", false, "disable bearer token requirement (local CLI debugging only)")
	flag.Parse()

	if *logFile != "" {
		f, err := openSafeLogFile(*logFile)
		if err != nil {
			log.Fatalf("cannot open log file: %v", err)
		}
		defer f.Close()
		log.SetOutput(f)
	}

	log.SetPrefix("[usbmode-daemon] ")

	if err := validateLoopbackAddr(*addr); err != nil {
		log.Fatalf("%v", err)
	}

	var authToken string
	if strings.TrimSpace(*tokenFile) != "" {
		raw, err := os.ReadFile(strings.TrimSpace(*tokenFile))
		if err != nil {
			log.Fatalf("failed to read --token-file: %v", err)
		}
		authToken = strings.TrimSpace(string(raw))
		if len(authToken) < 32 {
			log.Fatalf("invalid --token-file: bearer token must be at least 32 characters")
		}
	} else if !*allowUnauth {
		log.Fatalf("refusing to start without --token-file (pass --allow-unauthenticated only for local CLI debugging)")
	}

	usagePath := strings.TrimSpace(*usageFile)
	if usagePath == "" {
		usagePath = daemon.DefaultUsagePath()
	}
	if osnet.CheckPrivileges() == nil {
		_ = osnet.HealStaleState()
	}
	var tunHelper *tunhelper.Client
	if strings.TrimSpace(*tunHelperAddr) != "" {
		client, err := tunhelper.NewClient(*tunHelperAddr, authToken)
		if err != nil {
			log.Fatalf("invalid --tun-helper-addr: %v", err)
		}
		tunHelper = client
	}
	svc := daemon.NewService(*adbPath, daemon.NewUsageStore(usagePath), tunHelper)
	defer svc.Close()

	stopCh := make(chan struct{})
	var stopOnce sync.Once
	triggerStop := func() {
		stopOnce.Do(func() {
			close(stopCh)
		})
	}
	srv := daemon.NewServer(*addr, svc, authToken, triggerStop)

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		select {
		case sig := <-sigCh:
			log.Printf("received signal %v; shutting down cleanly...", sig)
		case <-stopCh:
			log.Println("shutdown requested via IPC; shutting down cleanly...")
		}
		// Close service first so active SSE streams unblock immediately and TUN routes tear down.
		svc.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
	}()

	if *parentPID > 0 {
		go watchParentPID(*parentPID, stopCh, func() {
			log.Printf("desktop parent process (pid=%d) exited; shutting down cleanly...", *parentPID)
			triggerStop()
		})
	}

	fmt.Printf("USBMode daemon %s listening on http://%s\n", daemon.DaemonVersion, *addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		triggerStop()
		<-shutdownDone
		log.Fatalf("daemon server error: %v", err)
	}
	triggerStop()
	<-shutdownDone
}
