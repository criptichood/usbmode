# USBMode

Cross-platform desktop application (**macOS & Linux first**, **Windows next**) to share an Android phone's internet connection — **including any active mobile VPN** — over USB without installing third-party Android apps like PdaNet+.

## How It Works

Unlike native Android USB tethering (which routes at the kernel level and bypasses Android's `VpnService`), **USBMode** uses a zero-APK `scrcpy`-style architecture:

1. Detects your USB-connected Android device over ADB.
2. Automatically pushes a tiny, self-contained static **`usbmode-agent`** binary (`arm64-v8a` / `armeabi-v7a`) to `/data/local/tmp` on the phone.
3. Launches `usbmode-agent` over an isolated Linux abstract Unix socket (`@usbmode_<sid>`). Because `usbmode-agent` runs as UID `2000`, Android's policy routing automatically sends its outbound connections through your phone's active VPN (`tun0`) without touching Android's `VpnService`.
4. Multiplexes all desktop traffic over a single persistent USB/ADB stream using `yamux` — with instant auto-cleanup on unplug (`stdin` EOF).
5. Exposes a local unified **SOCKS5 + HTTP/HTTPS CONNECT** endpoint (Phase 1a) and a dedicated **Virtual Network Interface / TUN** via `tun2socks` (Phase 1b) so all desktop apps work transparently without altering system proxy settings.

## Build & Run (Phase 1a + 1b CLI)

```bash
# Build embedded Android ARM64/ARMv7 agent binaries + desktop CLI
make all

# List connected Android USB devices (including active phone VPN status)
./bin/usbmode devices

# Mode 1: Dedicated Virtual Network Card (TUN — all apps automatically use phone VPN, no System Proxy touched)
sudo ./bin/usbmode connect --mode tun
# In another terminal (no --proxy flag needed!):
curl https://api.ipify.org

# Mode 2: Proxy-Only Mode (zero sudo required)
./bin/usbmode connect --mode proxy
curl --proxy socks5h://127.0.0.1:1080 https://api.ipify.org
```

## Project Layout

* `cmd/usbmode-agent/` — Static Android ARM64/ARMv7 agent (`@usbmode_<sid>`, `yamux`, 0-RTT TCP + framed UDP/DNS, SOCKS5 + HTTP CONNECT).
* `cmd/usbmode-cli/` — Bare-bone CLI (`devices`, `connect --mode tun|proxy`, live Rx/Tx speed meter).
* `cmd/usbmode-daemon/` — Headless control & real-time telemetry daemon (`127.0.0.1:47192`, JSON REST + 1s SSE stream).
* `apps/desktop/` — Tauri v2 + React + TypeScript + Tailwind CSS desktop app & native macOS menu bar / system tray utility.
* `internal/adb/` — ADB discovery, ABI detection, SHA-256 cached agent push, `sudo`-safe RSA key handling, lifecycle & port forwarding.
* `internal/tunnel/` — Desktop `yamux` tunnel engine and byte-counted stream bridge.
* `internal/tunstack/` — Embedded `tun2socks/v2` (`gVisor` TCP/IP stack) driving the virtual network card.
* `internal/osnet/` — Cross-platform OS routing & DNS (`net_darwin.go` for macOS `utun` + `scutil`, `net_linux.go` for `/dev/net/tun` + `resolvectl`).
* `internal/daemon/` — Daemon state machine, 60s throughput history, structured log ring buffer, and loopback HTTP/SSE API.
* `internal/proxy/` — Unified Direct Stream (`0x01`), SOCKS5 (`0x05`), and HTTP/HTTPS CONNECT handler.
* `internal/metrics/` — Thread-safe atomic Rx/Tx byte counters and throughput sampling.
* `internal/protocol/` — Shared session IDs, framing helpers, and `yamux` tuning.
* `internal/agentbin/` — `//go:embed` wrapper for compiled Android agent binaries.
