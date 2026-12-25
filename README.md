# USBMode

**Version:** `0.4.0`

Cross-platform desktop application (**macOS, Linux & Windows**) that shares an Android phone's internet connection — **including any active mobile VPN** — over USB via a dedicated virtual network card, with **zero Android app required**.

## No Android App (No PdaNet+) Required!

You do **not** need PdaNet+ or any third-party tethering app installed on your Android phone.

### What You Need on Your Android Phone
1. **Enable Developer Options → USB Debugging** once.
2. Plug in your phone with a data-capable USB cable and tap **Always allow from this computer** on the USB Debugging prompt once. (After trusting your computer once, USBMode connects automatically even when your phone screen is locked — no "File Transfer" mode needed.)
3. Turn on **any VPN app** you want on your phone (Windscribe, WireGuard, OpenVPN, Stark, Uchetechs, etc.) — or use plain mobile data.

## How It Works

Unlike native Android USB tethering (which routes at the kernel level and bypasses Android's `VpnService`), **USBMode** uses a zero-APK `scrcpy`-style architecture:

1. Detects your USB-connected Android device over ADB (`adb`).
2. Automatically pushes our tiny, embedded static **`usbmode-agent`** binary (`arm64-v8a` / `armeabi-v7a`) to `/data/local/tmp` on the phone.
3. Launches `usbmode-agent` over an isolated Linux abstract Unix socket (`@usbmode_<sid>`). Because the agent runs as UID `2000`, Android's policy routing automatically sends its outbound connections through your phone's active VPN (`tun0`) without touching Android's `VpnService`.
4. Multiplexes all desktop TCP & UDP/DNS streams over a single persistent USB/ADB stream using `yamux` — with instant auto-cleanup on unplug (`stdin` EOF) and optional auto-reconnect when replugged.
5. Creates a dedicated **Virtual Network Card (TUN)** via embedded `tun2socks/v2` (`gVisor` TCP/IP stack) — `utun` on macOS, `usbmode0` on Linux, and signed WireGuard **`Wintun`** (`USBMode` adapter) on Windows — so **all apps** (browsers, terminal, Git, VS Code, etc.) route transparently through your phone's VPN without touching OS System Proxy settings, with IPv6 leak prevention and clean route/DNS restoration on disconnect.

## Desktop App (macOS, Linux & Windows)

### Features
* **Virtual NIC (All Apps)** mode (dedicated `utun` / `usbmode0` / Windows `Wintun` adapter with one-click native macOS admin prompt, Linux `pkexec`, or Windows UAC) + **Proxy Only (No Admin)** fallback mode (`127.0.0.1:1080`, unified SOCKS5 + HTTP/HTTPS CONNECT).
* **Live Bandwidth Telemetry:** Real-time Download/Upload speeds, 60-second area chart, session totals, and live macOS menu bar speed indicator (`↓ KB/s`).
* **Hide-to-Tray & Auto-Reconnect:** Closing the window keeps your connection running in the menu bar / system tray; optional **Auto-reconnect if USB replugs**.
* **Diagnostics Drawer:** Dedicated **Connection Log** and **Error Log** tabs with one-click copy.

### Linux First-Time USB Setup
```bash
./packaging/linux/install-linux.sh
```
Installs `udev` rules for Xiaomi/Redmi, Google, Samsung, OnePlus, Motorola, OPPO, Vivo, Huawei, Sony, and generic ADB interfaces.

### Build & Bundle on Windows (`.exe` NSIS & `.msi`)
```powershell
.\packaging\windows\build-windows.ps1
```
Automatically builds the static Android agents, `usbmode.exe`, `usbmode-daemon.exe`, fetches the official signed WireGuard `wintun.dll`, and builds both the NSIS `.exe` installer and `.msi` installer via Tauri v2.

## Build & Run from Source (macOS & Linux)

```bash
# 1. Build embedded Android ARM64/ARMv7 agents + desktop CLI & daemon
make all

# 2. Build native Tauri v2 desktop app (.app/.dmg on macOS, .AppImage/.deb on Linux)
make desktop-build
```

### CLI Usage
```bash
# List connected Android USB devices (including active phone VPN status)
./bin/usbmode devices

# Mode 1: Dedicated Virtual Network Card (all apps automatically use phone VPN)
sudo ./bin/usbmode connect --mode tun
curl https://api.ipify.org

# Mode 2: Proxy-Only Mode (zero sudo required)
./bin/usbmode connect --mode proxy
curl --proxy socks5h://127.0.0.1:1080 https://api.ipify.org
```

## Project Layout

* `cmd/usbmode-agent/` — Static Android ARM64/ARMv7 agent (`@usbmode_<sid>`, `yamux`, 0-RTT TCP + framed UDP/DNS with automatic UDP→TCP:53 fallback, SOCKS5 + HTTP CONNECT).
* `cmd/usbmode-cli/` — Bare-bone CLI (`devices`, `connect --mode tun|proxy`, `version`, live Rx/Tx speed meter).
* `cmd/usbmode-daemon/` — Headless control & real-time telemetry daemon (`127.0.0.1:47192`, JSON REST + 1s SSE stream).
* `apps/desktop/` — Tauri v2 + React + TypeScript + Tailwind CSS desktop app & native menu bar / system tray utility.
* `packaging/linux/` — Linux Android `udev` rules & one-command setup script.
* `packaging/windows/` — Windows PowerShell build & Wintun bundling script (`.exe` / `.msi`).
* `.github/workflows/build.yml` — Automated CI tests & macOS (`.dmg`), Linux (`.AppImage`/`.deb`), and Windows (`.exe`/`.msi`) builds.
* `internal/adb/` — Cross-platform ADB discovery (macOS/Linux/Windows `adb.exe`), ABI detection, SHA-256 cached agent push, `sudo`-safe RSA key handling, lifecycle & port forwarding.
* `internal/tunnel/` — Desktop `yamux` tunnel engine and byte-counted stream bridge.
* `internal/tunstack/` — Embedded `tun2socks/v2` (`gVisor` TCP/IP stack) driving the virtual network card.
* `internal/osnet/` — Cross-platform OS routing, DNS & IPv6 leak guard (`net_darwin.go`, `net_linux.go`, `net_windows.go`, `net_other.go`).
* `internal/daemon/` — Daemon state machine, auto-reconnect, 60s throughput history, structured log ring buffer, and loopback HTTP/SSE API.
* `internal/proxy/` — Unified Direct Stream (`0x01`), SOCKS5 (`0x05`), and HTTP/HTTPS CONNECT handler.
* `internal/metrics/` — Thread-safe atomic Rx/Tx byte counters and throughput sampling.
* `internal/protocol/` — Shared SemVer version, session IDs, framing helpers, and `yamux` tuning.
* `internal/agentbin/` — `//go:embed` wrapper for compiled Android agent binaries.
