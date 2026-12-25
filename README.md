# USBMode

**Version:** `0.7.0`

Cross-platform desktop application (**macOS, Linux & Windows**) for Android USB power users — combining **zero-app USB VPN Tethering** (dedicated virtual network card, no PdaNet+ needed) and a **full-featured Android USB File Explorer** in a single lightweight native app.

## Download Pre-Built Installers

Pre-built native installers for **macOS** (Apple Silicon & Intel `.dmg`), **Linux** (`.AppImage` & `.deb`), and **Windows** (`.exe` NSIS & `.msi`) are built automatically via GitHub Actions and published on the [**Releases**](https://github.com/criptichood/usbmode/releases) page whenever a version tag (`v*`) is pushed.

| Platform | Package Format | Notes |
| --- | --- | --- |
| **macOS** (Apple Silicon & Intel) | `.dmg` | Drag `USBMode.app` to Applications |
| **Linux** (x64) | `.AppImage`, `.deb` | Run `./packaging/linux/install-linux.sh` once for USB `udev` permissions |
| **Windows** (x64) | `.exe` (NSIS), `.msi` | Bundles signed WireGuard `wintun.dll` automatically |

## No Android App (No PdaNet+) Required!

You do **not** need PdaNet+ or any third-party tethering or file-transfer app installed on your Android phone.

### What You Need on Your Android Phone
1. **Enable Developer Options → USB Debugging** once.
2. Plug in your phone with a data-capable USB cable and tap **Always allow from this computer** on the USB Debugging prompt once. (After trusting your computer once, USBMode connects automatically even when your phone screen is locked — no "File Transfer" / MTP mode required, even on macOS!)
3. Turn on **any VPN app** you want on your phone (Windscribe, WireGuard, OpenVPN, Stark, Uchetechs, etc.) — or use plain mobile data.

## Features

### 1. USB VPN Tethering
* **Virtual NIC (All Apps):** Creates a dedicated virtual network card (`utun` on macOS, `usbmode0` on Linux, signed WireGuard `Wintun` on Windows) so **all system apps** (browsers, terminal, Git, VS Code, Docker, etc.) automatically route through your phone's active VPN — without touching OS System Proxy settings, with IPv6 leak prevention and automatic route/DNS cleanup on disconnect.
* **Proxy Only (No Admin):** Zero-elevation fallback exposing a unified SOCKS5 + HTTP/HTTPS CONNECT listener on `127.0.0.1:1080`.
* **Live Telemetry & Menu Bar Tray:** Real-time Download/Upload speeds, 60-second throughput chart, session totals, live menu bar speed readout (`↓ KB/s`), hide-to-tray on close, and optional **Auto-reconnect if USB replugs**.

### 2. Built-In Android USB File Explorer (Works Natively on macOS, Linux & Windows)
* **Phone Memory & External SD Card Detection:** Automatically detects internal **Phone Memory** (`/storage/emulated/0`) and any mounted external **SD Card** with live free/total space meters and human-readable clickable breadcrumbs (`Phone Memory › Download`).
* **Focused Folder View:** Overview storage cards and quick-access shortcuts show at root and automatically tuck away when you step inside a folder so the file list gets full workspace focus.
* **Color-Coded File Type Icons:** Instant visual recognition with distinct icons and badges for `PDF`, `DOCX`, `XLSX`, `PPTX`, `MP4`, `MP3`, `JPG/PNG`, `ZIP`, `APK`, code files, eBooks, and folders.
* **Native OS Drag-and-Drop:** Drag files or entire folders straight from **macOS Finder**, **Windows Explorer**, or **Linux Files** onto the USBMode window to push directly over USB into the active phone folder, with a live target-folder indicator and upload progress.
* **Multi-Select & Sticky Action Footer:** Check multiple files (or **Select All**) with instant search filtering and a sticky bottom action bar for bulk **Download** and **Delete** without scrolling back to the top.
* **Smart Save & Organize-by-File-Type Settings:** Choose between **Ask Each Time** (native OS Save File dialog) or **Auto-Save to Folder** with optional customizable subfolder rules (`Documents`, `Images`, `Videos`, `Music`, `Archives` — unmatched files save directly to the base folder).
* **Deletable Transfer History:** Every download and upload is recorded with `From → To` paths, file size, transfer speed, a **Show** (Reveal in Finder / Explorer) button, per-entry delete, and **Clear All**, while in-app completion toasts auto-dismiss after 3 seconds.

### 3. Diagnostics Drawer
* Dedicated **Connection Log** and **Error Log** tabs with one-click copy for effortless troubleshooting.

## How USB VPN Tethering Works

Unlike native Android USB tethering (which routes at the kernel level and bypasses Android's `VpnService`), **USBMode** uses a zero-APK `scrcpy`-style architecture:

1. Detects your USB-connected Android device over ADB (`adb`).
2. Automatically pushes our tiny, embedded static **`usbmode-agent`** binary (`arm64-v8a` / `armeabi-v7a`) to `/data/local/tmp` on the phone.
3. Launches `usbmode-agent` over an isolated Linux abstract Unix socket (`@usbmode_<sid>`). Because the agent runs as UID `2000`, Android's policy routing automatically sends its outbound connections through your phone's active VPN (`tun0`) without touching Android's `VpnService`.
4. Multiplexes all desktop TCP & UDP/DNS streams over a single persistent USB/ADB stream using `yamux` — with instant auto-cleanup on unplug (`stdin` EOF) and optional auto-reconnect when replugged.
5. Drives the OS virtual network card using embedded `tun2socks/v2` (`gVisor` TCP/IP stack).

## Platform Setup & Building from Source

### Linux First-Time USB Setup
```bash
./packaging/linux/install-linux.sh
```
Installs `udev` rules for Xiaomi/Redmi, Google, Samsung, OnePlus, Motorola, OPPO, Vivo, Huawei, Sony, and generic ADB interfaces.

### Build & Bundle on macOS / Linux
```bash
# 1. Build embedded Android ARM64/ARMv7 agents + desktop CLI & daemon
make all

# 2. Build native Tauri v2 desktop app (.app/.dmg on macOS, .AppImage/.deb on Linux)
make desktop-build
```

### Build & Bundle on Windows (`.exe` NSIS & `.msi`)
```powershell
.\packaging\windows\build-windows.ps1
```
Automatically builds the static Android agents, `usbmode.exe`, `usbmode-daemon.exe`, fetches the official signed WireGuard `wintun.dll`, and builds both the NSIS `.exe` installer and `.msi` installer via Tauri v2.

### Publishing a Multi-OS Release via GitHub Actions
Push a SemVer tag (e.g., `git tag v0.7.0 && git push origin v0.7.0`) and `.github/workflows/build.yml` will automatically run Go tests, compile native bundles on macOS (Apple Silicon + Intel), Linux, and Windows runners, and attach all installers to a new GitHub Release.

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
