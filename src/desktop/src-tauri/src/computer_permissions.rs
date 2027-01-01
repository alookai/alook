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
const BUNDLED_RESET_TARGETS: [(&str, &str); 3] = [
    ("Accessibility", COMPUTER_HELPER_BUNDLE_ID),
    ("ScreenCapture", COMPUTER_HELPER_BUNDLE_ID),
    ("ScreenCapture", DESKTOP_APP_BUNDLE_ID),
];
#[cfg(any(target_os = "macos", test))]
const UNBUNDLED_RESET_TARGETS: [(&str, &str); 2] = [
    ("Accessibility", DESKTOP_APP_BUNDLE_ID),
    ("ScreenCapture", DESKTOP_APP_BUNDLE_ID),
];
#[cfg(any(target_os = "macos", test))]
const PROMPT_REGISTER_GRACE_MS: u64 = 400;
#[cfg(target_os = "macos")]
const MAX_UDS_LINE_BYTES: usize = 64 * 1024;
#[cfg(all(desktop, target_os = "macos"))]
pub(crate) use crate::computer_helper_stage::resolve_computer_helper;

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
fn reset_tcc_targets(helper_bundled: bool) -> &'static [(&'static str, &'static str)] {
    if helper_bundled {
        &BUNDLED_RESET_TARGETS
    } else {
        &UNBUNDLED_RESET_TARGETS
    }
}

#[cfg(any(target_os = "macos", test))]
fn permissions_request_payload(prompt: Option<&str>) -> Option<&'static str> {
    match prompt {
        None => Some("{\"op\":\"permissions\"}\n"),
        Some("accessibility") => {
            Some("{\"op\":\"permissions\",\"params\":{\"prompt\":\"accessibility\"}}\n")
        }
        Some("screen_recording") => {
            Some("{\"op\":\"permissions\",\"params\":{\"prompt\":\"screen_recording\"}}\n")
        }
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn should_wait_post_prompt_grace(
    prompt: Option<&str>,
    parsed: Option<&(String, String)>,
) -> bool {
    match (prompt, parsed) {
        (Some("accessibility"), Some((ax, _))) => ax != "granted",
        (Some("screen_recording"), Some((_, sc))) => sc != "granted",
        _ => false,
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
pub(crate) fn run_command_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
    capture_stderr: bool,
) -> Option<(std::process::ExitStatus, String)> {
    use std::io::Read;
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(if capture_stderr {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        });
    let mut child = cmd.spawn().ok()?;
    let stderr_handle = child.stderr.take().map(|mut pipe| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = pipe.by_ref().take(16 * 1024).read_to_end(&mut buf);
            String::from_utf8_lossy(&buf).into_owned()
        })
    });
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        if let Ok(Some(st)) = child.try_wait() {
            break Some(st);
        }
        if std::time::Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    };
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    status.map(|st| (st, stderr))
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
fn query_bundled_helper_permissions(
    helper_bin: &std::path::Path,
    prompt: Option<&str>,
) -> Option<(String, String)> {
    use std::io::{BufReader, Write};
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
    use std::os::unix::net::UnixStream;
    use std::process::Command;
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
    let dir_hex = crate::managed_runtime::random_hex(8).ok()?;
    let token = crate::managed_runtime::random_hex(16).ok()?;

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
        .args(["--idle-timeout-ms", "6000"]);
    let (status, _) = run_command_with_timeout(&mut open_cmd, Duration::from_secs(5), false)?;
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

    let req_payload = permissions_request_payload(prompt)?;
    stream.write_all(req_payload.as_bytes()).ok()?;
    stream.flush().ok()?;
    let perms_resp = read_bounded_line(&mut reader, MAX_UDS_LINE_BYTES)?;
    let parsed = parse_helper_permissions_response(&perms_resp);

    // Give macOS TCC/universalAccessAuthWarn XPC a brief window to finish registering
    // the helper bundle before shutting it down.
    if should_wait_post_prompt_grace(prompt, parsed.as_ref()) {
        std::thread::sleep(Duration::from_millis(PROMPT_REGISTER_GRACE_MS));
    }

    // Ask the helper to exit cleanly and briefly wait for its ack/EOF before Drop checks liveness.
    if stream.write_all(b"{\"op\":\"shutdown\"}\n").is_ok() && stream.flush().is_ok() {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(250)));
        let _ = read_bounded_line(&mut reader, 4096);
    }

    parsed
}

#[cfg(target_os = "macos")]
fn prompt_macos_permission_best_effort(permission: &str) {
    let Some(helper_bin) = resolve_computer_helper() else {
        return;
    };
    let _guard = permissions_probe_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _ = query_bundled_helper_permissions(&helper_bin, Some(permission));
}

#[cfg(target_os = "macos")]
fn read_macos_permissions_status_unlocked(
    helper_bin: Option<&std::path::Path>,
    prompt: Option<&str>,
) -> Result<ComputerPermissionsStatus, String> {
    if let Some(helper_bin) = helper_bin {
        let (ax, sc) = query_bundled_helper_permissions(helper_bin, prompt)
            .ok_or_else(|| "Could not check macOS permissions right now.".to_string())?;
        return Ok(ComputerPermissionsStatus::new(true, &ax, &sc, true));
    }

    let (ax, sc) = read_direct_macos_permissions();
    Ok(ComputerPermissionsStatus::new(true, &ax, &sc, false))
}

#[cfg(target_os = "macos")]
fn read_macos_permissions_status() -> Result<ComputerPermissionsStatus, String> {
    let _guard = permissions_probe_lock().lock().unwrap_or_else(|e| e.into_inner());
    let helper_bin = resolve_computer_helper();
    read_macos_permissions_status_unlocked(helper_bin.as_deref(), None)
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

#[cfg(any(target_os = "macos", test))]
fn open_settings_telemetry_target(permission: &str) -> &'static str {
    match permission {
        "accessibility" => "open_settings_ax",
        "screen_recording" => "open_settings_sc",
        _ => "open_settings_unknown",
    }
}

fn report_permissions_telemetry(
    target: &'static str,
    outcome: &'static str,
    error_code: Option<&'static str>,
    started: std::time::Instant,
) {
    let ms = Some(started.elapsed().as_millis() as u64);
    crate::native_telemetry::report_analytics_event(
        "operation",
        "native.permissions",
        "computer_use",
        target,
        outcome,
        error_code,
        ms,
    );
}

use crate::ipc_error::TauriCommandError;

#[tauri::command]
pub async fn computer_permissions_status(
    window: WebviewWindow,
) -> Result<ComputerPermissionsStatus, TauriCommandError> {
    crate::native_command_guard::guard(&window)
        .map_err(|code| TauriCommandError::new(code, "Caller is not trusted"))?;
    let started = std::time::Instant::now();
    let result = tauri::async_runtime::spawn_blocking(read_macos_permissions_status)
        .await
        .map_err(|_| {
            TauriCommandError::new(
                "permissions_check_failed",
                "Could not check permissions right now.",
            )
        })?
        .map_err(|msg| TauriCommandError::new("permissions_check_failed", msg));
    match &result {
        Ok(s) if s.supported => {
            let (o, c) = permissions_telemetry_code(s);
            report_permissions_telemetry("ax_sc_status", o, c, started);
        }
        Err(_) => report_permissions_telemetry("ax_sc_status", "error", Some("probe_failed"), started),
        _ => {}
    }
    result
}

#[tauri::command]
#[cfg_attr(target_os = "macos", allow(clippy::disallowed_methods))]
pub async fn computer_permissions_open_settings(
    window: WebviewWindow,
    permission: String,
) -> Result<(), TauriCommandError> {
    crate::native_command_guard::guard(&window)
        .map_err(|code| TauriCommandError::new(code, "Caller is not trusted"))?;
    #[cfg(target_os = "macos")]
    {
        let started = std::time::Instant::now();
        let normalized = permission.trim().to_string();
        let target = open_settings_telemetry_target(&normalized);
        let Some(url) = system_settings_url_for_permission(&normalized) else {
            report_permissions_telemetry(target, "error", Some("invalid_permission"), started);
            return Err(TauriCommandError::new(
                "invalid_permission",
                "Unsupported permission setting.",
            ));
        };
        let result = tauri::async_runtime::spawn_blocking(move || {
            prompt_macos_permission_best_effort(&normalized);
            let mut cmd = std::process::Command::new("/usr/bin/open");
            cmd.arg(url);
            let (status, _) =
                run_command_with_timeout(&mut cmd, std::time::Duration::from_secs(5), false)
                    .ok_or_else(|| {
                        TauriCommandError::new(
                            "permissions_open_settings_failed",
                            "Could not open System Settings.",
                        )
                    })?;
            if status.success() {
                Ok(())
            } else {
                Err(TauriCommandError::new(
                    "permissions_open_settings_failed",
                    "Could not open System Settings.",
                ))
            }
        })
        .await
        .map_err(|_| {
            TauriCommandError::new(
                "permissions_open_settings_failed",
                "Could not open System Settings.",
            )
        })
        .and_then(|inner| inner);
        match &result {
            Ok(()) => report_permissions_telemetry(target, "ok", None, started),
            Err(_) => report_permissions_telemetry(target, "error", Some("open_failed"), started),
        }
        result
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = permission;
        Err(TauriCommandError::new(
            "permissions_unsupported_platform",
            "Computer Use permissions are only managed here on macOS.",
        ))
    }
}

#[tauri::command]
#[cfg_attr(target_os = "macos", allow(clippy::disallowed_methods))]
pub async fn computer_permissions_reset(
    window: WebviewWindow,
) -> Result<ComputerPermissionsStatus, TauriCommandError> {
    crate::native_command_guard::guard(&window)
        .map_err(|code| TauriCommandError::new(code, "Caller is not trusted"))?;
    #[cfg(target_os = "macos")]
    {
        let started = std::time::Instant::now();
        let result = tauri::async_runtime::spawn_blocking(|| {
            let _guard = permissions_probe_lock().lock().unwrap_or_else(|e| e.into_inner());
            let helper_bin = resolve_computer_helper();
            for &(service, bundle_id) in reset_tcc_targets(helper_bin.is_some()) {
                let mut cmd = std::process::Command::new("/usr/bin/tccutil");
                cmd.args(["reset", service, bundle_id]);
                let (status, stderr) =
                    run_command_with_timeout(&mut cmd, std::time::Duration::from_secs(5), true)
                        .ok_or_else(|| {
                            TauriCommandError::new(
                                "permissions_reset_failed",
                                "Could not reset permissions.",
                            )
                        })?;
                if !status.success() && !is_benign_tccutil_missing_entry(&stderr) {
                    return Err(TauriCommandError::new(
                        "permissions_reset_failed",
                        "Could not reset permissions.",
                    ));
                }
            }
            read_macos_permissions_status_unlocked(helper_bin.as_deref(), Some("accessibility"))
                .map_err(|msg| TauriCommandError::new("permissions_check_failed", msg))
        })
        .await
        .map_err(|_| {
            TauriCommandError::new("permissions_reset_failed", "Could not reset permissions.")
        })
        .and_then(|inner| inner);
        match &result {
            Ok(_) => report_permissions_telemetry("reset", "ok", None, started),
            Err(_) => report_permissions_telemetry("reset", "error", Some("reset_failed"), started),
        }
        result
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err(TauriCommandError::new(
            "permissions_unsupported_platform",
            "Computer Use permissions are only managed here on macOS.",
        ))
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
        assert_eq!(
            reset_tcc_targets(true),
            &[
                ("Accessibility", "ai.alook.computer-use"),
                ("ScreenCapture", "ai.alook.computer-use"),
                ("ScreenCapture", "ai.alook.desktop"),
            ]
        );
        assert_eq!(
            reset_tcc_targets(false),
            &[
                ("Accessibility", "ai.alook.desktop"),
                ("ScreenCapture", "ai.alook.desktop"),
            ]
        );
        assert!(is_benign_tccutil_missing_entry(
            "tccutil: No such bundle identifier \"ai.alook.computer-use\""
        ));
        assert!(!is_benign_tccutil_missing_entry("tccutil: Permission denied"));
    }

    #[test]
    fn builds_allowlisted_permission_prompt_payloads_and_grace_rules() {
        assert_eq!(
            permissions_request_payload(None),
            Some("{\"op\":\"permissions\"}\n")
        );
        assert_eq!(
            permissions_request_payload(Some("accessibility")),
            Some("{\"op\":\"permissions\",\"params\":{\"prompt\":\"accessibility\"}}\n")
        );
        assert_eq!(
            permissions_request_payload(Some("screen_recording")),
            Some("{\"op\":\"permissions\",\"params\":{\"prompt\":\"screen_recording\"}}\n")
        );
        for bad in ["", "all", "microphone", "accessibility\"}\n"] {
            assert_eq!(permissions_request_payload(Some(bad)), None);
        }

        let denied = ("denied".to_string(), "denied".to_string());
        let ax_only = ("granted".to_string(), "denied".to_string());
        let sc_only = ("denied".to_string(), "granted".to_string());
        let both = ("granted".to_string(), "granted".to_string());

        assert!(!should_wait_post_prompt_grace(None, Some(&denied)));
        assert!(should_wait_post_prompt_grace(Some("accessibility"), Some(&denied)));
        assert!(should_wait_post_prompt_grace(Some("accessibility"), Some(&sc_only)));
        assert!(!should_wait_post_prompt_grace(Some("accessibility"), Some(&ax_only)));
        assert!(!should_wait_post_prompt_grace(Some("accessibility"), Some(&both)));
        assert!(should_wait_post_prompt_grace(Some("screen_recording"), Some(&ax_only)));
        assert!(!should_wait_post_prompt_grace(Some("screen_recording"), Some(&sc_only)));
        assert!(!should_wait_post_prompt_grace(Some("accessibility"), None));
        assert_eq!(PROMPT_REGISTER_GRACE_MS, 400);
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
        assert_eq!(open_settings_telemetry_target("accessibility"), "open_settings_ax");
        assert_eq!(open_settings_telemetry_target("screen_recording"), "open_settings_sc");
        assert_eq!(open_settings_telemetry_target("other"), "open_settings_unknown");
    }
}
