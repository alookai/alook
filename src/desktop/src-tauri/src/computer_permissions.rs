use serde::Serialize;
use tauri::WebviewWindow;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputerPermissionsStatus {
    pub supported: bool,
    pub accessibility: String,
    pub screen_recording: String,
    pub helper_bundled: bool,
}

#[cfg(any(target_os = "macos", test))]
const COMPUTER_HELPER_BUNDLE_ID: &str = "ai.alook.computer-use";
#[cfg(any(target_os = "macos", test))]
const DESKTOP_APP_BUNDLE_ID: &str = "ai.alook.desktop";
#[cfg(any(target_os = "macos", test))]
const RESET_TCC_SERVICES: [&str; 2] = ["Accessibility", "ScreenCapture"];

#[cfg(any(target_os = "macos", test))]
fn reset_bundle_id(helper_bundled: bool) -> &'static str {
    if helper_bundled {
        COMPUTER_HELPER_BUNDLE_ID
    } else {
        DESKTOP_APP_BUNDLE_ID
    }
}

#[cfg(any(target_os = "macos", test))]
fn system_settings_url_for_permission(permission: &str) -> Option<&'static str> {
    match permission {
        "accessibility" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        }
        "screen_recording" => {
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        }
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_helper_permissions_response(raw: &str) -> Option<(String, String)> {
    let value: serde_json::Value = serde_json::from_str(raw.trim()).ok()?;
    if value.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }
    let items = value.get("result").and_then(|v| v.as_array())?;
    let mut accessibility = "denied".to_string();
    let mut screen_recording = "denied".to_string();
    for item in items {
        let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let granted = item.get("granted").and_then(|v| v.as_bool()).unwrap_or(false);
        let state = if granted { "granted" } else { "denied" };
        match id {
            "accessibility" => accessibility = state.to_string(),
            "screenshots" => screen_recording = state.to_string(),
            _ => {}
        }
    }
    Some((accessibility, screen_recording))
}

#[cfg(any(target_os = "macos", test))]
fn is_benign_tccutil_missing_entry(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no such bundle identifier") || lower.contains("not found")
}

#[cfg(any(not(target_os = "macos"), test))]
fn unsupported_permissions_status() -> ComputerPermissionsStatus {
    ComputerPermissionsStatus {
        supported: false,
        accessibility: "denied".to_string(),
        screen_recording: "denied".to_string(),
        helper_bundled: false,
    }
}

#[cfg(target_os = "macos")]
fn read_direct_macos_permissions() -> (String, String) {
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    // Preflight only — never prompts macOS Screen Recording consent on passive status check.
    let ax = if unsafe { AXIsProcessTrusted() } {
        "granted"
    } else {
        "denied"
    };
    let sc = if unsafe { CGPreflightScreenCaptureAccess() } {
        "granted"
    } else {
        "denied"
    };
    (ax.to_string(), sc.to_string())
}

#[cfg(target_os = "macos")]
#[allow(clippy::disallowed_methods)]
fn query_bundled_helper_permissions(helper_bin: &std::path::Path) -> Option<(String, String)> {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::os::unix::net::UnixStream;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const MACOS_O_NOFOLLOW: i32 = 0x0100;
    const SIGTERM: i32 = 15;

    extern "C" {
        fn getuid() -> u32;
        fn kill(pid: i32, sig: i32) -> i32;
    }

    struct HelperCleanup {
        dir: std::path::PathBuf,
        helper_pid: Option<i32>,
    }
    impl Drop for HelperCleanup {
        fn drop(&mut self) {
            if let Some(pid) = self.helper_pid {
                if pid > 1 {
                    unsafe {
                        kill(pid, SIGTERM);
                    }
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    let bundle_path = helper_bin.parent()?.parent()?.parent()?;
    let uid = unsafe { getuid() };
    let mut rand_bytes = [0u8; 20];
    std::fs::File::open("/dev/urandom")
        .ok()?
        .read_exact(&mut rand_bytes)
        .ok()?;
    let dir_hex: String = rand_bytes[..4].iter().map(|b| format!("{b:02x}")).collect();
    let token: String = rand_bytes[4..].iter().map(|b| format!("{b:02x}")).collect();

    let run_dir = std::path::PathBuf::from(format!("/tmp/cdp-{uid}-{dir_hex}"));
    std::fs::create_dir(&run_dir).ok()?;
    std::fs::set_permissions(&run_dir, std::fs::Permissions::from_mode(0o700)).ok()?;
    let mut cleanup = HelperCleanup {
        dir: run_dir.clone(),
        helper_pid: None,
    };

    let dir_meta = std::fs::symlink_metadata(&run_dir).ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.file_type().is_dir() || dir_meta.uid() != uid
    {
        return None;
    }

    let socket_path = run_dir.join("s");
    let token_path = run_dir.join("t");
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(MACOS_O_NOFOLLOW)
            .open(&token_path)
            .ok()?;
        writeln!(f, "{token}").ok()?;
    }

    let status = Command::new("/usr/bin/open")
        .args(["-g", "-n", "-a"])
        .arg(bundle_path)
        .args(["--args", "--socket"])
        .arg(&socket_path)
        .arg("--token-file")
        .arg(&token_path)
        .args(["--idle-timeout-ms", "6000"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()?;
    if !status.success() {
        return None;
    }

    let deadline = Instant::now() + Duration::from_secs(5);
    let mut stream = loop {
        if Instant::now() >= deadline {
            return None;
        }
        if let Ok(meta) = std::fs::symlink_metadata(&socket_path) {
            if !meta.file_type().is_symlink() && meta.file_type().is_socket() && meta.uid() == uid {
                if let Ok(conn) = UnixStream::connect(&socket_path) {
                    break conn;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(40));
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));

    let auth_line = format!("{{\"auth\":\"{token}\"}}\n");
    stream.write_all(auth_line.as_bytes()).ok()?;
    stream.flush().ok()?;

    let mut reader = BufReader::new(stream.try_clone().ok()?);
    let mut auth_resp = String::new();
    reader.read_line(&mut auth_resp).ok()?;
    let auth_json: serde_json::Value = serde_json::from_str(auth_resp.trim()).ok()?;
    if let Some(pid) = auth_json.get("pid").and_then(|v| v.as_i64()) {
        if pid > 1 && pid <= i32::MAX as i64 {
            cleanup.helper_pid = Some(pid as i32);
        }
    }
    if auth_json.get("ok").and_then(|v| v.as_bool()) != Some(true) {
        return None;
    }

    stream.write_all(b"{\"op\":\"permissions\"}\n").ok()?;
    stream.flush().ok()?;
    let mut perms_resp = String::new();
    reader.read_line(&mut perms_resp).ok()?;
    let _ = stream.write_all(b"{\"op\":\"shutdown\"}\n");
    let _ = stream.flush();

    parse_helper_permissions_response(&perms_resp)
}

#[cfg(target_os = "macos")]
fn read_macos_permissions_status() -> ComputerPermissionsStatus {
    let bundled = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(crate::daemon_commands::resolve_bundled_computer_helper);

    if let Some(helper_bin) = bundled {
        let (accessibility, screen_recording) = query_bundled_helper_permissions(&helper_bin)
            .unwrap_or_else(|| ("denied".to_string(), "denied".to_string()));
        return ComputerPermissionsStatus {
            supported: true,
            accessibility,
            screen_recording,
            helper_bundled: true,
        };
    }

    let (accessibility, screen_recording) = read_direct_macos_permissions();
    ComputerPermissionsStatus {
        supported: true,
        accessibility,
        screen_recording,
        helper_bundled: false,
    }
}

#[cfg(not(target_os = "macos"))]
fn read_macos_permissions_status() -> ComputerPermissionsStatus {
    unsupported_permissions_status()
}

#[tauri::command]
pub async fn computer_permissions_status(
    window: WebviewWindow,
) -> Result<ComputerPermissionsStatus, String> {
    crate::native_command_guard::guard(&window).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(read_macos_permissions_status)
        .await
        .map_err(|_| "Could not check permissions right now.".to_string())
}

#[tauri::command]
#[cfg_attr(target_os = "macos", allow(clippy::disallowed_methods))]
pub async fn computer_permissions_open_settings(
    window: WebviewWindow,
    permission: String,
) -> Result<(), String> {
    crate::native_command_guard::guard(&window).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        let url = system_settings_url_for_permission(permission.trim())
            .ok_or_else(|| "Unsupported permission setting.".to_string())?;
        tauri::async_runtime::spawn_blocking(move || {
            let status = std::process::Command::new("/usr/bin/open")
                .arg(url)
                .status()
                .map_err(|_| "Could not open System Settings.".to_string())?;
            if status.success() {
                Ok(())
            } else {
                Err("Could not open System Settings.".to_string())
            }
        })
        .await
        .map_err(|_| "Could not open System Settings.".to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = permission;
        Err("Computer Use permissions are only managed here on macOS.".to_string())
    }
}

#[tauri::command]
#[cfg_attr(target_os = "macos", allow(clippy::disallowed_methods))]
pub async fn computer_permissions_reset(
    window: WebviewWindow,
) -> Result<ComputerPermissionsStatus, String> {
    crate::native_command_guard::guard(&window).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(|| {
            let bundled = std::env::current_exe()
                .ok()
                .as_deref()
                .and_then(crate::daemon_commands::resolve_bundled_computer_helper)
                .is_some();
            let bundle_id = reset_bundle_id(bundled);
            for service in RESET_TCC_SERVICES {
                let output = std::process::Command::new("/usr/bin/tccutil")
                    .args(["reset", service, bundle_id])
                    .output()
                    .map_err(|_| "Could not reset permissions.".to_string())?;
                if !output.status.success() {
                    let stderr = String::from_utf8_lossy(&output.stderr);
                    if !is_benign_tccutil_missing_entry(&stderr) {
                        return Err("Could not reset permissions.".to_string());
                    }
                }
            }
            Ok(read_macos_permissions_status())
        })
        .await
        .map_err(|_| "Could not reset permissions.".to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Computer Use permissions are only managed here on macOS.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_only_allowlisted_system_settings_panes() {
        assert_eq!(
            system_settings_url_for_permission("accessibility"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        );
        assert_eq!(
            system_settings_url_for_permission("screen_recording"),
            Some("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
        );
        assert_eq!(system_settings_url_for_permission("camera"), None);
        assert_eq!(system_settings_url_for_permission("http://evil.example"), None);
        assert_eq!(system_settings_url_for_permission("accessibility;rm -rf /"), None);
    }

    #[test]
    fn selects_strict_hardcoded_reset_targets_and_services() {
        assert_eq!(reset_bundle_id(true), "ai.alook.computer-use");
        assert_eq!(reset_bundle_id(false), "ai.alook.desktop");
        assert_eq!(RESET_TCC_SERVICES, ["Accessibility", "ScreenCapture"]);
        assert!(is_benign_tccutil_missing_entry("tccutil: No such bundle identifier \"ai.alook.computer-use\""));
        assert!(!is_benign_tccutil_missing_entry("tccutil: Permission denied"));
    }

    #[test]
    fn parses_helper_permissions_response_and_non_macos_fallback() {
        let raw = r#"{"ok":true,"result":[{"id":"accessibility","granted":true,"status":"granted"},{"id":"screenshots","granted":false,"status":"denied"}]}"#;
        assert_eq!(
            parse_helper_permissions_response(raw),
            Some(("granted".to_string(), "denied".to_string()))
        );
        assert_eq!(parse_helper_permissions_response(r#"{"ok":false}"#), None);
        assert_eq!(parse_helper_permissions_response("not-json"), None);
        assert_eq!(
            unsupported_permissions_status(),
            ComputerPermissionsStatus {
                supported: false,
                accessibility: "denied".to_string(),
                screen_recording: "denied".to_string(),
                helper_bundled: false,
            }
        );
    }
}
