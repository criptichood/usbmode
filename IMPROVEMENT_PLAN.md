# USBMode Improvement Plan

Status legend: `[ ]` pending, `[~]` in progress, `[x]` completed.

## P1 — Backend reliability & integrity (must fix)

- [x] **P1-1 Per-stream concurrency cap** — limit concurrent yamux streams in the desktop tunnel engine and on the Android agent so a runaway local app cannot exhaust phone/desktop resources.
- [x] **P1-2 SSE write deadline** — bound per-event writes in `/api/events` using `http.ResponseController.SetWriteDeadline` so a stalled client cannot block a server goroutine forever.
- [x] **P1-3 Structured daemon error codes** — return machine-readable `code` values from daemon API errors; update frontend error presentation to prefer codes over text pattern matching (with text fallback).
- [x] **P1-4 Surface ADB scan errors in status** — expose `adb_error` in `StatusSnapshot`, throttle-change logging, and show a distinct "ADB unavailable" state in the device UI.
- [x] **P1-5 Partial batch file results** — bulk download / delete return per-item results and partial failures instead of aborting with HTTP 400; UI reports "x of y completed" with failed items.
- [x] **P1-6 TUN teardown verification** — tests for config validation and idempotent route teardown; clear stale macOS `scutil` service keys before configuring a fresh tunnel.
- [x] **P1-7 Reduce ADB poll load** — lightweight device listing for file ops, slower poll cadence, and VPN/ABI status refreshed on an interval rather than every tick.

## P2 — Code quality & polish

- [x] **P2-1 Robust daemon auth probe** — Rust `daemon_is_authenticated` reads until end of HTTP headers (bounded) instead of a single 64-byte read.
- [x] **P2-2 Write-then-chown temp files** — add `WriteTempFileForUser` helper for agent push and upload staging to remove the post-chown TOCTOU window.
- [x] **P2-3 Formatting & CI lint** — run `gofmt` across the repo and add a `gofmt -l` check to GitHub Actions.
- [x] **P2-4 Friendly global ErrorBoundary** — replace raw exception text in `main.tsx` with the shared `ErrorAlert` presentation.
- [x] **P2-5 Clean stale ADB forwards** — remove orphaned `adb forward` entries targeting `localabstract:usbmode_*` on daemon startup.
- [x] **P2-6 Cross-OS tests in CI** — run Go race tests on macOS/Linux/Windows matrix runners (platform-appropriate package sets).

## UI / UX polish

- [x] Wide-window responsive layout (compact portrait default, comfortable File Transfer).
- [x] Tether hero / mode selector hierarchy polish.
- [x] File Transfer layout: sticky toolbar, clearer progress/transfer states, compact rows.
- [x] Error alert + diagnostics integration polish (global boundary, "open diagnostics" affordance).
- [x] Accessibility pass (focus, aria-live, contrast, reduced motion).
- [x] Screenshot verification with local dev server + browser.

## Data Usage feature

- [x] **Usage store** — persist completed + active tunnel sessions (bytes, duration, device, mode, timestamps) with atomic writes and root/user ownership handling.
- [x] **Daemon integration & API** — record sessions on connect/disconnect/unexpected close, checkpoint active sessions, add `GET /api/usage`.
- [x] **Desktop wiring** — pass usage file path to daemon from Tauri; keep app data dir user-owned.
- [x] **Data Usage tab UI** — daily/weekly/monthly/all-time/custom ranges, summary totals, per-device breakdown, activity chart, session history.
- [x] **Tests & verification** — Go usage store tests, frontend aggregation tests, reinstall app with embedded assets.

## Final verification & delivery

- [x] Full test suite: `go vet`, `go test -race ./...`, frontend typecheck/tests/build, `cargo check`.
- [x] Rebuild desktop app (`make desktop-build`) and install to `/Applications` (`make install-macos`). (Tauri CLI file watcher cannot start in the headless shell, so release binary was built with `cargo build --release --features tauri/custom-protocol` (required so embedded assets are used instead of the dev server URL) and the existing bundle layout was updated and copied to `/Applications/USBMode.app`; installed daemon `/api/health` smoke-tested OK.)
- [~] Smoke-test installed app against connected Android device. (Installed daemon starts and `/api/health` responds `ok:true`; no Android device is connected in this environment and GUI launch is blocked by the headless shell, so final on-phone test is ready for the user.)
