package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/criptichood/usbmode/internal/adb"
	"github.com/criptichood/usbmode/internal/metrics"
	"github.com/criptichood/usbmode/internal/osnet"
	"github.com/criptichood/usbmode/internal/protocol"
	"github.com/criptichood/usbmode/internal/tunnel"
)

const version = protocol.Version

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(1)
	}

	switch os.Args[1] {
	case "devices":
		runDevices(os.Args[2:])
	case "connect":
		runConnect(os.Args[2:])
	case "version", "-v", "--version":
		fmt.Printf("usbmode %s\n", version)
	case "help", "-h", "--help":
		usage()
	default:
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n\n", os.Args[1])
		usage()
		os.Exit(1)
	}
}

func usage() {
	fmt.Println(`USBMode — Cross-Platform Android USB VPN Tethering CLI

Usage:
  usbmode devices [--adb <path>]
  usbmode connect [--mode tun|proxy] [--serial <id>] [--listen 127.0.0.1:1080] [--tun-name <name>] [--mtu 1500] [--adb <path>]
  usbmode version

Modes:
  tun    Dedicated virtual network card (macOS utun / Linux usbmode0) — routes ALL apps transparently (requires sudo)
  proxy  Local unified SOCKS5 + HTTP CONNECT proxy on 127.0.0.1:1080 (no sudo required)`)
}

func runDevices(args []string) {
	fs := flag.NewFlagSet("devices", flag.ExitOnError)
	adbPath := fs.String("adb", "", "path to adb binary")
	_ = fs.Parse(args)

	client, err := adb.NewClient(*adbPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	devices, err := client.ListDevices(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}

	if len(devices) == 0 {
		fmt.Println("No Android USB devices detected.")
		return
	}

	fmt.Printf("%-16s %-12s %-22s %-12s %s\n", "SERIAL", "STATE", "MODEL", "ABI", "PHONE VPN")
	for _, d := range devices {
		vpn := "off"
		if d.VPNActive {
			vpn = "active (tun0)"
		}
		fmt.Printf("%-16s %-12s %-22s %-12s %s\n", d.Serial, d.State, d.Model, d.ABI, vpn)
	}
}

func runConnect(args []string) {
	fs := flag.NewFlagSet("connect", flag.ExitOnError)
	mode := fs.String("mode", string(tunnel.ModeProxy), "routing mode: 'tun' (dedicated virtual network card, requires sudo) or 'proxy' (no sudo)")
	serial := fs.String("serial", "", "target Android device serial (optional if only one connected)")
	listenAddr := fs.String("listen", protocol.DefaultListenAddr, "local unified SOCKS5+HTTP proxy address")
	tunName := fs.String("tun-name", "", "override virtual network interface name (default: utun on macOS, usbmode0 on Linux)")
	mtu := fs.Int("mtu", osnet.DefaultMTU, "virtual network card MTU")
	adbPath := fs.String("adb", "", "path to adb binary")
	_ = fs.Parse(args)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	engine, err := tunnel.Start(ctx, tunnel.Config{
		Mode:       tunnel.Mode(*mode),
		Serial:     *serial,
		ListenAddr: *listenAddr,
		TUNName:    *tunName,
		MTU:        *mtu,
		ADBPath:    *adbPath,
	})
	cancel()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to start USBMode tunnel: %v\n", err)
		os.Exit(1)
	}
	defer engine.Close()

	dev := engine.Device()
	vpnLabel := "inactive (direct mobile data)"
	if dev.VPNActive {
		vpnLabel = "ACTIVE (tun0 — traffic routed via mobile VPN)"
	}

	fmt.Printf("USBMode connected!\n")
	fmt.Printf("  Device:     %s (%s, %s)\n", dev.Model, dev.Serial, dev.ABI)
	fmt.Printf("  Phone VPN:  %s\n", vpnLabel)
	if engine.Mode() == tunnel.ModeTUN {
		fmt.Printf("  Mode:       Virtual Network Card (TUN — all system apps routed automatically)\n")
		fmt.Printf("  Virtual IF: %s (%s, DNS: %s)\n", engine.TUNInterface(), osnet.DefaultLocalIP, strings.Join(osnet.DefaultDNSServers, ", "))
		fmt.Printf("  Local Proxy:%s (also available)\n", " "+engine.ListenAddr())
		fmt.Printf("  Quick test: curl https://api.ipify.org  (no --proxy flag needed!)\n")
	} else {
		fmt.Printf("  Mode:       Proxy-Only (no admin privileges required)\n")
		fmt.Printf("  Local Addr: %s (unified SOCKS5 + HTTP/HTTPS CONNECT)\n", engine.ListenAddr())
		fmt.Printf("  Quick test: curl --proxy socks5h://%s https://api.ipify.org\n", engine.ListenAddr())
	}
	fmt.Printf("Press Ctrl+C to disconnect cleanly.\n\n")

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-sigCh:
			fmt.Println("\nDisconnecting cleanly (restoring routes & DNS)...")
			engine.Close()
			return
		case <-engine.Closed():
			fmt.Println("\nUSB tunnel closed (device disconnected or agent stopped).")
			return
		case <-ticker.C:
			snap := engine.Metrics().Sample()
			fmt.Printf("\r↓ %-10s  ↑ %-10s | Total ↓ %-10s ↑ %-10s | Streams: %-3d",
				metrics.FormatRate(snap.RxBytesPerSec),
				metrics.FormatRate(snap.TxBytesPerSec),
				metrics.FormatBytes(snap.BytesRxTotal),
				metrics.FormatBytes(snap.BytesTxTotal),
				snap.ActiveStreams,
			)
		}
	}
}
