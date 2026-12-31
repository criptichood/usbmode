# Phone Camera & Microphone as PC Webcam / Mic over USB — Implementation Plan

> **Goal:** Turn a USB-connected Android phone's high-quality rear/front camera **and/or microphone** into a live, low-latency **PC webcam & mic** (for Zoom, Google Meet, Teams, OBS, Discord, or direct desktop recording) with **zero phone app installation** and **zero root**.
>
> **Status:** In-app camera list + camera preview implemented (Phase 0/Phase 1 partial). OS-wide virtual webcam/mic drivers require signed native extensions/apps (QUAL-04) and are not yet implemented.

---

## 1. Why This Fits USBMode Naturally

USBMode already embeds and SHA-256-verifies **`scrcpy-server-v5.2`** (`internal/mirrorbin`), which natively supports direct Android camera capture over USB (`video_source=camera`) without installing any companion APK:
- **Rear & Front camera selection:** `list_cameras=true`, `list_camera_sizes=true`, `camera_id=<id>`, `camera_facing=front|back`.
- **High-quality video:** `camera_size=1920x1080` (or `4K`), `camera_fps=30|60`, `camera_high_speed=true`, `video_codec=h264`, `video_bit_rate=8000000+`.
- **Live camera controls (already in `scrcpy v5.2` protocol):**
  - `TYPE_CAMERA_SET_TORCH` (flashlight/fill-light on/off)
  - `TYPE_CAMERA_ZOOM_IN` / `TYPE_CAMERA_ZOOM_OUT`
  - Orientation / aspect-ratio lock (`camera_ar=16:9`)
- **Optional Phone Mic → PC audio:** `audio=true`, `audio_source=mic` (Android 11+).

---

## 2. Scope, Platform Requirements & Honest Limitations

### Android-side requirements
- **Phone Camera (`video_source=camera`):** Requires **Android 12+ (API 31+)** for `scrcpy-server`'s APK-less `CameraManager` access.
- **Phone Microphone (`audio_source=mic`, opt-in add-on):** Requires **Android 11+ (API 30+)** for APK-less Opus/FLAC/RAW audio capture over USB. Can be toggled independently (e.g. use a Samsung/Pixel phone's high-quality mic as your PC mic even without turning on the camera).
- *(By contrast, regular **Screen Mirroring, MP4 video recording, screenshots, and opt-in clipboard sync** in `docs/SCREEN_MIRRORING_PLAN.md` work all the way back to **Android 5.0+ (API 21+)**.)*
- **Thermal / battery:** Sustained 1080p60 / 4K encoding warms the phone; USB charging helps, and turning off the phone screen is automatic since camera/mic capture doesn't require the screen to stay on.
- **No concurrent camera lock:** If another app on the phone opens the camera, Android revokes the stream cleanly; UI should surface a clear "Camera in use on phone" state.

### Desktop OS Virtual Webcam & Virtual Mic Layer (The Key Engineering Trade-off)

Capturing H.264 video + Opus/PCM mic audio from the phone into USBMode is **easy and cross-platform** (reuses `internal/mirror` + `usbmode-mirror-helper`). Exposing them as **system-wide virtual devices** selectable in Zoom / Meet / Chrome / Discord has OS-specific requirements:

| OS | Native Virtual Camera | Native Virtual Microphone (Opt-in Add-on) | Signing / Setup Notes |
| --- | --- | --- | --- |
| **macOS (13+)** | **CoreMediaIO (`CMIOExtension`)** System Extension (Swift) | **CoreAudio `AudioServerPlugIn`** (or pipe to **BlackHole** virtual audio driver) | `CMIOExtension` requires Apple Developer ID + notarization (`QUAL-04`). Zero-signing fallback: OBS Virtual Camera + BlackHole. |
| **Linux** | **`v4l2loopback`** (`/dev/videoN`) | **PipeWire / PulseAudio** virtual source (`pw-loopback` / `module-remap-source`) | Works with zero code signing; virtual mic needs no kernel module on PipeWire/PulseAudio. |
| **Windows (11+)** | **Media Foundation Virtual Camera** (`MFCreateVirtualCamera`) | Virtual Audio Endpoint / **VB-Cable** bridge | Signed installer recommended (Authenticode) to avoid SmartScreen warnings. |

---

## 3. Recommended Phased Architecture

Keep all camera capture inside the **unprivileged** `cmd/usbmode-mirror-helper` (never inside the elevated TUN daemon).

### Phase 0 — Live Camera Probe & Capability Discovery (Low Effort)
- [x] Add `GET /api/mirror/cameras` on `usbmode-mirror-helper` running `scrcpy-server` with `list_cameras=true` & `list_camera_sizes=true` to return available lenses (front, main rear, ultrawide, tele) and supported resolutions/FPS.
- [~] Android 12+ requirement enforced by scrcpy-server (clear error surfaced from server log); improve explicit UI copy pending.

### Phase 1 — In-App Camera Preview, Controls & Local Recording (Zero OS Driver Required)
- [x] Reuse `internal/mirror` H.264 pipeline with `video_source=camera`, `camera_id`, `camera_size`, `camera_fps`.
- [x] Add **Camera preview** mode inside the Mirror Settings (source selector + lens/resolution/FPS); controls UI partial:
  - Lens picker (Front / Rear Main / Ultrawide), Resolution (`720p` / `1080p` / `4K`), FPS (`30` / `60`), Rotation/Mirror-flip toggle.
  - Live controls: **Torch/Flashlight toggle** (`TYPE_CAMERA_SET_TORCH`), **Zoom In/Out** (`TYPE_CAMERA_ZOOM_IN`/`OUT`), **Snapshot PNG**.
  - Optional local MP4 recording directly on PC (muxed H.264 without re-encoding).

### Phase 2 — Virtual Webcam & Virtual Mic Output (Per-OS)
- [ ] **Opt-in Phone Mic as PC Mic add-on (`audio_source=mic`, Android 11+):** Toggleable independently of the camera (stream Opus/PCM audio from phone mic → PipeWire/PulseAudio virtual source on Linux, BlackHole/CoreAudio plugin on macOS, or VB-Cable/virtual endpoint on Windows) with live mute button and input level meter.
- [ ] **Linux first (fastest):** Decode H.264 → YUYV/NV12 and write to `v4l2loopback` (`/dev/videoN`); immediately usable in Chrome, Meet, Zoom, OBS. **Blocked: kernel module/driver setup + per-OS verification.**
- [ ] **macOS — blocked on Apple Developer ID/notarization (QUAL-04):**
  - *Short-term (before Apple Developer ID):* Provide a one-click **OBS Virtual Camera** bridge (or local stream source) so it works immediately without disabling SIP.
  - *Long-term (after `QUAL-04` Apple Developer signing + notarization):* Ship a signed Swift `CMIOExtension` embedded in `USBMode.app/Contents/Library/SystemExtensions/` reading frames from `usbmode-mirror-helper` via App Group / Mach IPC so `"USBMode Camera"` appears natively in Zoom, Meet, FaceTime, and Chrome.
- [ ] **Windows:** Implement a Windows 11 Media Foundation virtual camera source (or OBS bridge fallback for Windows 10). **Blocked: native COM virtual camera + signing.**

---

## 4. Security & Privacy Guardrails

- **Explicit user start only:** Never auto-activate the phone camera on USB plug-in.
- **Unmistakable live indicator:** Red **"Camera Active"** badge in the UI + system tray tooltip `"USBMode — Camera Active"` whenever the camera stream is running.
- **Clean hardware release:** Stopping the camera or closing USBMode immediately kills `scrcpy-server`, turns off the torch (`TYPE_CAMERA_SET_TORCH(false)`), and removes ADB forwards.
- **Strict loopback + ticket auth:** Same single-use 10s WebSocket ticket + `Origin`/`Host` + unprivileged sidecar boundaries as `docs/SCREEN_MIRRORING_PLAN.md`.
