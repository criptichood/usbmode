<div align="center">

<img src="apps/desktop/src-tauri/icons/128x128.png" alt="USBMode icon" width="84" height="84" />

# USBMode

**Share your Android phone's internet and VPN over USB, and transfer files between Android and macOS, Linux, or Windows with no phone app required.**

[![Latest Release](https://img.shields.io/github/v/release/criptichood/usbmode?style=flat-square&color=10b981)](https://github.com/criptichood/usbmode/releases/latest)
[![Build Status](https://img.shields.io/github/actions/workflow/status/criptichood/usbmode/build.yml?style=flat-square&label=build)](https://github.com/criptichood/usbmode/actions)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-blue?style=flat-square)](https://github.com/criptichood/usbmode/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat-square)](LICENSE)

[**Download Latest Release**](https://github.com/criptichood/usbmode/releases/latest) · [Quick Start](#quick-start) · [Features](#features) · [Build from Source](#build-from-source) · [License](#license)

</div>

---

**USBMode** is a free, open-source desktop app for people who want to connect an Android phone to a **Mac, Linux, or Windows** computer over USB to:

1. **Share mobile internet and phone VPN over USB** (a modern, cross-platform alternative to PdaNet+ for macOS, Linux, and Windows).
2. **Copy files and folders over USB** between Android and your computer (especially helpful on macOS, where native Android USB file transfer is missing).

You do **not** need to install PdaNet+ or any third-party app on your Android phone.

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
3. **Open USBMode and click Connect** to share your phone's mobile data and active VPN, or switch to **File Transfer** to browse and copy files.

After trusting your computer once, USBMode connects automatically even while your phone screen is locked.

---

## Features

### USB Internet and VPN Tethering
* **Routes your phone's VPN:** Unlike default Android USB tethering, USBMode carries traffic through any active VPN app on your phone (WireGuard, OpenVPN, Windscribe, and more) or regular mobile data.
* **System-wide Virtual Network Card:** Works even with Wi-Fi completely turned off, routing browsers, terminals, Git, VS Code, and desktop apps automatically with IPv6 leak protection.
* **Proxy Only fallback:** Optional local SOCKS5 and HTTP proxy (`127.0.0.1:1080`) with zero administrator prompts.
* **Live speed monitor & auto-reconnect:** Real-time download/upload graph, menu bar speed readout, and automatic recovery if the USB cable is replugged.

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
