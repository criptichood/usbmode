use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

const DAEMON_ADDR: &str = "127.0.0.1:47192";
const TRAY_ID: &str = "usbmode-tray";

fn daemon_is_listening() -> bool {
    TcpStream::connect_timeout(
        &DAEMON_ADDR.parse().unwrap(),
        Duration::from_millis(200),
    )
    .is_ok()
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

    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("bin").join(binary_name));
        candidates.push(cwd.join("../../bin").join(binary_name));
        candidates.push(cwd.join("../../../bin").join(binary_name));
    }

    // Fallback: relative to compile-time Cargo manifest directory for dev mode
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest_dir.join("../../../bin").join(binary_name));

    for path in candidates {
        if path.is_file() {
            return path.canonicalize().map_err(|e| e.to_string());
        }
    }

    Err(format!(
        "Could not locate `{}`. Run `make daemon` in the repository root first.",
        binary_name
    ))
}

fn post_daemon_endpoint(path: &str) {
    if let Ok(mut stream) = TcpStream::connect_timeout(
        &DAEMON_ADDR.parse().unwrap(),
        Duration::from_millis(400),
    ) {
        use std::io::Write;
        let req = format!(
            "POST {} HTTP/1.1\r\nHost: 127.0.0.1:47192\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            path
        );
        let _ = stream.write_all(req.as_bytes());
    }
}

fn request_daemon_disconnect() {
    post_daemon_endpoint("/api/disconnect");
}

fn request_daemon_shutdown() {
    post_daemon_endpoint("/api/disconnect");
    std::thread::sleep(Duration::from_millis(120));
    post_daemon_endpoint("/api/shutdown");
}

fn wait_for_daemon(up: bool, timeout_ms: u64) -> bool {
    let steps = timeout_ms / 150;
    for _ in 0..steps {
        if daemon_is_listening() == up {
            return true;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    daemon_is_listening() == up
}

#[tauri::command]
fn ensure_daemon(app: AppHandle) -> Result<String, String> {
    if daemon_is_listening() {
        return Ok("already running".into());
    }

    let bin = find_daemon_binary(&app)?;
    let mut cmd = Command::new(&bin);
    cmd.arg("--addr")
        .arg(DAEMON_ADDR)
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

    if wait_for_daemon(true, 4500) {
        Ok("started".into())
    } else {
        Err("Timed out waiting for usbmode-daemon to listen on 127.0.0.1:47192".into())
    }
}

#[tauri::command]
fn elevate_daemon(app: AppHandle) -> Result<String, String> {
    let bin = find_daemon_binary(&app)?;
    let bin_str = bin.to_string_lossy().to_string();

    if daemon_is_listening() {
        request_daemon_shutdown();
        let _ = wait_for_daemon(false, 2500);
    }

    #[cfg(target_os = "macos")]
    {
        let user = std::env::var("USER").unwrap_or_default();
        let escaped_bin = bin_str.replace('\'', "'\\''");
        // Apple TN2065: detach background daemon without `nohup` (no controlling TTY under osascript)
        let shell_cmd = format!(
            "SUDO_USER='{}' '{}' --addr '{}' </dev/null >/tmp/usbmode-daemon.log 2>&1 &",
            user.replace('\'', ""),
            escaped_bin,
            DAEMON_ADDR
        );
        let applescript = format!(
            "do shell script \"{}\" with administrator privileges",
            shell_cmd.replace('\\', "\\\\").replace('"', "\\\"")
        );

        let status = Command::new("osascript")
            .arg("-e")
            .arg(&applescript)
            .status()
            .map_err(|e| format!("Failed to invoke macOS admin prompt: {}", e))?;

        if !status.success() {
            let _ = ensure_daemon(app);
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "linux")]
    {
        let user = std::env::var("USER").unwrap_or_default();
        let shell_cmd = format!(
            "SUDO_USER='{}' '{}' --addr '{}' </dev/null >/tmp/usbmode-daemon.log 2>&1 &",
            user.replace('\'', ""),
            bin_str.replace('\'', "'\\''"),
            DAEMON_ADDR
        );
        let status = Command::new("pkexec")
            .arg("sh")
            .arg("-c")
            .arg(&shell_cmd)
            .status()
            .map_err(|e| format!("Failed to invoke pkexec: {}", e))?;

        if !status.success() {
            let _ = ensure_daemon(app);
            return Err("Administrator authorization was cancelled.".into());
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        let escaped_bin = bin_str.replace('\'', "''");
        let ps_cmd = format!(
            "Start-Process -FilePath '{}' -ArgumentList '--addr','{}' -Verb RunAs -WindowStyle Hidden",
            escaped_bin, DAEMON_ADDR
        );
        let status = Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps_cmd])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|e| format!("Failed to invoke Windows UAC prompt: {}", e))?;

        if !status.success() {
            let _ = ensure_daemon(app);
            return Err("Administrator authorization (UAC) was cancelled.".into());
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        return Err("Automatic elevation is not supported on this OS.".into());
    }

    if wait_for_daemon(true, 6000) {
        Ok("elevated".into())
    } else {
        let log_tail = if cfg!(target_os = "windows") {
            String::new()
        } else {
            std::fs::read_to_string("/tmp/usbmode-daemon.log")
                .unwrap_or_default()
                .trim()
                .to_string()
        };
        // Recover user-level daemon so UI stays responsive
        let _ = ensure_daemon(app);
        if log_tail.is_empty() {
            Err("Elevated usbmode-daemon failed to start (ensure wintun.dll is present on Windows or check /tmp/usbmode-daemon.log on macOS/Linux)".into())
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
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| format!("Failed to reveal in Finder: {}", e))?;
    }
    #[cfg(target_os = "linux")]
    {
        let p = PathBuf::from(&path);
        let target = if p.is_dir() { p } else { p.parent().unwrap_or(&p).to_path_buf() };
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open folder: {}", e))?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(format!("/select,{}", path))
            .spawn()
            .map_err(|e| format!("Failed to reveal in Explorer: {}", e))?;
    }
    Ok(())
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_i = MenuItem::with_id(app, "show", "Open USBMode", true, None::<&str>)?;
    let disconnect_i = MenuItem::with_id(app, "disconnect", "Disconnect Tunnel", true, None::<&str>)?;
    let quit_i = MenuItem::with_id(app, "quit", "Quit USBMode", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_i, &disconnect_i, &quit_i])?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("USBMode")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            "disconnect" => {
                std::thread::spawn(|| {
                    request_daemon_disconnect();
                });
            }
            "quit" => {
                request_daemon_shutdown();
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
            let _ = setup_tray(&handle);
            // Best-effort auto-start daemon in background when desktop app opens
            std::thread::spawn(move || {
                let _ = ensure_daemon(handle);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Hide to macOS Menu Bar / System Tray when closing window so active internet tethering stays alive.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            ensure_daemon,
            elevate_daemon,
            set_tray_title,
            pick_folder,
            pick_save_file,
            reveal_in_finder
        ])
        .run(tauri::generate_context!())
        .expect("error while running USBMode desktop application");
}
