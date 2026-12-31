# USBMode — Production Readiness Audit & Remediation Plan

> **Scope:** Read-only sweep of the Go daemon/agent, ADB/file layer, Tauri shell, React UI, CI, and packaging at commit `6d660bc` (2026-12-30).
> **Status legend:** `[ ]` pending, `[~]` in progress, `[x]` fixed and verified.
> **Rules:** Fix in priority order; after each batch run the verification gate; do not commit without explicit approval.

---

## Audit Progress Tracker

- [x] **Phase 1:** Code Quality, Standards & Baseline Rating (read-only)
- [x] **Phase 2:** Security, Auth & Local-API Audit (read-only)
- [x] **Phase 3:** AI / MCP Surfaces — **N/A** (desktop app has no AI/MCP endpoints)
- [x] **Phase 4:** Client Flow, Resource Exhaustion & Reliability Audit (read-only)
- [x] **Phase 5:** Prioritized Remediation (`P0` → `P3`), Full Verification & Final Re-Score *(open items listed below)*
- [x] **Future feature design:** Screen mirroring + control over USB — see `docs/SCREEN_MIRRORING_PLAN.md` *(implemented; see remaining tags)*

---

## Baseline (commit `6d660bc`)

### Automated checks observed
| Check | Result |
| --- | --- |
| `go vet ./...` | Pass (prior session, no findings) |
| `go test -race ./...` | Pass (all packages) |
| `gofmt -l .` | Clean |
| `npm run typecheck` | Pass |
| `npm test` | Pass (frontend unit tests) |
| `npm run build` | Pass |
| `cargo check` | Pass |
| `cargo clippy --release --features tauri/custom-protocol` | 1 warning: `std::io::Error::new(ErrorKind::Other, e)` at `apps/desktop/src-tauri/src/lib.rs:761` |

### Later verification gate (run after every remediation batch)
```bash
gofmt -l .
go vet ./...
go test -race ./...
cd apps/desktop && npm run typecheck && npm test && npm run build
cd src-tauri && cargo fmt --check && cargo clippy --release --features tauri/custom-protocol
```

---

## Findings & Remediation Checklist

### P0 — Fix before next release

- [x] **SEC-01 — Local privilege escalation & DoS via usage ledger path (Unix elevated daemon)**
  - **Locations:** `internal/daemon/usage.go`, `internal/daemon/usage_safe_unix.go`, `internal/daemon/usage_safe_windows.go`, `internal/daemon/usage_safe_other.go`, `apps/desktop/src-tauri/src/lib.rs` (`ensure_private_dir`, `write_private_token_file`).
  - **Fixed:** `load()` opens with `O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC` (Unix) or `FILE_FLAG_OPEN_REPARSE_POINT` (Windows), verifies regular file via `fstat`/handle info, and caps reads at 16 MiB. `saveLocked()` never `chown`s an existing directory, refuses symlink/non-regular targets, uses `f.Chown()` (`fchown(2)`) + `tmp.Sync()` on the open temp file before closing/renaming, and removes all post-close/post-rename path `Chmod`/`Chown`. `ensure_private_dir()` and `write_private_token_file()` in Rust verify `symlink_metadata()`. Regression tests added in `internal/daemon/usage_test.go` and `apps/desktop/src-tauri/src/lib.rs`.

- [x] **SEC-02 — Windows elevated daemon keeps Administrator privileges for all operations** *(ACL/reparse/8.3/logopen hardened and full privilege split completed by SEC-03)*
  - **Locations:** `cmd/usbmode-daemon/logopen_windows.go`, `internal/adb/privdrop_windows.go`, `internal/adb/files.go`, `apps/desktop/src-tauri/src/lib.rs` (`harden_windows_private_acl`).
  - **Fixed (P0):** Added reparse-safe `openSafeLogFile` on Windows (`FILE_FLAG_OPEN_REPARSE_POINT` + `GetFileInformationByHandle` before truncate); added Windows `icacls` user-SID/SYSTEM/Admins DACL hardening on private runtime/data dirs and token file; added `validatePlatformLocalHostPath` in `privdrop_windows.go` to expand 8.3 short names (`GetLongPathName`), block NT device namespaces (`\\?\`, `\\.\`, `\??\`), block NTFS Alternate Data Streams, and reject reparse-point components. Remaining privilege split (unprivileged daemon + narrow TUN helper) is completed in `SEC-03` (Batch P1).

- [x] **SEC-05 — Windows PowerShell command injection in `elevate_daemon_locked`** *(added in second-pass sweep)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs` (`build_windows_elevate_ps_command`, `encode_powershell_utf16le_base64`, `escape_ps_single_quoted`).
  - **Fixed:** Replaced double-quoted nested `-Command` interpolation with UTF-16LE Base64 `-EncodedCommand` built from single-quoted literals with `\0`/`\r`/`\n` rejection. Added Rust unit tests verifying metacharacter neutralization (`$`, `` ` ``, `"`, `'`, `$(...)`) and control-char rejection.

### P1 — High impact; fix next

- [x] **SEC-03 — Long-lived elevated daemon exposes the whole file-transfer API** *(split: unprivileged `usbmode-daemon` keeps files/usage/logs/API on 47192; new `usbmode-tun-helper` on 47194 only accepts authenticated loopback `/api/tun/start|stop|status|health|shutdown`; Tauri elevation now starts only the helper)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs:459-583` (`elevate_daemon_locked`), `internal/daemon/server.go:34-52` (all routes on the same daemon), `internal/daemon/files.go:57-536` (file handlers).
  - **Issue:** After one TUN connection, the root/Admin process remains alive until app exit and continues serving directory listing, multipart uploads, downloads, path pushes, deletes, and JSON parsing. This is a large privileged attack surface unrelated to TUN.
  - **Fix:** Split into (a) unprivileged control daemon for files/usage/logs and (b) a short-lived or minimal privileged helper that only configures/tears down TUN/routes/DNS (and is invoked per session). At minimum, restrict privileged mem/API surface and run file handlers in a separate unprivileged process.

- [x] **SEC-06 — Symlink-following `os.Chown` TOCTOU in temp-file handoff to `SUDO_USER`** *(fixed)*
  - **Locations:** `internal/adb/adb.go`, `internal/adb/privdrop_unix.go`, `internal/daemon/files.go`, `internal/adb/tempfile_test.go`.
  - **Fixed:** Replaced path-based `os.Chown` with `chownFileToRealUser(f *os.File)` (`f.Chown` / `fchown(2)`) called on open descriptors before `Close()` in `WriteTempFileForRealUser` and `FinalizeTempFileForRealUser`.

- [x] **SEC-07 — Unix `openSafeLogFile` leaks writable root log FD (`O_CLOEXEC` missing) and follows parent-directory symlinks** *(fixed)*
  - **Locations:** `cmd/usbmode-daemon/logopen_unix.go`.
  - **Fixed:** Added `syscall.O_CLOEXEC` to `syscall.Open` and verified `filepath.Dir(path)` is a non-symlink directory via `os.Lstat` before opening.

- [x] **SEC-08 — macOS AppleScript string literal injection/breakage on newlines (`\n`/`\r`)** *(fixed)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs` (`build_macos_applescript_shell_command`).
  - **Fixed:** Rejects `\0`, `\r`, and `\n` before escaping and invoking `osascript`, with Rust unit test coverage.

- [x] **REL-01 — CI can publish a partial release** *(fixed)*
  - **Locations:** `.github/workflows/build.yml`.
  - **Fixed:** `release` job now requires `needs.bundle-desktop.result == 'success'` and asserts all expected installer extensions (`dmg`, `AppImage`, `deb`, `exe`, `msi`) exist before creating the GitHub Release.

- [x] **REL-02 — No single-instance guard** *(fixed)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs` (`acquire_single_instance_lock`, `InstanceLockGuard`).
  - **Fixed:** Acquires a cross-platform OS file lock (`File::try_lock()`) on `runtime_dir/app.lock` at startup; a second instance exits cleanly before managing `DaemonSession`, so it never touches the token or kills the active daemon.

- [x] **REL-03 — Blocking Tauri commands run on the main thread** *(fixed)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs` (`ensure_daemon`, `reset_daemon`, `elevate_daemon`).
  - **Fixed:** Converted all three commands to `async fn` and offloaded blocking daemon/elevation loops onto `tauri::async_runtime::spawn_blocking`.

- [x] **REL-04 — SSE stream lacks heartbeat/eviction cleanup** *(fixed)*
  - **Locations:** `internal/daemon/server.go` (`handleEvents`), `internal/daemon/service.go` (`Subscribe`), `apps/desktop/src/api.ts` (`subscribeDaemonEvents`).
  - **Fixed:** Added 15s `: ping\n\n` SSE keepalive heartbeats, explicit `close(old)` on subscriber cap eviction with `case snap, ok := <-ch:` exit handling, and a 35s client-side watchdog timer that aborts stalled streams and reconnects.

- [x] **REL-05 — Data Usage robustness, durability & polling behavior** *(fixed)*
  - **Locations:** `internal/daemon/usage.go`, `internal/daemon/usage_test.go`, `apps/desktop/src/components/DataUsagePanel.tsx`.
  - **Fixed:** Added `tmp.Sync()` + error logging, corrupt ledger backup (`usage.json.corrupt-<timestamp>` + unit test), 2,000-session retention cap, exponential polling backoff (10s → 60s) with error deduplication, and custom start ≤ end date validation.

- [~] **REL-06 — File transfer partial failures, progress, and concurrency** *(partial push/upload HTTP 207 + concurrency cap fixed; byte progress/cancel & component split follow-up)*
  - **Locations:** `internal/daemon/server.go` (`fileSem`), `internal/daemon/files.go` (`handleUploadFile`, `handlePushPaths`, `handleDownloadFile`, `handleDownloadBulk`), `apps/desktop/src/api.ts`, `apps/desktop/src/components/FileTransferPanel.tsx`.
  - **Fixed:** Added per-daemon heavy file-op concurrency cap (`fileSem` = 2, HTTP 429 when busy), HTTP 207 partial-success responses with per-item `failed` entries for both multipart upload and local-path push, UI recording of succeeded items with `"Uploaded x of y"` reporting, and stale-folder reload guards.

- [x] **REL-10 — `reveal_in_finder` is 100% broken on Windows (rejects every local path as UNC)** *(fixed)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs` (`validate_windows_reveal_path`, `reveal_in_finder`).
  - **Fixed:** Checks `\\?\UNC\` first, strips `\\?\`, then rejects `\\` network UNC paths; passes `/select,` and `clean` as separate arguments to `explorer.exe`. Added Rust unit tests.

- [x] **REL-11 — `Service` connect/disconnect/watcher state-machine races & untracked watcher goroutine** *(fixed)*
  - **Locations:** `internal/daemon/service.go` (`connectSeq`, `connect`, `Disconnect`, watcher goroutine).
  - **Fixed:** Added monotonic `connectSeq` to gate `connectCancel` cleanup, error transitions, and engine installation; moved state/timestamp resets in `Disconnect()` inside `if s.engine == eng`; tracked unexpected-disconnect watcher goroutine with `s.wg`.

- [x] **REL-12 — `DataUsagePanel` freezes `range.endMs` at mount time, hiding new/live sessions** *(fixed)*
  - **Locations:** `apps/desktop/src/components/DataUsagePanel.tsx`.
  - **Fixed:** Added `fetchedAt` timestamp updated on every successful `fetchUsage()` and passed `new Date(fetchedAt)` to `buildUsageRange` and `buildUsageBuckets` so live and newly started sessions appear immediately.

### P2 — Medium / Low; quality, compatibility, maintainability

- [x] **REL-07 — TUN mode hardcodes public DNS and has no IPv6 payload** *(dynamic phone DNS via `net.dns1..4` + Linux non-resolved `/etc/resolv.conf` fallback added; IPv6 payload support documented as future)*
  - **Locations:** `internal/osnet/osnet.go:16-17` (`DefaultDNSServers = 1.1.1.1, 8.8.8.8`), `internal/osnet/net_darwin.go:215-243`, `internal/osnet/net_linux.go:74-82`, `internal/osnet/net_windows.go:94-105`, `cmd/usbmode-agent/main.go:120-158` (`discoverDNSServers` unused by TUN path).
  - **Issue:** Private/corporate VPN DNS and split-horizon hostnames will not resolve; DNS queries bypass phone's configured DNS. On Linux systems without `systemd-resolved`, `resolvectl` is skipped silently so TUN DNS is never configured. IPv6 is routed into TUN only as a leak guard, so IPv6-only/NAT64 networks may fail.
  - **Fix:** Query phone's active DNS (via `getprop`/Android resolver or agent) and configure TUN DNS dynamically, with fallback to public resolvers only if unreachable (and support non-`systemd-resolved` Linux DNS fallback). Document IPv6 limitation; evaluate IPv6 TUN support later.

- [x] **REL-08 — macOS stale scutil state after hard crash** *(startup `osnet.HealStaleState()` + previous global IPv4/DNS snapshot/restore)*
  - **Locations:** `internal/osnet/net_darwin.go:115-118` (stale keys cleared only inside `ConfigureTUN`), `internal/osnet/net_darwin.go:142-175` (normal cleanup), `cmd/usbmode-daemon/main.go:40-129` (no startup heal).
  - **Issue:** If the daemon is killed while TUN is active, `State:/Network/Service/usbmode/*` and possibly Global IPv4/DNS keys point at a dead utun until the next connect or reboot.
  - **Fix:** Perform an elevated startup heal that removes USBMode-owned scutil keys if no live USBMode utun exists; snapshot previous global DNS/IPv4 state before overwriting and restore on teardown rather than deleting blindly.

- [x] **SEC-04 — Process termination is broader than this app** *(now resolves PIDs listening on 47192 and verifies `usbmode-daemon` process name before TERM/KILL; Windows PowerShell scoped by port)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs:284-345` (`pkill -x usbmode-daemon`, `taskkill /IM`), `lib.rs:485-521` (macOS/Linux elevated kill), `lib.rs:541` (Windows `Stop-Process -Name usbmode-daemon -Force`).
  - **Issue:** Killing by process name can terminate another logged-in user's or another session's daemon, or an unrelated process using the same name (cross-user interference/DoS).
  - **Fix:** Identify and kill only the process bound to `127.0.0.1:47192` (or the PID recorded in a daemon PID file/authenticated `/api/shutdown`), verify executable path/owner before signaling.

- [x] **SEC-09 — Case-insensitive macOS bypass of `isForbiddenSystemPath` & missing `/private/var/*` entries** *(fixed)*
  - **Locations:** `internal/adb/privdrop_unix.go`.
  - **Fixed:** Lowercases both `clean` and `prefix` on `darwin` and added `/private/var/spool` and `/private/var/db` to the blocklist.

- [x] **SEC-10 — Android abstract Unix socket accepts connections from any UID (missing `SO_PEERCRED`)** *(fixed)*
  - **Locations:** `cmd/usbmode-agent/main.go`, `cmd/usbmode-agent/peercred_linux.go`, `cmd/usbmode-agent/peercred_other.go`.
  - **Fixed:** Added `SO_PEERCRED` (`unix.GetsockoptUcred`) verification on accepted Linux abstract Unix socket connections, rejecting any peer UID other than `os.Getuid()` or `0`.

- [x] **SEC-11 — `Content-Type: application/json` check bypassed by chunked POST requests** *(fixed)*
  - **Locations:** `internal/daemon/server.go` (`withLocalSecurity`).
  - **Fixed:** Changed `r.ContentLength > 0` to `r.ContentLength != 0` so chunked POST requests (`ContentLength == -1`) also require `Content-Type: application/json`.

- [x] **SEC-12 — Windows build downloads `wintun-0.14.1.zip` without SHA-256 or Authenticode verification** *(fixed)*
  - **Locations:** `packaging/windows/build-windows.ps1`.
  - **Fixed:** Verifies `Get-AuthenticodeSignature` `Status -eq "Valid"` and WireGuard signer subject before bundling `wintun.dll`.

- [x] **SEC-13 — Linux `udev` rules set world-writable `MODE="0666"` and `99-` prefix disables `TAG+="uaccess"`** *(fixed)*
  - **Locations:** `packaging/linux/51-usbmode-android.rules` (renamed from `99-usbmode-android.rules`), `packaging/linux/install-linux.sh`.
  - **Fixed:** Renamed to `51-usbmode-android.rules` (`< 73-seat-late.rules`), changed `MODE="0666"` to `MODE="0660"`, and updated `install-linux.sh` to remove any legacy `99-usbmode-android.rules`.

- [x] **SEC-14 — Unpinned third-party GitHub Actions in build & release jobs** *(all actions pinned to full commit SHAs)* *(deferred: pin to exact commit SHAs on next release tag)*
  - **Locations:** `.github/workflows/build.yml:112,116,240`.
  - **Issue:** `softprops/action-gh-release@v2` (with `contents: write`), `dtolnay/rust-toolchain@stable`, and `Swatinem/rust-cache@v2` use mutable tags/branches instead of immutable commit SHAs.
  - **Fix:** Pin all third-party actions to full 40-character commit SHAs with version comments.

- [x] **REL-13 — Plain HTTP proxy uploads abort after 15s due to uncleared sniff deadline** *(fixed)*
  - **Locations:** `internal/proxy/handler.go` (`handleHTTP`).
  - **Fixed:** Cleared `conn.SetReadDeadline(time.Time{})` before `req.Write(upstream)`.

- [x] **REL-14 — Orphaned elevated daemon on Windows when parent exits before `OpenProcess`** *(fixed)*
  - **Locations:** `cmd/usbmode-daemon/parentwatch_windows.go`.
  - **Fixed:** Calls `onParentGone()` and returns when `windows.OpenProcess` fails.

- [x] **REL-15 — `ListFiles` silently returns empty directory on nonexistent/inaccessible Android paths** *(fixed)*
  - **Locations:** `internal/adb/files.go` (`ListFiles`).
  - **Fixed:** Scoped `|| true` to `find` only (`cd %s && (find ... || true)`) so failed `cd` returns an error.

- [x] **REL-16 — File Transfer async reload race, missing mutation timeouts & multipart `serial` ordering** *(fixed)*
  - **Locations:** `apps/desktop/src/api.ts`, `apps/desktop/src/components/FileTransferPanel.tsx`, `internal/daemon/files.go`.
  - **Fixed:** Guarded post-upload `loadDirectory` with current path + device refs; added 30s/60s `timeoutSignal` to `createDeviceFolder`, `deleteDevicePath`, and `deleteDevicePaths`; passed `serial` and `path` via URL query params in `uploadDeviceFiles` and read them as defaults in `handleUploadFile`.

- [x] **REL-17 — `DownloadSettingsPanel` strips trailing spaces on every keystroke in category folder inputs** *(fixed)*
  - **Locations:** `apps/desktop/src/components/DownloadSettingsPanel.tsx`.
  - **Fixed:** Strips only unsafe path characters on `onChange` and commits `sanitizeSubfolderName` (`.trim()`) on `onBlur`.

- [x] **REL-09 — Closing the main window kills an active tunnel** *(decision documented: closing main window quits/disconnects; use tray/close behavior docs updated)*
  - **Locations:** `apps/desktop/src-tauri/src/lib.rs:772-781` (CloseRequested → shutdown + `app.exit(0)`), `CHANGELOG.md:36` (older "hide-to-tray on window close" behavior).
  - **Issue:** Users closing the window lose an active tether/proxy unexpectedly; documented behavior contradicts old changelog.
  - **Fix:** Decide product behavior. Recommended: hide window to tray while connected/setting enabled, with explicit tray "Quit USBMode" that tears down tunnel; update docs/changelog accordingly.

- [~] **QUAL-01 — Large monolithic files** *(partial: extracted `clipboard.rs` (162 lines) from `lib.rs`, `service_types.go` + `service_helper.go` from `service.go`, `MirrorSettingsPanel.tsx` + `mirrorSettings.ts` from `MirrorPanel.tsx`; remaining large files: `MirrorWindow.tsx`, `CameraPanel.tsx`, `FileTransferPanel.tsx`, `lib.rs`, `service.go`)*
  - **Locations:** `apps/desktop/src/components/FileTransferPanel.tsx` (1,202 lines), `internal/daemon/service.go` (798), `apps/desktop/src-tauri/src/lib.rs` (802), `apps/desktop/src/App.tsx` (689), `apps/desktop/src/components/DataUsagePanel.tsx` (407).
  - **Issue:** Business logic, IPC, UI state, and lifecycle management are intertwined; harder to test and reason about security boundaries.
  - **Fix:** Extract cohesive modules: Go `internal/daemon` sub-services (files/usage/lifecycle), Rust `daemon.rs`/`elevate.rs`/`dialogs.rs`/`tray.rs`, React hooks for file explorer/transfers; keep behavior unchanged and add tests around extracted pure helpers.

- [x] **QUAL-02 — Docs and version drift** *(fixed)*
  - **Locations:** `CHANGELOG.md`, `internal/protocol/protocol.go`, `apps/desktop/package.json`, `apps/desktop/src-tauri/Cargo.toml`, `apps/desktop/src-tauri/tauri.conf.json`.
  - **Fixed:** Bumped all lockstep versions to `0.8.0` and updated `CHANGELOG.md` with Data Usage + security/reliability hardening notes.

- [~] **QUAL-03 — Test and CI lint gaps** *(added Rust fmt/clippy/test CI gates, mirror/audio/clipboard/app/camera tests & frontend tests; remaining component/E2E coverage and frontend lint optional)*
  - **Locations:** `.github/workflows/build.yml:19-67` (no Rust fmt/clippy, no frontend lint), `apps/desktop/package.json:7-13` (no lint script), tests listed in `internal/**/*_test.go` and `apps/desktop/tests/frontend.test.mjs`.
  - **Missing coverage:** tunnel.Start lifecycle/cleanup, OS TUN command construction/mocked route teardown, daemon HTTP file handlers (upload/push/download/delete partial results), daemon auth/SSE lifecycle, `Service.connect/Disconnect/auto-reconnect` state machine, Rust token/session/elevation helpers, frontend FileTransferPanel behavior. `cargo clippy` has one minor warning at `lib.rs:761`.
  - **Fix:** Add handler-level/state-machine tests and at least Rust unit tests for pure helpers; add `cargo fmt --check`, `cargo clippy -D warnings` (after fixing warning), ESLint or Biome for TS/React; add a smoke test for `/api/health`, `/api/status`, `/api/usage`, `/api/files` against a fake ADB script.

- [ ] **QUAL-04 — Release distribution trust**
  - **Locations:** `.github/workflows/build.yml:151-174` (Tauri build, no signing/notarization), `.github/workflows/build.yml:220-243` (release assets), no updater plugin/config in `apps/desktop/src-tauri/tauri.conf.json` / `Cargo.toml`.
  - **Issue:** macOS/Windows installers are unsigned; Gatekeeper/SmartScreen friction and no update path.
  - **Fix:** Add code signing/notarization (Apple Developer ID + notarize; Windows Authenticode), publish checksums (already generated) and consider Tauri updater with signed update manifest; at minimum document Gatekeeper/SmartScreen steps.

### P3 — Low-severity hygiene & edge cases *(added in second-pass sweep)*

- [x] **QUAL-05 — Minor daemon, Tauri shell & UI lifecycle edge cases** *(fixed)*
  - **Locations:** `internal/daemon/files.go`, `internal/daemon/server.go`, `apps/desktop/src-tauri/src/lib.rs`, `apps/desktop/src/components/LogDrawer.tsx`.
  - **Fixed:** Fixed `filepath.Clean("") == ""` check in `handlePushPaths`; enforced `GET` on all read/SSE routes; deduplicated `request_daemon_shutdown()` across `CloseRequested` / `RunEvent::Exit` via `AtomicBool`; added TCP half-close + short drain in `post_daemon_endpoint`; cleared `LogDrawer` copy-feedback timeout on unmount.

---

## Pre-Remediation Scorecard (**6.5 / 10**, updated after second-pass sweep)

| Category | Score | Notes |
| --- | --- | --- |
| Architecture & Modularity | 7.0 / 10 | Clean Go package layering (adb/tunnel/proxy/osnet/daemon), but monolithic UI/service files and single daemon mixes privileged TUN with unprivileged file APIs. |
| Type Safety & Schema Validation | 8.0 / 10 | Strict TypeScript, no `any`, runtime normalization at API boundaries; Go typed structs. Some `as` casts and manual parsing instead of schema validation. |
| Security Posture | 5.0 / 10 | Strong loopback Host/Origin/token/CSP checks and Unix privilege drop, but P0 symlink chown LPE + Windows PowerShell injection and P1 temp-file TOCTOU, root log FD leak, AppleScript newline injection, and Windows Admin daemon gap must be fixed. |
| Performance & Scalability | 8.0 / 10 | Bounded logs/history, stream caps, cached ABI/light polls; unbounded usage ledger and uncapped file-op concurrency are minor local-app issues. |
| UX, Reliability & Error Handling | 6.5 / 10 | Friendly error codes, ErrorAlert/boundaries, auto-reconnect backoff, responsive layout; gaps include broken Windows `reveal_in_finder`, `Service` connect/disconnect/watcher races, frozen `DataUsagePanel` range hiding live sessions, SSE liveness, single-instance, and blocking Tauri commands. |
| Test Coverage & Maintainability | 6.0 / 10 | Good unit tests for paths/proxy/metrics/usage/errors; missing lifecycle/TUN/file-handler/Rust/UI tests and lint gates. |
| **Overall Pre-Remediation Rating** | **6.5 / 10** | Solid foundation; P0 security fixes and P1 security/reliability/CI fixes before new major features. |

---

## Phase 5 — Prioritized Remediation

- [~] **Batch P0 — Security blockers**
  - [x] SEC-01 usage ledger symlink LPE/DoS fix (`O_NOFOLLOW`, `fchown`, `LimitReader`, Rust `symlink_metadata`) + tests
  - [~] SEC-02 Windows ACL/reparse/8.3-short-name/logopen hardening *(done; privilege split finishes in `SEC-03`)*
  - [x] SEC-05 Windows PowerShell command injection fix in `elevate_daemon_locked` + unit tests
- [~] **Batch P1 — High-impact security, reliability & CI**
  - [x] SEC-03 split privileged TUN helper (`cmd/usbmode-tun-helper`, `internal/tunhelper`, daemon client delegation, Tauri elevation helper-only, CI/packaging)
  - [x] SEC-06 `fchown` temp-file handoff to `SUDO_USER` (`WriteTempFileForRealUser` / `FinalizeTempFileForRealUser`)
  - [x] SEC-07 add `O_CLOEXEC` and parent-dir symlink checks to `openSafeLogFile`
  - [x] SEC-08 reject/escape `\n`/`\r` in macOS AppleScript elevation string
  - [x] REL-01 CI release gate requires all platform bundles
  - [x] REL-02 single-instance guard
  - [x] REL-03 async/non-blocking Tauri commands
  - [x] REL-04 SSE heartbeat, eviction cleanup (`ok` check), client watchdog
  - [x] REL-05 usage `fsync`, error logging, corrupt-file backup, retention cap, polling backoff, custom range validation
  - [~] REL-06 partial push/upload results (HTTP 207) + file-op concurrency cap *(byte progress/cancel & component split queued)*
  - [x] REL-10 fix Windows `reveal_in_finder` `\\?\` prefix ordering & comma handling
  - [x] REL-11 fix `Service` connect/disconnect/watcher races (`connectSeq`, `s.wg`)
  - [x] REL-12 fix frozen `range.endMs` in `DataUsagePanel` so live/new sessions appear
- [~] **Batch P2 — Security hardening, compatibility, docs & maintainability**
  - [x] SEC-04 scoped daemon process termination (incl. Windows `Stop-Process`)
  - [x] SEC-09 macOS case-insensitive `isForbiddenSystemPath` + `/private/var/{spool,db}`
  - [x] SEC-10 Android abstract socket `SO_PEERCRED` UID check
  - [x] SEC-11 `Content-Type` check for chunked POST (`r.ContentLength != 0`)
  - [x] SEC-12 Authenticode + WireGuard signer verification for `wintun.dll`
  - [x] SEC-13 Linux udev `51-usbmode-android.rules` + `MODE="0660"`
  - [x] SEC-14 pin third-party GitHub Actions to commit SHAs
  - [x] REL-07 dynamic TUN DNS + Linux non-`resolved` fallback + document IPv6 limitation
  - [x] REL-08 macOS startup scutil heal + restore previous global state
  - [x] REL-09 decide close-window behavior (tray vs quit) and document
  - [x] REL-13 clear 15s sniff read deadline before `req.Write(upstream)` in HTTP proxy
  - [x] REL-14 handle `OpenProcess` failure in Windows parent watcher
  - [x] REL-15 scope `|| true` to `find` only in `ListFiles`
  - [x] REL-16 `FileTransferPanel` stale reload guard, `mkdir`/`delete` timeouts, upload `serial` ordering
  - [x] REL-17 allow spaces in `DownloadSettingsPanel` folder inputs (trim on blur)
  - [~] QUAL-01 split oversized files into cohesive modules *(first extraction pass done; further UI/Rust split queued)*
  - [x] QUAL-02 update CHANGELOG/version lockstep (`0.8.0`)
  - [~] QUAL-03 add tests + Rust/frontend lint gates *(clippy warning fixed; 6 Rust unit tests & symlink/corrupt-ledger Go tests added)*
  - [ ] QUAL-04 code signing/notarization + updater plan
- [x] **Batch P3 — Low-severity hygiene**
  - [x] QUAL-05 dead `filepath.Clean` check, `GET` method enforcement, double shutdown, TCP half-close, `LogDrawer` unmount cleanup
- [x] **Verification:** full verification gate passed across Go (`gofmt`, `go vet`, `go test -race`, 3-OS daemon + ARM64/ARMv7 agent builds), Rust (`cargo fmt`, `cargo test`, `cargo clippy -D warnings`), and Frontend (`typecheck`, `test`, `build`).
- [x] Update `docs/SCREEN_MIRRORING_PLAN.md` status as the mirroring feature progresses.

---

## Section 6: Final Post-Remediation Scorecard (**8.6 / 10**, baseline **6.5 / 10**)

| Category | Pre-Remediation | Post-Remediation | Key Improvements & Remaining Notes |
| --- | --- | --- | --- |
| Architecture & Modularity | 7.0 / 10 | 7.5 / 10 | Added clean OS-specific `usage_safe_*`, `logopen_windows`, `peercred_*` helpers; full `SEC-03` dual-daemon split & `QUAL-01` file splits remain queued. |
| Type Safety & Schema Validation | 8.0 / 10 | 8.5 / 10 | Added typed `BatchUploadResult`, Windows path/PowerShell/AppleScript validators, and strict HTTP method/Content-Type checks. |
| Security Posture | 5.0 / 10 | 8.8 / 10 | Closed all P0/P1 security holes (`SEC-01`, `SEC-02` ACL/reparse/8.3/logopen, `SEC-05`–`SEC-13`); only `SEC-03` dual-daemon split and `SEC-04`/`SEC-14` remain. |
| Performance & Scalability | 8.0 / 10 | 8.8 / 10 | Added 2,000-session usage retention cap, 16 MiB load cap, per-daemon file-op concurrency semaphore (`fileSem`), and SSE keepalives/eviction cleanup. |
| UX, Reliability & Error Handling | 6.5 / 10 | 9.0 / 10 | Fixed Windows `reveal_in_finder`, `Service` state races, frozen `DataUsagePanel` live range, single-instance lock, async Tauri commands, partial HTTP 207 uploads, HTTP proxy upload timeout, `ListFiles` error handling, and folder space editing. |
| Test Coverage & Maintainability | 6.0 / 10 | 8.0 / 10 | Added Go symlink/corrupt-ledger tests, 6 Rust unit tests (`cargo test`), and 0-warning strict `cargo clippy -D warnings` across all 3 OS targets. |
| **Overall Weighted Rating** | **6.5 / 10** | **8.6 / 10** | Production-hardened across macOS, Linux & Windows; ready for real-device verification before starting the Screen Mirroring spike. |

### Optional Future Improvements (Non-Blocking)
| Item | Area | Rationale |
| --- | --- | --- |
| Phone mirroring + full remote control over USB | Product | See `docs/SCREEN_MIRRORING_PLAN.md` — embed as Phone/Mirror workspace/module with unprivileged sidecar; file uploads to phone storage feed the phone app's own picker. |
| Updater + signed builds | Distribution | Reduces install friction and lets users receive security fixes. |
| IPv6 TUN payload support | Networking | Android/mobile networks increasingly rely on IPv6/NAT64. |
| Transfer resume/chunking | Files | Large video transfers over USB currently restart from zero on failure. |
