use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{State, WebviewWindow};

use crate::local_bridge_work::{
    execute_work_command_at, LocalBridgeWorkCommandResult, LocalBridgeWorkState,
    LocalBridgeWorkStreamEvent, WORK_COMMAND_TIMEOUT,
};

const PROTOCOL_VERSION: u64 = 1;
const STATUS_TIMEOUT: Duration = Duration::from_millis(50);
const WAKE_TIMEOUT: Duration = Duration::from_millis(200);
const MAX_WAKE_FRAMES: usize = 32;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_BRIDGE_TOKEN_BYTES: usize = 512;
const LOCAL_BRIDGE_TOKEN_FILENAME: &str = "local-bridge.token";
#[cfg(any(windows, test))]
const WINDOWS_PIPE_PREFIX: &str = r"\\.\pipe\alook-daemon-bridge-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgeStatus {
    pub available: bool,
    pub protocol_version: Option<u64>,
    pub machine_id: Option<String>,
    pub owner_user_id: Option<String>,
}

impl LocalBridgeStatus {
    fn unavailable() -> Self {
        Self {
            available: false,
            protocol_version: None,
            machine_id: None,
            owner_user_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgePushResult {
    pub delivered: bool,
    pub accepted: u32,
    pub suppressed: u32,
    pub rejected: u32,
}

impl LocalBridgePushResult {
    fn undelivered() -> Self {
        Self {
            delivered: false,
            accepted: 0,
            suppressed: 0,
            rejected: 0,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: Option<bool>,
    protocol_version: Option<u64>,
    machine_id: Option<String>,
    owner_user_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakeResponse {
    accepted: u32,
    suppressed: u32,
    rejected: u32,
}

#[derive(Debug)]
pub(crate) struct HttpResponse {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
}

#[cfg(any(windows, test))]
fn sha256_prefix16(value: &str) -> String {
    let digest = Sha256::digest(value.as_bytes());
    let mut hex = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[cfg(any(windows, test))]
pub(crate) fn windows_pipe_name_for_dir(daemon_data_dir: &str) -> String {
    format!("{WINDOWS_PIPE_PREFIX}{}", sha256_prefix16(daemon_data_dir))
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn resolve_daemon_data_dir() -> Option<PathBuf> {
    if let Some(dir) = non_empty_env("ALOOK_DATA_DIR") {
        return Some(PathBuf::from(dir));
    }
    if let Some(root) = non_empty_env("ALOOK_PROJECT_ROOT") {
        return Some(PathBuf::from(root).join("daemon"));
    }
    #[cfg(windows)]
    let home = non_empty_env("USERPROFILE");
    #[cfg(not(windows))]
    let home = non_empty_env("HOME");

    home.map(|dir| PathBuf::from(dir).join(".alook").join("daemon"))
}

fn resolve_bridge_endpoint() -> Option<String> {
    if let Some(override_path) = non_empty_env("ALOOK_LOCAL_BRIDGE_PATH") {
        return Some(override_path);
    }
    let data_dir = resolve_daemon_data_dir()?;
    #[cfg(windows)]
    {
        let dir_str = data_dir.to_string_lossy();
        Some(windows_pipe_name_for_dir(&dir_str))
    }
    #[cfg(not(windows))]
    {
        Some(data_dir.join("local-bridge.sock").to_string_lossy().into_owned())
    }
}

fn resolve_bridge_token_path(endpoint: &str) -> Option<PathBuf> {
    if let Some(override_path) = non_empty_env("ALOOK_LOCAL_BRIDGE_TOKEN_PATH") {
        return Some(PathBuf::from(override_path));
    }
    if endpoint.starts_with(r"\\.\pipe\") {
        return resolve_daemon_data_dir().map(|dir| dir.join(LOCAL_BRIDGE_TOKEN_FILENAME));
    }
    std::path::Path::new(endpoint)
        .parent()
        .map(|dir| dir.join(LOCAL_BRIDGE_TOKEN_FILENAME))
}

fn sanitize_bridge_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_BRIDGE_TOKEN_BYTES {
        return None;
    }
    if trimmed.bytes().any(|b| !(0x21..=0x7e).contains(&b)) {
        return None;
    }
    Some(trimmed.to_string())
}

pub(crate) fn read_bridge_token_for_endpoint(endpoint: &str) -> Option<String> {
    let token_path = resolve_bridge_token_path(endpoint)?;
    let raw = std::fs::read_to_string(token_path).ok()?;
    sanitize_bridge_token(&raw)
}

pub(crate) fn format_http_request(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    bearer_token: Option<&str>,
) -> Vec<u8> {
    let mut request = String::new();
    request.push_str(method);
    request.push(' ');
    request.push_str(path);
    request.push_str(" HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
    if let Some(token) = bearer_token.and_then(sanitize_bridge_token) {
        request.push_str("Authorization: Bearer ");
        request.push_str(&token);
        request.push_str("\r\n");
    }
    if let Some(payload) = body {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    request.push_str("\r\n");
    let mut bytes = request.into_bytes();
    if let Some(payload) = body {
        bytes.extend_from_slice(payload);
    }
    bytes
}

fn decode_chunked_body(raw: &[u8], max_response_bytes: usize) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let rel_end = raw[cursor..].windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&raw[cursor..cursor + rel_end]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        if size_hex.is_empty() || !size_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let size = usize::from_str_radix(size_hex, 16).ok()?;
        cursor = cursor.checked_add(rel_end)?.checked_add(2)?;
        if size == 0 {
            return Some(out);
        }
        let next_end = cursor.checked_add(size)?.checked_add(2)?;
        let next_out = out.len().checked_add(size)?;
        if next_end > raw.len() || next_out > max_response_bytes {
            return None;
        }
        out.extend_from_slice(&raw[cursor..cursor + size]);
        cursor = cursor.checked_add(size)?;
        if &raw[cursor..cursor + 2] != b"\r\n" {
            return None;
        }
        cursor = cursor.checked_add(2)?;
    }
    None
}

fn parse_http_response(raw: &[u8], max_response_bytes: usize) -> Option<HttpResponse> {
    let header_end = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header_bytes = &raw[..header_end];
    let body_raw = &raw[header_end + 4..];
    let header_text = std::str::from_utf8(header_bytes).ok()?;
    let mut lines = header_text.split("\r\n");
    let status_line = lines.next()?;
    let status_token = status_line.split_whitespace().nth(1)?;
    let status = status_token.parse::<u16>().ok()?;

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let lower = name.trim().to_ascii_lowercase();
            let val = value.trim();
            if lower == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if lower == "content-length" {
                content_length = val.parse::<usize>().ok();
            }
        }
    }

    let body = if is_chunked {
        decode_chunked_body(body_raw, max_response_bytes)?
    } else if let Some(expected_len) = content_length {
        if body_raw.len() < expected_len || expected_len > max_response_bytes {
            return None;
        }
        body_raw[..expected_len].to_vec()
    } else {
        body_raw.to_vec()
    };

    Some(HttpResponse { status, body })
}

#[cfg(unix)]
pub(crate) async fn send_ipc_http_bounded(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
    max_response_bytes: usize,
) -> Option<HttpResponse> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    let path = Path::new(endpoint);
    let fut = async move {
        let mut stream = UnixStream::connect(path).await.ok()?;
        stream.write_all(&request_bytes).await.ok()?;
        stream.flush().await.ok()?;

        let mut raw = Vec::with_capacity(512);
        let mut buf = [0u8; 4096];
        loop {
            let read = stream.read(&mut buf).await.ok()?;
            if read == 0 {
                break;
            }
            if raw.len() + read > max_response_bytes {
                return None;
            }
            raw.extend_from_slice(&buf[..read]);
        }
        parse_http_response(&raw, max_response_bytes)
    };

    tokio::time::timeout(timeout, fut).await.ok().flatten()
}

#[cfg(windows)]
pub(crate) async fn send_ipc_http_bounded(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
    max_response_bytes: usize,
) -> Option<HttpResponse> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_PIPE_BUSY: i32 = 231;
    let pipe_path = endpoint.to_string();
    let fut = async move {
        let mut pipe = loop {
            match ClientOptions::new().open(&pipe_path) {
                Ok(client) => break client,
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                Err(_) => return None,
            }
        };
        pipe.write_all(&request_bytes).await.ok()?;
        pipe.flush().await.ok()?;

        let mut raw = Vec::with_capacity(512);
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf).await {
                Ok(0) => break,
                Ok(read) => {
                    if raw.len() + read > max_response_bytes {
                        return None;
                    }
                    raw.extend_from_slice(&buf[..read]);
                }
                Err(_) => break,
            }
        }
        parse_http_response(&raw, max_response_bytes)
    };

    tokio::time::timeout(timeout, fut).await.ok().flatten()
}

async fn send_ipc_http(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
) -> Option<HttpResponse> {
    send_ipc_http_bounded(endpoint, request_bytes, timeout, MAX_RESPONSE_BYTES).await
}

pub(crate) async fn fetch_health_at(endpoint: &str, timeout: Duration) -> LocalBridgeStatus {
    let token = read_bridge_token_for_endpoint(endpoint);
    let request = format_http_request("GET", "/v1/health", None, token.as_deref());
    let Some(response) = send_ipc_http(endpoint, request, timeout).await else {
        return LocalBridgeStatus::unavailable();
    };
    if response.status != 200 {
        return LocalBridgeStatus::unavailable();
    }
    let Ok(parsed) = serde_json::from_slice::<HealthResponse>(&response.body) else {
        return LocalBridgeStatus::unavailable();
    };
    if parsed.ok != Some(true) || parsed.protocol_version != Some(PROTOCOL_VERSION) {
        return LocalBridgeStatus::unavailable();
    }
    let Some(machine_id) = parsed
        .machine_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
    else {
        return LocalBridgeStatus::unavailable();
    };
    let owner_user_id = parsed
        .owner_user_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    LocalBridgeStatus {
        available: true,
        protocol_version: Some(PROTOCOL_VERSION),
        machine_id: Some(machine_id),
        owner_user_id,
    }
}

pub(crate) async fn push_wakes_at(
    endpoint: &str,
    machine_id: String,
    frames: Vec<serde_json::Value>,
    timeout: Duration,
) -> LocalBridgePushResult {
    let trimmed_id = machine_id.trim();
    if trimmed_id.is_empty() || frames.is_empty() || frames.len() > MAX_WAKE_FRAMES {
        return LocalBridgePushResult::undelivered();
    }
    let Ok(payload) = serde_json::to_vec(&serde_json::json!({
        "machineId": trimmed_id,
        "frames": frames,
    })) else {
        return LocalBridgePushResult::undelivered();
    };
    if payload.len() > MAX_BODY_BYTES {
        return LocalBridgePushResult::undelivered();
    }
    let token = read_bridge_token_for_endpoint(endpoint);
    let request = format_http_request("POST", "/v1/wake", Some(&payload), token.as_deref());
    let Some(response) = send_ipc_http(endpoint, request, timeout).await else {
        return LocalBridgePushResult::undelivered();
    };
    if response.status != 200 {
        return LocalBridgePushResult::undelivered();
    }
    let Ok(parsed) = serde_json::from_slice::<WakeResponse>(&response.body) else {
        return LocalBridgePushResult::undelivered();
    };
    LocalBridgePushResult {
        delivered: true,
        accepted: parsed.accepted,
        suppressed: parsed.suppressed,
        rejected: parsed.rejected,
    }
}

#[tauri::command]
pub async fn daemon_local_bridge_status(window: WebviewWindow) -> Result<LocalBridgeStatus, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(endpoint) = resolve_bridge_endpoint() else {
        return Ok(LocalBridgeStatus::unavailable());
    };
    Ok(fetch_health_at(&endpoint, STATUS_TIMEOUT).await)
}

#[tauri::command]
pub async fn daemon_local_bridge_push_wakes(
    window: WebviewWindow,
    machine_id: String,
    frames: Vec<serde_json::Value>,
) -> Result<LocalBridgePushResult, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(endpoint) = resolve_bridge_endpoint() else {
        return Ok(LocalBridgePushResult::undelivered());
    };
    Ok(push_wakes_at(&endpoint, machine_id, frames, WAKE_TIMEOUT).await)
}

#[tauri::command]
pub async fn daemon_local_bridge_work_command(
    window: WebviewWindow,
    path: String,
    method: Option<String>,
    body: Option<serde_json::Value>,
) -> Result<LocalBridgeWorkCommandResult, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(endpoint) = resolve_bridge_endpoint() else {
        return Ok(LocalBridgeWorkCommandResult::unreachable());
    };
    execute_work_command_at(&endpoint, &path, method.as_deref(), body, WORK_COMMAND_TIMEOUT).await
}

#[tauri::command]
pub async fn daemon_local_bridge_work_subscribe(
    window: WebviewWindow,
    channel: tauri::ipc::Channel<LocalBridgeWorkStreamEvent>,
    state: State<'_, LocalBridgeWorkState>,
) -> Result<u64, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(endpoint) = resolve_bridge_endpoint() else {
        let registration_id = state.register_unavailable();
        let _ = channel.send(LocalBridgeWorkStreamEvent::State { connected: false });
        return Ok(registration_id);
    };
    Ok(state.subscribe(endpoint, channel))
}

#[tauri::command]
pub async fn daemon_local_bridge_work_unsubscribe(
    window: WebviewWindow,
    registration_id: Option<u64>,
    state: State<'_, LocalBridgeWorkState>,
) -> Result<(), String> {
    crate::native_command_guard::guard(&window)?;
    state.unsubscribe(registration_id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_command_guard::caller_allowed;

    #[test]
    fn windows_pipe_name_uses_sha256_prefix_16() {
        let pipe = windows_pipe_name_for_dir(r"C:\Users\Alice\.alook\daemon");
        assert!(pipe.starts_with(WINDOWS_PIPE_PREFIX));
        let suffix = &pipe[WINDOWS_PIPE_PREFIX.len()..];
        assert_eq!(suffix.len(), 16);
        assert!(suffix.chars().all(|c| c.is_ascii_hexdigit()));
        assert_eq!(pipe, windows_pipe_name_for_dir(r"C:\Users\Alice\.alook\daemon"));
        assert_ne!(pipe, windows_pipe_name_for_dir(r"C:\Users\Bob\.alook\daemon"));
    }

    #[test]
    fn commands_enforce_native_command_guard_and_origin_rules() {
        let source = include_str!("local_bridge.rs");
        assert!(
            source
                .matches("crate::native_command_guard::guard(&window)?;")
                .count()
                >= 5
        );
        assert!(caller_allowed(
            "main",
            &url::Url::parse("https://alook.ai/c").unwrap(),
            false
        ));
        assert!(caller_allowed(
            "main",
            &url::Url::parse("http://localhost:3000/c").unwrap(),
            true
        ));
        assert!(!caller_allowed(
            "main",
            &url::Url::parse("https://evil.example/c").unwrap(),
            false
        ));
        assert!(!caller_allowed(
            "popup",
            &url::Url::parse("https://alook.ai/c").unwrap(),
            false
        ));
    }

    #[test]
    fn all_local_bridge_commands_and_event_listeners_are_allowed_by_tauri_acl() {
        use tauri::ipc::Origin;

        let build_rs = include_str!("../build.rs");
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let prod_cap = include_str!("../capabilities/desktop.json");
        let dev_conf = include_str!("../tauri.dev.conf.json");

        let commands = [
            "daemon_local_bridge_status",
            "daemon_local_bridge_push_wakes",
            "daemon_local_bridge_work_command",
            "daemon_local_bridge_work_subscribe",
            "daemon_local_bridge_work_unsubscribe",
            "pick_work_directory",
        ];

        for cmd in commands {
            let quoted = format!("\"{cmd}\"");
            assert!(build_rs.contains(&quoted), "build.rs missing {cmd}");
            assert!(
                desktop_perms.contains(&quoted),
                "permissions/desktop-commands.toml missing {cmd}"
            );
        }

        // Streaming uses tauri::ipc::Channel and folder picking uses pick_work_directory; raw core:event:* and dialog:* IPC stay disabled.
        assert!(!prod_cap.contains("core:event:"));
        assert!(!dev_conf.contains("core:event:"));
        assert!(!prod_cap.contains("dialog:"));
        assert!(!dev_conf.contains("dialog:"));

        // Compiled Tauri v2 runtime authority must grant all 6 commands ONLY on main + https://alook.ai.
        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let production = Origin::Remote {
            url: url::Url::parse("https://alook.ai/c").unwrap(),
        };
        let untrusted = Origin::Remote {
            url: url::Url::parse("https://evil.example/c").unwrap(),
        };
        for cmd in commands {
            assert!(
                authority
                    .resolve_access(cmd, "main", "main", &production)
                    .is_some(),
                "compiled authority denied {cmd} on main/production"
            );
            assert!(
                authority
                    .resolve_access(cmd, "other", "other", &production)
                    .is_none(),
                "compiled authority allowed {cmd} on non-main window"
            );
            assert!(
                authority
                    .resolve_access(cmd, "main", "main", &untrusted)
                    .is_none(),
                "compiled authority allowed {cmd} on untrusted origin"
            );
        }
    }

    #[test]
    fn decode_chunked_body_rejects_overflow_and_non_hex_without_panicking() {
        assert!(decode_chunked_body(b"ffffffffffffffff\r\nabc\r\n0\r\n\r\n", MAX_RESPONSE_BYTES).is_none());
        assert!(decode_chunked_body(b"+4\r\ntest\r\n0\r\n\r\n", MAX_RESPONSE_BYTES).is_none());
        assert!(decode_chunked_body(b"\r\n0\r\n\r\n", MAX_RESPONSE_BYTES).is_none());
        assert_eq!(
            decode_chunked_body(b"4\r\ntest\r\n0\r\n\r\n", MAX_RESPONSE_BYTES),
            Some(b"test".to_vec())
        );
    }

    #[cfg(unix)]
    async fn spawn_unix_mock_server<F, Fut>(
        handler: F,
    ) -> (PathBuf, tokio::task::JoinHandle<()>)
    where
        F: Fn(String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Vec<u8>> + Send + 'static,
    {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        static NEXT_SOCKET_ID: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_SOCKET_ID.fetch_add(1, Ordering::Relaxed);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "alook-lb-{}-{seq}-{nonce}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();
        let handler = std::sync::Arc::new(handler);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    loop {
                        let Ok(n) = stream.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&buf[..pos]);
                            let expected_len = headers
                                .lines()
                                .find_map(|line| {
                                    let (k, v) = line.split_once(':')?;
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        v.trim().parse::<usize>().ok()
                                    } else {
                                        None
                                    }
                                })
                                .unwrap_or(0);
                            if buf.len() >= pos + 4 + expected_len {
                                break;
                            }
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).into_owned();
                    let resp = handler(req).await;
                    let _ = stream.write_all(&resp).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        (path, handle)
    }

    #[cfg(unix)]
    fn http_json(status: u16, body: &str) -> Vec<u8> {
        format!(
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .into_bytes()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_health_and_wake_roundtrip() {
        let (path, handle) = spawn_unix_mock_server(|req| async move {
            if req.starts_with("GET /v1/health ") {
                return http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_localtest1","ownerUserId":"u_owner_9","counters":{"localWin":1,"wsWin":0,"localErr":0}}"#,
                );
            }
            if req.starts_with("POST /v1/wake ") {
                let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed: serde_json::Value = serde_json::from_str(body).unwrap();
                assert_eq!(parsed["machineId"], "cm_localtest1");
                assert_eq!(parsed["frames"].as_array().unwrap().len(), 1);
                return http_json(200, r#"{"accepted":1,"suppressed":0,"rejected":0}"#);
            }
            http_json(404, r#"{"error":"not found"}"#)
        })
        .await;

        let endpoint = path.to_string_lossy().into_owned();
        let status = fetch_health_at(&endpoint, STATUS_TIMEOUT).await;
        assert_eq!(
            status,
            LocalBridgeStatus {
                available: true,
                protocol_version: Some(1),
                machine_id: Some("cm_localtest1".to_string()),
                owner_user_id: Some("u_owner_9".to_string()),
            }
        );

        let pushed = push_wakes_at(
            &endpoint,
            "cm_localtest1".to_string(),
            vec![serde_json::json!({
                "type": "agent:wake",
                "agentId": "bot_1",
                "launchId": "launch_1",
                "config": { "runtime": "codex" },
                "unreadNotice": { "kind": "unread_notice", "channel": "/srv#1/gen", "latestSeq": 5 }
            })],
            WAKE_TIMEOUT,
        )
        .await;
        assert_eq!(
            pushed,
            LocalBridgePushResult {
                delivered: true,
                accepted: 1,
                suppressed: 0,
                rejected: 0,
            }
        );

        handle.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_timeout_malformed_and_bounds_degrade_cleanly() {
        let (slow_path, slow_handle) = spawn_unix_mock_server(|_req| async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            http_json(
                200,
                r#"{"ok":true,"protocolVersion":1,"machineId":"cm_slow"}"#,
            )
        })
        .await;
        let slow_status =
            fetch_health_at(&slow_path.to_string_lossy(), Duration::from_millis(25)).await;
        assert_eq!(slow_status, LocalBridgeStatus::unavailable());
        slow_handle.abort();
        let _ = std::fs::remove_file(&slow_path);

        let (bad_path, bad_handle) =
            spawn_unix_mock_server(|_req| async move { http_json(200, "not-json") }).await;
        let bad_endpoint = bad_path.to_string_lossy().into_owned();
        assert_eq!(
            fetch_health_at(&bad_endpoint, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable()
        );
        assert_eq!(
            push_wakes_at(
                &bad_endpoint,
                "cm_test".to_string(),
                vec![serde_json::json!({"type": "agent:wake"})],
                WAKE_TIMEOUT,
            )
            .await,
            LocalBridgePushResult::undelivered()
        );
        bad_handle.abort();
        let _ = std::fs::remove_file(&bad_path);

        let too_many = vec![serde_json::json!({"type": "agent:wake"}); MAX_WAKE_FRAMES + 1];
        assert_eq!(
            push_wakes_at("/nonexistent/socket.sock", "cm_test".into(), too_many, WAKE_TIMEOUT)
                .await,
            LocalBridgePushResult::undelivered()
        );

        let oversized = vec![serde_json::json!({
            "type": "agent:wake",
            "pad": "x".repeat(MAX_BODY_BYTES + 128),
        })];
        assert_eq!(
            push_wakes_at("/nonexistent/socket.sock", "cm_test".into(), oversized, WAKE_TIMEOUT)
                .await,
            LocalBridgePushResult::undelivered()
        );
    }

    #[test]
    fn format_http_request_attaches_sanitized_bearer_token_and_rejects_header_injection() {
        let with_token = String::from_utf8(format_http_request(
            "GET",
            "/v1/health",
            None,
            Some("deadbeef1234"),
        ))
        .unwrap();
        assert!(with_token.contains("Authorization: Bearer deadbeef1234\r\n"));

        let injected = String::from_utf8(format_http_request(
            "GET",
            "/v1/health",
            None,
            Some("bad\r\nX-Injected: 1"),
        ))
        .unwrap();
        assert!(!injected.contains("Authorization:"));
        assert!(!injected.contains("X-Injected:"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_sends_bearer_token_from_token_file_and_treats_401_as_unavailable() {
        let (path, handle) = spawn_unix_mock_server(|req| async move {
            if req.contains("Authorization: Bearer secret_bridge_token_64\r\n") {
                http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_auth_ok","ownerUserId":"u_1"}"#,
                )
            } else {
                http_json(401, r#"{"error":"unauthorized"}"#)
            }
        })
        .await;

        let endpoint = path.to_string_lossy().into_owned();
        let token_path = path.parent().unwrap().join(LOCAL_BRIDGE_TOKEN_FILENAME);
        let _ = std::fs::remove_file(&token_path);

        // Without token file -> 401 -> unavailable (clean cloud fallback for older Desktop clients).
        assert_eq!(
            fetch_health_at(&endpoint, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable()
        );

        // With matching token file -> 200 OK.
        std::fs::write(&token_path, "secret_bridge_token_64\n").unwrap();
        let status = fetch_health_at(&endpoint, STATUS_TIMEOUT).await;
        assert_eq!(
            status,
            LocalBridgeStatus {
                available: true,
                protocol_version: Some(1),
                machine_id: Some("cm_auth_ok".to_string()),
                owner_user_id: Some("u_1".to_string()),
            }
        );

        handle.abort();
        let _ = std::fs::remove_file(&token_path);
        let _ = std::fs::remove_file(&path);
    }
}
