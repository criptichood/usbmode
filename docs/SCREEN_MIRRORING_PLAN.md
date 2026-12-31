# Phone Mirroring + Full Remote Control over USB — Feature Design & Decision

> **Clarified goal:** The core feature is a **live phone screen in a desktop window that you can fully operate as if holding the phone** — tap/touch, swipe, type, open apps, test real dev/production web & mobile UIs directly on physical hardware (not browser DevTools emulation), capture/copy screenshots without Telegram round-trips, and push original-quality media to phone storage for apps like TikTok.
>
> **Decision summary:** Embed this in **USBMode** as a new **Phone / Mirror** workspace/module rather than starting a separate app. Keep the implementation in its own Go packages and an **unprivileged sidecar helper** (`cmd/usbmode-mirror-helper`) so it can be extracted later without rework. Do **not** add mirroring code to the root/Admin TUN daemon.
>
> **Execution order:** Complete and verify the current-version fixes in `docs/AUDIT_PLAN.md` first, confirm the existing USB tether / File Transfer / Data Usage app is rock-solid, and *then* execute Phase 0 (spike) → Phase 1 (MVP) of this plan.

---

## 1. What the user must be able to do

### Core (MVP)
1. **Live mirroring**: see the phone screen in a desktop container/window at a usable frame rate over USB, with automatic portrait ↔ landscape rotation handling.
2. **Full remote operation** ("phone container") & **real-device UI/UX testing**:
   - tap, click, swipe/drag, long-press, scroll;
   - type text and send key events;
   - Android navigation: Back, Home, Recents, Volume, Power;
   - open and use installed apps (browsers for real-device dev/prod site testing, Telegram, TikTok, Files, etc.) inside the mirror;
   - browse phone files via the phone's own Files app / system pickers;
   - keep the phone usable while connected (handle lock screen minimally; optional stay-awake toggle).
3. **Instant screenshots (zero Telegram round-trips)**:
   - users can naturally use their OS screenshot tool directly on the mirrored window;
   - **plus** a lightweight one-click **Screenshot** toolbar action (Copy PNG to desktop clipboard or Save full-res PNG via native dialog, using the active canvas frame or `adb exec-out screencap -p`) so bug screenshots go straight from real device → desktop/issue tracker.
4. **Upload files to the phone at original quality**:
   - from the PC, push files/folders to shared phone storage (e.g. `Download`, `DCIM/Camera`, `Pictures`, `Movies`);
   - trigger an Android-version-aware **MediaStore scan** so pushed videos/images immediately appear in Android's Gallery/photo picker (e.g. TikTok's upload flow);
   - fast path right from the mirror view ("Send to phone" / drag files onto the phone container) reusing the existing File Transfer engine.
5. **Coexist with existing USBMode features**: mirroring while tethering/file transfer is active; same USB device selection; clean lifecycle (no orphan adb processes/forwards); pause/reduce quality when hidden.

### Optional / nice-to-have (do not block MVP)
- **Local dev-server forwarding (`adb reverse`) + "Open URL on phone"**: expose a specific localhost dev port to the phone and open a validated `http://`/`https://` URL on the phone browser in one click (Phase 2).
- Drag desktop files directly into a specific app's view (e.g. dropping a video on TikTok's upload screen). Android apps do not generally accept arbitrary desktop drops this way; **do not promise it**. Reliable flow = push to phone storage → select in the app's own picker inside the mirror.
- Clipboard sync (opt-in), audio forwarding (Android 11+), screen recording (MP4), multi-touch/pinch, quick app launcher, device frame presets.

---

## 2. Build in USBMode or separate app?

### Recommendation: Embed in USBMode, structured as a removable module

**Embed because:**
- It shares the exact USB plumbing USBMode already owns: `internal/adb` device discovery/serial selection/ADB command execution, agent push patterns, `adb forward` lifecycle, stale-forward cleanup, loopback-authenticated daemon API, Tauri dialogs, existing device picker/status UI, and `PushFile`/file-transfer engine.
- The desired workflow combines mirroring with file pushes and optionally tethering; switching apps breaks that flow.
- One installer, one release pipeline, one updater, one settings surface.

**Why a separate unprivileged sidecar/helper rather than adding to the current daemon:**
- USBMode's daemon can run as root/Admin for TUN (see `SEC-03` in `docs/AUDIT_PLAN.md`). Mirroring involves a persistent video stream, input injection, and file operations — keep it in a per-user unprivileged process. Video/control endpoints must not be served by the root/Admin daemon.
- A sidecar also protects the tunnel from mirror crashes/resource spikes and lets mirroring run while the daemon is elevated for TUN or restarted.

**Make extraction cheap:**
- New Go packages: `internal/mirror` (session lifecycle/config), `internal/mirrorproto` (video/control wire protocol), `internal/reverse` (optional port forwarding).
- New sidecar entry point: `cmd/usbmode-mirror-helper` (loopback + token-protected, parent-PID watched like `usbmode-daemon`).
- New React workspace: `MirrorPanel`/`PhonePanel` as a tab (`USB Tether | File Transfer | Phone | Data Usage`).
- If it later outgrows USBMode, the same packages + sidecar become the standalone app's core; only the shell/installer changes.

**Build a separate app only if** mirroring needs its own phone-side APK/permissions (`MediaProjection`, accessibility, root), a different always-on background service, or a different brand/release cadence. None of that is required for ADB-based mirroring/control on non-rooted phones.

---

## 3. Technical architecture

### 3.1 Capture + control transport: reuse the scrcpy approach

Use **scrcpy-server** (Apache-2.0, no APK installation) pushed to `/data/local/tmp` and launched with `adb shell app_process`:
- The server runs as the shell user, captures the display, streams encoded video, and accepts input events over a control socket.
- Launch with a random session/scid; forward only loopback ports using the same pattern as `ForwardAbstract`; clean up on exit/crash.
- **Video socket:** H.264/H.265/AV1 frames + codec config.
- **Control socket:** touch down/move/up, scroll, key events, text input, clipboard (optional).
- Keep a `screencap -p` + `input tap/swipe/text/keyevent` fallback for a minimal prototype or unsupported OEM cases.
- Verify the current scrcpy-server protocol/version and Apache-2.0 notice before bundling; pin the server version in the repo.

Why not a custom MediaProjection app? It requires installing a companion APK, an on-phone permission flow, and an APK release cycle. scrcpy-server preserves USBMode's "no installed phone app required" promise.

### 3.2 Rendering & streaming transport inside Tauri

- **Desktop ↔ Sidecar transport:** Use a loopback **WebSocket** (`ws://127.0.0.1:47193/ws/mirror`) on the dedicated unprivileged `usbmode-mirror-helper` port for binary H.264/H.265 video frames (server → UI) and binary/compact JSON input control messages (UI → server). Keep REST endpoints (`POST /api/mirror/start`, `POST /api/mirror/stop`, `POST /api/mirror/ticket`, `GET /api/mirror/status`) on the same loopback helper.
- **Target renderer:** **WebCodecs `VideoDecoder` → `<canvas>`** (ideally offscreen / worker) in the Tauri webview for low-latency hardware-accelerated H.264 rendering.
- **Spike first:** WebCodecs availability/performance differs across Tauri webviews (macOS WKWebView, Windows WebView2, Linux WebKitGTK). Validate decode + canvas rendering + input latency on all three; fallback options if unsupported:
  1. MSE (fragmented MP4) for video rendering, or
  2. native Rust decode (FFmpeg/OpenH264) presenting frames in a Tauri window, or
  3. interim: launch a bundled scrcpy viewer process (less integrated, not preferred).
- **Frame pacing & rotation:** Keep the video pipeline off the React render path (never store frames in React state). Drop stale queued frames on backpressure (prefer latest frame/keyframe over growing latency), and handle live portrait ↔ landscape dimension changes by resizing the canvas and recomputing the pointer coordinate transform without tearing down the session.
- Default quality 720p/30fps; adjustable bitrate/fps/resolution. Pause mirroring when the tab is hidden; lower quality during active tethering on USB 2.0.

### 3.3 Input mapping, device screen/lock behavior, keyboard modes & screenshots

- **Pointer, touch & scroll sensitivity:** Map pointer events (mouse, trackpad, or host touchscreen) on the aspect-fit video canvas to device coordinates; send touch down/move/up/swipe/long-press/scroll. Expose a **Mirror Settings** section with **Scroll sensitivity** (`0.5x–3.0x`), **Invert scroll**, and **Show touches** (`show_touches=true` for UI/UX testing & demos).
- **Lock screen & unlocking from the mirror:** Waking the phone (`Power` or `Back` via `TYPE_BACK_OR_SCREEN_ON`) streams the Android lock screen so you can swipe up and enter PIN/pattern/password directly from the mirrored canvas. Biometric prompts or `FLAG_SECURE` fields remain protected by Android (appear black on Android 12+).
- **Stay awake & Physical Screen-Off mode:**
  - **Stay awake** (`stay_awake=true`) prevents Android from auto-locking while connected over USB.
  - **Turn physical screen off** (`TYPE_SET_DISPLAY_POWER(false)` in `scrcpy v5.2`) turns off the phone's physical OLED/LCD panel to save battery and keep the desk dark while the mirrored desktop screen stays 100% live and interactive; automatically restores the physical screen on disconnect.
- **Software Keyboard (IME) vs External Keyboard toggle (UI/UX Testing):**
  - **Show on-screen keyboard (default / UI testing mode):** Uses `TYPE_INJECT_TEXT` + `TYPE_INJECT_KEYCODE` so tapping an input pops up Android's real software keyboard (IME), letting you verify real mobile viewport resizing, sticky headers/footers, and keyboard overlap.
  - **External keyboard mode (hide on-screen keyboard):** Optional toggle using `scrcpy v5.2` UHID virtual keyboard (`TYPE_UHID_CREATE`/`INPUT`/`DESTROY`) or `show_ime_with_hard_keyboard` so Android treats your PC keyboard as a physical external keyboard and keeps the on-screen IME hidden for maximum screen height.
- **Explicit OEM / Android UX states:**
  - **Xiaomi / MIUI / HyperOS:** detect `INJECT_EVENTS` / `SecurityException` failures and guide the user to enable **Developer Options → USB debugging (Security settings)** (otherwise mirroring works view-only).
  - **`FLAG_SECURE` screens** (banking apps, password managers, incognito tabs): Android 12+ blacks out protected surfaces—show a clear non-alarming hint rather than a broken-stream error.
  - Unauthorized device / offline / locked screen states with one-click retry.
- **One-click Screenshot (MVP):**
  - Copy current rendered frame (or full-resolution `adb exec-out screencap -p`) directly to the desktop clipboard, or save as PNG.

### 3.4 Getting PC files onto the phone (core workflow)

Reuse existing file engine (`internal/adb.PushFile` / upload API):
- "Send to phone" action in the mirror UI: choose files/folders + destination (default dedicated `USBMode` folder on internal storage, plus `DCIM/Camera`, `Download`, `Pictures`, `Movies`). Drag/drop anywhere on the pop-out Mirror window (or use its Upload button) pushes directly into that folder, creates it if needed, and triggers MediaStore indexing so files appear in Files / Gallery / TikTok's picker.
- Bytes go PC → adb push → shared storage unchanged (original quality; avoids Telegram/chat compression).
- **Android-version-aware MediaStore scan:** after pushing media, trigger `adb shell content call --uri content://media --method scan_file --arg <quoted-path>` (Android 10+ / API 29+) with fallback to `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://<quoted-path>` (older Android) so the file immediately appears in Gallery / photo picker / TikTok's upload screen.
- Then the user operates the phone UI in the mirror: open TikTok → upload → choose file from phone storage/Gallery. This is the reliable path; **direct drag into a third-party app screen is not guaranteed and is out of scope for MVP**.

### 3.5 Optional: local dev server access from phone (Phase 2)

Useful for real-device mobile web/UI testing against a local dev server:
- Explicit per-port `adb reverse tcp:<port> tcp:<port>` panel (add/list/remove), port validated 1–65535, loopback target only, cleaned up on disconnect/startup.
- Optional **"Open URL on phone"**: validate strictly `http://` or `https://` scheme (reject `file://`, `content://`, `intent://`, and shell metacharacters) and pass as argv to `adb shell am start -a android.intent.action.VIEW -d <url>`.
- Never auto-forward all ports; show a clear warning since the phone can reach that PC loopback service while mapped.

### 3.6 Security boundaries (aligned with `docs/AUDIT_PLAN.md`)

- **Strict privilege separation (`SEC-02`, `SEC-03`):** Mirroring, WebSocket streaming, input injection, and file-push endpoints run exclusively in the **unprivileged** `usbmode-mirror-helper` sidecar, never in the elevated root/Admin TUN daemon.
- **WebSocket auth without token leakage:** Because WebView `WebSocket` cannot set custom `Authorization` headers, authenticate via `POST /api/mirror/ticket` (Bearer token + `Origin` + `Host` + `Content-Type: application/json`) to obtain a **short-lived (10s), single-use ticket** for `ws://127.0.0.1:47193/ws/mirror?ticket=<nonce>`. Enforce strict `Origin` + `Host` checks on WebSocket upgrade to prevent Cross-Site WebSocket Hijacking (CSWSH).
- **Tight Tauri CSP:** Pin `connect-src` in `tauri.conf.json` to the fixed loopback ports (`http://127.0.0.1:47192 http://127.0.0.1:47193 ws://127.0.0.1:47193`) plus `worker-src 'self' blob:` if using a WebCodecs worker—never wildcard origins or LAN IPs.
- **No repeat of audit P0/P1 bugs (`SEC-01`, `SEC-05`–`SEC-08`, `REL-02`, `REL-03`, `REL-11`, `REL-14`):**
  - Open sidecar logs with `O_NOFOLLOW | O_CLOEXEC` and verified non-symlink parent dirs.
  - Reuse the hardened private `0700`/`0600` (Unix) / user-only DACL (Windows) token directory.
  - Never invoke shells (`sh -c`, `powershell -Command`, `osascript`) with interpolated paths; pass `adb` arguments as argv slices.
  - Track mirror session lifecycles with monotonic sequence IDs + `sync.WaitGroup`, handle Windows `OpenProcess` failure in `--parent-pid` watchdog, and make all Tauri mirror commands `async` (`spawn_blocking`).
- **Phone-side socket hardening (`SEC-10`):** Randomize the 31-bit `scid` per session, use `scrcpy-server`'s accept-once listener closure (or `adb reverse` where the PC listens on loopback and phone connects out), and clean up stale `localabstract:scrcpy_*` forwards on startup and exit.
- **Supply-chain pinning (`SEC-12`):** Pin the exact `scrcpy-server` version **and SHA-256 checksum** in the repo/build scripts (fail build on mismatch), and bundle `scrcpy`'s Apache-2.0 `LICENSE`/`NOTICE`.
- **Privacy:** Clipboard sync is opt-in only (off by default); never auto-capture or persist screenshots unless explicitly triggered by the user.

---

## 4. Roadmap

### Phase 0 — Prerequisites & spike
- [x] Complete and verify the current-version remediation in `docs/AUDIT_PLAN.md` (`Batch P0` + `Batch P1` + critical `P2` items) and test existing USB tether / File Transfer / Data Usage end-to-end.
- [x] Commit to unprivileged sidecar architecture (`SEC-03` direction) and fixed loopback port (`127.0.0.1:47193`) + single-use WebSocket ticket auth.
- [x] Pin and SHA-256-verify `scrcpy-server-v5.2` + Apache-2.0 `LICENSE.scrcpy` in `internal/mirrorbin`.
- [~] Live-device verification of video decode, touch/keyboard control, Xiaomi `USB debugging (Security settings)`, and TikTok upload picker after MediaStore scan (ready for user testing on real Android device).

### Phase 1 — MVP: live mirror + full control + instant screenshot + media push
- [x] Unprivileged `cmd/usbmode-mirror-helper` sidecar with `--parent-pid` watchdog, `O_NOFOLLOW|O_CLOEXEC` logs, single-use WS ticket auth, strict `Origin`/`Host` checks, and `localabstract:scrcpy_*` cleanup.
- [x] Mirror session lifecycle (`start/stop`, monotonic `sessionSeq`, serial, quality settings, status/error codes, auto-stop on device disconnect).
- [x] Live video canvas with aspect fit, portrait ↔ landscape rotation, and frame-drop backpressure handling.
- [x] Input: tap/click, swipe/drag, long-press, scroll, text/keyboard, Back/Home/Recents, volume/power.
- [x] One-click **Screenshot** button (Copy PNG to desktop clipboard or Save full-res PNG) in addition to normal OS screenshot of the mirror window.
- [x] Phone / Mirror tab in workspace; reuse device picker; clear UX states for unauthorized/offline, Xiaomi `INJECT_EVENTS`, and `FLAG_SECURE`; stay-awake toggle.
- [x] "Send to phone" file push panel/drag-drop to shared storage + MediaStore scan (`TYPE_SCAN_FILE` + Android 10+ `content call ... scan_file` fallback); reuse upload/push engine.
- [x] Tests: protocol framing helpers (`internal/mirrorproto`), WebSocket ticket/Origin/URL auth (`internal/mirror`), binary WS frame parsing & coordinate mapping (`apps/desktop/tests/frontend.test.mjs`).

### Phase 2a — Mirror clarity & readability (see `docs/MIRROR_CLARITY_PLAN.md`)
- [x] In-window zoom/pan (`Fit` / `1:1`, Cmd/Ctrl+wheel, Hand/Alt+drag pan) with crisp zoomed canvas backing and `mirrorView` tests.
- [x] Sharper downscale renderer (negative LOD bias, mipmaps only when minifying, static-frame redraw on resize/zoom, `preserveDrawingBuffer` disabled, DPR-aware fallback).
- [x] Text-optimized stream preset (Sharp Text native 30fps/16 Mbps default, Motion 60/20, Balanced, Low Bandwidth) + larger default window.
- [x] Native full-res screenshot for Copy path. `[~]` on-device A/B tuning + touch mapping check at non-native sizes/zoom still pending.
- [x] Quick **Text sharpness** control in Mirror window (debug HUD intentionally skipped). Drag/drop or Upload button sends files into the dedicated `USBMode` folder with auto-mkdir + MediaStore scan.
- [x] **Comfort modes (font scale / virtual DPI / contrast) — intentionally skipped** (user decision: zoom + sharpness + presets preserve true device UI/colors; see `docs/MIRROR_CLARITY_PLAN.md`).

### Phase 2 — Workflow accelerators (real-device dev & power features)
- [x] Mirror Settings drawer (persisted): **Physical Screen-Off toggle** (`TYPE_SET_DISPLAY_POWER`), **Scroll sensitivity / Invert scroll**, **Show touches** (`show_touches`), **Software Keyboard (IME) vs External Keyboard** toggle (`show_ime_with_hard_keyboard`), and **Send Media destination** selector.
- [x] Reverse local dev-server port forwarding (`adb reverse`, explicit port list/remove/cleanup on exit) + validated "Open URL on phone" (`http://`/`https://` only).
- [x] Expanded Theater View toggle for the mirrored phone screen + quality presets (`480p`/`720p`/`1080p`) + pause decoding when hidden (`visibilitychange`).
- [x] Multi-touch pointers + Alt/Option+wheel pinch, keyboard shortcut help overlay, quick app launcher (camera/list apps via scrcpy-server; launch via ADB).

### Phase 3 — Advanced
- [x] Audio forwarding **Phone → PC** (Android 11+, raw PCM 48 kHz stereo via scrcpy-server, Web Audio playback with mute control; Audio-only/mic source remains optional).
  - *Note on **PC Mic → Phone** (using PC microphone inside a mirrored Android app):* **Out of scope / platform limitation on non-rooted Android.** Android's `AudioFlinger` does not expose a virtual microphone injection API to `adb shell` (UID 2000) or unprivileged processes; feeding a PC mic into Android requires either Bluetooth HFP (PC acting as a Bluetooth headset), a physical USB-C audio adapter, or a rooted custom Audio HAL.
- [x] **Screen recording to MP4 — intentionally skipped** (user decision; screenshot/copy remains).
- [x] Opt-in **clipboard sync** (default off): phone clipboard → PC when enabled; PC clipboard → phone via side-rail button / Cmd+Ctrl+Shift+V and focus sync. Keyboard typing remains direct input, independent of clipboard.
- [x] **Multi-device handling**: independent Tether / Files / Mirror device selectors when multiple authorized devices are connected (e.g. one phone tethered, another mirrored/files). Mirror-while-tethering bandwidth indicator remains optional.
- [~] **Extraction-ready module separation**: mirroring lives in `cmd/usbmode-mirror-helper` + `internal/mirror*` + `apps/desktop/src/mirror*`; no standalone app built (not needed while all work together).
- [~] **Phone camera**: camera list + dedicated **Camera Studio** tab with live preview, torch/zoom controls, JPEG photo capture and MP4 video recording with phone microphone audio into separate Photos/Videos folders (Android 12+) implemented; OS virtual webcam driver/extension remains blocked on code signing/driver work — see `docs/PHONE_WEBCAM_PLAN.md`.

---

## 5. Risks & mitigations

| Risk | Mitigation |
| --- | --- |
| WebView codec support varies (WKWebView/WebKitGTK/WebView2) | Spike first; WebCodecs → MSE → native Rust decode fallback chain. |
| USB bandwidth shared with tethering/files | Default 720p/30fps, quality presets, pause hidden, drop stale frames on backpressure, lower bitrate during active transfer. |
| OEM/Android restrictions (`INJECT_EVENTS` on Xiaomi/MIUI, `FLAG_SECURE` black screens) | Test Redmi/Xiaomi, Samsung, Pixel; detect `SecurityException` and show exact Developer Options guidance; explain `FLAG_SECURE` in UI; keep `screencap`/`input` fallback. |
| App upload picker doesn't see pushed file | Use Android 10+ `content call ... scan_file` with `MEDIA_SCANNER_SCAN_FILE` fallback; default destinations `DCIM/Camera` + `Download`; show saved path. |
| Direct drag-drop into TikTok/app UI doesn't work | Do not promise; use push-to-storage → picker flow inside mirror. |
| Root daemon security surface & WebSocket CSWSH | Separate unprivileged sidecar (`usbmode-mirror-helper`); never expose mirror APIs on elevated daemon; single-use 10s WS ticket + strict `Origin`/`Host` upgrade checks + pinned Tauri CSP. |
| Reverse forwarding / URL open abuse | Explicit port only, loopback target, list/remove, cleanup, warning; strict `http://`/`https://` validation with argv-only `adb` invocation. |
| `scrcpy-server` supply-chain / license drift | Pin exact version + SHA-256 checksum verified at build time; bundle Apache-2.0 `LICENSE`/`NOTICE`; protocol tests. |
| Input latency / misaligned touches on rotation | Map coordinates from actual rendered video rect/dimensions; recompute on rotation frames; test on real devices. |

---

## 6. Immediate next step

1. Execute and verify the remediation batches in `docs/AUDIT_PLAN.md` (`P0` → `P1` → `P2`) on the current USBMode app and test on a real device to ensure zero regressions.
2. Run the `scrcpy-server` + Tauri WebCodecs/WebSocket decode & control spike on macOS and confirm real-device web testing + instant screenshot + TikTok upload from pushed phone storage.
3. If the spike passes, scaffold `internal/mirror*`, `cmd/usbmode-mirror-helper`, and the Phone tab per Phase 1.

No source files were changed for this design; implementation starts only after the audit fixes are verified and approved.
