package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/criptichood/usbmode/internal/daemon"
)

const defaultDaemonAddr = "127.0.0.1:47192"

func main() {
	addr := flag.String("addr", defaultDaemonAddr, "loopback HTTP/SSE control API bind address")
	adbPath := flag.String("adb", "", "optional explicit path to adb binary")
	flag.Parse()

	log.SetPrefix("[usbmode-daemon] ")

	svc := daemon.NewService(*adbPath)
	defer svc.Close()

	stopCh := make(chan struct{})
	var srv *daemon.Server
	srv = daemon.NewServer(*addr, svc, func() {
		select {
		case <-stopCh:
		default:
			close(stopCh)
		}
	})

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		select {
		case sig := <-sigCh:
			log.Printf("received signal %v; shutting down cleanly...", sig)
		case <-stopCh:
			log.Println("shutdown requested via IPC; shutting down cleanly...")
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = srv.Shutdown(ctx)
		cancel()
		svc.Close()
	}()

	fmt.Printf("USBMode daemon %s listening on http://%s\n", daemon.DaemonVersion, *addr)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("daemon server error: %v", err)
	}
}
