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

impl ComputerPermissionsStatus {
    fn new(supported: bool, accessibility: &str, screen_recording: &str, helper_bundled: bool) -> Self {
        Self {
            supported,
            accessibility: accessibility.to_string(),
            screen_recording: screen_recording.to_string(),
            helper_bundled,
        }
    }
}

#[cfg(any(target_os = "macos", test))]
const COMPUTER_HELPER_BUNDLE_ID: &str = "ai.alook.computer-use";
#[cfg(any(target_os = "macos", test))]
const DESKTOP_APP_BUNDLE_ID: &str = "ai.alook.desktop";
#[cfg(any(target_os = "macos", test))]
const RESET_TCC_SERVICES: [&str; 2] = ["Accessibility", "ScreenCapture"];
#[cfg(target_os = "macos")]
const MAX_UDS_LINE_BYTES: usize = 64 * 1024;

#[cfg(target_os = "macos")]
#[derive(serde::Deserialize)]
struct AuthResp {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    pid: Option<i64>,
}

#[cfg(any(target_os = "macos", test))]
#[derive(serde::Deserialize)]
struct PermissionItem {
    #[serde(default)]
    id: String,
    #[serde(default)]
    granted: bool,
}

#[cfg(any(target_os = "macos", test))]
#[derive(serde::Deserialize)]
struct PermsResp {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    result: Vec<PermissionItem>,
}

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
fn read_bounded_line<R: std::io::BufRead>(reader: &mut R, max_bytes: usize) -> Option<String> {
    use std::io::{BufRead, Read};
    let mut line = String::new();
    let n = reader.by_ref().take((max_bytes + 1) as u64).read_line(&mut line).ok()?;
    if n == 0 || line.len() > max_bytes {
        return None;
    }
    Some(line)
}

#[cfg(any(target_os = "macos", test))]
fn parse_helper_permissions_response(raw: &str) -> Option<(String, String)> {
    let resp: PermsResp = serde_json::from_str(raw.trim()).ok()?;
    if !resp.ok {
        return None;
    }
    let mut accessibility = "denied";
    let mut screen_recording = "denied";
    for item in &resp.result {
        let state = if item.granted { "granted" } else { "denied" };
        match item.id.as_str() {
            "accessibility" => accessibility = state,
            "screenshots" => screen_recording = state,
            _ => {}
        }
    }
    Some((accessibility.to_string(), screen_recording.to_string()))
}

#[cfg(any(target_os = "macos", test))]
fn is_benign_tccutil_missing_entry(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("no such bundle identifier") || lower.contains("not found")
}

#[cfg(any(not(target_os = "macos"), test))]
fn unsupported_permissions_status() -> ComputerPermissionsStatus {
    ComputerPermissionsStatus::new(false, "denied", "denied", false)
}

#[cfg(target_os = "macos")]
fn permissions_probe_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

#[cfg(target_os = "macos")]
#[allow(clippy::disallowed_methods)]
fn run_command_status_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
) -> Option<std::process::ExitStatus> {
    let mut child = cmd.spawn().ok()?;
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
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
    let ax = if unsafe { AXIsProcessTrusted() } { "granted" } else { "denied" };
    let sc = if unsafe { CGPreflightScreenCaptureAccess() } { "granted" } else { "denied" };
    (ax.to_string(), sc.to_string())
}

#[cfg(target_os = "macos")]
#[allow(clippy::disallowed_methods)]
fn query_bundled_helper_permissions(helper_bin: &std::path::Path) -> Option<(String, String)> {
    use std::io::{BufReader, Read, Write};
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
    use std::os::unix::net::UnixStream;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const MACOS_O_NOFOLLOW: i32 = 0x0100;
    const SIGTERM: i32 = 15;
    const SIGKILL: i32 = 9;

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
            let self_pid = std::process::id() as i32;
            if let Some(pid) = self.helper_pid {
                if pid > 1 && pid != self_pid && unsafe { kill(pid, 0) } == 0 {
                    unsafe { kill(pid, SIGTERM) };
                    for _ in 0..10 {
                        if unsafe { kill(pid, 0) } != 0 {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    if unsafe { kill(pid, 0) } == 0 {
                        unsafe { kill(pid, SIGKILL) };
                    }
                }
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    let bundle_path = helper_bin.parent()?.parent()?.parent()?;
    let uid = unsafe { getuid() };
    let mut rand_bytes = [0u8; 24];
    std::fs::File::open("/dev/urandom")
        .ok()?
        .read_exact(&mut rand_bytes)
        .ok()?;
    let dir_hex: String = rand_bytes[..8].iter().map(|b| format!("{b:02x}")).collect();
    let token: String = rand_bytes[8..].iter().map(|b| format!("{b:02x}")).collect();

    let run_dir = std::path::PathBuf::from(format!("/tmp/cdp-{uid}-{dir_hex}"));
    std::fs::DirBuilder::new().mode(0o700).create(&run_dir).ok()?;
    let mut cleanup = HelperCleanup {
        dir: run_dir.clone(),
        helper_pid: None,
    };

    let dir_meta = std::fs::symlink_metadata(&run_dir).ok()?;
    if dir_meta.file_type().is_symlink()
        || !dir_meta.file_type().is_dir()
        || dir_meta.uid() != uid
        || (dir_meta.mode() & 0o077) != 0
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

    let mut open_cmd = Command::new("/usr/bin/open");
    open_cmd
        .args(["-g", "-n", "-a"])
        .arg(bundle_path)
        .args(["--args", "--socket"])
        .arg(&socket_path)
        .arg("--token-file")
        .arg(&token_path)
        .args(["--idle-timeout-ms", "6000"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let status = run_command_status_with_timeout(&mut open_cmd, Duration::from_secs(5))?;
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
    let auth_resp = read_bounded_line(&mut reader, MAX_UDS_LINE_BYTES)?;
    let auth_json: AuthResp = serde_json::from_str(auth_resp.trim()).ok()?;
    let self_pid = std::process::id() as i64;
    if let Some(pid) = auth_json.pid {
        if pid > 1 && pid <= i32::MAX as i64 && pid != self_pid {
            cleanup.helper_pid = Some(pid as i32);
        }
    }
    if !auth_json.ok {
        return None;
    }

    stream.write_all(b"{\"op\":\"permissions\"}\n").ok()?;
    stream.flush().ok()?;
    let perms_resp = read_bounded_line(&mut reader, MAX_UDS_LINE_BYTES)?;
    let parsed = parse_helper_permissions_response(&perms_resp);

    // Ask the helper to exit cleanly and briefly wait for its ack/EOF before Drop checks liveness.
    if stream.write_all(b"{\"op\":\"shutdown\"}\n").is_ok() && stream.flush().is_ok() {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
        let _ = read_bounded_line(&mut reader, 4096);
    }

    parsed
}

#[cfg(target_os = "macos")]
fn read_macos_permissions_status_unlocked() -> Result<ComputerPermissionsStatus, String> {
    let bundled = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(crate::daemon_commands::resolve_bundled_computer_helper);

    if let Some(helper_bin) = bundled {
        let (ax, sc) = query_bundled_helper_permissions(&helper_bin)
            .ok_or_else(|| "Could not check macOS permissions right now.".to_string())?;
        return Ok(ComputerPermissionsStatus::new(true, &ax, &sc, true));
    }

    let (ax, sc) = read_direct_macos_permissions();
    Ok(ComputerPermissionsStatus::new(true, &ax, &sc, false))
}

#[cfg(target_os = "macos")]
fn read_macos_permissions_status() -> Result<ComputerPermissionsStatus, String> {
    let _guard = permissions_probe_lock().lock().unwrap_or_else(|e| e.into_inner());
    read_macos_permissions_status_unlocked()
}

#[cfg(not(target_os = "macos"))]
fn read_macos_permissions_status() -> Result<ComputerPermissionsStatus, String> {
    Ok(unsupported_permissions_status())
}

fn permissions_telemetry_code(status: &ComputerPermissionsStatus) -> (&'static str, Option<&'static str>) {
    match (status.accessibility == "granted", status.screen_recording == "granted") {
        (true, true) => ("ok", None), (false, false) => ("error", Some("both_denied")),
        (false, true) => ("error", Some("ax_denied")), (true, false) => ("error", Some("sc_denied")),
    }
}

#[tauri::command]
pub async fn computer_permissions_status(window: WebviewWindow) -> Result<ComputerPermissionsStatus, String> {
    crate::native_command_guard::guard(&window).map_err(|e| e.to_string())?;
    let started = std::time::Instant::now();
    let result = tauri::async_runtime::spawn_blocking(read_macos_permissions_status).await.map_err(|_| "Could not check permissions right now.".to_string())?;
    let ms = Some(started.elapsed().as_millis() as u64);
    match &result {
        Ok(s) if s.supported => { let (o, c) = permissions_telemetry_code(s); crate::native_telemetry::report_analytics_event("operation", "native.permissions", "computer_use", "ax_sc_status", o, c, ms); }
        Err(_) => crate::native_telemetry::report_analytics_event("operation", "native.permissions", "computer_use", "ax_sc_status", "error", Some("probe_failed"), ms),
        _ => {}
    }
    result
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
            let mut cmd = std::process::Command::new("/usr/bin/open");
            cmd.arg(url)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            let status = run_command_status_with_timeout(&mut cmd, std::time::Duration::from_secs(5))
                .ok_or_else(|| "Could not open System Settings.".to_string())?;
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
            let _guard = permissions_probe_lock().lock().unwrap_or_else(|e| e.into_inner());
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
            read_macos_permissions_status_unlocked()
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
        for bad in ["", "all", "microphone", "https://evil.test", "accessibility;rm -rf /"] {
            assert_eq!(system_settings_url_for_permission(bad), None);
        }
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
        let raw = r#"{"ok":true,"result":[{"id":"accessibility","granted":true},{"id":"screenshots","granted":false}]}"#;
        assert_eq!(
            parse_helper_permissions_response(raw),
            Some(("granted".to_string(), "denied".to_string()))
        );
        assert_eq!(parse_helper_permissions_response(r#"{"ok":false}"#), None);
        assert_eq!(parse_helper_permissions_response("not-json"), None);

        let fallback = unsupported_permissions_status();
        assert!(!fallback.supported);
        assert_eq!(fallback.accessibility, "denied");
        assert_eq!(fallback.screen_recording, "denied");
        assert!(!fallback.helper_bundled);
    }

    #[test]
    fn read_bounded_line_enforces_byte_limit() {
        let mut ok_reader = std::io::Cursor::new("{\"ok\":true}\n".as_bytes());
        assert_eq!(read_bounded_line(&mut ok_reader, 64).as_deref(), Some("{\"ok\":true}\n"));

        let oversized = format!("{}\n", "a".repeat(128));
        let mut big_reader = std::io::Cursor::new(oversized.as_bytes());
        assert_eq!(read_bounded_line(&mut big_reader, 64), None);

        let mut empty_reader = std::io::Cursor::new(b"" as &[u8]);
        assert_eq!(read_bounded_line(&mut empty_reader, 64), None);
    }

    #[test]
    fn classifies_permissions_telemetry_outcomes() {
        assert_eq!(permissions_telemetry_code(&ComputerPermissionsStatus::new(true, "granted", "granted", true)), ("ok", None));
        assert_eq!(permissions_telemetry_code(&ComputerPermissionsStatus::new(true, "denied", "denied", true)), ("error", Some("both_denied")));
        assert_eq!(permissions_telemetry_code(&ComputerPermissionsStatus::new(true, "denied", "granted", true)), ("error", Some("ax_denied")));
        assert_eq!(permissions_telemetry_code(&ComputerPermissionsStatus::new(true, "granted", "denied", true)), ("error", Some("sc_denied")));
    }
}
