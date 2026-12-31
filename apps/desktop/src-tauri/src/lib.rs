use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State,
};

mod clipboard;

const DAEMON_ADDR: &str = "127.0.0.1:47192";
const MIRROR_ADDR: &str = "127.0.0.1:47193";
const TUN_HELPER_ADDR: &str = "127.0.0.1:47194";
const TRAY_ID: &str = "usbmode-tray";

// Serializes daemon lifecycle commands so the startup thread, React StrictMode
// double-effects, and rapid button clicks can never spawn competing daemons.
static DAEMON_OP_LOCK: Mutex<()> = Mutex::new(());
static SHUTDOWN_SENT: AtomicBool = AtomicBool::new(false);

fn with_daemon_lock<T>(f: impl FnOnce() -> T) -> T {
    let _guard = DAEMON_OP_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

#[derive(Clone)]
struct DaemonSession {
    token: String,
    token_path: PathBuf,
    log_path: PathBuf,
    mirror_log_path: PathBuf,
    tun_helper_log_path: PathBuf,
    usage_path: PathBuf,
}

#[allow(dead_code)]
struct InstanceLockGuard(fs::File);

fn acquire_single_instance_lock(app: &AppHandle) -> Result<Option<InstanceLockGuard>, String> {
    let runtime_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache dir: {}", e))?
        .join("run");
    ensure_private_dir(&runtime_dir)?;
    let lock_path = runtime_dir.join("app.lock");
    if let Ok(meta) = fs::symlink_metadata(&lock_path) {
        if meta.file_type().is_symlink() {
            return Err("Refusing symlink for app.lock".into());
        }
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("Failed to open app.lock: {}", e))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(InstanceLockGuard(file))),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(e) => Err(format!("Failed to lock app.lock: {}", e)),
    }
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

#[cfg(target_os = "windows")]
fn current_windows_user_sid() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let out = Command::new("whoami.exe")
        .args(["/user", "/fo", "csv", "/nh"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout);
    // Format: "DOMAIN\User","S-1-5-21-..."
    let sid = line.trim().rsplit(',').next()?.trim().trim_matches('"');
    if sid.starts_with("S-1-")
        && sid
            .chars()
            .all(|c| c.is_ascii_digit() || c == 'S' || c == '-')
    {
        Some(sid.to_string())
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn harden_windows_private_acl(path: &Path, is_dir: bool) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let sid = match current_windows_user_sid() {
        Some(s) => s,
        None => return Ok(()), // Best-effort if whoami unavailable in restricted env
    };
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    let icacls = PathBuf::from(sys_root).join("System32").join("icacls.exe");
    let inherit = if is_dir { "(OI)(CI)F" } else { "F" };
    let user_grant = format!("*{}:{}", sid, inherit);
    let system_grant = format!("*S-1-5-18:{}", inherit);
    let admins_grant = format!("*S-1-5-32-544:{}", inherit);
    let status = Command::new(icacls)
        .arg(path)
        .args([
            "/inheritance:r",
            "/grant:r",
            &user_grant,
            "/grant:r",
            &system_grant,
            "/grant:r",
            &admins_grant,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("Failed to harden Windows ACL on {}: {}", path.display(), e))?;
    if !status.success() {
        return Err(format!(
            "icacls failed to restrict permissions on {}",
            path.display()
        ));
    }
    Ok(())
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "Refusing symlink or non-directory private path: {}",
                    dir.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(dir)
                    .map_err(|err| format!("Failed to create private runtime dir: {}", err))?;
            }
            #[cfg(not(unix))]
            {
                fs::create_dir_all(dir)
                    .map_err(|err| format!("Failed to create runtime dir: {}", err))?;
            }
            let meta = fs::symlink_metadata(dir)
                .map_err(|err| format!("Failed to verify private runtime dir: {}", err))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "Private runtime dir resolved to symlink or non-directory: {}",
                    dir.display()
                ));
            }
        }
        Err(e) => {
            return Err(format!(
                "Failed to inspect private runtime dir {}: {}",
                dir.display(),
                e
            ));
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Re-verify non-symlink before setting mode 0700.
        let meta = fs::symlink_metadata(dir)
            .map_err(|e| format!("Failed to inspect private runtime dir: {}", e))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("Refusing symlink private path: {}", dir.display()));
        }
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    #[cfg(target_os = "windows")]
    {
        harden_windows_private_acl(dir, true)?;
    }
    Ok(())
}

fn write_private_token_file(path: &Path, token: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let pmeta = fs::symlink_metadata(parent)
            .map_err(|e| format!("Failed to inspect token parent dir: {}", e))?;
        if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
            return Err("Refusing to write daemon token inside symlink directory".into());
        }
    }
    // Remove any existing file/symlink before creating a fresh 0600 file.
    if path.symlink_metadata().is_ok() {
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
        drop(f);
        #[cfg(target_os = "windows")]
        harden_windows_private_acl(path, false)?;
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
    let mirror_log_path = runtime_dir.join("mirror-helper.log");
    let tun_helper_log_path = runtime_dir.join("tun-helper.log");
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
        mirror_log_path,
        tun_helper_log_path,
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
        let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
        let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
        let req = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            path, DAEMON_ADDR, token
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let _ = stream.shutdown(std::net::Shutdown::Write);
            let mut drain = [0u8; 256];
            let _ = stream.read(&mut drain);
        }
    }
}

fn request_daemon_shutdown_once(token: &str) {
    if !SHUTDOWN_SENT.swap(true, Ordering::SeqCst) {
        request_daemon_shutdown(token);
    }
}

fn request_daemon_disconnect(token: &str) {
    post_daemon_endpoint("/api/disconnect", token);
}

fn request_daemon_shutdown(token: &str) {
    post_daemon_endpoint("/api/disconnect", token);
    post_loopback_endpoint(TUN_HELPER_ADDR, "/api/tun/shutdown", token);
    post_loopback_endpoint(MIRROR_ADDR, "/api/mirror/shutdown", token);
    std::thread::sleep(Duration::from_millis(120));
    post_daemon_endpoint("/api/shutdown", token);
}

fn post_loopback_endpoint(addr: &str, path: &str, token: &str) {
    if let Ok(mut stream) =
        TcpStream::connect_timeout(&addr.parse().unwrap(), Duration::from_millis(350))
    {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(350)));
        let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
        let req = format!(
            "POST {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            path, addr, token
        );
        if stream.write_all(req.as_bytes()).is_ok() {
            let _ = stream.shutdown(std::net::Shutdown::Write);
            let mut drain = [0u8; 256];
            let _ = stream.read(&mut drain);
        }
    }
}

fn mirror_helper_is_authenticated(token: &str) -> bool {
    let Ok(mut stream) =
        TcpStream::connect_timeout(&MIRROR_ADDR.parse().unwrap(), Duration::from_millis(250))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(350)));
    let req = format!(
        "GET /api/mirror/health HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        MIRROR_ADDR, token
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 128];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return false;
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn find_mirror_helper_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let binary_name = if cfg!(target_os = "windows") {
        "usbmode-mirror-helper.exe"
    } else {
        "usbmode-mirror-helper"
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
        "Could not locate bundled `{}`. Rebuild with `make all`.",
        binary_name
    ))
}

fn find_tun_helper_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let binary_name = if cfg!(target_os = "windows") {
        "usbmode-tun-helper.exe"
    } else {
        "usbmode-tun-helper"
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
        "Could not locate bundled `{}`. Rebuild with `make all`.",
        binary_name
    ))
}

fn loopback_endpoint_is_authenticated(addr: &str, path: &str, token: &str) -> bool {
    let Ok(socket_addr) = addr.parse() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&socket_addr, Duration::from_millis(250))
    else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
        path, addr, token
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 128];
    let n = stream.read(&mut buf).unwrap_or(0);
    if n == 0 {
        return false;
    }
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

fn tun_helper_is_authenticated(token: &str) -> bool {
    loopback_endpoint_is_authenticated(TUN_HELPER_ADDR, "/api/tun/health", token)
}

fn loopback_tcp_open(addr: &str) -> bool {
    addr.parse()
        .ok()
        .and_then(|a| TcpStream::connect_timeout(&a, Duration::from_millis(250)).ok())
        .is_some()
}

fn wait_for_tun_helper_auth(token: &str, timeout_ms: u64) -> bool {
    let steps = timeout_ms / 120;
    for _ in 0..steps {
        if tun_helper_is_authenticated(token) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    tun_helper_is_authenticated(token)
}

fn start_mirror_helper_locked(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    if mirror_helper_is_authenticated(&session.token) {
        return Ok("already_running".into());
    }
    let bin = find_mirror_helper_binary(app)?;
    let _ = fs::remove_file(&session.mirror_log_path);
    let mut cmd = Command::new(&bin);
    cmd.args(["--addr", MIRROR_ADDR])
        .arg("--token-file")
        .arg(&session.token_path)
        .arg("--log-file")
        .arg(&session.mirror_log_path)
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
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
        .map_err(|e| format!("Failed to start usbmode-mirror-helper: {}", e))?;

    for _ in 0..30 {
        if mirror_helper_is_authenticated(&session.token) {
            return Ok("started".into());
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    let log_tail = fs::read_to_string(&session.mirror_log_path)
        .unwrap_or_default()
        .trim()
        .to_string();
    if log_tail.is_empty() {
        Err("Timed out waiting for usbmode-mirror-helper on 127.0.0.1:47193".into())
    } else {
        Err(format!(
            "usbmode-mirror-helper failed to start: {}",
            log_tail
        ))
    }
}

#[tauri::command]
async fn ensure_mirror_helper(
    app: AppHandle,
    session: State<'_, DaemonSession>,
) -> Result<String, String> {
    let session = session.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_daemon_lock(|| start_mirror_helper_locked(&app, &session))
    })
    .await
    .map_err(|e| format!("Mirror helper task failed: {}", e))?
}

#[tauri::command]
fn open_mirror_window(
    app: AppHandle,
    _title: Option<String>,
    serial: Option<String>,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("mirror") {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }
    let query = match serial.filter(|s| !s.trim().is_empty()) {
        Some(s) => format!("index.html?window=mirror&serial={}", s.trim()),
        None => "index.html?window=mirror".to_string(),
    };
    tauri::WebviewWindowBuilder::new(&app, "mirror", tauri::WebviewUrl::App(query.into()))
        .title("USBMode Mirror")
        .inner_size(480.0, 960.0)
        .min_inner_size(280.0, 320.0)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(true)
        .center()
        .build()
        .map_err(|e| format!("Failed to open mirror window: {}", e))?;
    Ok(())
}

#[tauri::command]
fn resize_mirror_window(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mirror") {
        let clamped_w = width.clamp(280.0, 1800.0);
        let clamped_h = height.clamp(300.0, 1400.0);
        w.set_size(tauri::LogicalSize::new(clamped_w, clamped_h))
            .map_err(|e| format!("Failed to resize mirror window: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn set_mirror_window_always_on_top(app: AppHandle, on_top: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mirror") {
        w.set_always_on_top(on_top)
            .map_err(|e| format!("Failed to update always-on-top: {}", e))?;
    }
    Ok(())
}

fn decode_base64_std(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("Invalid base64 length".into());
    }
    let val = |b: u8| -> Result<u8, String> {
        match b {
            b'A'..=b'Z' => Ok(b - b'A'),
            b'a'..=b'z' => Ok(b - b'a' + 26),
            b'0'..=b'9' => Ok(b - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("Invalid base64 character".into()),
        }
    };
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.as_chunks::<4>().0 {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

#[tauri::command]
async fn copy_png_to_clipboard(png_base64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_base64_std(&png_base64)?;
        if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
            return Err("Invalid PNG data".into());
        }
        let tmp_path = std::env::temp_dir().join(format!(
            "usbmode-clip-{}-{}.png",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ));
        fs::write(&tmp_path, &bytes)
            .map_err(|e| format!("Failed to stage screenshot for clipboard: {}", e))?;

        let result: Result<(), String> = (|| {
            #[cfg(target_os = "macos")]
            {
                let path_str = tmp_path.to_string_lossy();
                let script = format!(
                    "set the clipboard to (read (POSIX file \"{}\") as «class PNGf»)",
                    path_str.replace('\\', "\\\\").replace('"', "\\\"")
                );
                let status = Command::new("/usr/bin/osascript")
                    .arg("-e")
                    .arg(&script)
                    .status()
                    .map_err(|e| format!("Failed to copy PNG via osascript: {}", e))?;
                if !status.success() {
                    return Err("macOS clipboard copy failed".into());
                }
                Ok(())
            }
            #[cfg(target_os = "linux")]
            {
                let ok = Command::new("wl-copy")
                    .args(["--type", "image/png"])
                    .stdin(fs::File::open(&tmp_path).map_err(|e| e.to_string())?)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false)
                    || Command::new("xclip")
                        .args(["-selection", "clipboard", "-t", "image/png", "-i"])
                        .arg(&tmp_path)
                        .status()
                        .map(|s| s.success())
                        .unwrap_or(false);
                if !ok {
                    return Err("Install wl-copy or xclip to copy PNG screenshots".into());
                }
                Ok(())
            }
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let escaped = escape_ps_single_quoted(&tmp_path.to_string_lossy())?;
                let script = format!(
                    "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $img=[System.Drawing.Image]::FromFile('{}'); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()",
                    escaped
                );
                let encoded = encode_powershell_utf16le_base64(&script);
                let status = Command::new("powershell.exe")
                    .args(["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
                    .creation_flags(CREATE_NO_WINDOW)
                    .status()
                    .map_err(|e| format!("Failed to copy PNG on Windows: {}", e))?;
                if !status.success() {
                    return Err("Windows clipboard copy failed".into());
                }
                Ok(())
            }
            #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
            {
                Err("Native image clipboard copy is not supported on this OS".into())
            }
        })();

        let _ = fs::remove_file(&tmp_path);
        result
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {}", e))?
}

#[tauri::command]
async fn write_clipboard_text(text: String) -> Result<(), String> {
    clipboard::write_clipboard_text(text).await
}

#[tauri::command]
async fn read_clipboard_text() -> Result<String, String> {
    clipboard::read_clipboard_text().await
}

#[derive(serde::Serialize)]
struct CameraCaptureDirs {
    photos: String,
    videos: String,
}

#[tauri::command]
fn default_camera_capture_dirs(app: AppHandle) -> Result<CameraCaptureDirs, String> {
    let path_resolver = app.path();
    let home = path_resolver
        .home_dir()
        .map_err(|e| format!("Failed to resolve home directory: {}", e))?;
    let pictures = path_resolver
        .picture_dir()
        .unwrap_or_else(|_| home.join("Pictures"));
    let videos = path_resolver.video_dir().unwrap_or_else(|_| {
        if cfg!(target_os = "macos") {
            home.join("Movies")
        } else {
            home.join("Videos")
        }
    });
    let photos_dir = pictures.join("USBMode Camera");
    let videos_dir = videos.join("USBMode Camera");
    fs::create_dir_all(&photos_dir).map_err(|e| format!("Failed to create photo folder: {}", e))?;
    fs::create_dir_all(&videos_dir).map_err(|e| format!("Failed to create video folder: {}", e))?;
    Ok(CameraCaptureDirs {
        photos: photos_dir.to_string_lossy().to_string(),
        videos: videos_dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
async fn save_capture_file(path: String, base64_data: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_base64_std(&base64_data)?;
        if path.trim().is_empty() {
            return Err("Capture path is empty".into());
        }
        let target = PathBuf::from(path.trim());
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create capture folder: {}", e))?;
        }
        fs::write(&target, &bytes).map_err(|e| format!("Failed to save capture: {}", e))?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Save capture task failed: {}", e))?
}

#[tauri::command]
async fn save_png_bytes(path: String, png_base64: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = decode_base64_std(&png_base64)?;
        if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
            return Err("Invalid PNG data".into());
        }
        let target = PathBuf::from(path.trim());
        fs::write(&target, &bytes).map_err(|e| format!("Failed to save PNG: {}", e))?;
        Ok(target.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Save PNG task failed: {}", e))?
}

#[tauri::command]
fn close_mirror_window(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("mirror") {
        let _ = w.close();
    }
    Ok(())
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

#[cfg(any(target_os = "macos", target_os = "linux"))]
const UNIX_KILL_DAEMON_BY_PORT: &str = r#"for p in $(lsof -nP -t -iTCP:47192 -sTCP:LISTEN 2>/dev/null || true); do c=$(ps -p "$p" -o comm= 2>/dev/null || true); case "$c" in *usbmode-daemon*) kill -TERM "$p" 2>/dev/null || true;; esac; done; sleep 0.4; for p in $(lsof -nP -t -iTCP:47192 -sTCP:LISTEN 2>/dev/null || true); do c=$(ps -p "$p" -o comm= 2>/dev/null || true); case "$c" in *usbmode-daemon*) kill -KILL "$p" 2>/dev/null || true;; esac; done; sleep 0.1;"#;

#[cfg(any(target_os = "macos", target_os = "linux"))]
const UNIX_KILL_TUN_HELPER_BY_PORT: &str = r#"for p in $(lsof -nP -t -iTCP:47194 -sTCP:LISTEN 2>/dev/null || true); do c=$(ps -p "$p" -o comm= 2>/dev/null || true); case "$c" in *usbmode-tun-helper*) kill -TERM "$p" 2>/dev/null || true;; esac; done; sleep 0.3; for p in $(lsof -nP -t -iTCP:47194 -sTCP:LISTEN 2>/dev/null || true); do c=$(ps -p "$p" -o comm= 2>/dev/null || true); case "$c" in *usbmode-tun-helper*) kill -KILL "$p" 2>/dev/null || true;; esac; done; sleep 0.1;"#;

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_kill_tun_helper_script() -> &'static str {
    "$pids = @(Get-NetTCPConnection -LocalPort 47194 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); foreach ($p in $pids) { $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($proc -and $proc.ProcessName -eq 'usbmode-tun-helper') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } }"
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn windows_kill_daemon_script() -> &'static str {
    "$pids = @(Get-NetTCPConnection -LocalPort 47192 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); foreach ($p in $pids) { $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($proc -and $proc.ProcessName -eq 'usbmode-daemon') { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue } }"
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn terminate_stale_user_daemon() {
    let _ = Command::new("/bin/sh")
        .args(["-c", UNIX_KILL_DAEMON_BY_PORT])
        .status();
}

#[cfg(target_os = "windows")]
fn terminate_stale_user_daemon() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let _ = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-WindowStyle",
            "Hidden",
            "-Command",
            windows_kill_daemon_script(),
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
fn terminate_stale_user_daemon() {}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn build_windows_elevated_encoded_command(script: &str) -> String {
    let encoded_inner = encode_powershell_utf16le_base64(script);
    format!(
        "Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-WindowStyle','Hidden','-EncodedCommand','{}' -Verb RunAs -WindowStyle Hidden -Wait",
        encoded_inner
    )
}

fn terminate_elevated_stale_daemon() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let applescript = build_macos_applescript_shell_command(UNIX_KILL_DAEMON_BY_PORT)?;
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
        let status = Command::new("/usr/bin/pkexec")
            .args(["/bin/sh", "-c", UNIX_KILL_DAEMON_BY_PORT])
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
        let ps_cmd = build_windows_elevated_encoded_command(windows_kill_daemon_script());
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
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
        .arg("--tun-helper-addr")
        .arg(TUN_HELPER_ADDR)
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
async fn ensure_daemon(
    app: AppHandle,
    session: State<'_, DaemonSession>,
) -> Result<String, String> {
    let session = session.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_daemon_lock(|| start_user_daemon(&app, &session))
    })
    .await
    .map_err(|e| format!("Daemon task failed: {}", e))?
}

#[tauri::command]
async fn reset_daemon(app: AppHandle, session: State<'_, DaemonSession>) -> Result<String, String> {
    let session = session.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_daemon_lock(|| reset_daemon_locked(&app, &session))
    })
    .await
    .map_err(|e| format!("Daemon reset task failed: {}", e))?
}

fn reset_daemon_locked(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    if daemon_is_authenticated(&session.token) {
        request_daemon_shutdown(&session.token);
        let _ = wait_for_daemon_down(2000);
    }
    if loopback_tcp_open(TUN_HELPER_ADDR) {
        post_loopback_endpoint(TUN_HELPER_ADDR, "/api/tun/stop", &session.token);
        post_loopback_endpoint(TUN_HELPER_ADDR, "/api/tun/shutdown", &session.token);
        for _ in 0..12 {
            if !loopback_tcp_open(TUN_HELPER_ADDR) {
                break;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
    }
    if daemon_tcp_open() {
        terminate_stale_user_daemon();
        let _ = wait_for_daemon_down(1500);
    }
    if daemon_tcp_open() {
        // Legacy elevated all-in-one daemon from older builds: stop it via elevation.
        terminate_elevated_stale_daemon()?;
        if !wait_for_daemon_down(3000) {
            return Err(
                "Port 127.0.0.1:47192 is still occupied by a non-USBMode process. Close whatever app is using port 47192 and try again."
                    .into(),
            );
        }
    }
    let daemon_res = start_user_daemon(app, session)?;
    // Also restart the unprivileged mirror helper if bundled so Mirror recovers cleanly too.
    if find_mirror_helper_binary(app).is_ok() {
        post_loopback_endpoint(MIRROR_ADDR, "/api/mirror/shutdown", &session.token);
        std::thread::sleep(Duration::from_millis(180));
        start_mirror_helper_locked(app, session)?;
    }
    Ok(daemon_res)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn sanitize_posix_username(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .collect()
}

#[tauri::command]
async fn elevate_daemon(
    app: AppHandle,
    session: State<'_, DaemonSession>,
) -> Result<String, String> {
    let session = session.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        with_daemon_lock(|| elevate_daemon_locked(&app, &session))
    })
    .await
    .map_err(|e| format!("Elevation task failed: {}", e))?
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn build_macos_applescript_shell_command(shell_cmd: &str) -> Result<String, String> {
    if shell_cmd
        .chars()
        .any(|c| c == '\0' || c == '\r' || c == '\n')
    {
        return Err("Refusing elevation command containing control characters".into());
    }
    Ok(format!(
        "do shell script \"{}\" with administrator privileges",
        shell_cmd.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn encode_powershell_utf16le_base64(script: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut bytes = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub(crate) fn escape_ps_single_quoted(s: &str) -> Result<String, String> {
    if s.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("Refusing path containing control characters for elevation".into());
    }
    Ok(s.replace(['\'', '\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}'], "''"))
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn build_windows_elevate_ps_command(
    bin: &str,
    addr: &str,
    token_path: &str,
    log_path: &str,
    usage_path: &str,
    parent_pid: &str,
) -> Result<String, String> {
    let inner_script = format!(
        "{} Start-Sleep -Milliseconds 350; Start-Process -FilePath '{}' -ArgumentList '--addr','{}','--token-file','{}','--log-file','{}','--usage-file','{}','--parent-pid','{}' -WindowStyle Hidden",
        windows_kill_daemon_script(),
        escape_ps_single_quoted(bin)?,
        escape_ps_single_quoted(addr)?,
        escape_ps_single_quoted(token_path)?,
        escape_ps_single_quoted(log_path)?,
        escape_ps_single_quoted(usage_path)?,
        escape_ps_single_quoted(parent_pid)?,
    );
    Ok(build_windows_elevated_encoded_command(&inner_script))
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn build_windows_elevate_tun_helper_ps_command(
    bin: &str,
    addr: &str,
    token_path: &str,
    log_path: &str,
    parent_pid: &str,
) -> Result<String, String> {
    let inner_script = format!(
        "{} Start-Sleep -Milliseconds 200; Start-Process -FilePath '{}' -ArgumentList '--addr','{}','--token-file','{}','--log-file','{}','--parent-pid','{}' -WindowStyle Hidden",
        windows_kill_tun_helper_script(),
        escape_ps_single_quoted(bin)?,
        escape_ps_single_quoted(addr)?,
        escape_ps_single_quoted(token_path)?,
        escape_ps_single_quoted(log_path)?,
        escape_ps_single_quoted(parent_pid)?,
    );
    Ok(build_windows_elevated_encoded_command(&inner_script))
}

fn elevate_daemon_locked(app: &AppHandle, session: &DaemonSession) -> Result<String, String> {
    // Privilege split: the unprivileged daemon stays on 47192 serving files/usage/logs;
    // only the narrow usbmode-tun-helper sidecar is elevated and bound to 47194.
    if let Err(err) = start_user_daemon(app, session) {
        if !daemon_is_authenticated(&session.token) {
            return Err(err);
        }
    }

    let helper_bin = find_tun_helper_binary(app)?;
    let bin_str = helper_bin.to_string_lossy().to_string();
    let token_path_str = session.token_path.to_string_lossy().to_string();
    let log_path_str = session.tun_helper_log_path.to_string_lossy().to_string();
    let _ = fs::remove_file(&session.tun_helper_log_path);
    let parent_pid = std::process::id().to_string();

    #[cfg(target_os = "macos")]
    {
        let user = sanitize_posix_username(&std::env::var("USER").unwrap_or_default());
        let escaped_bin = bin_str.replace('\'', "'\\''");
        let escaped_tok = token_path_str.replace('\'', "'\\''");
        let escaped_log = log_path_str.replace('\'', "'\\''");
        let shell_cmd = format!(
            "{} SUDO_USER='{}' '{}' --addr '{}' --token-file '{}' --log-file '{}' --parent-pid '{}' </dev/null >/dev/null 2>&1 &",
            UNIX_KILL_TUN_HELPER_BY_PORT, user, escaped_bin, TUN_HELPER_ADDR, escaped_tok, escaped_log, parent_pid
        );
        let applescript = build_macos_applescript_shell_command(&shell_cmd)?;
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
        let user = sanitize_posix_username(&std::env::var("USER").unwrap_or_default());
        let escaped_bin = bin_str.replace('\'', "'\\''");
        let escaped_tok = token_path_str.replace('\'', "'\\''");
        let escaped_log = log_path_str.replace('\'', "'\\''");
        let shell_cmd = format!(
            "{} SUDO_USER='{}' '{}' --addr '{}' --token-file '{}' --log-file '{}' --parent-pid '{}' </dev/null >/dev/null 2>&1 &",
            UNIX_KILL_TUN_HELPER_BY_PORT, user, escaped_bin, TUN_HELPER_ADDR, escaped_tok, escaped_log, parent_pid
        );
        let status = Command::new("/usr/bin/pkexec")
            .arg("/bin/sh")
            .arg("-c")
            .arg(&shell_cmd)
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
        let ps_cmd = build_windows_elevate_tun_helper_ps_command(
            &bin_str,
            TUN_HELPER_ADDR,
            &token_path_str,
            &log_path_str,
            &parent_pid,
        )?;
        let status = Command::new("powershell.exe")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to invoke Windows UAC prompt: {}", e))?;
        if !status.success() {
            return Err("Administrator authorization (UAC) was cancelled.".into());
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("Automatic elevation is not supported on this OS.".into());
    }

    if wait_for_tun_helper_auth(&session.token, 6000) {
        Ok("elevated".into())
    } else {
        let log_tail = fs::read_to_string(&session.tun_helper_log_path)
            .unwrap_or_default()
            .trim()
            .to_string();
        let _ = start_user_daemon(app, session);
        if log_tail.is_empty() {
            Err("Privileged TUN helper failed to start (ensure wintun.dll is present on Windows or check the tun-helper log)".into())
        } else {
            Err(format!(
                "Privileged TUN helper failed to start: {}",
                log_tail
            ))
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

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn validate_windows_reveal_path(canon_str: &str) -> Result<String, String> {
    if canon_str.starts_with(r"\\?\UNC\") {
        return Err("Refusing to open network UNC path.".into());
    }
    let clean = canon_str.strip_prefix(r"\\?\").unwrap_or(canon_str);
    if clean.starts_with(r"\\") {
        return Err("Refusing to open network UNC path.".into());
    }
    Ok(clean.to_string())
}

#[tauri::command]
fn open_local_folder(path: String) -> Result<(), String> {
    let canonical = fs::canonicalize(path.trim())
        .map_err(|_| "Folder does not exist on this computer.".to_string())?;
    if !canonical.is_dir() {
        return Err("Path is not a folder.".into());
    }
    let canon_str = canonical.to_string_lossy().to_string();

    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/open")
            .arg("--")
            .arg(&canon_str)
            .spawn()
            .map_err(|e| format!("Failed to open folder in Finder: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&canon_str)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        let clean = validate_windows_reveal_path(&canon_str)?;
        Command::new("explorer.exe")
            .arg(&clean)
            .spawn()
            .map_err(|e| format!("Failed to open folder in Explorer: {}", e))?;
    }
    Ok(())
}

#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    let canonical = fs::canonicalize(path.trim())
        .map_err(|_| "File or folder does not exist on this computer.".to_string())?;
    #[cfg(any(target_os = "macos", target_os = "windows"))]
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
        let clean = validate_windows_reveal_path(&canon_str)?;
        Command::new("explorer.exe")
            .arg("/select,")
            .arg(&clean)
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
            match acquire_single_instance_lock(&handle).map_err(std::io::Error::other)? {
                Some(lock_guard) => {
                    app.manage(lock_guard);
                }
                None => {
                    // Another USBMode instance is already running; exit cleanly without
                    // managing DaemonSession so our exit handler never kills its daemon.
                    handle.exit(0);
                    return Ok(());
                }
            }
            let session = init_daemon_session(&handle).map_err(std::io::Error::other)?;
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
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let app = window.app_handle();
                if window.label() == "mirror" {
                    // Closing the pop-out Mirror window stops the mirror stream without closing USBMode.
                    if let Some(session) = app.try_state::<DaemonSession>() {
                        let tok = session.token.clone();
                        std::thread::spawn(move || {
                            post_loopback_endpoint(MIRROR_ADDR, "/api/mirror/stop", &tok);
                        });
                    }
                    return;
                }
                // Closing the main window cleanly disconnects the tunnel, stops helpers, and exits.
                if let Some(mirror_win) = app.get_webview_window("mirror") {
                    let _ = mirror_win.close();
                }
                if let Some(session) = app.try_state::<DaemonSession>() {
                    request_daemon_shutdown_once(&session.token);
                }
                app.exit(0);
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_daemon_token,
            ensure_daemon,
            ensure_mirror_helper,
            open_mirror_window,
            resize_mirror_window,
            set_mirror_window_always_on_top,
            copy_png_to_clipboard,
            write_clipboard_text,
            read_clipboard_text,
            save_png_bytes,
            default_camera_capture_dirs,
            save_capture_file,
            close_mirror_window,
            reset_daemon,
            elevate_daemon,
            set_tray_title,
            pick_folder,
            pick_save_file,
            reveal_in_finder,
            open_local_folder
        ])
        .build(tauri::generate_context!())
        .expect("error while building USBMode desktop application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(session) = app_handle.try_state::<DaemonSession>() {
                    request_daemon_shutdown_once(&session.token);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn powershell_utf16le_base64_matches_known_vector() {
        // "hi" in UTF-16LE is [0x68, 0x00, 0x69, 0x00] -> Base64 "aABpAA=="
        assert_eq!(encode_powershell_utf16le_base64("hi"), "aABpAA==");
    }

    #[test]
    fn windows_elevate_command_neutralizes_shell_metacharacters() {
        let cmd = build_windows_elevate_ps_command(
            r#"C:\Users\Al$ce$(calc)`"'\bin\usbmode-daemon.exe"#,
            "127.0.0.1:47192",
            r"C:\Users\Al$ce\daemon.token",
            r"C:\Users\Al$ce\daemon.log",
            r"C:\Users\Al$ce\usage.json",
            "4242",
        )
        .expect("should build encoded command");
        assert!(cmd.contains("'-EncodedCommand','"));
        assert!(!cmd.contains("$"));
        assert!(!cmd.contains('`'));
        assert!(!cmd.contains('"'));
    }

    #[test]
    fn windows_elevate_command_rejects_control_chars() {
        let err = build_windows_elevate_ps_command(
            "C:\\bad\npath\\daemon.exe",
            "127.0.0.1:47192",
            "C:\\t",
            "C:\\l",
            "C:\\u",
            "123",
        )
        .unwrap_err();
        assert!(err.contains("control characters"));
    }

    #[test]
    fn applescript_elevation_rejects_newlines() {
        assert!(build_macos_applescript_shell_command("echo ok").is_ok());
        assert!(build_macos_applescript_shell_command("echo bad\nrm -rf /").is_err());
        assert!(build_macos_applescript_shell_command("echo bad\rwhoami").is_err());
    }

    #[test]
    fn windows_reveal_path_accepts_verbatim_local_and_rejects_unc() {
        let local = validate_windows_reveal_path(r"\\?\C:\Users\Alice\Downloads\video,1.mp4")
            .expect("verbatim local path should be accepted");
        assert_eq!(local, r"C:\Users\Alice\Downloads\video,1.mp4");
        assert!(validate_windows_reveal_path(r"\\?\UNC\server\share\file.txt").is_err());
        assert!(validate_windows_reveal_path(r"\\server\share\file.txt").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_dir_refuses_symlink() {
        let base = std::env::temp_dir().join(format!("usbmode-sec01-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let victim = base.join("victim");
        fs::create_dir_all(&victim).unwrap();
        let link = base.join("link");
        std::os::unix::fs::symlink(&victim, &link).unwrap();

        let res = ensure_private_dir(&link);
        assert!(res.is_err(), "expected symlink dir to be rejected");

        let real_sub = base.join("real");
        ensure_private_dir(&real_sub).expect("real dir should succeed");
        assert!(real_sub.is_dir());

        let _ = fs::remove_dir_all(&base);
    }
}
