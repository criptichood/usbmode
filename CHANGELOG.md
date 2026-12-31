# Changelog

All notable changes to **USBMode** follow [Semantic Versioning](https://semver.org/).

## [0.9.0] — Mirror Clarity, Audio, Clipboard, App Launcher, Multi-Device & Camera Preview
* **Privilege Split (SEC-03):** new narrow privileged `usbmode-tun-helper` sidecar on `127.0.0.1:47194` handles only authenticated TUN tunnel start/stop/status; the main daemon stays unprivileged for files/usage/logs/API. Custom selects/switches replace native controls.
* **Camera Studio:** the Phone Camera tab is now a full in-app studio (no test pop-up): live view, lens/resolution/FPS, torch, zoom slider, JPEG photo capture and local MP4 recording with phone microphone audio (`mic-camcorder`, muxed as LPCM with H.264 without re-encoding). Photos and videos save to separate configurable folders (`Pictures/USBMode Camera` and `Movies`/`Videos/USBMode Camera`) controlled from one top-level Save locations section; the Camera header has a multi-phone picker (model + serial) that restarts the camera on switch, and Recent captures shows only the latest photo/video with Reveal plus folder buttons. No OS virtual-camera driver required.
* **Mirror Clarity & Zoom:** In-window zoom/pan (Fit, 1:1 native pixels, Cmd/Ctrl+wheel, 10–400%), negative LOD bias GPU downscaling, static-frame redraw on resize, text-optimized 30 fps/16 Mbps default preset, larger default window, native full-resolution screenshot for Copy.
* **Mirror Usability:** Multi-touch pointer forwarding, Alt/Option+wheel pinch-to-zoom gesture, keyboard shortcut help overlay, quick app launcher (installed app list via scrcpy-server, launch via ADB), live Text Sharpness control in the Mirror window.
* **Drag & Drop Uploads:** Drop files anywhere on the Mirror window or use the Upload button; files go to the dedicated auto-created `/storage/emulated/0/USBMode` folder with MediaStore indexing for Files/Gallery/TikTok pickers.
* **Phone Audio → PC:** Optional raw PCM (48 kHz stereo) audio forwarding via scrcpy-server with Web Audio playback and mute toggle (Android 11+).
* **Opt-in Clipboard Sync:** Phone → PC clipboard when enabled; PC → phone via side-rail button / Cmd+Ctrl+Shift+V and focus sync (default off).
* **Multi-Device:** Independent Tether / File Transfer / Mirror device selectors for setups with multiple USB-connected phones.
* **Dedicated Camera Tab:** Separate Camera workspace tab with custom dropdowns for lens/resolution/FPS, live Camera Studio preview, torch/zoom controls, JPEG photo capture and MP4 video recording with local gallery/reveal; OS-wide virtual webcam remains gated by signed native drivers.
* **Audit Hardening:** Scoped daemon termination by port/process name (SEC-04), dynamic phone DNS for TUN + Linux resolv.conf fallback (REL-07), macOS startup scutil heal + global state restore (REL-08), GitHub Actions pinned to commit SHAs (SEC-14), Rust fmt/clippy/test CI gate (QUAL-03).

## [0.8.0] — Data Usage Analytics, Security Hardening & Cross-OS Reliability
* **Data Usage Tab (`GET /api/usage`):** Tracks completed and live active tunnel sessions locally across restarts with daily/weekly/monthly/all-time/custom date ranges, per-device breakdowns, activity chart, corrupt-ledger backup (`usage.json.corrupt-*`), and bounded 2,000-session retention.
* **Privilege & Elevation Security Hardening (P0/P1):**
  * Eliminated symlink-following `chown` / `chmod` TOCTOU vectors in the usage ledger (`O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, `fchown(2)`, 16 MiB cap), temp-file handoffs (`WriteTempFileForRealUser`, `FinalizeTempFileForRealUser`), and Unix/Windows log file opening (`O_CLOEXEC` / `FILE_FLAG_OPEN_REPARSE_POINT`).
  * Replaced nested double-quoted Windows UAC PowerShell commands with UTF-16LE Base64 `-EncodedCommand` and rejected control characters in macOS AppleScript elevation strings.
  * Hardened Windows private runtime/token directories with user-SID `icacls` DACLs, 8.3 short-name expansion (`GetLongPathName`), ADS/reparse-point blocking, and WireGuard Authenticode verification for `wintun.dll`.
  * Added Linux `SO_PEERCRED` UID verification on the Android abstract Unix socket (`@usbmode_*`), case-insensitive macOS `isForbiddenSystemPath` checks, chunked POST `Content-Type` enforcement, and `51-usbmode-android.rules` (`MODE="0660"`, `< 73-seat-late.rules`).
* **Reliability & UX Fixes:**
  * Added cross-platform single-instance lock (`app.lock`), non-blocking `async` Tauri daemon commands (`spawn_blocking`), SSE 15s keepalives + eviction cleanup + 35s client watchdog, and `Service` connect/disconnect/watcher sequence guards (`connectSeq`, `sync.WaitGroup`).
  * Fixed Windows `reveal_in_finder` verbatim `\\?\` prefix handling, live session visibility in `DataUsagePanel`, HTTP 207 partial-success upload/push results with per-daemon file-op concurrency cap, plain HTTP proxy >15s upload timeouts, `ListFiles` error handling, and spaces in category subfolder inputs.
  * Required all 3-OS platform installers (`dmg`, `AppImage`, `deb`, `exe`, `msi`) to succeed before GitHub Actions publishes a release.

## [0.7.0] — File Explorer UX Overhaul, Native Drag-and-Drop, Transfer History & 3-OS Release CI
* **Sticky Bottom Multi-Select Bar:** Moved bulk **Download (N)**, **Delete**, and **Clear** controls to a sticky footer bar at the bottom of the file list so selected items can be acted on immediately without scrolling back up.
* **Native OS Drag-and-Drop (`POST /api/files/push-paths`):** Wired Tauri v2's `onDragDropEvent` so dragging files or whole folders from macOS Finder, Windows Explorer, or Linux Files displays a clear drop overlay naming the exact destination folder on the phone and pushes directly over USB via `adb push` with a live progress spinner.
* **Ephemeral Toasts + Deletable Transfer History:** Replaced persistent success banners with 3-second auto-dismissing toasts (including single-summary toasts for bulk downloads) and added a dedicated **Transfer History** view (`TransferHistoryPanel.tsx`) recording `From → To` paths, size, speed, timestamp, **Show** (Reveal in Finder/Explorer), per-entry delete, and **Clear All**.
* **Focused "Book / Chapter" Folder View & Auto-Closing Panels:** Storage volume cards and quick-access chips appear at the root overview and collapse automatically when navigating into a subfolder so the file list gets full vertical space. Settings and History panels now auto-close when you interact with the explorer, with clearer **Ask Each Time** vs. **Auto-Save to Folder** copy.
* **Native `rfd` OS File Dialogs (`v0.6.1` fix):** Replaced AppleScript/PowerShell file dialogs with native Rust `rfd::AsyncFileDialog` (`pick_save_file`, `pick_folder`) with automatic fallback to the nearest existing parent directory so macOS Save dialogs never silently fail.
* **Automated 3-OS GitHub Releases:** Upgraded `.github/workflows/build.yml` to build macOS (Apple Silicon & Intel `.dmg`), Linux (`.AppImage` & `.deb`), and Windows (`.exe` & `.msi`) and automatically attach all installers to GitHub Releases on `v*` tags.

## [0.6.0] — Enhanced File Explorer, Multi-Select & Smart Save Routing
* Replaced raw `/sdcard` path display with dynamic storage volume detection (**Phone Memory** vs. external **SD Card**) including real free/total space meters and human-readable clickable breadcrumbs (`Phone Memory › Download`).
* Added distinct color-coded file type icons + extension badges (`FileTypeIcon.tsx`) for PDF, Word/Docs, Excel/CSV, Slides, Images, Videos, Audio/Music, Archives, APKs, Code, eBooks, and Folders.
* Added native OS Save File dialog, Folder Picker, and **Reveal in Finder / Explorer** commands (`pick_save_file`, `pick_folder`, `reveal_in_finder`) in Tauri v2.
* Added multi-select checkboxes, **Select All**, instant filename search filter, bulk download (`/api/files/download-bulk`), and bulk delete.
* Added persistent **Download & Auto-Sort Settings** (`Ask Where to Save` vs. `Save to Folder`, plus customizable **Organize by File Type** subfolder rules where unmatched files save to the base folder).

## [0.5.0] — USB File Transfer over USB
* Added path-safe Android USB file browser & transfer engine (`internal/adb/files.go` + unit tests) supporting `ListFiles`, `PushFile`, `PullFile` (saving to real user `~/Downloads` even under `sudo`), `MakeDir`, and `DeletePath` inside Android shared storage.
* Added streaming multipart upload & file transfer HTTP API endpoints (`/api/files`, `/api/files/upload`, `/api/files/download`, `/api/files/mkdir`, `/api/files/delete`) to `usbmode-daemon`.
* Added **File Transfer** workspace tab in the Desktop UI (`FileTransferPanel.tsx`) with quick storage shortcuts, multi-file upload, drag-and-drop zone, one-click save to Downloads with speed readout, inline new-folder creation, and safe delete confirmation.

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
