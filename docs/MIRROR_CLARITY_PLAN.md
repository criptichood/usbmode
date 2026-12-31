# Mirror Clarity & Readability — Diagnosis and Improvement Plan

> **Scope:** Review of the current mirroring implementation at `5d56642` + the uncommitted WIP (`apps/desktop/src/mirrorRenderer.ts`, `MirrorPanel.tsx`, `MirrorWindow.tsx`, `internal/mirror/manager.go`, `apps/desktop/src-tauri/src/lib.rs`) after real-device testing on a 1080×2400 Android phone.
>
> **User report:** Big headings are readable in the mirror, but small body text and labels in the email/home-screen mirror view are soft and barely legible until the window is enlarged/zoomed. The concern sounds like a "depth" issue, but it is actually display scale / angular size + downscale filtering + video compression + source contrast stacking together.

---

## Implementation status (first clarity pass)

Implemented:
- [x] **In-window zoom/pan** in `MirrorWindow`: `Fit` (1.0) to 4×, `1:1` native-pixel view, zoom around cursor with Cmd/Ctrl+wheel, Cmd/Ctrl `+` / `-` / `0` / `1`, Hand tool or Alt/Option+drag pan, clamped pan, zoom indicator overlay. New pure helpers in `apps/desktop/src/mirrorView.ts` with tests.
- [x] **Renderer downscale improvements** in `mirrorRenderer.ts`: mipmaps generated only when minifying, negative LOD bias (`-0.75`) in all texture lookups, `redraw()` of last uploaded frame on resize/zoom (fixes blur on static screens when resizing/zooming), `preserveDrawingBuffer` disabled, DPR-aware backing store, 2D fallback with DPR-aware resize + last-frame redraw.
- [x] **Text-optimized presets** in `MirrorPanel` + `manager.go` defaults: default `Sharp Text` = native resolution, 30 fps, 16 Mbps; `Smooth Motion` = native, 60 fps, 20 Mbps; `Balanced` = 1600p, 45 fps, 10 Mbps; `Low Bandwidth` = 1080p, 30 fps, 4 Mbps. Old stored `native` preset migrates to `text`; default sharpness lowered to `0.35`.
- [x] **Larger default Mirror window** (`~90%` of available height, respecting window chrome) and updated initial Tauri window size.
- [x] **Native full-res screenshot for Copy** in both `MirrorPanel` and `MirrorWindow` (canvas is fallback only).
- [x] **Inline `MirrorPanel` canvas** constrained with correct aspect ratio so DPR renderer sizing is stable.
- [x] `npm run typecheck`, `npm test` (20/20), `npm run build`, `go test ./internal/mirror/... ./internal/mirrorproto/...`, `gofmt -l .`, `cargo check` pass.

Still open (see P1/P2):
- [ ] On-device visual A/B tuning (LOD bias, sharpness, 30/60 fps presets on the Redmi; verify touch mapping with non-native `max_size`).
- [x] Quick **Text sharpness** control inside `MirrorWindow` (slider panel in the side rail, live-applied and synced with the main Mirror Settings). Debug HUD intentionally skipped — not user-facing value.
- [x] **Drag/drop & file picker uploads directly in the Mirror window**: drop files anywhere or use the Upload button; files go to `/storage/emulated/0/USBMode` by default (auto-created + MediaStore-indexed) so they appear in Files / Gallery / TikTok picker. Old Camera default migrates to the USBMode folder.
- [x] On-device visual tuning of sharpness/presets tested by user (current implementation confirmed improved); drop flow/zoom verification pending next test.
- [~] Optional H.265 capability test / keyframe-interval tuning / decoder fallback — deferred (H.264 raw text presets already tuned; software fallback not added).
- [x] **Comfort modes (font scale / virtual display DPI / contrast filter) — intentionally skipped** (user decision: preserve true device layout/colors; zoom + sharpness solve readability).

---

## 1. Diagnosis — why the mirror looks blurry

### 1.1 It is not a depth problem: the phone is rendered too small
A 1080×2400 phone is a dense display viewed from ~25–30 cm. When it is shrunk to a desktop mirror window of roughly **300–380 CSS px wide**:

- 12sp Android text is ~31–36 source pixels on the phone → **~9–11 CSS px** after fitting the whole screen into the window.
- 9–11 px text is below comfortable desktop reading size (~12–14 px), and even smaller on a 1× (non-Retina) monitor where the canvas backing store is only ~360 px wide.
- Low-contrast thin strokes get averaged toward the background when heavily downscaled. That is why the email's dark-theme body text (gray on near-black) is much harder to read than its bold title; zooming makes the strokes angularly larger and legible again.
- ApowerMirror users report the same issue: small fonts are unreadable without zoom (zoom is a paid feature in some tiers). This is an expected limit of fitting a full 6.7″ phone UI into a small desktop panel, not a bug in depth perception.

**Current WIP contribution:** `defaultPortraitScreenHeight()` is `min(860, max(660, 0.78 * availHeight))` (`apps/desktop/src/components/MirrorWindow.tsx:97-105`), so on a typical laptop the screen area is ~650–700 px tall → only ~300–320 CSS px wide. The new `+ / -` buttons (`MirrorWindow.tsx:511-515`) only resize the OS window up to `maxH = min(1180, availHeight - 60)`; there is no in-window zoom/pan. Once the window hits the clamp, zooming further does nothing.

### 1.2 Downscaling quality: mipmaps without LOD bias blur text
Current `apps/desktop/src/mirrorRenderer.ts`:
- Uses trilinear mipmap filtering (`LINEAR_MIPMAP_LINEAR`, lines 135–138) and regenerates mipmaps every frame (`generateMipmap` line 179).
- Samples with **no negative level-of-detail bias**.
- Applies a 5-tap CAS-style sharpener (lines 29–50, default sharpness `0.45` from `MirrorPanel.tsx:94`) *after* the soft mipmap downscale.
- Sets `preserveDrawingBuffer: true` (line 79), forcing an extra GPU copy/present path every frame.

Research/upstream evidence:
- [scrcpy FAQ — "The quality is low"](https://github.com/Genymobile/scrcpy/blob/v1.22/FAQ.md#client-issues): if the client window is smaller than the device screen, quality is poor, especially text; trilinear mipmapping helps only partially.
- [scrcpy issue #40 — "Low quality display"](https://github.com/Genymobile/scrcpy/issues/40): shrinking e.g. 1440×3120 to 296×640; plain bilinear looks like nearest-neighbor; **mipmap trilinear alone is blurry**; the maintainers found **negative LOD bias (~ -0.5 to -1)** looks much better, and software bicubic/libswscale is best; `Alt+G` pixel-perfect mode is sharpest; increasing bitrate or lowering resolution helps compression; Windows DPI scaling issues are common.
- [scrcpy issue #2016](https://github.com/Genymobile/scrcpy/issues/2016): 720×1520 displayed on a 341×720 grid is still soft; better scaling algorithms were not implemented upstream.
- [scrcpy issue #1394 / #1284](https://github.com/Genymobile/scrcpy/pull/1284): trilinear mipmap filtering was added for downscaling, with known remaining softness.

**Conclusion:** A 5-tap CAS pass after a softened mipmap cannot recover thin text strokes — it mostly increases local edge contrast (and can ring/halo if pushed too high). The downscale filter itself must be sharper (negative LOD bias, Lanczos/bicubic/multi-tap sample, or pixel-perfect view at zoom).

### 1.3 Video encoding is under-allocated for fine text
Current defaults: `max_size=0` (native 1080×2400), `max_fps=60`, `bit_rate=12 Mbps`, `i-frame-interval=1` (`internal/mirror/manager.go:167-201, 259-270`; presets in `MirrorPanel.tsx:65-68`).

- 1080×2400×60 = ~155.5M pixels/s → at 12 Mbps that is **~0.077 bits per pixel per frame**, very low for detailed scrolling UI. H.264 is also 4:2:0 (chroma subsampled), so colored subpixel text edges smear even when luma is acceptable.
- Scrcpy guidance ([doc/video.md](https://github.com/Genymobile/scrcpy/blob/HEAD/doc/video.md), issue #40): quality per area improves with higher bitrate and/or lower resolution; UI/static text benefits from more bits per pixel. A **30 fps / 16–20 Mbps native** stream gives ~0.21–0.26 bpp — ~3× more bits per frame for text, while still looking smooth for touch/UI work.
- `i-frame-interval=1` sends a full IDR keyframe every second; on a mostly static reading screen this wastes bitrate budget and can cause periodic quality pulses. Longer intervals (2–5 s) with proper keyframe request/reconnect handling are better for static text; test on the device.
- H.265/HEVC can give better quality per bit on many devices (scrcpy supports `h265`), but WebCodecs HEVC support varies by platform/webview and some Android encoders are buggy — keep H.264 as the default, offer HEVC only as an experimental option after capability tests.
- The encoder profile/level/rate-control is device-specific; log or inspect `scrcpy-server` output to confirm the encoder and profile actually used on the Redmi/Xiaomi target. Test `--video-bit-rate=16M/20M` and `--max-fps=30` on the real phone before changing defaults.

### 1.4 Source contrast compounds the problem
The emailed screenshot is a dark theme: body copy is muted gray/brown on near-black, while the headline is bold white. After downscale + 4:2:0 H.264 + small font size, the thin low-contrast strokes lose contrast first. This is the app's own design, not something mirroring can invent; it improves immediately with zoom/angular size and loses less with less-aggressive downscaling and higher bitrate. Optional contrast/gamma "Text boost" can help reading but will change colors (keep off by default; never bake into QA screenshots).

### 1.5 Renderer cost and backpressure
- `generateMipmap` on a 1080×2400 RGBA texture every frame + `preserveDrawingBuffer: true` is expensive on integrated GPUs. This can drop frames; both `MirrorWindow.tsx:393-396` (`decodeQueueSize > 3`) and `MirrorPanel.tsx:320` skip deltas until the next keyframe when the queue grows, which can make text appear frozen or to snap into focus only on keyframes.
- Removing per-frame mipmap generation in favor of a direct multi-tap downsample shader (or mipmap with LOD bias generated more cheaply) and removing `preserveDrawingBuffer` reduces latency/CPU and improves perceived sharpness.

### 1.6 Readability vs. fidelity — do not silently change the phone UI scale
Changing Android font scale, `wm density`, or using a virtual display (`scrcpy --new-display=WxH/DPI`) makes text bigger, but:
- changes layout/line wrapping and makes the mirror **not accurately represent what users see on the physical phone** — bad for the production mobile-QA workflow;
- global font/density settings can persist on the physical phone if the helper crashes;
- scrcpy virtual displays require Android 10+ and may have no launcher/empty screen on some devices unless an app is explicitly started ([doc/virtual-display.md](https://github.com/Genymobile/scrcpy/blob/master/doc/virtual-display.md)).

So these belong only in an explicitly labeled optional "Comfort/Desktop layout" mode, **not** as the default fix. **View-only zoom/magnification** is the right default: it preserves the exact physical layout while making pixels angularly larger.

---

## 2. What other mirroring apps do (research notes)

| Tool | Relevant approach / lesson |
| --- | --- |
| **scrcpy** | Native resolution by default; mipmap trilinear downscaling with a negative LOD bias improves text; pixel-perfect mode is sharpest; bitrate is bits per surface area (increase bitrate or reduce resolution); `--max-fps` can be lowered for 30 fps UI work; H.265 sometimes better quality; virtual display DPI controls UI size (optional desktop mode). |
| **ApowerMirror** | Quality presets (up to 2K; 20/30/60 fps; Standard/HD/UHD), Fit/Full-screen/Original-size/rotate; **zoom is essential for small fonts** (users complain small text is unreadable without it). |
| **Vysor** | Quality presets (bitrate/resolution/decoder); notes higher resolution/bitrate can add latency and USB 2.0 can be lower latency than USB 3.0; free tier caps quality/features. |
| **General mirroring guidance** | Match resolution/fps to content: documents/static text benefit from higher resolution/quality preset and lower fps; motion benefits from higher fps; avoid stretching aspect; wired/USB avoids wireless loss. |
| **Virtual-display tools (scrcpy `--new-display=WxH/DPI`)** | For a desktop-like larger text layout: e.g. 1920×1080/240 or 720×1600/360; higher DPI = larger UI; can be empty on devices without a launcher. Good optional "comfort" mode, not equivalent to physical phone view. |

---

## 3. Recommended implementation plan

### P0 — Highest visual impact (keep exact phone layout)

1. **In-window zoom + pan (real view magnifier)**
   - Add `zoom` (1.0 = fit, up to 3×+; optionally cap by source pixels) and `pan {x,y}` state in `MirrorWindow` (and `MirrorPanel` if it mirrors inline).
   - Render into a clipping container; make the canvas element's CSS size = `fitW*zoom × fitH*zoom` inside it, positioned by pan, with **backing store = zoomed CSS size × DPR** so zoom renders crisp GPU output (not browser upscaling of a small bitmap).
   - Controls: toolbar `Zoom − / % / + / Fit / 1:1`; `⌘/Ctrl + wheel` zoom around pointer; `⌘/Ctrl + 0` fit; `⌘/Ctrl + 1` 1:1 native pixel view; pan with `Space + drag` or a Hand tool toggle (preserve normal click/drag for phone touch).
   - Keep coordinates working via `getBoundingClientRect()` normalized mapping (verify taps/swipes at every zoom/pan state, including while canvas is partially off-screen).
   - Cap base window height larger (see item 3) and remember zoom/pan per orientation; reset pan on orientation change.

2. **Sharper downscale shader**
   - Short-term A/B: add a negative LOD bias (`uLodBias`, start at `-0.75`, test `-0.5` / `-1.0`) using `texture(uTex, uv, bias)` / explicit mip level, keep CAS post-pass; compare against plain current shader on a text test page.
   - Better: replace mipmap-per-frame with a **multi-tap downsample shader** (Lanczos-2/3 or Catmull-Rom/bicubic; for >2–3× reduction, 9–13 taps or mipmap+bias) sampling the full-resolution frame texture; this avoids blurry trilinear averaging and the per-frame `generateMipmap` cost.
   - Re-tune CAS/RCAS: move it to a post-downscale pass at output resolution; default sharpness lower (e.g. 0.25–0.35) to avoid halos/ringing on dark text; expose "Sharpness" in the Mirror window side pill (not only the main window drawer).
   - Remove `preserveDrawingBuffer: true`; if canvas copy is still needed, render/capture explicitly or use native `captureMirrorScreenshot` for both Copy and Save (full device PNG, no zoom/CAS baked in).
   - Add `webglcontextlost`/`restored` handling and a 2D fallback that sizes its backing store to CSS×DPR (current 2D fallback draws at native frame size and lets the browser downscale — equally blurry).
   - Fix/verify sampling uniform: document whether `uTexelSize` is output texel or source texel; with a multi-tap kernel use source texel size, and verify on 1:1 and 2× zoom.

3. **Default readability and view presets**
   - Raise default portrait screen height from `0.78 × availHeight` (and 860 cap) toward `~0.90–0.94 × availHeight` (respecting menu bar/dock); persist last window height per orientation. This alone moves a 1080×2400 phone from ~310 to ~380–420 CSS px wide on a laptop.
   - Add view menu presets: **Fit window** (default), **Readable (≈1.25–1.5× fit)**, **1:1 / pixel-perfect** (source pixels shown at native desktop pixel density when possible), plus zoom slider. On low-DPI (DPR 1) monitors, default to a slightly larger window/zoom because the phone is downscaled much more (3× vs 1.5× on Retina).
   - Make the bottom chrome more compact/auto-hide (footer + speaker bar + bezel consume ~74 px; gaining 20–30 px gives more screen without increasing window size).

4. **Tune streaming presets for text clarity**
   - Replace current `Native HD 60fps/12M` default with a **Sharp Text** default: native `max_size=0`, `max_fps=30`, `video_bit_rate=16–20 Mbps`, `i-frame-interval=2` (test 2 vs 1 vs 5 on real device); `Balanced`: `max_size=1600` (or display-matched ~1.25× physical backing width), 30–45 fps, 8–10 Mbps; `Motion/Game`: native, 60 fps, 20–24 Mbps; `Low bandwidth`: 1080, 30 fps, 4 Mbps.
   - General rule: target ~0.18–0.25 bits per pixel per frame for text (bitrate ≈ width×height×fps×bpp, cap 24 Mbps), and let users choose Motion vs Text. Lowering 60→30 fps almost doubles bits per frame at fixed bitrate and reduces encoder load.
   - Test whether `i-frame-interval=1` is causing quality pulses/bitrate waste; longer interval + proper keyframe handling (`TYPE_RESET_VIDEO` or wait for next keyframe on subscriber attach) is preferable if reconnect remains fast.
   - Experiment with `video_codec=h265` behind a capability check (decode support in the current Tauri webview + device encoder support); keep H.264 fallback.
   - Verify touch coordinates and scrcpy protocol fields when `max_size` is non-zero (Balanced/Low bandwidth presets): client currently maps to video dimensions and sends those as screen width/height; confirm against scrcpy-server v5.2's scaling behavior on device with taps near edges/corners.

5. **Fix screenshot copy path**
   - `handleCopyShot` currently reads `canvas.toBlob` first (`MirrorWindow.tsx:575-594`) — with CAS, zoom, and scaled backing this is not the true phone pixels. Prefer `captureMirrorScreenshot()` (`adb exec-out screencap -p`) for both Copy and Save, with canvas as fallback only. This also removes the need for `preserveDrawingBuffer`.

### P1 — Measurement and reliability

- Add an optional **Debug HUD** in MirrorWindow: source W×H, canvas backing W×H, DPR, scale ratio, effective fps, decode queue size, dropped deltas/keyframes, stream bitrate. Tune from data instead of guessing.
- Add quick controls in MirrorWindow side pill: zoom −/+/Fit/1:1, sharpness slider, text/motion preset indicator; don't make users go back to the main window. Verify cross-window preference sync (localStorage `storage` events can be unreliable across Tauri webviews; use a Tauri event or helper preference endpoint if needed).
- Handle decoder fallback: `hardwareAcceleration: 'prefer-hardware'` → on decoder error retry software; show which decoder is active.
- Reduce main-thread/GPU jank: test `mipmap` vs multi-tap shader cost on Intel/Apple integrated GPU; consider OffscreenCanvas/worker; relax `decodeQueueSize > 3` drop-to-keyframe threshold (e.g. drop oldest delta rather than wait for keyframe; or request reset video).
- Re-test on/after `wm size`/orientation changes; ensure DPR/backing store updates on monitor move (`window.devicePixelRatio` change) and ResizeObserver.

### P2 — Optional readability modes (explicit, not default)

- **Comfort / Larger UI mode (changes layout)**: either temporarily set Android font scale (`settings put system font_scale 1.15`), `wm density`, or launch scrcpy with `--new-display=WxH/DPI` (Android 10+; needs `--start-app` on devices without a virtual-display launcher). Save/restore original values; clearly warn that layout/wrapping differ from the physical phone and restore on helper crash/next start. Do **not** enable by default — it breaks the "how it looks on my actual phone" QA workflow.
- **Dark-text readability filter**: optional contrast/gamma/black-lift or local contrast boost for dark low-contrast UIs while reading; off by default and excluded from screenshots. Keep color fidelity for QA/screenshot workflows.
- **Vivid/color**: compare rendered colors against phone `screencap` first; avoid saturation filters. H.265/bitrate and correct sRGB output matter more for perceived vividness.
- **Pinch-zoom multi-touch** for phone apps (currently single pointer; add second pointer for real pinch gestures) — separate from view zoom.

---

## 4. Verification protocol & acceptance criteria

Test device/reference:
- Use the Redmi/Xiaomi 1080×2400 device and a test page containing 9/10/11/12/14sp text in regular + serif, light and dark themes, low-contrast gray-on-black, colored text, emoji, and a photo.
- Capture ground truth with `adb exec-out screencap -p` (phone-native pixels). Capture the mirror window with a macOS screenshot at 100% display scaling and compare visually/A-B (and OCR if desired).

Checks:
1. Default window on a Retina laptop: 12sp dark-theme body text readable without zoom; 10sp readable at `Readable`/1.25× zoom; 1:1 view crisp.
2. A/B screenshots for shader variants: current mipmap+CAS vs LOD-bias mipmap+CAS vs multi-tap Lanczos/bicubic (+CAS), with sharpness 0/0.25/0.35/0.45; pick least halo + clearest strokes.
3. Stream presets: native@60/12M vs native@30/16M vs native@30/20M (and H.265 if supported): inspect text after static render and during scrolling; watch encoder logs for drops/crashes.
4. Touch mapping exactness at zoom 1×, 1.5×, 2×, with pan and both orientations; non-native `max_size` presets tap near all four corners and text fields.
5. Performance: stable frame rate, no persistent decode-queue freeze, CPU/GPU acceptable when hidden/paused; no memory growth over 10 min.
6. Screenshot Copy/Save returns phone-native full-resolution PNG unaffected by zoom/CAS.
7. No change to physical phone's font scale/density in default modes (verify with `settings get system font_scale` / `wm density` before/after).

---

## 5. Current WIP code review notes (uncommitted changes at time of writing)

Files currently modified/untracked: `apps/desktop/src/mirrorRenderer.ts` (new), `MirrorPanel.tsx`, `MirrorWindow.tsx`, `internal/mirror/manager.go`, `apps/desktop/src-tauri/src/lib.rs`.

Good direction already in place:
- WebGL2 GPU renderer instead of CPU 2D canvas, DPR-aware canvas backing store, native 1080×2400 stream, larger initial window size, keyboard focus etc.
- GPU renderer abstraction with 2D fallback keeps older webviews working.

Issues to address in this WIP (details above):
1. `mirrorRenderer.ts`: trilinear mipmap without LOD bias → blurry downscale; consider multi-tap/bias. `preserveDrawingBuffer: true` + per-frame `generateMipmap` cost; CAS defaults at 0.45 after blur; no context-loss recovery; verify `uTexelSize` semantics.
2. `MirrorWindow.tsx`: default `0.78×availHeight` + 860 cap is too small; resize buttons only resize OS window (clamped at max); no in-window zoom/pan; `objectFit: contain` on a 100%×100% canvas is redundant/confusing; copy-shot uses canvas instead of native full-res; decode queue threshold may cause keyframe freezes; sharpness cannot be changed from mirror window.
3. `MirrorPanel.tsx`: presets are `native 60/12M`, `1600p 45/8M`, `1080p 30/4M` — no text-optimized 30fps/high-bitrate preset; sharpness setting lives only in main window drawer and relies on cross-window localStorage `storage` event; default 0.45 may cause ringing.
4. `internal/mirror/manager.go`: default native+60+12M+`i-frame-interval=1` is bit-starved for 1080×2400 text; test 30fps/16–20M and keyframe interval; current comment claiming "razor-sharp at native 60/12M" is not matching the observed result.
5. `lib.rs`: default mirror window `440×860` gets overridden by the JS aspect-locked size from `0.78×availHeight`; make defaults consistent.

---

## 6. Sources / further reading

- scrcpy video options: https://github.com/Genymobile/scrcpy/blob/HEAD/doc/video.md
- scrcpy FAQ (low quality / downscale): https://github.com/Genymobile/scrcpy/blob/v1.22/FAQ.md
- scrcpy issue #40 — Low quality display (mipmap LOD bias, bicubic, pixel-perfect, bitrate): https://github.com/Genymobile/scrcpy/issues/40
- scrcpy issue #2016 — low quality on small window: https://github.com/Genymobile/scrcpy/issues/2016
- scrcpy virtual display docs: https://github.com/Genymobile/scrcpy/blob/master/doc/virtual-display.md
- scrcpy virtual display guide (DPI examples): https://scrcpy.online/guides/virtual-display/
- ApowerMirror FAQ (quality settings/resolution): https://www.apowersoft.com/faq/common-issues-for-apowermirror.html
- ApowerMirror zoom/small fonts review: https://www.klocker-mark.eu/mirroring-mobile-screens-update/
- Vysor video quality presets: https://docs.vysor.io/manual/video-quality
- General mirroring clarity troubleshooting: https://mirrorscreen.tv/troubleshooting/why-is-my-screen-mirroring-blurry-or-pixelated-quality-fixes-that-work

---

## 7. Immediate next step

1. Implement **in-window zoom/pan** + **sharper downscale (LOD bias/multi-tap) + text preset (native/30/16–20M)** + **larger default window** + **native screenshot for Copy**.
2. Run the verification protocol on the Redmi device; use the Debug HUD / A-B captures to lock the best defaults.
3. Only then add optional Comfort/DPI/virtual-display mode and text-contrast filter.
