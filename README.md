<div align="center">

<img src="apps/desktop/src-tauri/icons/128x128.png" alt="USBMode icon" width="84" height="84" />

# USBMode

**Share your Android phone's internet and VPN over USB, mirror and control your phone screen, and transfer files between Android and macOS, Linux, or Windows with no phone app required.**

[![Latest Release](https://img.shields.io/github/v/release/criptichood/usbmode?style=flat-square&color=10b981)](https://github.com/criptichood/usbmode/releases/latest)
[![Build Status](https://img.shields.io/github/actions/workflow/status/criptichood/usbmode/build.yml?style=flat-square&label=build)](https://github.com/criptichood/usbmode/actions)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-blue?style=flat-square)](https://github.com/criptichood/usbmode/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)

[**Download Latest Release**](https://github.com/criptichood/usbmode/releases/latest) · [Quick Start](#quick-start) · [Screenshots](#screenshots) · [Features](#features) · [Build from Source](#build-from-source) · [License](#license)

</div>

---

**USBMode** is a free, open-source desktop app for people who want to connect an Android phone to a **Mac, Linux, or Windows** computer over USB to:

1. **Share mobile internet and phone VPN over USB** (a modern, cross-platform alternative to PdaNet+ for macOS, Linux, and Windows).
2. **Mirror and control your Android screen over USB** in a dedicated curved pop-out phone window with touch, mouse-wheel scroll, keyboard input, screenshots, and mobile web dev tools.
3. **Copy files and folders over USB** between Android and your computer (especially helpful on macOS, where native Android USB file transfer is missing).

You do **not** need to install PdaNet+ or any third-party app on your Android phone.

---

## Screenshots

| Tether & VPN | Phone Camera Studio |
| :---: | :---: |
| <a href="docs/assets/screenshots/tether.png"><img src="docs/assets/screenshots/tether.png" alt="USBMode Tether and VPN dashboard" width="380" /></a> | <a href="docs/assets/screenshots/camera-studio.png"><img src="docs/assets/screenshots/camera-studio.png" alt="USBMode Phone Camera Studio" width="380" /></a> |
| **Tether & VPN** — connect over USB, monitor live speed, auto-reconnect | **Camera Studio** — live preview, JPEG photos, MP4 video with phone audio |

| File Transfer | Data Usage |
| :---: | :---: |
| <a href="docs/assets/screenshots/file-transfer.png"><img src="docs/assets/screenshots/file-transfer.png" alt="USBMode File Transfer" width="380" /></a> | <a href="docs/assets/screenshots/data-usage.png"><img src="docs/assets/screenshots/data-usage.png" alt="USBMode Data Usage" width="380" /></a> |
| **File Transfer** — browse phone storage, download, upload, and drag-drop | **Data Usage** — local session history, totals, and per-device stats |

| Mirror & Remote Control | Live Screen Mirror |
| :---: | :---: |
| <a href="docs/assets/screenshots/mirror-panel.png"><img src="docs/assets/screenshots/mirror-panel.png" alt="USBMode Mirror workspace" width="380" /></a> | <a href="docs/assets/screenshots/mirror-window.png"><img src="docs/assets/screenshots/mirror-window.png" alt="USBMode live phone screen mirror window" width="300" /></a> |
| **Mirror workspace** — start mirroring, settings, dev tools, screenshots | **Live screen mirror** — pop-out phone window with touch, keyboard, and control rail |

---

## Download

Get the latest installers directly from [**GitHub Releases**](https://github.com/criptichood/usbmode/releases/latest):

| Platform | Installer | Setup Note |
| --- | --- | --- |
| **macOS** (Apple Silicon & Intel) | [Download `.dmg`](https://github.com/criptichood/usbmode/releases/latest) | Drag `USBMode.app` into Applications |
| **Linux** (x64) | [Download `.AppImage` / `.deb`](https://github.com/criptichood/usbmode/releases/latest) | Run `./packaging/linux/install-linux.sh` once for USB access |
| **Windows** (x64) | [Download `.exe` / `.msi`](https://github.com/criptichood/usbmode/releases/latest) | Includes the official signed Wintun driver |

---

## Quick Start

1. **Enable USB debugging** once on your Android phone (`Settings > Developer options > USB debugging`).
2. **Plug in your phone** with a data USB cable and tap **Always allow from this computer** on the phone prompt.
3. **Open USBMode and click Connect** to share your phone's mobile data and active VPN, or switch to **File Transfer** to browse and copy files, **Mirror** to view/control the screen, or **Camera** to use the phone as a local camera studio.

After trusting your computer once, USBMode connects automatically even while your phone screen is locked.

---

## Features

### USB Internet and VPN Tethering
* **Routes your phone's VPN:** Unlike default Android USB tethering, USBMode carries traffic through any active VPN app on your phone (WireGuard, OpenVPN, Windscribe, and more) or regular mobile data.
* **System-wide Virtual Network Card:** Works even with Wi-Fi completely turned off, routing browsers, terminals, Git, VS Code, and desktop apps automatically with IPv6 leak protection.
* **Proxy Only fallback:** Optional local SOCKS5 and HTTP proxy (`127.0.0.1:1080`) with zero administrator prompts.
* **Live speed monitor & auto-reconnect:** Real-time download/upload graph, menu bar speed readout, and automatic recovery if the USB cable is replugged.
* **Window behavior:** closing the main window disconnects the tunnel and quits USBMode; use the tray/menu-bar icon to hide the window while staying connected.

### Android Screen Mirror & Remote Control
* **Dedicated Curved Pop-Out Window:** Mirrors your real Android screen over USB using hardware-accelerated H.264 decoding (WebCodecs) in an aspect-locked curved phone bezel with a detached, collapsible floating control rail — so you can freely switch to Tether, Files, or Usage in the main window.
* **Direct Mouse, Scroll & Keyboard Control:** Click, drag-scroll, swipe, wheel-scroll, and type directly into your phone, plus Back, Home, Recents, Rotate, Volume, Power/Wake, Pin-on-Top, and Physical Screen Off (keeps the mirror live while darkening your phone's display).
* **Phone Audio, Clipboard, App Launcher & Camera:** Optional phone audio to PC, opt-in clipboard sync, quick launch installed phone apps, per-workspace multi-device selectors, and a dedicated **Camera Studio** tab (see below).
* **Instant Screenshots & Media Send:** Copy screenshots directly to your OS clipboard or save full-resolution PNGs via a native Save dialog, and drag-and-drop photos/videos straight onto the phone window at original quality with automatic Android MediaStore/Gallery indexing.
* **Mobile Web Dev Tools (`adb reverse` + Open URL):** Forward any local dev server port (`3000`, `5173`, `8080`, or custom ports) over USB so your phone's real mobile browser can open `http://127.0.0.1:<port>` without interfering with your phone's Wi-Fi or mobile internet, and toggle Android's on-screen software keyboard for UI/UX testing.
* **Isolated Security:** Runs in a dedicated unprivileged `usbmode-mirror-helper` sidecar with a SHA-256-verified embedded `scrcpy-server` binary and single-use WebSocket tickets. *(Note: On Xiaomi/MIUI/HyperOS devices, enable **Developer Options → USB debugging (Security settings)** and **Disable permission monitoring**, then reconnect USB to allow simulated touch/key input.)*

### Phone Camera Studio
* **No driver, no external bridge:** Use your USB-connected Android phone (Android 12+) as a self-contained camera inside USBMode — live preview, **torch**, **zoom slider**, live lens switching, **JPEG photo capture**, and **MP4 video recording** with **phone microphone audio** (`mic-camcorder`). No signed virtual-camera driver, Apple Developer ID, or OBS bridge is required. The camera is intentionally not exposed as a macOS/Windows/Linux system webcam.
* **Multi-phone selection:** The Camera header shows the selected **Camera phone** (model + serial). With two or more ready phones, a device picker shows each model/serial; switching phones restarts the camera on the newly selected device.
* **Separate, configurable save locations:** Photos save as `IMG_YYYYMMDD_HHMMSS.jpg` to `Pictures/USBMode Camera` by default; videos save as `VID_YYYYMMDD_HHMMSS.mp4` to `Movies/USBMode Camera` on macOS (`Videos/USBMode Camera` on Windows/Linux). Both locations are changed from the single **Save locations** section at the top of the Camera tab.
* **Audio in videos:** MP4 recordings carry H.264 video plus a 48 kHz stereo LPCM track captured from the phone microphone (`mic-camcorder`, not device/system output). If the phone blocks mic capture, recording continues silently and is labeled **Silent**.
* **Recent captures:** Shows only the latest photo and latest video with **Reveal**, plus buttons to open the Photos/Videos folders; older captures remain on disk. Lives in the unprivileged `usbmode-mirror-helper` sidecar.

### Android USB File Transfer
* **Phone Memory and SD Card view:** Separates internal Phone Memory from external SD cards with free-space bars and clickable folder breadcrumbs.
* **Drag and drop from your desktop:** Drop files or entire folders from macOS Finder, Windows Explorer, or Linux Files straight into the active folder on your phone.
* **Fast visual browsing:** Color-coded file icons (PDF, Word, Excel, MP4, MP3, images, ZIP, APK, and more), instant search filtering, and multi-select bulk download or delete.
* **Smart save rules & history:** Ask where to save each file or auto-sort downloads into folders (`Documents`, `Images`, `Videos`, `Music`, `Archives`), backed by a deletable transfer history with one-click reveal in Finder or Explorer.

---

## Build from Source

<details>
<summary><strong>macOS &amp; Linux</strong></summary>

```bash
# 1. Build the embedded Android agent, CLI, and daemon
make all

# 2. Build the native desktop installer (.dmg on macOS, .AppImage and .deb on Linux)
make desktop-build
```

Linux users can install Android `udev` USB rules once with:
```bash
./packaging/linux/install-linux.sh
```

</details>

<details>
<summary><strong>Windows</strong></summary>

```powershell
.\packaging\windows\build-windows.ps1
```

This builds the Android agents, `usbmode.exe`, `usbmode-daemon.exe`, fetches the official signed `wintun.dll`, and bundles both `.exe` and `.msi` installers.

</details>

<details>
<summary><strong>Command Line (CLI)</strong></summary>

```bash
# List connected Android devices and active phone VPN status
./bin/usbmode devices

# Share internet and phone VPN with all apps (Virtual Network Card)
sudo ./bin/usbmode connect --mode tun

# Run a local SOCKS5/HTTP proxy at 127.0.0.1:1080 (no admin required)
./bin/usbmode connect --mode proxy
```

</details>

---

## License

USBMode is released under the [**MIT License**](LICENSE).

Windows installers bundle the unmodified official prebuilt `wintun.dll` driver from [Wintun](https://www.wintun.net/), redistributed under its prebuilt binary license.

---

<div align="center">

Built with ❤️ by **criptichood**

</div>
