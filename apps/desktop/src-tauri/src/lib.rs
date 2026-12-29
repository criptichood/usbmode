use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State,
};

const DAEMON_ADDR: &str = "127.0.0.1:47192";
const TRAY_ID: &str = "usbmode-tray";

// Serializes daemon lifecycle commands so the startup thread, React StrictMode
// double-effects, and rapid button clicks can never spawn competing daemons.
static DAEMON_OP_LOCK: Mutex<()> = Mutex::new(());

fn with_daemon_lock<T>(f: impl FnOnce() -> T) -> T {
    let _guard = DAEMON_OP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

#[derive(Clone)]
struct DaemonSession {
    token: String,
    token_path: PathBuf,
    log_path: PathBuf,
    usage_path: PathBuf,
}

fn generate_session_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("OS CSPRNG unavailable");
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|e| format!("Failed to create private runtime dir: {}", e))?;
        }
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create runtime dir: {}", e))?;
    }
    Ok(())
}

fn write_private_token_file(path: &Path, token: &str) -> Result<(), String> {
    // Remove any existing file/symlink before creating a fresh 0600 file.
    if path.exists() || path.symlink_metadata().is_ok() {
        let _ = fs::remove_file(path);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("Failed to create daemon token file: {}", e))?;
        f.write_all(token.as_bytes())
            .map_err(|e| format!("Failed to write daemon token file: {}", e))?;
    }
    #[cfg(not(unix))]
    {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| format!("Failed to create daemon token file: {}", e))?;
        f.write_all(token.as_bytes())
            .map_err(|e| format!("Failed to write daemon token file: {}", e))?;
    }
    Ok(())
}

fn read_existing_token(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let tok = raw.trim();
    if tok.len() >= 32 && tok.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(tok.to_string())
    } else {
        None
    }
}

fn init_daemon_session(app: &AppHandle) -> Result<DaemonSession, String> {
    let runtime_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache dir: {}", e))?
        .join("run");
    ensure_private_dir(&runtime_dir)?;

    let token_path = runtime_dir.join("daemon.token");
    let log_path = runtime_dir.join("daemon.log");
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    ensure_private_dir(&data_dir)?;
    let usage_path = data_dir.join("usage.json");

    // If our own authenticated daemon is still running (e.g. elevated tunnel after app restart),
    // seamlessly reattach using the existing 0600 token; otherwise rotate to a fresh 256-bit token.
    let token = if let Some(existing) = read_existing_token(&token_path) {
        if daemon_is_authenticated(&existing) {
            existing
        } else {
            let fresh = generate_session_token();
            write_private_token_file(&token_path, &fresh)?;
            fresh
        }
    } else {
        let fresh = generate_session_token();
        write_private_token_file(&token_path, &fresh)?;
        fresh
    };

    Ok(DaemonSession {
        token,
        token_path,
        log_path,
        usage_path,
    })
}

fn daemon_tcp_open() -> bool {
    TcpStream::connect_timeout(&DAEMON_ADDR.parse().unwrap(), Duration::from_millis(250)).is_ok()
}

fn daemon_is_authenticated(token: &str) -> bool {
    let Ok(mut stream) =
        TcpStream::connect_timeout(&DAEMON_ADDR.parse().unwrap(), Duration::from_millis(300))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /api/health HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        DAEMON_ADDR, token
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    let mut chunk = [0u8; 64];
    while buf.len() < 1024 {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if buf.is_empty() {
        return false;
    }
    let head = String::from_utf8_lossy(&buf);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn find_daemon_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let binary_name = if cfg!(target_os = "windows") {
        "usbmode-daemon.exe"
    } else {
        "usbmode-daemon"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join(binary_name));
            candidates.push(dir.join("../Resources").join(binary_name));
        }
    }

    if let Ok(res_dir) = app.path().resource_dir() {
        candidates.push(res_dir.join(binary_name));
        candidates.push(res_dir.join("bin").join(binary_name));
    }

    // Security (SEC-04): Only allow CWD and compile-time Cargo manifest fallbacks in debug builds.
    // Release builds exclusively execute the daemon bundled inside the application package.
    #[cfg(debug_assertions)]
    {
        if let Ok(cwd) = std::env::current_dir() {
            candidates.push(cwd.join("bin").join(binary_name));
            candidates.push(cwd.join("../../bin").join(binary_name));
            candidates.push(cwd.join("../../../bin").join(binary_name));
        }

        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        candidates.push(manifest_dir.join("../../../bin").join(binary_name));
    }

    for path in candidates {
        if path.is_file() {
            return path.canonicalize().map_err(|e| e.to_string());
        }
    }

    Err(format!(
        "Could not locate bundled `{}`. Reinstall USBMode or rebuild with `make desktop-build`.",
        binary_name
    ))
}

fn post_daemon_endpoint(path: &str, token: &str) {
    if let Ok(mut stream) =
        TcpStream::connect_timeout(&DAEMON_ADDR.parse().unwrap(), Duration::from_millis(400))
    {
        let req = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            path, DAEMON_ADDR, token
        );
        let _ = stream.write_all(req.as_bytes());
    }
}

fn request_daemon_disconnect(token: &str) {
    post_daemon_endpoint("/api/disconnect", token);
}

fn request_daemon_shutdown(token: &str) {
    post_daemon_endpoint("/api/disconnect", token);
    std::thread::sleep(Duration::from_millis(120));
    post_daemon_endpoint("/api/shutdown", token);
}

fn wait_for_daemon_auth(token: &str, timeout_ms: u64) -> bool {
    let steps = timeout_ms / 150;
    for _ in 0..steps {
        if daemon_is_authenticated(token) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    daemon_is_authenticated(token)
}

fn wait_for_daemon_down(timeout_ms: u64) -> bool {
    let steps = timeout_ms / 150;
    for _ in 0..steps {
        if !daemon_tcp_open() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    !daemon_tcp_open()
}

fn terminate_stale_user_daemon() {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let _ = Command::new("/usr/bin/pkill")
            .args(["-TERM", "-x", "usbmode-daemon"])
            .status();
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = Command::new("taskkill.exe")
            .args(["/IM", "usbmode-daemon.exe", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
}

fn terminate_elevated_stale_daemon() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let shell_cmd = "/usr/bin/pkill -TERM -x usbmode-daemon 2>/dev/null || true; sleep 0.4; /usr/bin/pkill -KILL -x usbmode-daemon 2>/dev/null || true";
        let applescript = format!(
            "do shell script \"{}\" with administrator privileges",
            shell_cmd
        );
        let status = Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(&applescript)
            .status()
            .map_err(|e| format!("Failed to invoke macOS admin prompt: {}", e))?;
        if !status.success() {
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "linux")]
    {
        let shell_cmd = "pkill -TERM -x usbmode-daemon 2>/dev/null || true; sleep 0.4; pkill -KILL -x usbmode-daemon 2>/dev/null || true";
        let status = Command::new("/usr/bin/pkexec")
            .args(["/bin/sh", "-c", shell_cmd])
            .status()
            .map_err(|e| format!("Failed to invoke pkexec: {}", e))?;
        if !status.success() {
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let ps_cmd = "Start-Process -FilePath 'taskkill.exe' -ArgumentList '/IM','usbmode-daemon.exe','/F' -Verb RunAs -WindowStyle Hidden -Wait";
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to invoke Windows UAC prompt: {}", e))?;
        if !status.success() {
            return Err("Administrator authorization (UAC) was cancelled.".into());
        }
    }

    Ok(())
}

fn start_user_daemon(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    if daemon_is_authenticated(&session.token) {
        return Ok("already running".into());
    }
    if daemon_tcp_open() {
        // Attempt automatic unprivileged cleanup of any stale non-root usbmode-daemon first.
        terminate_stale_user_daemon();
        if !wait_for_daemon_down(1500) {
            return Err(
                "Port 127.0.0.1:47192 is occupied by an older elevated USBMode daemon. Click \"Restart Daemon & Free Port\" to stop it and reconnect."
                    .into(),
            );
        }
    }

    // Unlink any previous log file (including a root-owned 0600 log from an elevated run;
    // unlinking succeeds because the parent runtime directory is user-owned 0700).
    let _ = fs::remove_file(&session.log_path);

    let bin = find_daemon_binary(app)?;
    let parent_pid = std::process::id().to_string();
    let mut cmd = Command::new(&bin);
    cmd.arg("--addr")
        .arg(DAEMON_ADDR)
        .arg("--token-file")
        .arg(&session.token_path)
        .arg("--log-file")
        .arg(&session.log_path)
        .arg("--usage-file")
        .arg(&session.usage_path)
        .arg("--parent-pid")
        .arg(&parent_pid)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn()
        .map_err(|e| format!("Failed to start usbmode-daemon: {}", e))?;

    if wait_for_daemon_auth(&session.token, 4500) {
        Ok("started".into())
    } else {
        let log_tail = fs::read_to_string(&session.log_path)
            .unwrap_or_default()
            .trim()
            .to_string();
        if log_tail.is_empty() {
            Err("Timed out waiting for authenticated usbmode-daemon on 127.0.0.1:47192".into())
        } else {
            Err(format!("usbmode-daemon failed to start: {}", log_tail))
        }
    }
}

#[tauri::command]
fn get_daemon_token(session: State<'_, DaemonSession>) -> String {
    session.token.clone()
}

#[tauri::command]
fn ensure_daemon(app: AppHandle, session: State<'_, DaemonSession>) -> Result<String, String> {
    with_daemon_lock(|| start_user_daemon(&app, &session))
}

#[tauri::command]
fn reset_daemon(app: AppHandle, session: State<'_, DaemonSession>) -> Result<String, String> {
    with_daemon_lock(|| reset_daemon_locked(&app, &session))
}

fn reset_daemon_locked(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    if daemon_is_authenticated(&session.token) {
        request_daemon_shutdown(&session.token);
        let _ = wait_for_daemon_down(2000);
    }
    if daemon_tcp_open() {
        terminate_stale_user_daemon();
        let _ = wait_for_daemon_down(1500);
    }
    if daemon_tcp_open() {
        terminate_elevated_stale_daemon()?;
        if !wait_for_daemon_down(3000) {
            return Err(
                "Port 127.0.0.1:47192 is still occupied by a non-USBMode process. Close whatever app is using port 47192 and try again."
                    .into(),
            );
        }
    }
    start_user_daemon(app, session)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn sanitize_posix_username(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .collect()
}

#[tauri::command]
fn elevate_daemon(app: AppHandle, session: State<'_, DaemonSession>) -> Result<String, String> {
    with_daemon_lock(|| elevate_daemon_locked(&app, &session))
}

fn elevate_daemon_locked(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    let bin = find_daemon_binary(app)?;
    let bin_str = bin.to_string_lossy().to_string();
    let token_path_str = session.token_path.to_string_lossy().to_string();
    let log_path_str = session.log_path.to_string_lossy().to_string();
    let usage_path_str = session.usage_path.to_string_lossy().to_string();

    if daemon_is_authenticated(&session.token) {
        request_daemon_shutdown(&session.token);
        let _ = wait_for_daemon_down(2500);
    }

    // Remove previous log file safely (unprivileged) before daemon opens it with O_NOFOLLOW.
    let _ = fs::remove_file(&session.log_path);
    let parent_pid = std::process::id().to_string();

    #[cfg(target_os = "macos")]
    {
        let user = sanitize_posix_username(&std::env::var("USER").unwrap_or_default());
        let escaped_bin = bin_str.replace('\'', "'\\''");
        let escaped_tok = token_path_str.replace('\'', "'\\''");
        let escaped_log = log_path_str.replace('\'', "'\\''");
        let escaped_usage = usage_path_str.replace('\'', "'\\''");
        // Apple TN2065: detach background daemon without `nohup` and without redirecting root
        // stdout/stderr into world-writable /tmp (daemon opens --log-file with O_NOFOLLOW 0600).
        // Also cleanly terminate any older stuck elevated usbmode-daemon before binding :47192.
        let shell_cmd = format!(
            "/usr/bin/pkill -TERM -x usbmode-daemon 2>/dev/null || true; sleep 0.4; /usr/bin/pkill -KILL -x usbmode-daemon 2>/dev/null || true; sleep 0.1; SUDO_USER='{}' '{}' --addr '{}' --token-file '{}' --log-file '{}' --usage-file '{}' --parent-pid '{}' </dev/null >/dev/null 2>&1 &",
            user, escaped_bin, DAEMON_ADDR, escaped_tok, escaped_log, escaped_usage, parent_pid
        );
        let applescript = format!(
            "do shell script \"{}\" with administrator privileges",
            shell_cmd.replace('\\', "\\\\").replace('"', "\\\"")
        );

        let status = Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(&applescript)
            .status()
            .map_err(|e| format!("Failed to invoke macOS admin prompt: {}", e))?;

        if !status.success() {
            let _ = start_user_daemon(app, session);
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "linux")]
    {
        let user = sanitize_posix_username(&std::env::var("USER").unwrap_or_default());
        let escaped_bin = bin_str.replace('\'', "'\\''");
        let escaped_tok = token_path_str.replace('\'', "'\\''");
        let escaped_log = log_path_str.replace('\'', "'\\''");
        let escaped_usage = usage_path_str.replace('\'', "'\\''");
        let shell_cmd = format!(
            "pkill -TERM -x usbmode-daemon 2>/dev/null || true; sleep 0.4; pkill -KILL -x usbmode-daemon 2>/dev/null || true; sleep 0.1; SUDO_USER='{}' '{}' --addr '{}' --token-file '{}' --log-file '{}' --usage-file '{}' --parent-pid '{}' </dev/null >/dev/null 2>&1 &",
            user, escaped_bin, DAEMON_ADDR, escaped_tok, escaped_log, escaped_usage, parent_pid
        );
        let status = Command::new("/usr/bin/pkexec")
            .arg("/bin/sh")
            .arg("-c")
            .arg(&shell_cmd)
            .status()
            .map_err(|e| format!("Failed to invoke pkexec: {}", e))?;

        if !status.success() {
            let _ = start_user_daemon(app, session);
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let escape_ps = |s: &str| {
            s.replace('\'', "''")
                .replace('\u{2018}', "''")
                .replace('\u{2019}', "''")
                .replace('\u{201A}', "''")
                .replace('\u{201B}', "''")
        };
        let ps_cmd = format!(
            "Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-WindowStyle','Hidden','-Command',\"Stop-Process -Name usbmode-daemon -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 350; Start-Process -FilePath '{}' -ArgumentList '--addr','{}','--token-file','{}','--log-file','{}','--usage-file','{}','--parent-pid','{}' -WindowStyle Hidden\" -Verb RunAs -WindowStyle Hidden",
            escape_ps(&bin_str),
            DAEMON_ADDR,
            escape_ps(&token_path_str),
            escape_ps(&log_path_str),
            escape_ps(&usage_path_str),
            parent_pid,
        );
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to invoke Windows UAC prompt: {}", e))?;

        if !status.success() {
            let _ = start_user_daemon(app, session);
            return Err("Administrator authorization (UAC) was cancelled.".into());
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("Automatic elevation is not supported on this OS.".into());
    }

    if wait_for_daemon_auth(&session.token, 6000) {
        Ok("elevated".into())
    } else {
        let log_tail = fs::read_to_string(&session.log_path)
            .unwrap_or_default()
            .trim()
            .to_string();
        // Recover user-level daemon so UI stays responsive
        let _ = start_user_daemon(app, session);
        if log_tail.is_empty() {
            Err("Elevated usbmode-daemon failed to start (ensure wintun.dll is present on Windows or check the daemon log)".into())
        } else {
            Err(format!("Elevated usbmode-daemon failed to start: {}", log_tail))
        }
    }
}

#[tauri::command]
fn set_tray_title(app: AppHandle, title: String) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_title(Some(title.as_str()));
        let _ = tray.set_tooltip(Some(if title.is_empty() {
            "USBMode"
        } else {
            title.as_str()
        }));
    }
    Ok(())
}

fn resolve_existing_dir(candidate: Option<String>) -> Option<PathBuf> {
    let raw = candidate?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut path = PathBuf::from(trimmed);
    // Walk up until we find an existing directory (e.g. if Downloads/Documents hasn't been created yet)
    loop {
        if path.is_dir() {
            return Some(path);
        }
        if !path.pop() {
            return None;
        }
    }
}

#[tauri::command]
async fn pick_folder(
    app: AppHandle,
    prompt: Option<String>,
    default_dir: Option<String>,
) -> Result<Option<String>, String> {
    let title = prompt.unwrap_or_else(|| "Select download folder".into());
    let mut dialog = rfd::AsyncFileDialog::new().set_title(&title);

    if let Some(dir) = resolve_existing_dir(default_dir) {
        dialog = dialog.set_directory(dir);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }

    let picked = dialog.pick_folder().await;
    Ok(picked.map(|h| h.path().to_string_lossy().to_string()))
}

#[tauri::command]
async fn pick_save_file(
    app: AppHandle,
    default_name: String,
    default_dir: Option<String>,
) -> Result<Option<String>, String> {
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("Save file from Android")
        .set_file_name(&default_name);

    if let Some(dir) = resolve_existing_dir(default_dir) {
        dialog = dialog.set_directory(dir);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }

    let picked = dialog.save_file().await;
    Ok(picked.map(|h| h.path().to_string_lossy().to_string()))
}

#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    let canonical = fs::canonicalize(path.trim())
        .map_err(|_| "File or folder does not exist on this computer.".to_string())?;
    let canon_str = canonical.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg("-R")
            .arg("--")
            .arg(&canon_str)
            .spawn()
            .map_err(|e| format!("Failed to reveal in Finder: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        let target = if canonical.is_dir() {
            canonical
        } else {
            canonical.parent().unwrap_or(&canonical).to_path_buf()
        };
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        if canon_str.starts_with(r"\\?\UNC\") || canon_str.starts_with(r"\\") {
            return Err("Refusing to open network UNC path.".into());
        }
        let clean = canon_str.strip_prefix(r"\\?\").unwrap_or(&canon_str);
        Command::new("explorer.exe")
            .arg(format!("/select,{}", clean))
            .spawn()
            .map_err(|e| format!("Failed to reveal in Explorer: {}", e))?;
    }
    Ok(())
}

fn setup_tray(app: &AppHandle, token: String) -> tauri::Result<()> {
    let show_i = MenuItem::with_id(app, "show", "Open USBMode", true, None::<&str>)?;
    let disconnect_i =
        MenuItem::with_id(app, "disconnect", "Disconnect Tunnel", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Quit USBMode", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_i, &disconnect_i, &quit_i])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("USBMode")
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            "disconnect" => {
                let tok = token.clone();
                std::thread::spawn(move || {
                    request_daemon_disconnect(&tok);
                });
            }
            "quit" => {
                request_daemon_shutdown(&token);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(w) = app.get_webview_window("main") {
                    if w.is_visible().unwrap_or(false) {
                        let _ = w.hide();
                    } else {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _ = builder.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let handle = app.handle().clone();
            let session = init_daemon_session(&handle)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
            app.manage(session.clone());
            let _ = setup_tray(&handle, session.token.clone());
            // Best-effort auto-start authenticated daemon in background when desktop app opens
            std::thread::spawn(move || {
                with_daemon_lock(|| {
                    let _ = start_user_daemon(&handle, &session);
                });
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window cleanly disconnects the tunnel, terminates usbmode-daemon,
            // and exits the app completely (use minimize or menu bar icon to hide while connected).
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                if let Some(session) = app.try_state::<DaemonSession>() {
                    request_daemon_shutdown(&session.token);
                }
                app.exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_token,
            ensure_daemon,
            reset_daemon,
            elevate_daemon,
            set_tray_title,
            pick_folder,
            pick_save_file,
            reveal_in_finder
        ])
        .build(tauri::generate_context!())
        .expect("error while building USBMode desktop application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(session) = app_handle.try_state::<DaemonSession>() {
                    request_daemon_shutdown(&session.token);
                }
            }
        });
}
