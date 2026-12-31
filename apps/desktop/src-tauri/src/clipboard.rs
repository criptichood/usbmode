#[cfg(target_os = "windows")]
use std::fs;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::io::Write;
#[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
use std::process::Command;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use std::process::Stdio;

#[cfg(target_os = "windows")]
use crate::{encode_powershell_utf16le_base64, escape_ps_single_quoted};

pub async fn write_clipboard_text(text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let mut child = Command::new("/usr/bin/pbcopy")
                .stdin(Stdio::piped())
                .spawn()
                .map_err(|e| format!("Failed to start pbcopy: {}", e))?;
            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(text.as_bytes())
                    .map_err(|e| format!("Failed to write clipboard: {}", e))?;
            }
            let status = child.wait().map_err(|e| format!("pbcopy failed: {}", e))?;
            if !status.success() {
                return Err("macOS clipboard write failed".into());
            }
            return Ok(());
        }
        #[cfg(target_os = "linux")]
        {
            let wl = Command::new("wl-copy")
                .stdin(Stdio::piped())
                .spawn()
                .and_then(|mut child| {
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(text.as_bytes());
                    }
                    child.wait()
                })
                .map(|s| s.success())
                .unwrap_or(false);
            if wl {
                return Ok(());
            }
            let xclip = Command::new("xclip")
                .args(["-selection", "clipboard"])
                .stdin(Stdio::piped())
                .spawn()
                .and_then(|mut child| {
                    if let Some(mut stdin) = child.stdin.take() {
                        let _ = stdin.write_all(text.as_bytes());
                    }
                    child.wait()
                })
                .map(|s| s.success())
                .unwrap_or(false);
            if xclip {
                return Ok(());
            }
            return Err("Install wl-clipboard or xclip to sync clipboard text".into());
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let tmp = std::env::temp_dir().join(format!(
                "usbmode-clipboard-{}-{}.txt",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            fs::write(&tmp, text.as_bytes())
                .map_err(|e| format!("Failed to stage clipboard text: {}", e))?;
            let escaped = escape_ps_single_quoted(&tmp.to_string_lossy())?;
            let script = format!(
                "Set-Clipboard -Value ([System.IO.File]::ReadAllText('{}', [System.Text.Encoding]::UTF8))",
                escaped
            );
            let encoded = encode_powershell_utf16le_base64(&script);
            let status = Command::new("powershell.exe")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| format!("Failed to write clipboard on Windows: {}", e))?;
            let _ = fs::remove_file(&tmp);
            if !status.success() {
                return Err("Windows clipboard write failed".into());
            }
            return Ok(());
        }
        #[allow(unreachable_code)]
        Err("Native clipboard text sync is not supported on this OS".into())
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {}", e))?
}

pub async fn read_clipboard_text() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let out = Command::new("/usr/bin/pbpaste")
                .output()
                .map_err(|e| format!("Failed to run pbpaste: {}", e))?;
            if !out.status.success() {
                return Err("macOS clipboard read failed".into());
            }
            return Ok(String::from_utf8_lossy(&out.stdout).to_string());
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(out) = Command::new("wl-paste").args(["--no-newline"]).output() {
                if out.status.success() {
                    return Ok(String::from_utf8_lossy(&out.stdout).to_string());
                }
            }
            if let Ok(out) = Command::new("xclip")
                .args(["-selection", "clipboard", "-o"])
                .output()
            {
                if out.status.success() {
                    return Ok(String::from_utf8_lossy(&out.stdout).to_string());
                }
            }
            return Err("Install wl-clipboard or xclip to read clipboard text".into());
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            let tmp = std::env::temp_dir().join(format!(
                "usbmode-clipboard-read-{}-{}.txt",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            let escaped = escape_ps_single_quoted(&tmp.to_string_lossy())?;
            let script = format!(
                "[System.IO.File]::WriteAllText('{}', [string](Get-Clipboard -Raw), [System.Text.Encoding]::UTF8)",
                escaped
            );
            let encoded = encode_powershell_utf16le_base64(&script);
            let status = Command::new("powershell.exe")
                .args(["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", &encoded])
                .creation_flags(CREATE_NO_WINDOW)
                .status()
                .map_err(|e| format!("Failed to read clipboard on Windows: {}", e))?;
            let result = if status.success() {
                fs::read_to_string(&tmp).map_err(|e| format!("Failed to read clipboard temp file: {}", e))
            } else {
                Err("Windows clipboard read failed".into())
            };
            let _ = fs::remove_file(&tmp);
            return result;
        }
        #[allow(unreachable_code)]
        Err("Native clipboard text sync is not supported on this OS".into())
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {}", e))?
}
