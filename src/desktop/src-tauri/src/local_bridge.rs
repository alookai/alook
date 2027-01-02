use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::Duration;
use tauri::WebviewWindow;

const PROTOCOL_VERSION: u64 = 1;
const STATUS_TIMEOUT: Duration = Duration::from_millis(1_500);
const WAKE_TIMEOUT: Duration = Duration::from_millis(1_500);
const REPROBE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_WAKE_FRAMES: usize = 32;
const MAX_BODY_BYTES: usize = 64 * 1024;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_BRIDGE_TOKEN_BYTES: usize = 512;
const LOCAL_BRIDGE_TOKEN_FILENAME: &str = "local-bridge.token";
pub(crate) const EXPECTED_OWNER_HEADER: &str = "X-Alook-Expected-Owner";
#[cfg(any(windows, test))]
const WINDOWS_PIPE_PREFIX: &str = r"\\.\pipe\alook-daemon-bridge-";

static ACTIVE_ACCOUNT_SESSION: RwLock<(Option<String>, u64)> = RwLock::new((None, 1));
#[cfg(test)]
pub(crate) static ACTIVE_ACCOUNT_TEST_LOCK: tokio::sync::Mutex<()> =
    tokio::sync::Mutex::const_new(());

fn sanitize_owner_user_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return None;
    }
    if trimmed.bytes().any(|b| !(0x21..=0x7e).contains(&b)) {
        return None;
    }
    Some(trimmed.to_string())
}

pub(crate) fn set_active_account_user_id(user_id: Option<String>) -> u64 {
    let normalized = user_id.and_then(|raw| sanitize_owner_user_id(&raw));
    let mut guard = ACTIVE_ACCOUNT_SESSION
        .write()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    guard.0 = normalized;
    guard.1 = guard.1.saturating_add(1);
    guard.1
}

pub(crate) fn active_account_user_id() -> Option<String> {
    ACTIVE_ACCOUNT_SESSION
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .0
        .clone()
}

#[cfg(test)]
pub(crate) fn current_auth_session_generation() -> u64 {
    ACTIVE_ACCOUNT_SESSION
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .1
}

pub(crate) fn require_active_account_snapshot() -> Result<(String, u64), String> {
    let guard = ACTIVE_ACCOUNT_SESSION
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let owner = guard
        .0
        .clone()
        .ok_or_else(|| "active desktop account is required".to_string())?;
    Ok((owner, guard.1))
}

pub(crate) fn require_matching_active_account_snapshot(
    expected_owner: Option<&str>,
    expected_generation: Option<u64>,
) -> Result<(String, u64), String> {
    let expected_owner = expected_owner
        .and_then(sanitize_owner_user_id)
        .ok_or_else(|| "expected desktop account is required".to_string())?;
    let expected_generation = expected_generation
        .ok_or_else(|| "expected desktop account generation is required".to_string())?;
    let (owner, generation) = require_active_account_snapshot()?;
    if owner != expected_owner || generation != expected_generation {
        return Err("active desktop account changed".to_string());
    }
    Ok((owner, generation))
}

pub(crate) fn ensure_active_account_unchanged(
    expected_owner: &str,
    expected_generation: u64,
) -> Result<(), String> {
    let guard = ACTIVE_ACCOUNT_SESSION
        .read()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if guard.1 != expected_generation || guard.0.as_deref() != Some(expected_owner) {
        return Err("active desktop account changed".to_string());
    }
    Ok(())
}

#[cfg(any(desktop, test))]
pub(crate) fn classify_active_account_error(message: &str) -> Option<&'static str> {
    let trimmed = message.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.starts_with("[account_switched]")
        || trimmed.starts_with("[account_changed]")
        || lower.contains("account changed")
        || lower.contains("account switched")
    {
        return Some("account_switched");
    }
    if trimmed.starts_with("[active_account_required]")
        || lower.contains("active desktop account is required")
        || lower.contains("expected desktop account")
        || lower.contains("active account is required")
        || lower.contains("active account")
    {
        return Some("active_account_required");
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ResolvedBridgeTarget {
    pub(crate) endpoint: String,
    pub(crate) token_path: Option<PathBuf>,
    pub(crate) expected_owner: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalBridgeUnavailableReason {
    NoActiveAccount,
    NoDataDir,
    PipeNotFound,
    SocketNotFound,
    AccountChanged,
    IpcError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgeStatus {
    pub available: bool,
    pub protocol_version: Option<u64>,
    pub machine_id: Option<String>,
    pub owner_user_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<LocalBridgeUnavailableReason>,
}

impl LocalBridgeStatus {
    fn unavailable_with(reason: LocalBridgeUnavailableReason) -> Self {
        Self {
            available: false,
            protocol_version: None,
            machine_id: None,
            owner_user_id: None,
            install_source: None,
            unavailable_reason: Some(reason),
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
    #[serde(default)]
    install_source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgeReprobeResult {
    pub ok: bool,
    pub healthy_count: u32,
    pub changed: bool,
    pub unsupported: bool,
}

impl LocalBridgeReprobeResult {
    fn unavailable() -> Self {
        Self {
            ok: false,
            healthy_count: 0,
            changed: false,
            unsupported: false,
        }
    }

    fn unsupported() -> Self {
        Self {
            ok: false,
            healthy_count: 0,
            changed: false,
            unsupported: true,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReprobeResponse {
    ok: Option<bool>,
    healthy_count: u32,
    changed: bool,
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

#[allow(dead_code)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum IpcErrorKind {
    PipeOwnerRejected,
    PipeNotFound,
    PipeAccessDenied,
    PipeBusyTimeout,
    PipeInvalidPath,
    SocketNotFound,
    SocketConnRefused,
    SocketPermDenied,
    AccountChanged,
    IoError,
    InvalidHttp,
    IpcTimeout,
}

impl IpcErrorKind {
    fn as_code(self) -> &'static str {
        match self {
            Self::PipeOwnerRejected => "pipe_owner_rejected",
            Self::PipeNotFound => "pipe_not_found",
            Self::PipeAccessDenied => "pipe_access_denied",
            Self::PipeBusyTimeout => "pipe_busy_timeout",
            Self::PipeInvalidPath => "pipe_invalid_path",
            Self::SocketNotFound => "socket_not_found",
            Self::SocketConnRefused => "socket_conn_refused",
            Self::SocketPermDenied => "socket_perm_denied",
            Self::AccountChanged => "account_changed",
            Self::IoError => "io_error",
            Self::InvalidHttp => "invalid_http",
            Self::IpcTimeout => "ipc_timeout",
        }
    }

    fn outcome(self) -> &'static str {
        match self {
            Self::IpcTimeout | Self::PipeBusyTimeout => "timeout",
            _ => "error",
        }
    }
}

#[derive(Debug)]
pub(crate) enum IpcHttpOutcome {
    Response(HttpResponse),
    Error(IpcErrorKind),
}

const HEALTH_TELEMETRY_MAX_PER_KEY: usize = 2;
const HEALTH_TELEMETRY_MAX_TOTAL: usize = 4;

static HEALTH_TELEMETRY_BUDGET: std::sync::OnceLock<std::sync::Mutex<HealthTelemetryBudget>> =
    std::sync::OnceLock::new();

#[derive(Default)]
struct HealthTelemetryBudget {
    total_sent: usize,
    per_key_sent: std::collections::HashMap<(&'static str, String), usize>,
    active_failure: Option<(&'static str, String)>,
}

impl HealthTelemetryBudget {
    fn record_healthy(&mut self) {
        self.active_failure = None;
    }

    fn allow_failure(&mut self, telemetry: &BridgeTelemetryOutcome) -> bool {
        let key = (
            telemetry.outcome,
            telemetry.error_code.as_deref().unwrap_or("").to_string(),
        );
        if self.active_failure.as_ref() == Some(&key) {
            return false;
        }
        self.active_failure = Some(key.clone());
        if self.total_sent >= HEALTH_TELEMETRY_MAX_TOTAL {
            return false;
        }
        let count = self.per_key_sent.entry(key).or_insert(0);
        if *count >= HEALTH_TELEMETRY_MAX_PER_KEY {
            return false;
        }
        *count += 1;
        self.total_sent += 1;
        true
    }
}

fn health_telemetry_budget() -> &'static std::sync::Mutex<HealthTelemetryBudget> {
    HEALTH_TELEMETRY_BUDGET.get_or_init(Default::default)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct BridgeTelemetryOutcome {
    outcome: &'static str,
    error_code: Option<std::borrow::Cow<'static, str>>,
}

impl BridgeTelemetryOutcome {
    fn ok() -> Self {
        Self {
            outcome: "ok",
            error_code: None,
        }
    }

    fn error(code: impl Into<std::borrow::Cow<'static, str>>) -> Self {
        Self {
            outcome: "error",
            error_code: Some(code.into()),
        }
    }

    fn from_ipc_error(kind: IpcErrorKind) -> Self {
        Self {
            outcome: kind.outcome(),
            error_code: Some(std::borrow::Cow::Borrowed(kind.as_code())),
        }
    }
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

#[cfg(any(windows, test))]
fn is_valid_local_windows_pipe_path(pipe_path: &str) -> bool {
    let Some(rest) = pipe_path
        .as_bytes()
        .get(..9)
        .filter(|prefix| prefix.eq_ignore_ascii_case(br"\\.\pipe\"))
        .map(|_| &pipe_path[9..])
    else {
        return false;
    };
    !rest.is_empty()
        && rest.len() <= 240
        && !rest
            .bytes()
            .any(|b| b == b'\\' || b == b'/' || b == 0 || b < 0x20)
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

fn read_bounded_bridge_token(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() { return None; }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let flags = crate::managed_runtime::unix_open_flags(true);
        if flags != 0 { opts.custom_flags(flags); }
    }
    let file = opts.open(path).ok()?;
    let opened_meta = file.metadata().ok()?;
    if !opened_meta.is_file() { return None; }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_meta.dev() != meta.dev() || opened_meta.ino() != meta.ino() { return None; }
    }
    let mut raw = String::new();
    file.take((MAX_BRIDGE_TOKEN_BYTES + 3) as u64).read_to_string(&mut raw).ok()?;
    (raw.len() <= MAX_BRIDGE_TOKEN_BYTES + 2).then(|| sanitize_bridge_token(&raw)).flatten()
}

pub(crate) fn read_bridge_token_for_endpoint(endpoint: &str) -> Option<String> {
    let token_path = resolve_bridge_token_path(endpoint)?;
    read_bounded_bridge_token(&token_path)
}

pub(crate) fn read_bridge_token_for_target(target: &ResolvedBridgeTarget) -> Option<String> {
    match target.token_path.as_deref() {
        Some(token_path) => read_bounded_bridge_token(token_path),
        None => read_bridge_token_for_endpoint(&target.endpoint),
    }
}

pub(crate) fn resolve_bridge_target_in(
    data_dir: &Path,
    expected_owner: Option<&str>,
) -> ResolvedBridgeTarget {
    #[cfg(windows)]
    let endpoint = windows_pipe_name_for_dir(&data_dir.to_string_lossy());
    #[cfg(not(windows))]
    let endpoint = data_dir
        .join("local-bridge.sock")
        .to_string_lossy()
        .into_owned();
    let token_path = data_dir.join(LOCAL_BRIDGE_TOKEN_FILENAME);
    ResolvedBridgeTarget {
        endpoint,
        token_path: Some(token_path),
        expected_owner: expected_owner.map(str::to_string),
    }
}

pub(crate) fn resolve_bridge_target(expected_owner: Option<&str>) -> Option<ResolvedBridgeTarget> {
    if let Some(override_path) = non_empty_env("ALOOK_LOCAL_BRIDGE_PATH") {
        return Some(ResolvedBridgeTarget {
            token_path: resolve_bridge_token_path(&override_path),
            endpoint: override_path,
            expected_owner: expected_owner.map(str::to_string),
        });
    }
    let data_dir = resolve_daemon_data_dir()?;
    Some(resolve_bridge_target_in(&data_dir, expected_owner))
}

#[cfg(test)]
pub(crate) fn format_http_request(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    bearer_token: Option<&str>,
) -> Vec<u8> {
    format_http_request_with_owner(method, path, body, bearer_token, None)
}

pub(crate) fn format_http_request_with_owner(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    bearer_token: Option<&str>,
    expected_owner: Option<&str>,
) -> Vec<u8> {
    format_http_request_with_headers(method, path, body, bearer_token, expected_owner, &[])
}

pub(crate) fn format_http_request_with_headers(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    bearer_token: Option<&str>,
    expected_owner: Option<&str>,
    extra_headers: &[(&str, &str)],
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
    if let Some(owner) = expected_owner.and_then(sanitize_owner_user_id) {
        request.push_str(EXPECTED_OWNER_HEADER);
        request.push_str(": ");
        request.push_str(&owner);
        request.push_str("\r\n");
    }
    for (name, value) in extra_headers {
        let valid_name = !name.is_empty()
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
        let valid_value = !value.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0);
        if valid_name && valid_value {
            request.push_str(name);
            request.push_str(": ");
            request.push_str(value);
            request.push_str("\r\n");
        }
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
fn classify_unix_connect_error(err: &std::io::Error) -> IpcErrorKind {
    match err.kind() {
        std::io::ErrorKind::NotFound => IpcErrorKind::SocketNotFound,
        std::io::ErrorKind::ConnectionRefused => IpcErrorKind::SocketConnRefused,
        std::io::ErrorKind::PermissionDenied => IpcErrorKind::SocketPermDenied,
        _ => IpcErrorKind::IoError,
    }
}

#[cfg(unix)]
pub(crate) async fn send_ipc_http_bounded_outcome(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
    max_response_bytes: usize,
    auth_guard: Option<(&str, u64)>,
) -> IpcHttpOutcome {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixStream;

    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return IpcHttpOutcome::Error(IpcErrorKind::AccountChanged);
        }
    }
    let path = Path::new(endpoint);
    let fut = async {
        let mut stream = UnixStream::connect(path)
            .await
            .map_err(|err| classify_unix_connect_error(&err))?;
        if let Some((owner, generation)) = auth_guard {
            if ensure_active_account_unchanged(owner, generation).is_err() {
                return Err(IpcErrorKind::AccountChanged);
            }
        }
        stream
            .write_all(&request_bytes)
            .await
            .map_err(|_| IpcErrorKind::IoError)?;
        stream.flush().await.map_err(|_| IpcErrorKind::IoError)?;

        let mut raw = Vec::with_capacity(512);
        let mut buf = [0u8; 4096];
        loop {
            let read = stream.read(&mut buf).await.map_err(|_| IpcErrorKind::IoError)?;
            if read == 0 {
                break;
            }
            if raw.len() + read > max_response_bytes {
                return Err(IpcErrorKind::InvalidHttp);
            }
            raw.extend_from_slice(&buf[..read]);
        }
        parse_http_response(&raw, max_response_bytes).ok_or(IpcErrorKind::InvalidHttp)
    };

    match tokio::time::timeout(timeout, fut).await {
        Ok(Ok(response)) => IpcHttpOutcome::Response(response),
        Ok(Err(kind)) => IpcHttpOutcome::Error(kind),
        Err(_) => IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout),
    }
}

#[cfg(windows)]
fn read_windows_token_info_words(
    token: windows::Win32::Foundation::HANDLE,
    class: windows::Win32::Security::TOKEN_INFORMATION_CLASS,
    min_size: usize,
) -> Option<Vec<u64>> {
    use std::ffi::c_void;
    use windows::core::HRESULT;
    use windows::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
    use windows::Win32::Security::GetTokenInformation;

    let mut token_len = 0u32;
    let first = unsafe { GetTokenInformation(token, class, None, 0, &mut token_len) };
    if first.is_ok()
        || token_len == 0
        || (token_len as usize) < min_size
        || token_len > 64 * 1024
        || first
            .err()
            .is_some_and(|e| e.code() != HRESULT::from_win32(ERROR_INSUFFICIENT_BUFFER.0))
    {
        return None;
    }
    let mut words = vec![0u64; (token_len as usize).div_ceil(std::mem::size_of::<u64>())];
    if unsafe {
        GetTokenInformation(
            token,
            class,
            Some(words.as_mut_ptr().cast::<c_void>()),
            token_len,
            &mut token_len,
        )
    }
    .is_err()
        || (token_len as usize) < min_size
    {
        return None;
    }
    Some(words)
}

#[cfg(windows)]
fn is_allowed_windows_pipe_owner_sid(
    pipe_owner_sid: windows::Win32::Security::PSID,
    current_user_sid: windows::Win32::Security::PSID,
    current_owner_sid: Option<windows::Win32::Security::PSID>,
) -> bool {
    use windows::Win32::Security::{
        EqualSid, IsWellKnownSid, WinBuiltinAdministratorsSid, WinLocalSystemSid,
    };

    if pipe_owner_sid.0.is_null() {
        return false;
    }
    if !current_user_sid.0.is_null()
        && unsafe { EqualSid(pipe_owner_sid, current_user_sid) }.is_ok()
    {
        return true;
    }
    if unsafe { IsWellKnownSid(pipe_owner_sid, WinBuiltinAdministratorsSid) }.as_bool()
        || unsafe { IsWellKnownSid(pipe_owner_sid, WinLocalSystemSid) }.as_bool()
    {
        return true;
    }
    current_owner_sid
        .filter(|sid| !sid.0.is_null())
        .is_some_and(|sid| unsafe { EqualSid(pipe_owner_sid, sid) }.is_ok())
}

#[cfg(windows)]
fn verify_windows_pipe_owner(
    pipe: &tokio::net::windows::named_pipe::NamedPipeClient,
) -> bool {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use windows::core::{BOOL, HRESULT};
    use windows::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE};
    use windows::Win32::Security::{
        GetKernelObjectSecurity, GetSecurityDescriptorOwner, TokenOwner, TokenUser,
        OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_OWNER, TOKEN_QUERY,
        TOKEN_USER,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    let pipe_handle = HANDLE(pipe.as_raw_handle());
    let mut sd_len = 0u32;
    let first = unsafe {
        GetKernelObjectSecurity(
            pipe_handle,
            OWNER_SECURITY_INFORMATION.0,
            None,
            0,
            &mut sd_len,
        )
    };
    if first.is_ok() || sd_len == 0 || sd_len > 64 * 1024 {
        return false;
    }
    if first
        .err()
        .is_some_and(|e| e.code() != HRESULT::from_win32(ERROR_INSUFFICIENT_BUFFER.0))
    {
        return false;
    }
    let mut sd_words = vec![0u64; (sd_len as usize).div_ceil(std::mem::size_of::<u64>())];
    let sd_ptr = PSECURITY_DESCRIPTOR(sd_words.as_mut_ptr().cast::<c_void>());
    if unsafe {
        GetKernelObjectSecurity(
            pipe_handle,
            OWNER_SECURITY_INFORMATION.0,
            Some(sd_ptr),
            sd_len,
            &mut sd_len,
        )
    }
    .is_err()
    {
        return false;
    }
    let mut pipe_owner_sid = PSID::default();
    let mut owner_defaulted = BOOL(0);
    if unsafe { GetSecurityDescriptorOwner(sd_ptr, &mut pipe_owner_sid, &mut owner_defaulted) }
        .is_err()
        || pipe_owner_sid.0.is_null()
    {
        return false;
    }

    let mut token = HANDLE::default();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.is_err() {
        return false;
    }
    let _token_guard = HandleGuard(token);
    let Some(user_words) =
        read_windows_token_info_words(token, TokenUser, std::mem::size_of::<TOKEN_USER>())
    else {
        return false;
    };
    let current_user_sid = unsafe { (*(user_words.as_ptr().cast::<TOKEN_USER>())).User.Sid };
    if current_user_sid.0.is_null() {
        return false;
    }
    if is_allowed_windows_pipe_owner_sid(pipe_owner_sid, current_user_sid, None) {
        return true;
    }
    let Some(owner_words) =
        read_windows_token_info_words(token, TokenOwner, std::mem::size_of::<TOKEN_OWNER>())
    else {
        return false;
    };
    let current_owner_sid = unsafe { (*(owner_words.as_ptr().cast::<TOKEN_OWNER>())).Owner };
    is_allowed_windows_pipe_owner_sid(pipe_owner_sid, current_user_sid, Some(current_owner_sid))
}

#[cfg(windows)]
fn classify_windows_open_error(err: &std::io::Error) -> IpcErrorKind {
    match err.kind() {
        std::io::ErrorKind::NotFound => IpcErrorKind::PipeNotFound,
        std::io::ErrorKind::PermissionDenied => IpcErrorKind::PipeAccessDenied,
        _ => IpcErrorKind::IoError,
    }
}

#[cfg(windows)]
pub(crate) async fn send_ipc_http_bounded_outcome(
    endpoint: &str,
    request_bytes: Vec<u8>,
    timeout: Duration,
    max_response_bytes: usize,
    auth_guard: Option<(&str, u64)>,
) -> IpcHttpOutcome {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::windows::named_pipe::ClientOptions;
    use windows::Win32::Foundation::{ERROR_PIPE_BUSY, ERROR_PIPE_NOT_CONNECTED};
    use windows::Win32::Storage::FileSystem::SECURITY_ANONYMOUS;

    if !is_valid_local_windows_pipe_path(endpoint) {
        return IpcHttpOutcome::Error(IpcErrorKind::PipeInvalidPath);
    }
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return IpcHttpOutcome::Error(IpcErrorKind::AccountChanged);
        }
    }
    let waiting_pipe_busy = AtomicBool::new(false);
    let fut = async {
        let mut pipe = loop {
            if let Some((owner, generation)) = auth_guard {
                if ensure_active_account_unchanged(owner, generation).is_err() {
                    return Err(IpcErrorKind::AccountChanged);
                }
            }
            let mut options = ClientOptions::new();
            options.security_qos_flags(SECURITY_ANONYMOUS.0);
            match options.open(endpoint) {
                Ok(client) => {
                    waiting_pipe_busy.store(false, Ordering::Relaxed);
                    break client;
                }
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY.0 as i32) => {
                    waiting_pipe_busy.store(true, Ordering::Relaxed);
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                Err(err) => return Err(classify_windows_open_error(&err)),
            }
        };
        if !verify_windows_pipe_owner(&pipe) {
            return Err(IpcErrorKind::PipeOwnerRejected);
        }
        if let Some((owner, generation)) = auth_guard {
            if ensure_active_account_unchanged(owner, generation).is_err() {
                return Err(IpcErrorKind::AccountChanged);
            }
        }
        pipe.write_all(&request_bytes)
            .await
            .map_err(|_| IpcErrorKind::IoError)?;
        pipe.flush().await.map_err(|_| IpcErrorKind::IoError)?;

        let mut raw = Vec::with_capacity(512);
        let mut buf = [0u8; 4096];
        loop {
            match pipe.read(&mut buf).await {
                Ok(0) => break,
                Ok(read) => {
                    if raw.len() + read > max_response_bytes {
                        return Err(IpcErrorKind::InvalidHttp);
                    }
                    raw.extend_from_slice(&buf[..read]);
                }
                Err(err)
                    if !raw.is_empty()
                        && (err.kind() == std::io::ErrorKind::BrokenPipe
                            || err.raw_os_error() == Some(ERROR_PIPE_NOT_CONNECTED.0 as i32)) =>
                {
                    break;
                }
                Err(_) => return Err(IpcErrorKind::IoError),
            }
        }
        parse_http_response(&raw, max_response_bytes).ok_or(IpcErrorKind::InvalidHttp)
    };

    match tokio::time::timeout(timeout, fut).await {
        Ok(Ok(response)) => IpcHttpOutcome::Response(response),
        Ok(Err(kind)) => IpcHttpOutcome::Error(kind),
        Err(_) if waiting_pipe_busy.load(Ordering::Relaxed) => {
            IpcHttpOutcome::Error(IpcErrorKind::PipeBusyTimeout)
        }
        Err(_) => IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout),
    }
}

fn evaluate_wake_ipc_outcome(ipc: IpcHttpOutcome) -> (LocalBridgePushResult, BridgeTelemetryOutcome) {
    match ipc {
        IpcHttpOutcome::Error(kind) => (
            LocalBridgePushResult::undelivered(),
            BridgeTelemetryOutcome::from_ipc_error(kind),
        ),
        IpcHttpOutcome::Response(response) if response.status != 200 => (
            LocalBridgePushResult::undelivered(),
            BridgeTelemetryOutcome::error(format!("http_{}", response.status)),
        ),
        IpcHttpOutcome::Response(response) => {
            let Ok(parsed) = serde_json::from_slice::<WakeResponse>(&response.body) else {
                return (
                    LocalBridgePushResult::undelivered(),
                    BridgeTelemetryOutcome::error("invalid_json"),
                );
            };
            (
                LocalBridgePushResult {
                    delivered: true,
                    accepted: parsed.accepted,
                    suppressed: parsed.suppressed,
                    rejected: parsed.rejected,
                },
                BridgeTelemetryOutcome::ok(),
            )
        }
    }
}

fn classify_health_http_status(status: u16) -> &'static str {
    match status {
        401 => "http_401",
        403 => "http_403",
        500..=599 => "http_5xx",
        _ => "http_other",
    }
}

fn evaluate_health_ipc_outcome(
    ipc: IpcHttpOutcome,
    expected_owner: Option<&str>,
) -> (LocalBridgeStatus, Option<BridgeTelemetryOutcome>) {
    let fail = |code: &'static str| {
        (
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError),
            Some(BridgeTelemetryOutcome::error(code)),
        )
    };
    let response = match ipc {
        IpcHttpOutcome::Response(response) => response,
        IpcHttpOutcome::Error(IpcErrorKind::PipeNotFound) => {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::PipeNotFound),
                None,
            );
        }
        IpcHttpOutcome::Error(IpcErrorKind::SocketNotFound) => {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::SocketNotFound),
                None,
            );
        }
        IpcHttpOutcome::Error(IpcErrorKind::AccountChanged) => {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::AccountChanged),
                None,
            );
        }
        IpcHttpOutcome::Error(kind) => {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError),
                Some(BridgeTelemetryOutcome::from_ipc_error(kind)),
            );
        }
    };
    if response.status != 200 {
        return fail(classify_health_http_status(response.status));
    }
    let Ok(parsed) = serde_json::from_slice::<HealthResponse>(&response.body) else {
        return fail("invalid_json");
    };
    if parsed.protocol_version != Some(PROTOCOL_VERSION) || parsed.ok != Some(true) {
        return fail("protocol_mismatch");
    }
    let Some(machine_id) = parsed
        .machine_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
    else {
        return fail("missing_machine_id");
    };
    let owner_user_id = parsed
        .owner_user_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty());
    // Fail closed client-side when an authenticated account is active (covers legacy npm daemons).
    if let Some(expected_owner) = expected_owner {
        if owner_user_id.as_deref() != Some(expected_owner) {
            return fail("owner_mismatch");
        }
    }
    let install_source = parsed
        .install_source
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    (
        LocalBridgeStatus {
            available: true,
            protocol_version: Some(PROTOCOL_VERSION),
            machine_id: Some(machine_id),
            owner_user_id,
            install_source,
            unavailable_reason: None,
        },
        None,
    )
}

async fn fetch_health_outcome_for_target(
    target: &ResolvedBridgeTarget,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> (LocalBridgeStatus, Option<BridgeTelemetryOutcome>, u64) {
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::AccountChanged),
                None,
                0,
            );
        }
    }
    let token = read_bridge_token_for_target(target);
    let request = format_http_request_with_owner(
        "GET",
        "/v1/health",
        None,
        token.as_deref(),
        target.expected_owner.as_deref(),
    );
    let started = std::time::Instant::now();
    let ipc = send_ipc_http_bounded_outcome(
        &target.endpoint,
        request,
        timeout,
        MAX_RESPONSE_BYTES,
        auth_guard,
    )
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return (
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::AccountChanged),
                None,
                elapsed_ms,
            );
        }
    }
    let (status, telemetry) = evaluate_health_ipc_outcome(ipc, target.expected_owner.as_deref());
    (status, telemetry, elapsed_ms)
}

async fn fetch_health_for_target_with_guard(
    target: &ResolvedBridgeTarget,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> LocalBridgeStatus {
    let (status, telemetry, elapsed_ms) =
        fetch_health_outcome_for_target(target, timeout, auth_guard).await;
    if status.available {
        health_telemetry_budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .record_healthy();
    } else if let Some(telemetry) = telemetry {
        let allowed = health_telemetry_budget()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .allow_failure(&telemetry);
        if allowed {
            crate::native_telemetry::report_analytics_event(
                "operation",
                "native.local_bridge",
                "health",
                "ipc",
                telemetry.outcome,
                telemetry.error_code.as_deref(),
                Some(elapsed_ms),
            );
        }
    }
    status
}

#[cfg(test)]
pub(crate) async fn fetch_health_for_target(
    target: &ResolvedBridgeTarget,
    timeout: Duration,
) -> LocalBridgeStatus {
    fetch_health_for_target_with_guard(target, timeout, None).await
}

#[cfg(test)]
pub(crate) async fn fetch_health_at(endpoint: &str, timeout: Duration) -> LocalBridgeStatus {
    let target = ResolvedBridgeTarget {
        endpoint: endpoint.to_string(),
        token_path: resolve_bridge_token_path(endpoint),
        expected_owner: None,
    };
    fetch_health_for_target(&target, timeout).await
}

async fn resolve_active_bridge_target_and_status(
    timeout: Duration,
) -> Result<(ResolvedBridgeTarget, LocalBridgeStatus, String, u64), LocalBridgeUnavailableReason> {
    let (expected_owner, auth_gen) = require_active_account_snapshot()
        .map_err(|_| LocalBridgeUnavailableReason::NoActiveAccount)?;
    let target = resolve_bridge_target(Some(expected_owner.as_str()))
        .ok_or(LocalBridgeUnavailableReason::NoDataDir)?;
    let status = fetch_health_for_target_with_guard(
        &target,
        timeout,
        Some((expected_owner.as_str(), auth_gen)),
    )
    .await;
    if !status.available {
        return Err(status
            .unavailable_reason
            .unwrap_or(LocalBridgeUnavailableReason::IpcError));
    }
    ensure_active_account_unchanged(&expected_owner, auth_gen)
        .map_err(|_| LocalBridgeUnavailableReason::AccountChanged)?;
    Ok((target, status, expected_owner, auth_gen))
}

pub(crate) async fn push_wakes_for_target(
    target: &ResolvedBridgeTarget,
    machine_id: String,
    frames: Vec<serde_json::Value>,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> LocalBridgePushResult {
    let trimmed_id = machine_id.trim();
    if trimmed_id.is_empty() || frames.is_empty() || frames.len() > MAX_WAKE_FRAMES {
        return LocalBridgePushResult::undelivered();
    }
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return LocalBridgePushResult::undelivered();
        }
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
    let token = read_bridge_token_for_target(target);
    let request = format_http_request_with_owner(
        "POST",
        "/v1/wake",
        Some(&payload),
        token.as_deref(),
        target.expected_owner.as_deref(),
    );
    let started = std::time::Instant::now();
    let ipc = send_ipc_http_bounded_outcome(
        &target.endpoint,
        request,
        timeout,
        MAX_RESPONSE_BYTES,
        auth_guard,
    )
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let (result, telemetry) = evaluate_wake_ipc_outcome(ipc);
    crate::native_telemetry::report_analytics_event(
        "operation",
        "native.local_bridge",
        "wake",
        "ipc",
        telemetry.outcome,
        telemetry.error_code.as_deref(),
        Some(elapsed_ms),
    );
    result
}

#[cfg(all(test, unix))]
pub(crate) async fn push_wakes_at(
    endpoint: &str,
    machine_id: String,
    frames: Vec<serde_json::Value>,
    timeout: Duration,
) -> LocalBridgePushResult {
    let target = ResolvedBridgeTarget {
        endpoint: endpoint.to_string(),
        token_path: resolve_bridge_token_path(endpoint),
        expected_owner: None,
    };
    push_wakes_for_target(&target, machine_id, frames, timeout, None).await
}

#[tauri::command]
pub async fn daemon_local_bridge_status(window: WebviewWindow) -> Result<LocalBridgeStatus, String> {
    crate::native_command_guard::guard(&window)?;
    Ok(
        match resolve_active_bridge_target_and_status(STATUS_TIMEOUT).await {
            Ok((_, status, _, _)) => status,
            Err(reason) => LocalBridgeStatus::unavailable_with(reason),
        },
    )
}

#[tauri::command]
pub async fn daemon_local_bridge_push_wakes(
    window: WebviewWindow,
    machine_id: String,
    frames: Vec<serde_json::Value>,
) -> Result<LocalBridgePushResult, String> {
    crate::native_command_guard::guard(&window)?;
    let Ok((target, _, owner, auth_gen)) =
        resolve_active_bridge_target_and_status(STATUS_TIMEOUT).await
    else {
        return Ok(LocalBridgePushResult::undelivered());
    };
    if ensure_active_account_unchanged(&owner, auth_gen).is_err() {
        return Ok(LocalBridgePushResult::undelivered());
    }
    let result = push_wakes_for_target(
        &target,
        machine_id,
        frames,
        WAKE_TIMEOUT,
        Some((&owner, auth_gen)),
    )
    .await;
    if ensure_active_account_unchanged(&owner, auth_gen).is_err() {
        return Ok(LocalBridgePushResult::undelivered());
    }
    Ok(result)
}

fn evaluate_reprobe_ipc_outcome(
    ipc: IpcHttpOutcome,
) -> (LocalBridgeReprobeResult, BridgeTelemetryOutcome) {
    match ipc {
        IpcHttpOutcome::Error(kind) => (
            LocalBridgeReprobeResult::unavailable(),
            BridgeTelemetryOutcome::from_ipc_error(kind),
        ),
        IpcHttpOutcome::Response(response) if response.status == 404 => (
            LocalBridgeReprobeResult::unsupported(),
            BridgeTelemetryOutcome::error("http_404"),
        ),
        IpcHttpOutcome::Response(response) if response.status != 200 => (
            LocalBridgeReprobeResult::unavailable(),
            BridgeTelemetryOutcome::error(format!("http_{}", response.status)),
        ),
        IpcHttpOutcome::Response(response) => {
            let Ok(parsed) = serde_json::from_slice::<ReprobeResponse>(&response.body) else {
                return (
                    LocalBridgeReprobeResult::unavailable(),
                    BridgeTelemetryOutcome::error("invalid_response"),
                );
            };
            if parsed.ok != Some(true) {
                return (
                    LocalBridgeReprobeResult::unavailable(),
                    BridgeTelemetryOutcome::error("reprobe_failed"),
                );
            }
            (
                LocalBridgeReprobeResult {
                    ok: true,
                    healthy_count: parsed.healthy_count,
                    changed: parsed.changed,
                    unsupported: false,
                },
                BridgeTelemetryOutcome::ok(),
            )
        }
    }
}

pub(crate) async fn reprobe_runtimes_for_target(
    target: &ResolvedBridgeTarget,
    machine_id: String,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> LocalBridgeReprobeResult {
    let trimmed_id = machine_id.trim();
    if trimmed_id.is_empty() || trimmed_id.len() > 128 {
        return LocalBridgeReprobeResult::unavailable();
    }
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return LocalBridgeReprobeResult::unavailable();
        }
    }
    let Ok(payload) = serde_json::to_vec(&serde_json::json!({
        "machineId": trimmed_id,
    })) else {
        return LocalBridgeReprobeResult::unavailable();
    };
    let token = read_bridge_token_for_target(target);
    let request = format_http_request_with_owner(
        "POST",
        "/v1/runtimes/reprobe",
        Some(&payload),
        token.as_deref(),
        target.expected_owner.as_deref(),
    );
    let started = std::time::Instant::now();
    let ipc = send_ipc_http_bounded_outcome(
        &target.endpoint,
        request,
        timeout,
        MAX_RESPONSE_BYTES,
        auth_guard,
    )
    .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let (result, telemetry) = evaluate_reprobe_ipc_outcome(ipc);
    crate::native_telemetry::report_analytics_event(
        "operation",
        "native.local_bridge",
        "reprobe",
        "ipc",
        telemetry.outcome,
        telemetry.error_code.as_deref(),
        Some(elapsed_ms),
    );
    result
}

#[tauri::command]
pub async fn daemon_local_bridge_reprobe_runtimes(
    window: WebviewWindow,
    machine_id: String,
) -> Result<LocalBridgeReprobeResult, String> {
    crate::native_command_guard::guard(&window)?;
    let trimmed_id = machine_id.trim();
    if trimmed_id.is_empty() || trimmed_id.len() > 128 {
        return Ok(LocalBridgeReprobeResult::unavailable());
    }
    let Ok((target, status, owner, auth_gen)) =
        resolve_active_bridge_target_and_status(STATUS_TIMEOUT).await
    else {
        return Ok(LocalBridgeReprobeResult::unavailable());
    };
    if status.machine_id.as_deref() != Some(trimmed_id) {
        return Ok(LocalBridgeReprobeResult::unavailable());
    }
    if ensure_active_account_unchanged(&owner, auth_gen).is_err() {
        return Ok(LocalBridgeReprobeResult::unavailable());
    }
    let result = reprobe_runtimes_for_target(
        &target,
        trimmed_id.to_string(),
        REPROBE_TIMEOUT,
        Some((&owner, auth_gen)),
    )
    .await;
    if ensure_active_account_unchanged(&owner, auth_gen).is_err() {
        return Ok(LocalBridgeReprobeResult::unavailable());
    }
    Ok(result)
}

fn format_bridge_unavailable_err(reason: LocalBridgeUnavailableReason) -> String {
    match reason {
        LocalBridgeUnavailableReason::AccountChanged => "[account_changed] active account changed".to_string(),
        other => format!("[bridge_unavailable] {other:?}"),
    }
}

pub(crate) async fn owner_security_blocks_request_for_target(
    target: &ResolvedBridgeTarget,
    method: &str,
    path: &str,
    body: Option<&[u8]>,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> Result<serde_json::Value, String> {
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return Err("[account_changed] active account changed".to_string());
        }
    }
    let token = read_bridge_token_for_target(target)
        .ok_or_else(|| "[bridge_unavailable] local daemon bridge auth token unavailable".to_string())?;
    let req = format_http_request_with_owner(method, path, body, Some(&token), target.expected_owner.as_deref());
    match send_ipc_http_bounded_outcome(&target.endpoint, req, timeout, MAX_RESPONSE_BYTES, auth_guard).await {
        IpcHttpOutcome::Response(r) if r.status == 200 => serde_json::from_slice(&r.body)
            .map_err(|_| "[bridge_rejected] invalid JSON from local daemon bridge".to_string()),
        IpcHttpOutcome::Response(r) if r.status == 404 => Ok(if method == "GET" {
            serde_json::json!({ "items": [], "clearedBefore": 0, "unsupported": true })
        } else {
            serde_json::json!({ "clearedBefore": 0, "unsupported": true })
        }),
        IpcHttpOutcome::Response(r) => Err(format!(
            "[bridge_rejected] local daemon bridge rejected {path} with HTTP {}",
            r.status
        )),
        IpcHttpOutcome::Error(IpcErrorKind::AccountChanged) => {
            Err("[account_changed] active account changed".to_string())
        }
        IpcHttpOutcome::Error(_) => {
            Err("[bridge_unavailable] local daemon bridge request failed or timed out".to_string())
        }
    }
}

async fn run_owner_security_blocks_cmd(
    method: &str,
    path: &str,
    body: Option<&[u8]>,
) -> Result<serde_json::Value, String> {
    let (target, _, owner, auth_gen) = resolve_active_bridge_target_and_status(STATUS_TIMEOUT)
        .await
        .map_err(format_bridge_unavailable_err)?;
    let res = owner_security_blocks_request_for_target(
        &target,
        method,
        path,
        body,
        STATUS_TIMEOUT,
        Some((&owner, auth_gen)),
    )
    .await?;
    ensure_active_account_unchanged(&owner, auth_gen)
        .map_err(|_| "[account_changed] active account changed".to_string())?;
    Ok(res)
}

#[tauri::command]
pub async fn owner_security_blocks_list(window: WebviewWindow) -> Result<serde_json::Value, String> {
    crate::native_command_guard::guard(&window)?;
    run_owner_security_blocks_cmd("GET", "/v1/owner-security/blocks", None).await
}

#[tauri::command]
pub async fn owner_security_blocks_clear(window: WebviewWindow) -> Result<serde_json::Value, String> {
    crate::native_command_guard::guard(&window)?;
    run_owner_security_blocks_cmd("POST", "/v1/owner-security/blocks/clear", Some(b"{}")).await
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
        let prod_source = include_str!("local_bridge.rs")
            .split("mod tests {")
            .next()
            .unwrap();
        assert_eq!(
            prod_source
                .matches("crate::native_command_guard::guard(&window)?;")
                .count(),
            5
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
            "daemon_local_bridge_reprobe_runtimes",
            "owner_security_blocks_list",
            "owner_security_blocks_clear",
        ];
        let retired_commands = [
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

        for cmd in retired_commands {
            let quoted = format!("\"{cmd}\"");
            assert!(
                !build_rs.contains(&quoted),
                "build.rs still lists retired {cmd}"
            );
            assert!(
                !desktop_perms.contains(&quoted),
                "permissions/desktop-commands.toml still allows retired {cmd}"
            );
        }

        // Local bridge exposes only status and wake push; raw core:event:* and dialog:* IPC stay disabled.
        assert!(!prod_cap.contains("core:event:"));
        assert!(!dev_conf.contains("core:event:"));
        assert!(!prod_cap.contains("dialog:"));
        assert!(!dev_conf.contains("dialog:"));

        // Compiled Tauri v2 runtime authority must grant both live commands ONLY on main + https://alook.ai.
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
        for cmd in retired_commands {
            assert!(
                authority
                    .resolve_access(cmd, "main", "main", &production)
                    .is_none(),
                "compiled authority still grants retired {cmd}"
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

    #[cfg(any(unix, windows))]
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
                install_source: None,
                unavailable_reason: None,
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
        assert_eq!(
            slow_status,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
        );
        slow_handle.abort();
        let _ = std::fs::remove_file(&slow_path);

        let (bad_path, bad_handle) =
            spawn_unix_mock_server(|_req| async move { http_json(200, "not-json") }).await;
        let bad_endpoint = bad_path.to_string_lossy().into_owned();
        assert_eq!(
            fetch_health_at(&bad_endpoint, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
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
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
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
                install_source: None,
                unavailable_reason: None,
            }
        );

        handle.abort();
        let _ = std::fs::remove_file(&token_path);
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn enforces_protocol_v1_sends_expected_owner_and_fails_closed_on_owner_mismatch() {
        let (path, handle) = spawn_unix_mock_server(|req| async move {
            if req.contains("X-Alook-Expected-Owner: u_alice\r\n") {
                http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_managed1","ownerUserId":"u_alice","installSource":"managed-slot"}"#,
                )
            } else if req.contains("X-Alook-Expected-Owner: u_bob\r\n") {
                // Simulate a daemon that ignores X-Alook-Expected-Owner and returns u_alice.
                http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_legacy1","ownerUserId":"u_alice"}"#,
                )
            } else if req.contains("X-Alook-Expected-Owner: u_unsupported\r\n") {
                http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":99,"machineId":"cm_unsupported","ownerUserId":"u_unsupported"}"#,
                )
            } else {
                http_json(
                    200,
                    r#"{"ok":true,"protocolVersion":1,"machineId":"cm_missing_owner"}"#,
                )
            }
        })
        .await;

        let endpoint = path.to_string_lossy().into_owned();
        let alice_target = ResolvedBridgeTarget {
            endpoint: endpoint.clone(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };
        let alice_status = fetch_health_for_target(&alice_target, STATUS_TIMEOUT).await;
        assert_eq!(
            alice_status,
            LocalBridgeStatus {
                available: true,
                protocol_version: Some(1),
                machine_id: Some("cm_managed1".to_string()),
                owner_user_id: Some("u_alice".to_string()),
                install_source: Some("managed-slot".to_string()),
                unavailable_reason: None,
            }
        );

        // Client-side owner verification blocks Bob from accessing Alice's bridge.
        let bob_target = ResolvedBridgeTarget {
            endpoint: endpoint.clone(),
            token_path: None,
            expected_owner: Some("u_bob".to_string()),
        };
        assert_eq!(
            fetch_health_for_target(&bob_target, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
        );

        // Unsupported protocol version fails closed.
        let unsupported_target = ResolvedBridgeTarget {
            endpoint: endpoint.clone(),
            token_path: None,
            expected_owner: Some("u_unsupported".to_string()),
        };
        assert_eq!(
            fetch_health_for_target(&unsupported_target, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
        );

        // Missing ownerUserId also fails closed when expected_owner is set.
        let carol_target = ResolvedBridgeTarget {
            endpoint,
            token_path: None,
            expected_owner: Some("u_carol".to_string()),
        };
        assert_eq!(
            fetch_health_for_target(&carol_target, STATUS_TIMEOUT).await,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
        );

        handle.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn resolves_standard_bridge_v1_target_with_expected_owner() {
        let dir = std::env::temp_dir().join(format!(
            "alook-bridge-v1-{}-{}",
            std::process::id(),
            current_auth_session_generation()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let target = resolve_bridge_target_in(&dir, Some("u_alice"));
        #[cfg(windows)]
        assert_eq!(target.endpoint, windows_pipe_name_for_dir(&dir.to_string_lossy()));
        #[cfg(not(windows))]
        assert_eq!(
            target.endpoint,
            dir.join("local-bridge.sock").to_string_lossy().into_owned()
        );
        assert_eq!(target.token_path, Some(dir.join(LOCAL_BRIDGE_TOKEN_FILENAME)));
        assert_eq!(target.expected_owner.as_deref(), Some("u_alice"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    struct ActiveAccountTestGuard<'a> {
        _lock: tokio::sync::MutexGuard<'a, ()>,
    }

    impl ActiveAccountTestGuard<'_> {
        fn lock_blocking() -> Self {
            let lock = ACTIVE_ACCOUNT_TEST_LOCK.blocking_lock();
            let _ = set_active_account_user_id(None);
            Self { _lock: lock }
        }

        async fn lock_async() -> Self {
            let lock = ACTIVE_ACCOUNT_TEST_LOCK.lock().await;
            let _ = set_active_account_user_id(None);
            Self { _lock: lock }
        }
    }

    impl Drop for ActiveAccountTestGuard<'_> {
        fn drop(&mut self) {
            let _ = set_active_account_user_id(None);
        }
    }

    #[test]
    fn active_account_snapshot_fails_closed_when_empty_or_changed() {
        let _guard = ActiveAccountTestGuard::lock_blocking();
        assert!(require_active_account_snapshot().is_err());

        let gen1 = set_active_account_user_id(Some("u_alice".to_string()));
        let (owner, snap_gen) = require_active_account_snapshot().unwrap();
        assert_eq!(owner, "u_alice");
        assert_eq!(snap_gen, gen1);
        assert!(ensure_active_account_unchanged(&owner, snap_gen).is_ok());

        // Switching account invalidates prior snapshot immediately.
        let _gen2 = set_active_account_user_id(Some("u_bob".to_string()));
        assert!(ensure_active_account_unchanged(&owner, snap_gen).is_err());

        // Clearing account also fails closed.
        let _ = set_active_account_user_id(None);
        assert!(require_active_account_snapshot().is_err());

        // Matching helper rejects missing/mismatched owner or generation.
        let gen3 = set_active_account_user_id(Some("u_carol".to_string()));
        assert_eq!(
            require_matching_active_account_snapshot(Some("u_carol"), Some(gen3)).unwrap(),
            ("u_carol".to_string(), gen3)
        );
        assert!(require_matching_active_account_snapshot(None, Some(gen3)).is_err());
        assert!(require_matching_active_account_snapshot(Some("u_carol"), None).is_err());
        assert!(require_matching_active_account_snapshot(Some("u_other"), Some(gen3)).is_err());
        assert!(require_matching_active_account_snapshot(Some("u_carol"), Some(gen3 + 1)).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn push_wakes_aborts_before_writing_when_auth_generation_changes() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;
        use tokio::net::UnixListener;

        let dir = std::env::temp_dir().join(format!(
            "alook-bridge-auth-guard-{}-{}",
            std::process::id(),
            current_auth_session_generation()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("local-bridge.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let saw_bytes = Arc::new(AtomicBool::new(false));
        let saw_bytes_task = saw_bytes.clone();
        let server = tokio::spawn(async move {
            if let Ok(Ok((mut stream, _))) =
                tokio::time::timeout(Duration::from_millis(250), listener.accept()).await
            {
                let mut buf = [0u8; 64];
                if let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_millis(100), stream.read(&mut buf)).await
                {
                    if n > 0 {
                        saw_bytes_task.store(true, AtomicOrdering::SeqCst);
                    }
                }
            }
        });

        let _guard = ActiveAccountTestGuard::lock_async().await;
        let gen1 = set_active_account_user_id(Some("u_alice".to_string()));
        let target = ResolvedBridgeTarget {
            endpoint: sock.to_string_lossy().into_owned(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };
        // Simulate account switch right before async Bridge write executes.
        let _gen2 = set_active_account_user_id(Some("u_bob".to_string()));
        let res = push_wakes_for_target(
            &target,
            "cm_alice01".to_string(),
            vec![serde_json::json!({ "type": "agent:wake" })],
            Duration::from_millis(200),
            Some(("u_alice", gen1)),
        )
        .await;
        assert!(!res.delivered);
        let _ = server.await;
        assert!(!saw_bytes.load(AtomicOrdering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bridge_token_reader_rejects_oversized_and_never_falls_through_on_explicit_target() {
        let dir = std::env::temp_dir().join(format!("alook-lb-tok-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("local-bridge.sock");
        let fallback_token = dir.join(LOCAL_BRIDGE_TOKEN_FILENAME);
        std::fs::write(&fallback_token, "fallback_secret_tok\n").unwrap();

        let oversized = dir.join("oversized.token");
        std::fs::write(&oversized, "a".repeat(MAX_BRIDGE_TOKEN_BYTES + 64)).unwrap();
        assert_eq!(read_bounded_bridge_token(&oversized), None);

        let exact_max = dir.join("exact-max.token");
        let max_tok = "b".repeat(MAX_BRIDGE_TOKEN_BYTES);
        std::fs::write(&exact_max, format!("{max_tok}\r\n")).unwrap();
        assert_eq!(read_bounded_bridge_token(&exact_max), Some(max_tok));

        // Explicit token_path pointing to missing or oversized file must NOT fall through to endpoint token.
        let target_missing = ResolvedBridgeTarget {
            endpoint: sock_path.to_string_lossy().into_owned(),
            token_path: Some(dir.join("missing.token")),
            expected_owner: None,
        };
        assert_eq!(read_bridge_token_for_target(&target_missing), None);

        #[cfg(unix)]
        {
            let link_path = dir.join("link.token");
            std::os::unix::fs::symlink(&fallback_token, &link_path).unwrap();
            let target_link = ResolvedBridgeTarget {
                endpoint: sock_path.to_string_lossy().into_owned(),
                token_path: Some(link_path.clone()),
                expected_owner: None,
            };
            assert_eq!(read_bridge_token_for_target(&target_link), None);
            assert_eq!(read_bounded_bridge_token(&link_path), None);

            // Symlink at endpoint token path is also rejected.
            let ep_dir = dir.join("ep-link");
            std::fs::create_dir_all(&ep_dir).unwrap();
            std::os::unix::fs::symlink(&fallback_token, ep_dir.join(LOCAL_BRIDGE_TOKEN_FILENAME)).unwrap();
            assert_eq!(
                read_bridge_token_for_endpoint(&ep_dir.join("local-bridge.sock").to_string_lossy()),
                None
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_account_session_atomic_snapshot_never_tears_under_concurrency() {
        let _guard = ActiveAccountTestGuard::lock_blocking();
        use std::sync::{Arc, Barrier};
        let barrier = Arc::new(Barrier::new(2));
        let b2 = barrier.clone();
        let writer = std::thread::spawn(move || {
            barrier.wait();
            for i in 0..400u64 {
                let user = format!("u_user_{}", i % 4);
                let _ = set_active_account_user_id(Some(user));
            }
        });
        b2.wait();
        for _ in 0..400 {
            if let Ok((owner, gen)) = require_active_account_snapshot() {
                assert!(owner.starts_with("u_user_"));
                assert!(gen >= 2);
            }
        }
        writer.join().unwrap();
    }

    #[test]
    fn active_account_test_guard_resets_state_on_entry_drop_and_panic() {
        let result = std::panic::catch_unwind(|| {
            let _guard = ActiveAccountTestGuard::lock_blocking();
            assert!(require_active_account_snapshot().is_err());
            let _ = set_active_account_user_id(Some("u_leaked".to_string()));
            panic!("simulated test failure while holding guard");
        });
        assert!(result.is_err());

        // Subsequent acquisition must observe a clean reset state even after a prior panic.
        let _guard = ActiveAccountTestGuard::lock_blocking();
        assert!(require_active_account_snapshot().is_err());
    }

    #[tokio::test]
    async fn active_account_test_guard_async_resets_state_on_entry_and_drop() {
        {
            let _guard = ActiveAccountTestGuard::lock_async().await;
            assert!(require_active_account_snapshot().is_err());
            let _ = set_active_account_user_id(Some("u_async_leaked".to_string()));
        }
        let _guard = ActiveAccountTestGuard::lock_async().await;
        assert!(require_active_account_snapshot().is_err());
    }

    #[test]
    fn wake_timeout_allows_cold_daemon_wakes_and_telemetry_classifies_outcomes() {
        assert_eq!(WAKE_TIMEOUT, Duration::from_millis(1_500));

        let (ok_res, ok_tel) = evaluate_wake_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
            status: 200,
            body: br#"{"accepted":2,"suppressed":1,"rejected":0}"#.to_vec(),
        }));
        assert_eq!(
            ok_res,
            LocalBridgePushResult {
                delivered: true,
                accepted: 2,
                suppressed: 1,
                rejected: 0,
            }
        );
        assert_eq!(ok_tel, BridgeTelemetryOutcome::ok());

        let (to_res, to_tel) =
            evaluate_wake_ipc_outcome(IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout));
        assert_eq!(to_res, LocalBridgePushResult::undelivered());
        assert_eq!(to_tel, BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::IpcTimeout));

        let (busy_res, busy_tel) =
            evaluate_wake_ipc_outcome(IpcHttpOutcome::Error(IpcErrorKind::PipeBusyTimeout));
        assert_eq!(busy_res, LocalBridgePushResult::undelivered());
        assert_eq!(busy_tel, BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::PipeBusyTimeout));

        let (http_res, http_tel) = evaluate_wake_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
            status: 503,
            body: br#"{"error":"busy"}"#.to_vec(),
        }));
        assert_eq!(http_res, LocalBridgePushResult::undelivered());
        assert_eq!(http_tel, BridgeTelemetryOutcome::error("http_503"));

        let (tr_res, tr_tel) =
            evaluate_wake_ipc_outcome(IpcHttpOutcome::Error(IpcErrorKind::PipeOwnerRejected));
        assert_eq!(tr_res, LocalBridgePushResult::undelivered());
        assert_eq!(tr_tel, BridgeTelemetryOutcome::error("pipe_owner_rejected"));

        let (bad_res, bad_tel) = evaluate_wake_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
            status: 200,
            body: b"not-json".to_vec(),
        }));
        assert_eq!(bad_res, LocalBridgePushResult::undelivered());
        assert_eq!(bad_tel, BridgeTelemetryOutcome::error("invalid_json"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_wake_distinguishes_timeout_http_status_transport_and_slow_ok() {
        // 250ms cold daemon wake succeeds under WAKE_TIMEOUT (1,500ms), whereas 25ms times out cleanly.
        let (slow_path, slow_handle) = spawn_unix_mock_server(|_req| async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            http_json(200, r#"{"accepted":1,"suppressed":0,"rejected":0}"#)
        })
        .await;
        let slow_endpoint = slow_path.to_string_lossy().into_owned();
        let req_bytes = format_http_request("POST", "/v1/wake", Some(b"{}"), None);

        let (_, to_tel) = evaluate_wake_ipc_outcome(
            send_ipc_http_bounded_outcome(
                &slow_endpoint,
                req_bytes.clone(),
                Duration::from_millis(25),
                MAX_RESPONSE_BYTES,
                None,
            )
            .await,
        );
        assert_eq!(to_tel, BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::IpcTimeout));

        let (ok_res, ok_tel) = evaluate_wake_ipc_outcome(
            send_ipc_http_bounded_outcome(
                &slow_endpoint,
                req_bytes.clone(),
                WAKE_TIMEOUT,
                MAX_RESPONSE_BYTES,
                None,
            )
            .await,
        );
        assert!(ok_res.delivered);
        assert_eq!(ok_tel, BridgeTelemetryOutcome::ok());
        slow_handle.abort();
        let _ = std::fs::remove_file(&slow_path);

        // Non-200 HTTP reports http_<status>.
        let (err_path, err_handle) =
            spawn_unix_mock_server(|_req| async move { http_json(503, r#"{"error":"busy"}"#) }).await;
        let (_, http_tel) = evaluate_wake_ipc_outcome(
            send_ipc_http_bounded_outcome(
                &err_path.to_string_lossy(),
                req_bytes.clone(),
                WAKE_TIMEOUT,
                MAX_RESPONSE_BYTES,
                None,
            )
            .await,
        );
        assert_eq!(http_tel, BridgeTelemetryOutcome::error("http_503"));
        err_handle.abort();
        let _ = std::fs::remove_file(&err_path);

        // Missing socket preserves exact OS error classification.
        let (_, tr_tel) = evaluate_wake_ipc_outcome(
            send_ipc_http_bounded_outcome(
                "/nonexistent/alook-wake-test.sock",
                req_bytes,
                WAKE_TIMEOUT,
                MAX_RESPONSE_BYTES,
                None,
            )
            .await,
        );
        assert_eq!(tr_tel, BridgeTelemetryOutcome::error("socket_not_found"));
    }

    #[test]
    fn reprobe_timeout_and_outcome_classification_cover_ok_404_timeout_and_errors() {
        assert_eq!(REPROBE_TIMEOUT, Duration::from_secs(15));

        let (ok_res, ok_tel) = evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
            status: 200,
            body: br#"{"ok":true,"healthyCount":2,"changed":true}"#.to_vec(),
        }));
        assert_eq!(
            ok_res,
            LocalBridgeReprobeResult {
                ok: true,
                healthy_count: 2,
                changed: true,
                unsupported: false,
            }
        );
        assert_eq!(ok_tel, BridgeTelemetryOutcome::ok());

        let (n1_res, n1_tel) = evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
            status: 404,
            body: br#"{"error":"not found"}"#.to_vec(),
        }));
        assert_eq!(n1_res, LocalBridgeReprobeResult::unsupported());
        assert_eq!(n1_tel, BridgeTelemetryOutcome::error("http_404"));

        let (to_res, to_tel) =
            evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout));
        assert_eq!(to_res, LocalBridgeReprobeResult::unavailable());
        assert_eq!(to_tel, BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::IpcTimeout));

        let (owner_res, owner_tel) =
            evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Error(IpcErrorKind::PipeOwnerRejected));
        assert_eq!(owner_res, LocalBridgeReprobeResult::unavailable());
        assert_eq!(owner_tel, BridgeTelemetryOutcome::error("pipe_owner_rejected"));

        let (err_res, err_tel) =
            evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
                status: 409,
                body: br#"{"error":"machine mismatch"}"#.to_vec(),
            }));
        assert_eq!(err_res, LocalBridgeReprobeResult::unavailable());
        assert_eq!(err_tel, BridgeTelemetryOutcome::error("http_409"));

        let (bad_res, bad_tel) =
            evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
                status: 200,
                body: b"not-json".to_vec(),
            }));
        assert_eq!(bad_res, LocalBridgeReprobeResult::unavailable());
        assert_eq!(bad_tel, BridgeTelemetryOutcome::error("invalid_response"));

        let (false_res, false_tel) =
            evaluate_reprobe_ipc_outcome(IpcHttpOutcome::Response(HttpResponse {
                status: 200,
                body: br#"{"ok":false,"healthyCount":0,"changed":false}"#.to_vec(),
            }));
        assert_eq!(false_res, LocalBridgeReprobeResult::unavailable());
        assert_eq!(false_tel, BridgeTelemetryOutcome::error("reprobe_failed"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_reprobe_roundtrip_handles_ok_404_auth_and_timeout() {
        let (path, handle) = spawn_unix_mock_server(|req| async move {
            if !req.starts_with("POST /v1/runtimes/reprobe ") {
                return http_json(404, r#"{"error":"not found"}"#);
            }
            if !req.contains("Authorization: Bearer reprobe_tok_1\r\n") {
                return http_json(401, r#"{"error":"unauthorized"}"#);
            }
            if !req.contains("X-Alook-Expected-Owner: u_alice\r\n") {
                return http_json(403, r#"{"error":"owner mismatch"}"#);
            }
            let body = req.split("\r\n\r\n").nth(1).unwrap_or("");
            let parsed: serde_json::Value = serde_json::from_str(body).unwrap();
            assert_eq!(parsed.as_object().unwrap().len(), 1);
            match parsed["machineId"].as_str() {
                Some("cm_ok") => http_json(200, r#"{"ok":true,"healthyCount":2,"changed":true}"#),
                Some("cm_n1") => http_json(404, r#"{"error":"not found"}"#),
                Some("cm_slow") => {
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    http_json(200, r#"{"ok":true,"healthyCount":1,"changed":false}"#)
                }
                _ => http_json(409, r#"{"error":"machine mismatch"}"#),
            }
        })
        .await;

        let token_path = path.parent().unwrap().join(format!(
            "alook-reprobe-tok-{}.token",
            std::process::id()
        ));
        std::fs::write(&token_path, "reprobe_tok_1\n").unwrap();

        let target = ResolvedBridgeTarget {
            endpoint: path.to_string_lossy().into_owned(),
            token_path: Some(token_path.clone()),
            expected_owner: Some("u_alice".to_string()),
        };

        let ok = reprobe_runtimes_for_target(
            &target,
            "cm_ok".to_string(),
            REPROBE_TIMEOUT,
            None,
        )
        .await;
        assert_eq!(
            ok,
            LocalBridgeReprobeResult {
                ok: true,
                healthy_count: 2,
                changed: true,
                unsupported: false,
            }
        );

        let n1 = reprobe_runtimes_for_target(
            &target,
            "cm_n1".to_string(),
            REPROBE_TIMEOUT,
            None,
        )
        .await;
        assert_eq!(n1, LocalBridgeReprobeResult::unsupported());

        let timed_out = reprobe_runtimes_for_target(
            &target,
            "cm_slow".to_string(),
            Duration::from_millis(25),
            None,
        )
        .await;
        assert_eq!(timed_out, LocalBridgeReprobeResult::unavailable());

        let wrong_owner = ResolvedBridgeTarget {
            expected_owner: Some("u_bob".to_string()),
            ..target.clone()
        };
        assert_eq!(
            reprobe_runtimes_for_target(&wrong_owner, "cm_ok".to_string(), REPROBE_TIMEOUT, None)
                .await,
            LocalBridgeReprobeResult::unavailable()
        );

        assert_eq!(
            reprobe_runtimes_for_target(&target, "   ".to_string(), REPROBE_TIMEOUT, None).await,
            LocalBridgeReprobeResult::unavailable()
        );

        handle.abort();
        let _ = std::fs::remove_file(&token_path);
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reprobe_aborts_before_writing_when_auth_generation_changes() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use tokio::io::AsyncReadExt;
        use tokio::net::UnixListener;

        let dir = std::env::temp_dir().join(format!(
            "alook-reprobe-auth-guard-{}-{}",
            std::process::id(),
            current_auth_session_generation()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("local-bridge.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let saw_bytes = Arc::new(AtomicBool::new(false));
        let saw_bytes_task = saw_bytes.clone();
        let server = tokio::spawn(async move {
            if let Ok(Ok((mut stream, _))) =
                tokio::time::timeout(Duration::from_millis(250), listener.accept()).await
            {
                let mut buf = [0u8; 64];
                if let Ok(Ok(n)) =
                    tokio::time::timeout(Duration::from_millis(100), stream.read(&mut buf)).await
                {
                    if n > 0 {
                        saw_bytes_task.store(true, AtomicOrdering::SeqCst);
                    }
                }
            }
        });

        let _guard = ActiveAccountTestGuard::lock_async().await;
        let gen1 = set_active_account_user_id(Some("u_alice".to_string()));
        let target = ResolvedBridgeTarget {
            endpoint: sock.to_string_lossy().into_owned(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };
        let _gen2 = set_active_account_user_id(Some("u_bob".to_string()));
        let res = reprobe_runtimes_for_target(
            &target,
            "cm_alice01".to_string(),
            Duration::from_millis(200),
            Some(("u_alice", gen1)),
        )
        .await;
        assert_eq!(res, LocalBridgeReprobeResult::unavailable());
        let _ = server.await;
        assert!(!saw_bytes.load(AtomicOrdering::SeqCst));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn status_timeout_allows_slow_health_response_above_500ms() {
        let (path, handle) = spawn_unix_mock_server(|_req| async move {
            tokio::time::sleep(Duration::from_millis(600)).await;
            http_json(
                200,
                r#"{"ok":true,"protocolVersion":1,"machineId":"cm_slow_ok","ownerUserId":"u_alice"}"#,
            )
        })
        .await;

        let endpoint = path.to_string_lossy().into_owned();
        let status = fetch_health_at(&endpoint, STATUS_TIMEOUT).await;
        assert!(status.available);
        assert_eq!(status.machine_id.as_deref(), Some("cm_slow_ok"));
        handle.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_named_pipe_owner_verification_and_slow_health_e2e() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
        use windows::Win32::Storage::FileSystem::SECURITY_ANONYMOUS;

        static NEXT_PIPE_ID: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_PIPE_ID.fetch_add(1, Ordering::Relaxed);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();

        let owner_pipe = format!(
            r"\\.\pipe\alook-test-owner-{}-{seq}-{nonce}",
            std::process::id()
        );
        let owner_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&owner_pipe)
            .unwrap();
        let mut client_opts = ClientOptions::new();
        client_opts.security_qos_flags(SECURITY_ANONYMOUS.0);
        let client = client_opts.open(&owner_pipe).unwrap();
        assert!(
            verify_windows_pipe_owner(&client),
            "current process (including elevated BUILTIN\\Administrators token owner) must pass pipe owner verification"
        );
        drop(client);
        drop(owner_server);

        let health_pipe = format!(
            r"\\.\pipe\alook-test-health-{}-{seq}-{nonce}",
            std::process::id()
        );
        let mut health_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&health_pipe)
            .unwrap();
        let server_task = tokio::spawn(async move {
            health_server.connect().await.unwrap();
            let mut req_buf = [0u8; 4096];
            let mut total = 0usize;
            while total < req_buf.len() {
                let n = health_server.read(&mut req_buf[total..]).await.unwrap();
                if n == 0 {
                    break;
                }
                total += n;
                if req_buf[..total].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(600)).await;
            let resp = http_json(
                200,
                r#"{"ok":true,"protocolVersion":1,"machineId":"cm_win_slow_ok","ownerUserId":"u_alice"}"#,
            );
            health_server.write_all(&resp).await.unwrap();
        });

        let status = fetch_health_at(&health_pipe, STATUS_TIMEOUT).await;
        server_task.await.unwrap();
        assert!(status.available);
        assert_eq!(status.machine_id.as_deref(), Some("cm_win_slow_ok"));
        assert_eq!(status.owner_user_id.as_deref(), Some("u_alice"));
    }

    #[cfg(windows)]
    #[test]
    fn windows_pipe_owner_sid_allows_user_owner_admins_system_and_rejects_foreign_sids() {
        use std::ffi::c_void;
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::Security::{
            CreateWellKnownSid, TokenOwner, TokenUser, WinAnonymousSid,
            WinBuiltinAdministratorsSid, WinBuiltinUsersSid, WinLocalSystemSid, WinWorldSid, PSID,
            SECURITY_MAX_SID_SIZE, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER, WELL_KNOWN_SID_TYPE,
        };
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

        struct HandleGuard(HANDLE);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }

        fn make_well_known_sid(kind: WELL_KNOWN_SID_TYPE) -> Vec<u64> {
            let mut size = SECURITY_MAX_SID_SIZE;
            let mut words =
                vec![0u64; (SECURITY_MAX_SID_SIZE as usize).div_ceil(std::mem::size_of::<u64>())];
            unsafe {
                CreateWellKnownSid(
                    kind,
                    None,
                    Some(PSID(words.as_mut_ptr().cast::<c_void>())),
                    &mut size,
                )
            }
            .unwrap();
            words
        }

        fn as_psid(words: &[u64]) -> PSID {
            PSID(words.as_ptr() as *mut c_void)
        }

        let admins = make_well_known_sid(WinBuiltinAdministratorsSid);
        let local_system = make_well_known_sid(WinLocalSystemSid);
        let world = make_well_known_sid(WinWorldSid);
        let anonymous = make_well_known_sid(WinAnonymousSid);
        let builtin_users = make_well_known_sid(WinBuiltinUsersSid);

        let mut token = HANDLE::default();
        unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.unwrap();
        let _token_guard = HandleGuard(token);

        let user_words =
            read_windows_token_info_words(token, TokenUser, std::mem::size_of::<TOKEN_USER>())
                .unwrap();
        let current_user_sid = unsafe { (*(user_words.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        assert!(!current_user_sid.0.is_null());

        let owner_words =
            read_windows_token_info_words(token, TokenOwner, std::mem::size_of::<TOKEN_OWNER>())
                .unwrap();
        let current_owner_sid = unsafe { (*(owner_words.as_ptr().cast::<TOKEN_OWNER>())).Owner };
        assert!(!current_owner_sid.0.is_null());

        assert!(is_allowed_windows_pipe_owner_sid(
            current_user_sid,
            current_user_sid,
            None
        ));
        assert!(is_allowed_windows_pipe_owner_sid(
            current_owner_sid,
            as_psid(&world),
            Some(current_owner_sid)
        ));
        assert!(is_allowed_windows_pipe_owner_sid(
            as_psid(&admins),
            current_user_sid,
            None
        ));
        assert!(is_allowed_windows_pipe_owner_sid(
            as_psid(&local_system),
            current_user_sid,
            None
        ));

        for denied in [
            as_psid(&world),
            as_psid(&anonymous),
            as_psid(&builtin_users),
            PSID::default(),
        ] {
            assert!(
                !is_allowed_windows_pipe_owner_sid(
                    denied,
                    current_user_sid,
                    Some(current_owner_sid)
                ),
                "unexpectedly allowed foreign or null SID"
            );
        }

        // Exercise the TokenOwner match branch with a non-privileged SID distinct from TokenUser.
        assert!(!is_allowed_windows_pipe_owner_sid(
            as_psid(&builtin_users),
            as_psid(&world),
            Some(as_psid(&anonymous))
        ));
        assert!(is_allowed_windows_pipe_owner_sid(
            as_psid(&builtin_users),
            as_psid(&world),
            Some(as_psid(&builtin_users))
        ));
    }

    #[test]
    fn windows_pipe_path_validator_allows_only_local_named_pipes() {
        let generated = windows_pipe_name_for_dir(r"C:\Users\alice\.alook\daemon");
        assert!(is_valid_local_windows_pipe_path(&generated));
        assert!(is_valid_local_windows_pipe_path(r"\\.\PIPE\alook-daemon-bridge-1234"));
        for rejected in [
            "",
            r"\\.\pipe\",
            r"\\evil-host\pipe\alook-daemon-bridge-1234",
            r"\\127.0.0.1\pipe\alook-daemon-bridge-1234",
            r"\\.\pipe\sub\nested",
            r"\\.\pipe\sub/nested",
            "\\\\.\\pipe\\bad\0name",
            "\\\\.\\pipe\\bad\nname",
            &format!(r"\\.\pipe\{}", "a".repeat(241)),
        ] {
            assert!(
                !is_valid_local_windows_pipe_path(rejected),
                "unexpectedly accepted pipe path: {rejected:?}"
            );
        }
    }

    #[test]
    fn health_ipc_outcome_suppresses_expected_absent_or_ok_and_reports_real_anomalies() {
        // Expected steady-state and daemon-absent outcomes must never burn session analytics quota.
        let (ok_status, ok_tel) = evaluate_health_ipc_outcome(
            IpcHttpOutcome::Response(HttpResponse {
                status: 200,
                body: br#"{"ok":true,"protocolVersion":1,"machineId":"cm_ok","ownerUserId":"u_alice"}"#
                    .to_vec(),
            }),
            Some("u_alice"),
        );
        assert!(ok_status.available);
        assert_eq!(ok_tel, None);

        for (suppressed, expected_reason) in [
            (IpcErrorKind::PipeNotFound, LocalBridgeUnavailableReason::PipeNotFound),
            (IpcErrorKind::SocketNotFound, LocalBridgeUnavailableReason::SocketNotFound),
            (IpcErrorKind::AccountChanged, LocalBridgeUnavailableReason::AccountChanged),
        ] {
            let (status, tel) =
                evaluate_health_ipc_outcome(IpcHttpOutcome::Error(suppressed), Some("u_alice"));
            assert_eq!(status, LocalBridgeStatus::unavailable_with(expected_reason));
            assert_eq!(tel, None, "expected suppression for {suppressed:?}");
        }

        // All real IPC/HTTP/protocol anomalies emit bounded 0-PII analytics slugs.
        let error_cases: Vec<(IpcHttpOutcome, Option<&str>, &str, &str)> = vec![
            (IpcHttpOutcome::Error(IpcErrorKind::PipeOwnerRejected), None, "error", "pipe_owner_rejected"),
            (IpcHttpOutcome::Error(IpcErrorKind::PipeAccessDenied), None, "error", "pipe_access_denied"),
            (IpcHttpOutcome::Error(IpcErrorKind::PipeBusyTimeout), None, "timeout", "pipe_busy_timeout"),
            (IpcHttpOutcome::Error(IpcErrorKind::PipeInvalidPath), None, "error", "pipe_invalid_path"),
            (IpcHttpOutcome::Error(IpcErrorKind::SocketConnRefused), None, "error", "socket_conn_refused"),
            (IpcHttpOutcome::Error(IpcErrorKind::SocketPermDenied), None, "error", "socket_perm_denied"),
            (IpcHttpOutcome::Error(IpcErrorKind::IoError), None, "error", "io_error"),
            (IpcHttpOutcome::Error(IpcErrorKind::InvalidHttp), None, "error", "invalid_http"),
            (IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout), None, "timeout", "ipc_timeout"),
            (IpcHttpOutcome::Response(HttpResponse { status: 401, body: Vec::new() }), None, "error", "http_401"),
            (IpcHttpOutcome::Response(HttpResponse { status: 403, body: Vec::new() }), None, "error", "http_403"),
            (IpcHttpOutcome::Response(HttpResponse { status: 503, body: Vec::new() }), None, "error", "http_5xx"),
            (IpcHttpOutcome::Response(HttpResponse { status: 418, body: Vec::new() }), None, "error", "http_other"),
            (IpcHttpOutcome::Response(HttpResponse { status: 200, body: b"not-json".to_vec() }), None, "error", "invalid_json"),
            (
                IpcHttpOutcome::Response(HttpResponse {
                    status: 200,
                    body: br#"{"ok":true,"protocolVersion":2,"machineId":"cm_1"}"#.to_vec(),
                }),
                None,
                "error",
                "protocol_mismatch",
            ),
            (
                IpcHttpOutcome::Response(HttpResponse {
                    status: 200,
                    body: br#"{"ok":true,"protocolVersion":1,"machineId":"   "}"#.to_vec(),
                }),
                None,
                "error",
                "missing_machine_id",
            ),
            (
                IpcHttpOutcome::Response(HttpResponse {
                    status: 200,
                    body: br#"{"ok":true,"protocolVersion":1,"machineId":"cm_1","ownerUserId":"u_bob"}"#.to_vec(),
                }),
                Some("u_alice"),
                "error",
                "owner_mismatch",
            ),
        ];
        for (ipc, expected_owner, expected_outcome, expected_code) in error_cases {
            let (status, tel) = evaluate_health_ipc_outcome(ipc, expected_owner);
            assert_eq!(
                status,
                LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::IpcError)
            );
            assert_eq!(
                tel,
                Some(BridgeTelemetryOutcome {
                    outcome: expected_outcome,
                    error_code: Some(std::borrow::Cow::Borrowed(expected_code)),
                })
            );
            assert_eq!(
                crate::native_telemetry::sanitize_analytics_slug(expected_code),
                expected_code
            );
        }
    }

    #[test]
    fn health_telemetry_budget_bounds_steady_state_failures_and_protects_session_quota() {
        // Sustained 50x identical failure emits only once until health recovers, and at most 2x per key.
        let mut budget = HealthTelemetryBudget::default();
        let err_403 = BridgeTelemetryOutcome::error("http_403");
        let first_streak = (0..50).filter(|_| budget.allow_failure(&err_403)).count();
        assert_eq!(first_streak, 1);

        budget.record_healthy();
        let second_streak = (0..50).filter(|_| budget.allow_failure(&err_403)).count();
        assert_eq!(second_streak, 1);

        budget.record_healthy();
        assert!(!budget.allow_failure(&err_403), "per-key cap of 2 must block 3rd report");

        // Across distinct failure codes, total session health reports never exceed 4.
        let mut multi = HealthTelemetryBudget::default();
        let mut allowed_total = 0usize;
        for code in [
            "http_403",
            "owner_mismatch",
            "socket_conn_refused",
            "http_401",
            "ipc_timeout",
            "pipe_owner_rejected",
        ] {
            let outcome = BridgeTelemetryOutcome::error(code);
            allowed_total += (0..50).filter(|_| multi.allow_failure(&outcome)).count();
        }
        assert_eq!(allowed_total, HEALTH_TELEMETRY_MAX_TOTAL);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn health_probe_auth_guard_suppresses_account_switch_races_without_telemetry() {
        let _guard = ActiveAccountTestGuard::lock_async().await;
        let gen1 = set_active_account_user_id(Some("u_alice".to_string()));
        let (path, handle) = spawn_unix_mock_server(|_req| async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            http_json(403, r#"{"error":"owner_mismatch"}"#)
        })
        .await;
        let target = ResolvedBridgeTarget {
            endpoint: path.to_string_lossy().into_owned(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };

        // 1. Mid-flight account switch suppresses spurious http_403 / owner_mismatch telemetry.
        let switch_task = tokio::spawn(async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            set_active_account_user_id(Some("u_bob".to_string()))
        });
        let (status, tel, _) =
            fetch_health_outcome_for_target(&target, STATUS_TIMEOUT, Some(("u_alice", gen1)))
                .await;
        let gen2 = switch_task.await.unwrap();
        assert_eq!(
            status,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::AccountChanged)
        );
        assert_eq!(tel, None);

        // 2. Stale auth_guard aborts before IPC with AccountChanged and emits zero health telemetry.
        let stale_ipc = send_ipc_http_bounded_outcome(
            &target.endpoint,
            format_http_request("GET", "/v1/health", None, None),
            STATUS_TIMEOUT,
            MAX_RESPONSE_BYTES,
            Some(("u_alice", gen1)),
        )
        .await;
        assert!(matches!(
            stale_ipc,
            IpcHttpOutcome::Error(IpcErrorKind::AccountChanged)
        ));
        let (stale_status, stale_tel, _) =
            fetch_health_outcome_for_target(&target, STATUS_TIMEOUT, Some(("u_alice", gen1)))
                .await;
        assert_eq!(
            stale_status,
            LocalBridgeStatus::unavailable_with(LocalBridgeUnavailableReason::AccountChanged)
        );
        assert_eq!(stale_tel, None);
        assert!(gen2 > gen1);

        handle.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn unavailable_reason_serializes_closed_snake_case_and_omits_when_available() {
        let healthy = LocalBridgeStatus {
            available: true,
            protocol_version: Some(1),
            machine_id: Some("cm_ok".to_string()),
            owner_user_id: Some("u_alice".to_string()),
            install_source: None,
            unavailable_reason: None,
        };
        let healthy_json = serde_json::to_value(&healthy).unwrap();
        assert!(healthy_json.get("unavailableReason").is_none());

        for (reason, expected_wire) in [
            (LocalBridgeUnavailableReason::NoActiveAccount, "no_active_account"),
            (LocalBridgeUnavailableReason::NoDataDir, "no_data_dir"),
            (LocalBridgeUnavailableReason::PipeNotFound, "pipe_not_found"),
            (LocalBridgeUnavailableReason::SocketNotFound, "socket_not_found"),
            (LocalBridgeUnavailableReason::AccountChanged, "account_changed"),
            (LocalBridgeUnavailableReason::IpcError, "ipc_error"),
        ] {
            let status = LocalBridgeStatus::unavailable_with(reason);
            let json = serde_json::to_value(&status).unwrap();
            assert_eq!(json["available"], false);
            assert_eq!(json["unavailableReason"], expected_wire);
            let decoded: LocalBridgeStatus = serde_json::from_value(json).unwrap();
            assert_eq!(decoded, status);
        }
    }

    #[tokio::test]
    async fn resolve_active_bridge_target_and_status_reports_no_active_account() {
        let _guard = ActiveAccountTestGuard::lock_async().await;
        assert_eq!(
            resolve_active_bridge_target_and_status(STATUS_TIMEOUT).await,
            Err(LocalBridgeUnavailableReason::NoActiveAccount)
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_ipc_classifies_not_found_conn_refused_invalid_http_and_timeout() {
        let req = format_http_request("GET", "/v1/health", None, None);

        // 1. Missing socket -> SocketNotFound (suppressed in health telemetry).
        let not_found = send_ipc_http_bounded_outcome(
            "/nonexistent/alook-health-not-found.sock",
            req.clone(),
            Duration::from_millis(100),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        assert!(matches!(not_found, IpcHttpOutcome::Error(IpcErrorKind::SocketNotFound)));
        assert_eq!(evaluate_health_ipc_outcome(not_found, None).1, None);

        // 2. Stale socket file with closed listener -> SocketConnRefused.
        let stale_path = std::env::temp_dir().join(format!(
            "alook-lb-stale-{}-{}.sock",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_file(&stale_path);
        drop(tokio::net::UnixListener::bind(&stale_path).unwrap());
        let refused = send_ipc_http_bounded_outcome(
            &stale_path.to_string_lossy(),
            req.clone(),
            Duration::from_millis(100),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        let _ = std::fs::remove_file(&stale_path);
        assert!(matches!(refused, IpcHttpOutcome::Error(IpcErrorKind::SocketConnRefused)));
        assert_eq!(
            evaluate_health_ipc_outcome(refused, None).1,
            Some(BridgeTelemetryOutcome::error("socket_conn_refused"))
        );

        // 3. Malformed HTTP bytes -> InvalidHttp.
        let (bad_path, bad_handle) =
            spawn_unix_mock_server(|_req| async move { b"not-valid-http".to_vec() }).await;
        let bad_http = send_ipc_http_bounded_outcome(
            &bad_path.to_string_lossy(),
            req,
            Duration::from_millis(200),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        bad_handle.abort();
        let _ = std::fs::remove_file(&bad_path);
        assert!(matches!(bad_http, IpcHttpOutcome::Error(IpcErrorKind::InvalidHttp)));
        assert_eq!(
            evaluate_health_ipc_outcome(bad_http, None).1,
            Some(BridgeTelemetryOutcome::error("invalid_http"))
        );

        // 4. Real 401, owner mismatch, protocol mismatch, and timeout.
        let (status_path, status_handle) = spawn_unix_mock_server(|raw| async move {
            if raw.contains("X-Alook-Expected-Owner: u_unauth\r\n") {
                return http_json(401, r#"{"error":"unauthorized"}"#);
            }
            if raw.contains("X-Alook-Expected-Owner: u_proto\r\n") {
                return http_json(200, r#"{"ok":true,"protocolVersion":99,"machineId":"cm_1"}"#);
            }
            if raw.contains("X-Alook-Expected-Owner: u_slow\r\n") {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            http_json(
                200,
                r#"{"ok":true,"protocolVersion":1,"machineId":"cm_1","ownerUserId":"u_alice"}"#,
            )
        })
        .await;
        let ep = status_path.to_string_lossy().into_owned();
        for (owner, check_owner, timeout, expected) in [
            ("u_unauth", Some("u_unauth"), STATUS_TIMEOUT, BridgeTelemetryOutcome::error("http_401")),
            ("u_proto", None, STATUS_TIMEOUT, BridgeTelemetryOutcome::error("protocol_mismatch")),
            ("u_bob", Some("u_bob"), STATUS_TIMEOUT, BridgeTelemetryOutcome::error("owner_mismatch")),
            ("u_slow", None, Duration::from_millis(30), BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::IpcTimeout)),
        ] {
            let ipc = send_ipc_http_bounded_outcome(
                &ep,
                format_http_request_with_owner("GET", "/v1/health", None, None, Some(owner)),
                timeout,
                MAX_RESPONSE_BYTES,
                None,
            )
            .await;
            assert_eq!(evaluate_health_ipc_outcome(ipc, check_owner).1, Some(expected));
        }

        status_handle.abort();
        let _ = std::fs::remove_file(&status_path);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_named_pipe_ipc_classifies_not_found_busy_timeout_invalid_http_and_ipc_timeout()
    {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};

        static NEXT_ERR_PIPE_ID: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_ERR_PIPE_ID.fetch_add(1, Ordering::Relaxed);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let req = format_http_request("GET", "/v1/health", None, None);

        // 1. Invalid pipe path -> PipeInvalidPath.
        let invalid = send_ipc_http_bounded_outcome(
            r"\\evil-host\pipe\bad",
            req.clone(),
            Duration::from_millis(100),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        assert!(matches!(invalid, IpcHttpOutcome::Error(IpcErrorKind::PipeInvalidPath)));

        // 2. Absent pipe -> PipeNotFound (suppressed in health telemetry).
        let missing_pipe = format!(r"\\.\pipe\alook-test-missing-{}-{seq}-{nonce}", std::process::id());
        let not_found = send_ipc_http_bounded_outcome(
            &missing_pipe,
            req.clone(),
            Duration::from_millis(100),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        assert!(matches!(not_found, IpcHttpOutcome::Error(IpcErrorKind::PipeNotFound)));
        assert_eq!(evaluate_health_ipc_outcome(not_found, None).1, None);

        // 3. Single-instance pipe held open -> ERROR_PIPE_BUSY loop times out as PipeBusyTimeout.
        let busy_pipe = format!(r"\\.\pipe\alook-test-busy-{}-{seq}-{nonce}", std::process::id());
        let _busy_server = ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .create(&busy_pipe)
            .unwrap();
        let _busy_holder = ClientOptions::new().open(&busy_pipe).unwrap();
        let busy_outcome = send_ipc_http_bounded_outcome(
            &busy_pipe,
            req.clone(),
            Duration::from_millis(40),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        assert!(matches!(busy_outcome, IpcHttpOutcome::Error(IpcErrorKind::PipeBusyTimeout)));
        assert_eq!(
            evaluate_health_ipc_outcome(busy_outcome, None).1,
            Some(BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::PipeBusyTimeout))
        );

        // 4. Connected pipe returning non-HTTP bytes -> InvalidHttp.
        let bad_pipe = format!(r"\\.\pipe\alook-test-badhttp-{}-{seq}-{nonce}", std::process::id());
        let mut bad_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&bad_pipe)
            .unwrap();
        let bad_task = tokio::spawn(async move {
            bad_server.connect().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = bad_server.read(&mut req_buf).await;
            let _ = bad_server.write_all(b"not-valid-http").await;
        });
        let bad_http = send_ipc_http_bounded_outcome(
            &bad_pipe,
            req.clone(),
            Duration::from_millis(1_500),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        bad_task.await.unwrap();
        assert!(matches!(bad_http, IpcHttpOutcome::Error(IpcErrorKind::InvalidHttp)));

        // 5. Connected pipe stalling past deadline -> IpcTimeout (distinct from PipeBusyTimeout).
        let slow_pipe = format!(r"\\.\pipe\alook-test-slow-{}-{seq}-{nonce}", std::process::id());
        let mut slow_server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&slow_pipe)
            .unwrap();
        let slow_task = tokio::spawn(async move {
            slow_server.connect().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = slow_server.read(&mut req_buf).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        });
        let ipc_timeout = send_ipc_http_bounded_outcome(
            &slow_pipe,
            req,
            Duration::from_millis(150),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        slow_task.await.unwrap();
        assert!(matches!(ipc_timeout, IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout)));
        assert_eq!(
            evaluate_health_ipc_outcome(ipc_timeout, None).1,
            Some(BridgeTelemetryOutcome::from_ipc_error(IpcErrorKind::IpcTimeout))
        );

        // 6. ERROR_PIPE_BUSY -> release & connect -> read stall must reset busy flag and report IpcTimeout.
        let reset_pipe = format!(r"\\.\pipe\alook-test-reset-{}-{seq}-{nonce}", std::process::id());
        let mut reset_server = ServerOptions::new()
            .first_pipe_instance(true)
            .max_instances(1)
            .create(&reset_pipe)
            .unwrap();
        let reset_holder = ClientOptions::new().open(&reset_pipe).unwrap();
        let reset_task = tokio::spawn(async move {
            reset_server.connect().await.unwrap();
            tokio::time::sleep(Duration::from_millis(35)).await;
            drop(reset_holder);
            reset_server.disconnect().unwrap();
            reset_server.connect().await.unwrap();
            let mut req_buf = [0u8; 512];
            let _ = reset_server.read(&mut req_buf).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        });
        let busy_then_stall = send_ipc_http_bounded_outcome(
            &reset_pipe,
            format_http_request("GET", "/v1/health", None, None),
            Duration::from_millis(200),
            MAX_RESPONSE_BYTES,
            None,
        )
        .await;
        reset_task.await.unwrap();
        assert!(matches!(
            busy_then_stall,
            IpcHttpOutcome::Error(IpcErrorKind::IpcTimeout)
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn owner_security_blocks_bridge_list_and_clear_roundtrip() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        let dir = PathBuf::from("/tmp").join(format!(
            "asb-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .subsec_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let sock_path = dir.join("b.sock");
        let token_path = dir.join("local-bridge.token");
        std::fs::write(&token_path, "sec-test-token\n").unwrap();

        let listener = UnixListener::bind(&sock_path).unwrap();
        let server_task = tokio::spawn(async move {
            let mut seen = Vec::new();
            for i in 0..5 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let reply = if i == 0 && req.starts_with("GET /v1/owner-security/blocks HTTP/1.1\r\n") {
                    let body = serde_json::json!({
                        "items": [{
                            "eventId": "blk_1",
                            "occurredAt": 1_760_000_000_000_u64,
                            "machineId": "cm_1",
                            "machineLabel": "Mac",
                            "category": "message",
                            "hint": "device_reapproval",
                            "count": 1,
                            "referenceId": "blk_abc123"
                        }],
                        "clearedBefore": 0
                    })
                    .to_string();
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    )
                } else if i == 1 && req.starts_with("POST /v1/owner-security/blocks/clear HTTP/1.1\r\n") {
                    let body = r#"{"clearedBefore":1760000005000}"#;
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    )
                } else if i == 2 || i == 3 {
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}".to_string()
                } else {
                    "HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\n{}".to_string()
                };
                seen.push(req);
                let _ = stream.write_all(reply.as_bytes()).await;
            }
            seen
        });

        let target = ResolvedBridgeTarget {
            endpoint: sock_path.to_string_lossy().to_string(),
            token_path: Some(token_path),
            expected_owner: Some("u_owner".to_string()),
        };

        let listed = owner_security_blocks_request_for_target(
            &target, "GET", "/v1/owner-security/blocks", None, Duration::from_millis(1_500), None,
        ).await.unwrap();
        assert_eq!(listed["items"][0]["eventId"], "blk_1");
        assert_eq!(listed["clearedBefore"], 0);

        let cleared = owner_security_blocks_request_for_target(
            &target, "POST", "/v1/owner-security/blocks/clear", Some(b"{}"), Duration::from_millis(1_500), None,
        ).await.unwrap();
        assert_eq!(cleared["clearedBefore"], 1_760_000_005_000_u64);

        // P1-1: HTTP 404 from an N daemon degrades gracefully with unsupported: true
        let list_404 = owner_security_blocks_request_for_target(
            &target, "GET", "/v1/owner-security/blocks", None, Duration::from_millis(1_500), None,
        ).await.unwrap();
        assert_eq!(list_404, serde_json::json!({ "items": [], "clearedBefore": 0, "unsupported": true }));

        let clear_404 = owner_security_blocks_request_for_target(
            &target, "POST", "/v1/owner-security/blocks/clear", Some(b"{}"), Duration::from_millis(1_500), None,
        ).await.unwrap();
        assert_eq!(clear_404, serde_json::json!({ "clearedBefore": 0, "unsupported": true }));

        let rejected = owner_security_blocks_request_for_target(
            &target, "DELETE", "/v1/owner-security/blocks", None, Duration::from_millis(1_500), None,
        ).await;
        assert!(rejected.unwrap_err().contains("[bridge_rejected]"));

        // P1-1: Preserve [account_changed] for both LocalBridgeUnavailableReason and IpcErrorKind / stale guard
        let account_changed_err =
            format_bridge_unavailable_err(LocalBridgeUnavailableReason::AccountChanged);
        assert!(account_changed_err.starts_with("[account_changed]"));
        let socket_missing_err =
            format_bridge_unavailable_err(LocalBridgeUnavailableReason::SocketNotFound);
        assert!(socket_missing_err.starts_with("[bridge_unavailable]"));
        let stale_guard = owner_security_blocks_request_for_target(
            &target,
            "GET",
            "/v1/owner-security/blocks",
            None,
            Duration::from_millis(1_500),
            Some(("other_owner", 999_999)),
        )
        .await;
        assert!(stale_guard.unwrap_err().starts_with("[account_changed]"));

        let seen = server_task.await.unwrap();
        assert!(seen[0].contains("Authorization: Bearer sec-test-token\r\n"));
        assert!(seen[0].contains("X-Alook-Expected-Owner: u_owner\r\n"));
        assert!(seen[1].starts_with("POST /v1/owner-security/blocks/clear HTTP/1.1\r\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
