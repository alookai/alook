use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;
use tauri::WebviewWindow;

const PROTOCOL_VERSION: u64 = 1;
const STATUS_TIMEOUT: Duration = Duration::from_millis(50);
const WAKE_TIMEOUT: Duration = Duration::from_millis(200);
const MAX_WAKE_FRAMES: usize = 32;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
#[cfg(any(windows, test))]
const WINDOWS_PIPE_PREFIX: &str = r"\\.\pipe\alook-daemon-bridge-";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgeStatus {
    pub available: bool,
    pub machine_id: Option<String>,
}

impl LocalBridgeStatus {
    fn unavailable() -> Self {
        Self {
            available: false,
            machine_id: None,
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
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WakeResponse {
    accepted: u32,
    suppressed: u32,
    rejected: u32,
}

#[derive(Debug)]
struct HttpResponse {
    status: u16,
    body: Vec<u8>,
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

fn resolve_daemon_data_dir() -> Option<PathBuf> {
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

fn format_http_request(method: &str, path: &str, body: Option<&[u8]>) -> Vec<u8> {
    let mut request = String::new();
    request.push_str(method);
    request.push(' ');
    request.push_str(path);
    request.push_str(" HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n");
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

fn decode_chunked_body(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut cursor = 0usize;
    while cursor < raw.len() {
        let rel_end = raw[cursor..].windows(2).position(|w| w == b"\r\n")?;
        let size_line = std::str::from_utf8(&raw[cursor..cursor + rel_end]).ok()?;
        let size_hex = size_line.split(';').next()?.trim();
        let size = usize::from_str_radix(size_hex, 16).ok()?;
        cursor += rel_end + 2;
        if size == 0 {
            return Some(out);
        }
        if cursor + size + 2 > raw.len() || out.len() + size > MAX_RESPONSE_BYTES {
            return None;
        }
        out.extend_from_slice(&raw[cursor..cursor + size]);
        cursor += size;
        if &raw[cursor..cursor + 2] != b"\r\n" {
            return None;
        }
        cursor += 2;
    }
    None
}

fn parse_http_response(raw: &[u8]) -> Option<HttpResponse> {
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
        decode_chunked_body(body_raw)?
    } else if let Some(expected_len) = content_length {
        if body_raw.len() < expected_len || expected_len > MAX_RESPONSE_BYTES {
            return None;
        }
        body_raw[..expected_len].to_vec()
    } else {
        body_raw.to_vec()
    };

    Some(HttpResponse { status, body })
}

#[cfg(unix)]
async fn send_ipc_http(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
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
            if raw.len() + read > MAX_RESPONSE_BYTES {
                return None;
            }
            raw.extend_from_slice(&buf[..read]);
        }
        parse_http_response(&raw)
    };

    tokio::time::timeout(timeout, fut).await.ok().flatten()
}

#[cfg(windows)]
async fn send_ipc_http(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
) -> Option<HttpResponse> {
    use std::fs::OpenOptions;
    use std::io::{Read, Write};

    let pipe_path = endpoint.to_string();
    let task = tokio::task::spawn_blocking(move || -> Option<HttpResponse> {
        let mut pipe = OpenOptions::new().read(true).write(true).open(&pipe_path).ok()?;
        pipe.write_all(&request_bytes).ok()?;
        pipe.flush().ok()?;

        let mut raw = Vec::with_capacity(512);
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break,
                Ok(read) => {
                    if raw.len() + read > MAX_RESPONSE_BYTES {
                        return None;
                    }
                    raw.extend_from_slice(&buf[..read]);
                }
                Err(_) => break,
            }
        }
        parse_http_response(&raw)
    });

    tokio::time::timeout(timeout, task)
        .await
        .ok()
        .and_then(|joined| joined.ok())
        .flatten()
}

pub(crate) async fn fetch_health_at(endpoint: &str, timeout: Duration) -> LocalBridgeStatus {
    let request = format_http_request("GET", "/v1/health", None);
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
    LocalBridgeStatus {
        available: true,
        machine_id: Some(machine_id),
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
    let request = format_http_request("POST", "/v1/wake", Some(&payload));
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
                >= 2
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
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_localtest1","counters":{"localWin":1,"wsWin":0,"localErr":0}}"#,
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
                machine_id: Some("cm_localtest1".to_string()),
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
}
