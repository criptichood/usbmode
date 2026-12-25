# Changelog

All notable changes to **USBMode** follow [Semantic Versioning](https://semver.org/).

## [0.4.0] — Phase 4: Windows Support (`.exe` / `.msi` + Wintun)
* Implemented native Windows virtual network card networking (`internal/osnet/net_windows.go`) using WireGuard `Wintun` (`USBMode` adapter), static IP/DNS/metric, split-default IPv4 routes, IPv6 leak guard, Administrator UAC privilege check, and hidden-window subprocess execution.
* Added Windows `adb.exe` auto-discovery (`internal/adb/adb.go`).
* Implemented Windows UAC elevation (`Start-Process -Verb RunAs -WindowStyle Hidden`) and `CREATE_NO_WINDOW` daemon launch in Tauri v2 (`apps/desktop/src-tauri/src/lib.rs`).
* Split Tauri bundle resources into OS-specific overlays (`tauri.macos.conf.json`, `tauri.linux.conf.json`, `tauri.windows.conf.json` bundling `usbmode-daemon.exe` + signed `wintun.dll`) and generated `icon.ico`.
* Added `packaging/windows/build-windows.ps1` and expanded GitHub Actions CI (`.github/workflows/build.yml`) to build Windows `.exe` (NSIS) and `.msi` installers alongside macOS `.dmg` and Linux `.AppImage`/`.deb`.

## [0.3.0] — Phase 3: macOS & Linux Hardening + Bundling
* Unified SemVer (`0.3.0`) across `usbmode-cli`, `usbmode-daemon`, `usbmode-agent`, and `apps/desktop` (Tauri v2).
* Added IPv6 leak guard (`::/1` + `8000::/1`) on macOS `utun` and Linux `usbmode0` TUN routes.
* Added automatic USB unplug/replug reconnect in `usbmode-daemon` (`POST /api/settings`) with UI toggle switch.
* Added hide-to-tray on window close and **Disconnect Tunnel** action in macOS menu bar / Linux tray.
* Added Linux `udev` rules (`packaging/linux/99-usbmode-android.rules`), setup script (`install-linux.sh`), and GitHub Actions CI (`.github/workflows/build.yml`) building macOS `.dmg` and Linux `.AppImage`/`.deb`.
* Documented clearly that **no Android app / no PdaNet+ is required** (only USB Debugging).

## [0.2.0] — Phase 2: Control Daemon & Tauri v2 Desktop UI
* Built headless `usbmode-daemon` (`127.0.0.1:47192`) with REST + 1s SSE live telemetry, 60s speed history, structured logs, and strict local `Origin` security.
* Built Tauri v2 + React + TypeScript + Tailwind CSS desktop app with live Download/Upload speed graph, menu bar speed title, one-click macOS/Linux Virtual NIC admin elevation, copyable errors, and split Connection Log / Error Log drawer.

## [0.1.0] — Phase 1: Embedded Android Agent, CLI & Virtual Network Card (TUN)
* Built zero-APK static `usbmode-agent` (`arm64-v8a` / `armeabi-v7a`) over `@usbmode_<sid>` + `yamux`, routing automatically through active Android VPN (`tun0`).
* Built 0-RTT TCP + framed UDP/DNS relay (with automatic UDP→TCP:53 fallback) and embedded `tun2socks/v2` (`gVisor`) dedicated virtual network card (`utun` on macOS with `scutil` reachability & DNS, `/dev/net/tun` on Linux with `resolvectl`).
