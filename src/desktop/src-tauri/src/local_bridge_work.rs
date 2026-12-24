use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{ipc::Channel, AppHandle, Manager};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

use crate::local_bridge::{
    current_auth_session_generation, ensure_active_account_unchanged, fetch_health_for_target,
    format_http_request_with_owner, read_bridge_token_for_target, send_ipc_http_bounded,
    ResolvedBridgeTarget, EXPECTED_OWNER_HEADER,
};

pub(crate) const WORK_COMMAND_TIMEOUT: Duration = Duration::from_millis(2_500);
const WORK_SSE_HEALTH_TIMEOUT: Duration = Duration::from_millis(500);
const WORK_SSE_HEADER_TIMEOUT: Duration = Duration::from_secs(2);
const WORK_SSE_READ_IDLE_TIMEOUT: Duration = Duration::from_secs(45);
const WORK_MAX_REQUEST_BYTES: usize = 262_144;
const WORK_MAX_RESPONSE_BYTES: usize = 1_048_576;
const WORK_MAX_SSE_HEADER_BYTES: usize = 16_384;
const WORK_MAX_SSE_EVENT_BYTES: usize = 1_048_576;
const WORK_MAX_CHUNK_SIZE_LINE_BYTES: usize = 256;
const WORK_MAX_PATH_BYTES: usize = 512;
const WORK_SSE_BACKOFF_INITIAL_MS: u64 = 250;
const WORK_SSE_BACKOFF_MAX_MS: u64 = 5_000;
const WORK_SSE_MIN_HEALTHY_DURATION: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LocalBridgeWorkStreamEvent {
    Frame { frame: serde_json::Value },
    State { connected: bool },
}

const ALLOWED_POST_PATHS: &[&str] = &[
    "/v1/work/send",
    "/v1/work/steer",
    "/v1/work/respond",
    "/v1/work/stop",
    "/v1/work/check-cwd",
    "/v1/work/ack-sync",
    "/v1/work/cancel-unsynced",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalBridgeWorkCommandResult {
    pub ok: bool,
    pub status: u16,
    pub body: serde_json::Value,
}

impl LocalBridgeWorkCommandResult {
    pub(crate) fn unreachable() -> Self {
        Self {
            ok: false,
            status: 0,
            body: serde_json::Value::Null,
        }
    }
}

fn contains_forbidden_encoded_sequence(lower: &str) -> bool {
    lower.contains("%2e")
        || lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%0d")
        || lower.contains("%0a")
        || lower.contains("%00")
}

fn is_safe_query_value(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
            continue;
        }
        if !(b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'~')) {
            return false;
        }
        i += 1;
    }
    true
}

pub(crate) fn validate_work_request(
    path: &str,
    method: Option<&str>,
    has_body: bool,
) -> Result<(&'static str, String), String> {
    if path.is_empty() || path.len() > WORK_MAX_PATH_BYTES {
        return Err("invalid_work_path".to_string());
    }
    if path
        .bytes()
        .any(|b| b <= 0x20 || b == 0x7f || b == b'#' || b == b'\\')
        || path.contains("..")
    {
        return Err("invalid_work_path".to_string());
    }
    let lower = path.to_ascii_lowercase();
    if contains_forbidden_encoded_sequence(&lower) {
        return Err("invalid_work_path".to_string());
    }

    let resolved_method: &'static str = match method {
        Some(raw) => match raw.trim().to_ascii_uppercase().as_str() {
            "GET" => "GET",
            "POST" => "POST",
            _ => return Err("invalid_work_method".to_string()),
        },
        None => {
            if has_body {
                "POST"
            } else {
                "GET"
            }
        }
    };

    let (pathname, query) = match path.split_once('?') {
        Some((p, q)) => {
            if q.contains('?') {
                return Err("invalid_work_path".to_string());
            }
            (p, Some(q))
        }
        None => (path, None),
    };

    if ALLOWED_POST_PATHS.contains(&pathname) {
        if resolved_method != "POST" {
            return Err("invalid_work_method".to_string());
        }
        if query.is_some() {
            return Err("invalid_work_path".to_string());
        }
        return Ok(("POST", path.to_string()));
    }

    if pathname == "/v1/work/snapshot" {
        if resolved_method != "GET" || has_body {
            return Err("invalid_work_method".to_string());
        }
        let Some(q) = query else {
            return Err("invalid_work_query".to_string());
        };
        let mut saw_channel = false;
        let mut saw_machine = false;
        for pair in q.split('&') {
            let Some((k, v)) = pair.split_once('=') else {
                return Err("invalid_work_query".to_string());
            };
            if !is_safe_query_value(v) {
                return Err("invalid_work_query".to_string());
            }
            match k {
                "channelId" if !saw_channel => saw_channel = true,
                "machineId" if !saw_machine => saw_machine = true,
                _ => return Err("invalid_work_query".to_string()),
            }
        }
        if !saw_channel || !saw_machine {
            return Err("invalid_work_query".to_string());
        }
        return Ok(("GET", path.to_string()));
    }

    Err("work_path_not_allowed".to_string())
}

pub(crate) async fn execute_work_command_for_target(
    target: &ResolvedBridgeTarget,
    path: &str,
    method: Option<&str>,
    body: Option<serde_json::Value>,
    timeout: Duration,
    auth_guard: Option<(&str, u64)>,
) -> Result<LocalBridgeWorkCommandResult, String> {
    let (resolved_method, validated_path) = validate_work_request(path, method, body.is_some())?;
    if let Some((owner, generation)) = auth_guard {
        if ensure_active_account_unchanged(owner, generation).is_err() {
            return Ok(LocalBridgeWorkCommandResult::unreachable());
        }
    }
    let payload = match body {
        Some(val) => {
            let bytes = serde_json::to_vec(&val).map_err(|_| "invalid_work_body".to_string())?;
            if bytes.len() > WORK_MAX_REQUEST_BYTES {
                return Ok(LocalBridgeWorkCommandResult {
                    ok: false,
                    status: 413,
                    body: serde_json::json!({ "error": "payload too large" }),
                });
            }
            Some(bytes)
        }
        None => None,
    };

    let token = read_bridge_token_for_target(target);
    let request = format_http_request_with_owner(
        resolved_method,
        &validated_path,
        payload.as_deref(),
        token.as_deref(),
        target.expected_owner.as_deref(),
    );
    let started = std::time::Instant::now();
    let Some(response) = send_ipc_http_bounded(
        &target.endpoint,
        request,
        timeout,
        WORK_MAX_RESPONSE_BYTES,
        auth_guard,
    )
    .await
    else {
        crate::native_telemetry::report_analytics_event("operation", "native.local_bridge", "work_cmd", "ipc", "error", Some("unreachable"), Some(started.elapsed().as_millis() as u64));
        return Ok(LocalBridgeWorkCommandResult::unreachable());
    };
    let parsed_body =
        serde_json::from_slice::<serde_json::Value>(&response.body).unwrap_or(serde_json::Value::Null);
    Ok(LocalBridgeWorkCommandResult {
        ok: (200..300).contains(&response.status),
        status: response.status,
        body: parsed_body,
    })
}

#[cfg(all(test, unix))]
pub(crate) async fn execute_work_command_at(
    endpoint: &str,
    path: &str,
    method: Option<&str>,
    body: Option<serde_json::Value>,
    timeout: Duration,
) -> Result<LocalBridgeWorkCommandResult, String> {
    let target = ResolvedBridgeTarget {
        endpoint: endpoint.to_string(),
        token_path: None,
        expected_owner: None,
    };
    execute_work_command_for_target(&target, path, method, body, timeout, None).await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChunkedState {
    ReadingSize,
    ReadingData { remaining: usize },
    ReadingDataCr,
    ReadingDataLf,
    Finished,
}

pub(crate) struct ChunkedStreamDecoder {
    state: ChunkedState,
    line_buf: Vec<u8>,
}

impl ChunkedStreamDecoder {
    pub(crate) fn new() -> Self {
        Self {
            state: ChunkedState::ReadingSize,
            line_buf: Vec::new(),
        }
    }

    pub(crate) fn feed(&mut self, bytes: &[u8], out: &mut Vec<u8>) -> Result<bool, ()> {
        let mut idx = 0usize;
        while idx < bytes.len() {
            match self.state {
                ChunkedState::Finished => return Ok(true),
                ChunkedState::ReadingSize => {
                    let b = bytes[idx];
                    idx += 1;
                    self.line_buf.push(b);
                    if self.line_buf.len() > WORK_MAX_CHUNK_SIZE_LINE_BYTES {
                        return Err(());
                    }
                    if self.line_buf.ends_with(b"\r\n") {
                        let line = &self.line_buf[..self.line_buf.len() - 2];
                        let size_str = std::str::from_utf8(line).map_err(|_| ())?;
                        let size_hex = size_str.split(';').next().ok_or(())?.trim();
                        if size_hex.is_empty() || !size_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                            return Err(());
                        }
                        let size = usize::from_str_radix(size_hex, 16).map_err(|_| ())?;
                        self.line_buf.clear();
                        if size > WORK_MAX_SSE_EVENT_BYTES {
                            return Err(());
                        }
                        if size == 0 {
                            self.state = ChunkedState::Finished;
                            return Ok(true);
                        }
                        self.state = ChunkedState::ReadingData { remaining: size };
                    }
                }
                ChunkedState::ReadingData { remaining } => {
                    let avail = bytes.len() - idx;
                    let take = avail.min(remaining);
                    out.extend_from_slice(&bytes[idx..idx + take]);
                    idx += take;
                    let left = remaining - take;
                    if left == 0 {
                        self.state = ChunkedState::ReadingDataCr;
                    } else {
                        self.state = ChunkedState::ReadingData { remaining: left };
                    }
                }
                ChunkedState::ReadingDataCr => {
                    if bytes[idx] != b'\r' {
                        return Err(());
                    }
                    idx += 1;
                    self.state = ChunkedState::ReadingDataLf;
                }
                ChunkedState::ReadingDataLf => {
                    if bytes[idx] != b'\n' {
                        return Err(());
                    }
                    idx += 1;
                    self.state = ChunkedState::ReadingSize;
                }
            }
        }
        Ok(matches!(self.state, ChunkedState::Finished))
    }
}

pub(crate) struct SseFrameParser {
    line_buf: Vec<u8>,
    data_lines: Vec<String>,
    event_bytes: usize,
}

impl SseFrameParser {
    pub(crate) fn new() -> Self {
        Self {
            line_buf: Vec::new(),
            data_lines: Vec::new(),
            event_bytes: 0,
        }
    }

    pub(crate) fn feed<F>(&mut self, bytes: &[u8], on_frame: &mut F) -> Result<(), ()>
    where
        F: FnMut(serde_json::Value),
    {
        for &b in bytes {
            if b == b'\n' {
                if self.line_buf.last() == Some(&b'\r') {
                    self.line_buf.pop();
                }
                let raw_line = std::mem::take(&mut self.line_buf);
                let line = std::str::from_utf8(&raw_line).map_err(|_| ())?;
                self.process_line(line, on_frame)?;
            } else {
                if self.line_buf.len() >= WORK_MAX_SSE_EVENT_BYTES {
                    return Err(());
                }
                self.line_buf.push(b);
            }
        }
        Ok(())
    }

    fn process_line<F>(&mut self, line: &str, on_frame: &mut F) -> Result<(), ()>
    where
        F: FnMut(serde_json::Value),
    {
        if line.is_empty() {
            if !self.data_lines.is_empty() {
                let joined = self.data_lines.join("\n");
                self.data_lines.clear();
                self.event_bytes = 0;
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&joined) {
                    on_frame(parsed);
                }
            }
            return Ok(());
        }
        if line.starts_with(':') {
            return Ok(());
        }
        if let Some(rest) = line.strip_prefix("data:") {
            let payload = rest.strip_prefix(' ').unwrap_or(rest);
            let next_bytes = self.event_bytes.saturating_add(payload.len()).saturating_add(1);
            if next_bytes > WORK_MAX_SSE_EVENT_BYTES {
                return Err(());
            }
            self.event_bytes = next_bytes;
            self.data_lines.push(payload.to_string());
        }
        Ok(())
    }
}

fn parse_sse_headers(header_bytes: &[u8]) -> Option<(u16, bool)> {
    let text = std::str::from_utf8(header_bytes).ok()?;
    let mut lines = text.split("\r\n");
    let status_line = lines.next()?;
    let status = status_line.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    let mut is_chunked = false;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            if name.trim().eq_ignore_ascii_case("transfer-encoding")
                && value.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }
    Some((status, is_chunked))
}

#[cfg(unix)]
async fn connect_sse_transport(
    endpoint: &str,
    cancel: &mut watch::Receiver<bool>,
) -> Option<tokio::net::UnixStream> {
    let connect_fut = tokio::net::UnixStream::connect(std::path::Path::new(endpoint));
    tokio::select! {
        _ = cancel.changed() => None,
        res = tokio::time::timeout(WORK_SSE_HEADER_TIMEOUT, connect_fut) => res.ok().and_then(|r| r.ok()),
    }
}

#[cfg(windows)]
async fn connect_sse_transport(
    endpoint: &str,
    cancel: &mut watch::Receiver<bool>,
) -> Option<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    const ERROR_PIPE_BUSY: i32 = 231;

    for _ in 0..20 {
        if *cancel.borrow() {
            return None;
        }
        match ClientOptions::new().open(endpoint) {
            Ok(client) => return Some(client),
            Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::select! {
                    _ = cancel.changed() => return None,
                    _ = tokio::time::sleep(Duration::from_millis(25)) => {}
                }
            }
            Err(_) => return None,
        }
    }
    None
}

fn percent_encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

async fn stream_sse_over_io<S, F>(
    mut stream: S,
    events_path: &str,
    bearer_token: Option<&str>,
    expected_owner: Option<&str>,
    read_idle_timeout: Duration,
    cancel: &mut watch::Receiver<bool>,
    on_event: &mut F,
) -> Option<Duration>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnMut(LocalBridgeWorkStreamEvent) -> bool,
{
    let auth_header = bearer_token
        .map(|token| format!("Authorization: Bearer {token}\r\n"))
        .unwrap_or_default();
    let owner_header = expected_owner
        .filter(|owner| !owner.is_empty() && owner.bytes().all(|b| (0x21..=0x7e).contains(&b)))
        .map(|owner| format!("{EXPECTED_OWNER_HEADER}: {owner}\r\n"))
        .unwrap_or_default();
    let req = format!(
        "GET {events_path} HTTP/1.1\r\nHost: localhost\r\n{auth_header}{owner_header}Accept: text/event-stream\r\nConnection: keep-alive\r\n\r\n"
    );
    let write_res = tokio::select! {
        _ = cancel.changed() => return None,
        res = tokio::time::timeout(WORK_SSE_HEADER_TIMEOUT, async {
            stream.write_all(req.as_bytes()).await?;
            stream.flush().await
        }) => res,
    };
    if !matches!(write_res, Ok(Ok(()))) {
        return None;
    }

    let mut raw_header = Vec::with_capacity(512);
    let mut buf = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = raw_header.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        let read_res = tokio::select! {
            _ = cancel.changed() => return None,
            res = tokio::time::timeout(WORK_SSE_HEADER_TIMEOUT, stream.read(&mut buf)) => res,
        };
        let Ok(Ok(n)) = read_res else {
            return None;
        };
        if n == 0 || raw_header.len() + n > WORK_MAX_SSE_HEADER_BYTES {
            return None;
        }
        raw_header.extend_from_slice(&buf[..n]);
    };

    let (status, is_chunked) = parse_sse_headers(&raw_header[..header_end])?;
    if status != 200 {
        return None;
    }

    let connected_at = tokio::time::Instant::now();
    if !on_event(LocalBridgeWorkStreamEvent::State { connected: true }) {
        return None;
    }

    let mut chunked = is_chunked.then(ChunkedStreamDecoder::new);
    let mut sse = SseFrameParser::new();
    let mut decoded_buf = Vec::new();

    let feed_body = |chunk_bytes: &[u8],
                     chunked: &mut Option<ChunkedStreamDecoder>,
                     sse: &mut SseFrameParser,
                     decoded_buf: &mut Vec<u8>,
                     on_event: &mut F|
     -> Result<bool, ()> {
        let mut sink_closed = false;
        let mut emit_frame = |frame: serde_json::Value| {
            if !sink_closed && !on_event(LocalBridgeWorkStreamEvent::Frame { frame }) {
                sink_closed = true;
            }
        };
        let eof = if let Some(dec) = chunked.as_mut() {
            decoded_buf.clear();
            let eof = dec.feed(chunk_bytes, decoded_buf)?;
            if !decoded_buf.is_empty() {
                sse.feed(decoded_buf, &mut emit_frame)?;
            }
            eof
        } else {
            sse.feed(chunk_bytes, &mut emit_frame)?;
            false
        };
        Ok(eof || sink_closed)
    };

    let initial_body = &raw_header[header_end + 4..];
    if !initial_body.is_empty() {
        match feed_body(initial_body, &mut chunked, &mut sse, &mut decoded_buf, on_event) {
            Ok(true) | Err(()) => return Some(connected_at.elapsed()),
            Ok(false) => {}
        }
    }

    loop {
        if *cancel.borrow() {
            break;
        }
        let read_res = tokio::select! {
            _ = cancel.changed() => break,
            res = tokio::time::timeout(read_idle_timeout, stream.read(&mut buf)) => res,
        };
        match read_res {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
            Ok(Ok(n)) => {
                match feed_body(&buf[..n], &mut chunked, &mut sse, &mut decoded_buf, on_event) {
                    Ok(true) | Err(()) => break,
                    Ok(false) => {}
                }
            }
        }
    }
    Some(connected_at.elapsed())
}

#[cfg(all(test, unix))]
pub(crate) async fn run_sse_reader_loop<F>(
    endpoint: String,
    cancel: watch::Receiver<bool>,
    on_event: F,
) where
    F: FnMut(LocalBridgeWorkStreamEvent) -> bool,
{
    let target = ResolvedBridgeTarget {
        endpoint,
        token_path: None,
        expected_owner: None,
    };
    run_sse_reader_loop_for_target(
        target,
        None,
        WORK_SSE_READ_IDLE_TIMEOUT,
        cancel,
        on_event,
    )
    .await;
}

#[cfg(all(test, unix))]
async fn run_sse_reader_loop_with_idle_timeout<F>(
    endpoint: String,
    read_idle_timeout: Duration,
    cancel: watch::Receiver<bool>,
    on_event: F,
) where
    F: FnMut(LocalBridgeWorkStreamEvent) -> bool,
{
    let target = ResolvedBridgeTarget {
        endpoint,
        token_path: None,
        expected_owner: None,
    };
    run_sse_reader_loop_for_target(target, None, read_idle_timeout, cancel, on_event).await;
}

async fn run_sse_reader_loop_for_target<F>(
    target: ResolvedBridgeTarget,
    captured_auth_gen: Option<u64>,
    read_idle_timeout: Duration,
    mut cancel: watch::Receiver<bool>,
    mut on_event: F,
) where
    F: FnMut(LocalBridgeWorkStreamEvent) -> bool,
{
    let mut backoff_ms = WORK_SSE_BACKOFF_INITIAL_MS;
    let mut is_connected = false;
    let mut pinned_events_path: Option<String> = None;

    while !*cancel.borrow() {
        if let Some(auth_gen) = captured_auth_gen {
            if current_auth_session_generation() != auth_gen {
                if is_connected {
                    let _ = on_event(LocalBridgeWorkStreamEvent::State { connected: false });
                }
                break;
            }
        }

        if pinned_events_path.is_none() {
            let health = tokio::select! {
                _ = cancel.changed() => break,
                status = fetch_health_for_target(&target, WORK_SSE_HEALTH_TIMEOUT) => status,
            };
            if let Some(auth_gen) = captured_auth_gen {
                if current_auth_session_generation() != auth_gen {
                    if is_connected {
                        let _ = on_event(LocalBridgeWorkStreamEvent::State { connected: false });
                    }
                    break;
                }
            }
            if let Some(machine_id) = health
                .machine_id
                .filter(|id| health.available && !id.is_empty() && id.len() <= 128)
            {
                pinned_events_path = Some(format!(
                    "/v1/work/events?machineId={}",
                    percent_encode_query_component(&machine_id)
                ));
            }
        }

        let connected_duration = if let Some(events_path) = pinned_events_path.as_deref() {
            if let Some(stream) = connect_sse_transport(&target.endpoint, &mut cancel).await {
                let mut handle_event = |event: LocalBridgeWorkStreamEvent| {
                    if let Some(auth_gen) = captured_auth_gen {
                        if current_auth_session_generation() != auth_gen {
                            let _ = on_event(LocalBridgeWorkStreamEvent::State { connected: false });
                            return false;
                        }
                    }
                    match event {
                        LocalBridgeWorkStreamEvent::State { connected: true } => {
                            if !is_connected {
                                is_connected = true;
                                on_event(LocalBridgeWorkStreamEvent::State { connected: true })
                            } else {
                                true
                            }
                        }
                        other => on_event(other),
                    }
                };
                let bearer_token = read_bridge_token_for_target(&target);
                stream_sse_over_io(
                    stream,
                    events_path,
                    bearer_token.as_deref(),
                    target.expected_owner.as_deref(),
                    read_idle_timeout,
                    &mut cancel,
                    &mut handle_event,
                )
                .await
            } else {
                None
            }
        } else {
            None
        };

        if *cancel.borrow() {
            break;
        }

        if connected_duration.is_some_and(|dur| dur >= WORK_SSE_MIN_HEALTHY_DURATION) {
            backoff_ms = WORK_SSE_BACKOFF_INITIAL_MS;
        }
        if is_connected {
            is_connected = false;
            crate::native_telemetry::report_analytics_event("operation", "native.local_bridge", "work_sse", "ipc", "error", Some("sse_disconnected"), connected_duration.map(|d| d.as_millis() as u64));
            if !on_event(LocalBridgeWorkStreamEvent::State { connected: false }) {
                break;
            }
        }
        pinned_events_path = None;

        let wait = Duration::from_millis(backoff_ms);
        backoff_ms = (backoff_ms * 2).min(WORK_SSE_BACKOFF_MAX_MS);
        tokio::select! {
            _ = cancel.changed() => break,
            _ = tokio::time::sleep(wait) => {}
        }
    }
}

struct ActiveWorkSubscription {
    registration_id: u64,
    cancel: watch::Sender<bool>,
    handle: tokio::task::JoinHandle<()>,
}

pub struct LocalBridgeWorkState {
    inner: Mutex<Option<ActiveWorkSubscription>>,
    active_gen: Arc<AtomicU64>,
}

impl Default for LocalBridgeWorkState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(None),
            active_gen: Arc::new(AtomicU64::new(0)),
        }
    }
}

impl LocalBridgeWorkState {
    pub(crate) fn subscribe_for_target(
        &self,
        target: ResolvedBridgeTarget,
        captured_auth_gen: u64,
        channel: Channel<LocalBridgeWorkStreamEvent>,
    ) -> u64 {
        self.subscribe_target_with_sink(target, Some(captured_auth_gen), move |event| {
            channel.send(event).is_ok()
        })
    }

    #[cfg(all(test, unix))]
    pub(crate) fn subscribe_with_sink<F>(&self, endpoint: String, send_event: F) -> u64
    where
        F: FnMut(LocalBridgeWorkStreamEvent) -> bool + Send + 'static,
    {
        let target = ResolvedBridgeTarget {
            endpoint,
            token_path: None,
            expected_owner: None,
        };
        self.subscribe_target_with_sink(target, None, send_event)
    }

    pub(crate) fn subscribe_target_with_sink<F>(
        &self,
        target: ResolvedBridgeTarget,
        captured_auth_gen: Option<u64>,
        mut send_event: F,
    ) -> u64
    where
        F: FnMut(LocalBridgeWorkStreamEvent) -> bool + Send + 'static,
    {
        let Ok(mut slot) = self.inner.lock() else {
            return self.active_gen.fetch_add(1, Ordering::AcqRel) + 1;
        };
        let registration_id = self.active_gen.fetch_add(1, Ordering::AcqRel) + 1;
        if let Some(prev) = slot.take() {
            let _ = prev.cancel.send(true);
            prev.handle.abort();
        }
        let (tx, rx) = watch::channel(false);
        let active_gen = self.active_gen.clone();
        let cancel_tx = tx.clone();

        let handle = tokio::spawn(run_sse_reader_loop_for_target(
            target,
            captured_auth_gen,
            WORK_SSE_READ_IDLE_TIMEOUT,
            rx,
            move |event| {
                if active_gen.load(Ordering::Acquire) != registration_id {
                    let _ = cancel_tx.send(true);
                    return false;
                }
                if !send_event(event) {
                    let _ = cancel_tx.send(true);
                    return false;
                }
                true
            },
        ));

        *slot = Some(ActiveWorkSubscription {
            registration_id,
            cancel: tx,
            handle,
        });
        registration_id
    }

    pub(crate) fn on_auth_session_changed(&self) {
        self.unsubscribe(None);
    }

    pub(crate) fn register_unavailable(&self) -> u64 {
        let registration_id = self.active_gen.fetch_add(1, Ordering::AcqRel) + 1;
        if let Ok(mut slot) = self.inner.lock() {
            if let Some(prev) = slot.take() {
                let _ = prev.cancel.send(true);
                prev.handle.abort();
            }
        }
        registration_id
    }

    pub(crate) fn unsubscribe(&self, registration_id: Option<u64>) {
        let Ok(mut slot) = self.inner.lock() else {
            return;
        };
        match (registration_id, slot.as_ref()) {
            (Some(id), Some(active)) if active.registration_id != id => return,
            (Some(_), None) => return,
            _ => {}
        }
        self.active_gen.fetch_add(1, Ordering::AcqRel);
        if let Some(sub) = slot.take() {
            let _ = sub.cancel.send(true);
            sub.handle.abort();
        }
    }
}

pub fn retire_work_subscription(app: &AppHandle) {
    if let Some(state) = app.try_state::<LocalBridgeWorkState>() {
        state.unsubscribe(None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlist_accepts_valid_work_paths_and_rejects_traversal_and_bad_methods() {
        assert_eq!(
            validate_work_request("/v1/work/send", None, true),
            Ok(("POST", "/v1/work/send".to_string()))
        );
        assert_eq!(
            validate_work_request("/v1/work/check-cwd", Some("post"), true),
            Ok(("POST", "/v1/work/check-cwd".to_string()))
        );
        assert_eq!(
            validate_work_request(
                "/v1/work/snapshot?channelId=ch_123&machineId=cm_abc_1",
                None,
                false
            ),
            Ok((
                "GET",
                "/v1/work/snapshot?channelId=ch_123&machineId=cm_abc_1".to_string()
            ))
        );
        assert_eq!(
            validate_work_request(
                "/v1/work/snapshot?machineId=cm_abc_1&channelId=ch_123",
                Some("GET"),
                false
            ),
            Ok((
                "GET",
                "/v1/work/snapshot?machineId=cm_abc_1&channelId=ch_123".to_string()
            ))
        );

        for bad in [
            "",
            "/v1/health",
            "/v1/wake",
            "/v1/work/events",
            "/v1/work/unknown",
            "/v1/work/send?foo=1",
            "/v1/work/../health",
            "/v1/work/%2e%2e/health",
            "/v1/work/send\r\nX-Injected: 1",
            "/v1/work/send HTTP/1.1",
            "/v1/work/snapshot",
            "/v1/work/snapshot?channelId=ch_1",
            "/v1/work/snapshot?channelId=ch_1&machineId=cm_1&extra=1",
            "/v1/work/snapshot?channelId=ch_1&channelId=ch_2",
            "/v1/work/snapshot?channelId=../x&machineId=cm_1",
            "/v1/work/snapshot?channelId=ch_%ZZ&machineId=cm_1",
            "/v1/work/snapshot?channelId=ch_%2&machineId=cm_1",
        ] {
            assert!(
                validate_work_request(bad, None, !bad.contains("snapshot")).is_err(),
                "expected rejection for {bad:?}"
            );
        }

        // Method mismatches
        assert!(validate_work_request("/v1/work/send", Some("GET"), false).is_err());
        assert!(validate_work_request("/v1/work/send", Some("DELETE"), false).is_err());
        assert!(validate_work_request(
            "/v1/work/snapshot?channelId=ch_1&machineId=cm_1",
            Some("POST"),
            true
        )
        .is_err());
        assert!(validate_work_request(
            "/v1/work/snapshot?channelId=ch_1&machineId=cm_1",
            Some("GET"),
            true
        )
        .is_err());
    }

    #[test]
    fn chunked_decoder_and_sse_parser_handle_split_chunks_multiline_and_keepalives() {
        let raw_chunked = concat!(
            "d\r\n: keepalive\n\n\r\n",
            "13\r\ndata: {\"type\":\"work\r\n",
            "26\r\n:stream\",\"channelId\":\"c1\",\"turnId\":\"t1\r\n",
            "4\r\n\"}\n\n\r\n",
            "12\r\ndata: {\"a\":1,\ndata\r\n",
            "9\r\n: \"b\":2}\n\r\n",
            "1\r\n\n\r\n",
            "0\r\n\r\n"
        );
        let mut decoder = ChunkedStreamDecoder::new();
        let mut parser = SseFrameParser::new();
        let mut frames = Vec::new();
        let mut out = Vec::new();

        // Feed 3 bytes at a time to torture-test incremental boundaries.
        let mut saw_eof = false;
        for slice in raw_chunked.as_bytes().chunks(3) {
            out.clear();
            let eof = decoder.feed(slice, &mut out).unwrap();
            if !out.is_empty() {
                parser.feed(&out, &mut |f| frames.push(f)).unwrap();
            }
            if eof {
                saw_eof = true;
            }
        }
        assert!(saw_eof);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["type"], "work:stream");
        assert_eq!(frames[0]["channelId"], "c1");
        assert_eq!(frames[1], serde_json::json!({ "a": 1, "b": 2 }));

        // Oversized SSE line is cleanly rejected
        let mut bounded_parser = SseFrameParser::new();
        let huge = vec![b'a'; WORK_MAX_SSE_EVENT_BYTES + 16];
        assert!(bounded_parser.feed(&huge, &mut |_| {}).is_err());

        // Non-hex / signed / empty chunk sizes are rejected
        for bad_chunk in [b"+5\r\nhello\r\n".as_slice(), b"\r\n", b"zz\r\n"] {
            let mut dec = ChunkedStreamDecoder::new();
            let mut tmp = Vec::new();
            assert!(dec.feed(bad_chunk, &mut tmp).is_err());
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_socket_work_command_and_sse_subscribe_unsubscribe_lifecycle() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::net::UnixListener;

        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "alook-lbw-{}-{seq}-{nonce}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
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
                    let req = String::from_utf8_lossy(&buf);
                    if req.starts_with("GET /v1/health ") {
                        let body = r#"{"ok":true,"protocolVersion":1,"machineId":"cm_1"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    } else if req.starts_with("POST /v1/work/send ") {
                        let body = r#"{"ok":true,"turnId":"turn_rust_01"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                    } else if req.starts_with("GET /v1/work/events?machineId=cm_1 ") {
                        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n";
                        let _ = stream.write_all(headers.as_bytes()).await;
                        let keepalive = ": keepalive\n\n";
                        let chunk1 = format!("{:x}\r\n{keepalive}\r\n", keepalive.len());
                        let _ = stream.write_all(chunk1.as_bytes()).await;
                        let frame1 = "data: {\"type\":\"work:stream\",\"channelId\":\"ch_1\",\"turnId\":\"turn_rust_01\",\"streamSeq\":0}\n\n";
                        let chunk2 = format!("{:x}\r\n{frame1}\r\n", frame1.len());
                        let _ = stream.write_all(chunk2.as_bytes()).await;
                        let _ = stream.flush().await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                });
            }
        });

        let endpoint = path.to_string_lossy().into_owned();
        let res = execute_work_command_at(
            &endpoint,
            "/v1/work/send",
            Some("POST"),
            Some(serde_json::json!({
                "machineId": "cm_1",
                "channelId": "ch_1",
                "turnId": "turn_rust_01",
                "prompt": "p".repeat(80_000),
                "runtime": "claude"
            })),
            WORK_COMMAND_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(res.ok);
        assert_eq!(res.status, 200);
        assert_eq!(res.body["turnId"], "turn_rust_01");

        // Oversized request body (> 256 KiB) returns structured 413 without poisoning bridge cache
        let oversize = execute_work_command_at(
            &endpoint,
            "/v1/work/send",
            Some("POST"),
            Some(serde_json::json!({
                "machineId": "cm_1",
                "prompt": "x".repeat(WORK_MAX_REQUEST_BYTES + 128),
            })),
            WORK_COMMAND_TIMEOUT,
        )
        .await
        .unwrap();
        assert!(!oversize.ok);
        assert_eq!(oversize.status, 413);
        assert_eq!(oversize.body["error"], "payload too large");

        // Unreachable endpoint degrades gracefully
        let unreachable = execute_work_command_at(
            "/nonexistent/alook-work-test.sock",
            "/v1/work/send",
            Some("POST"),
            Some(serde_json::json!({"machineId": "cm_1"})),
            Duration::from_millis(50),
        )
        .await
        .unwrap();
        assert_eq!(unreachable, LocalBridgeWorkCommandResult::unreachable());

        // Real chunked SSE subscription + clean cancellation
        let (tx, rx) = watch::channel(false);
        let events = std::sync::Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_c = events.clone();
        let reader = tokio::spawn(run_sse_reader_loop(endpoint.clone(), rx, move |event| {
            events_c.lock().unwrap().push(event);
            true
        }));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while events.lock().unwrap().len() < 2 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        let snapshot = events.lock().unwrap().clone();
        assert_eq!(snapshot.len(), 2);
        assert_eq!(
            snapshot[0],
            LocalBridgeWorkStreamEvent::State { connected: true }
        );
        match &snapshot[1] {
            LocalBridgeWorkStreamEvent::Frame { frame } => {
                assert_eq!(frame["turnId"], "turn_rust_01");
            }
            other => panic!("expected frame event, got {other:?}"),
        }

        // Unsubscribe stops reader cleanly
        let _ = tx.send(true);
        tokio::time::timeout(Duration::from_secs(1), reader)
            .await
            .expect("reader should exit promptly on cancel")
            .unwrap();

        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn stream_event_serializes_as_tagged_camel_case_json() {
        let frame_json = serde_json::to_value(LocalBridgeWorkStreamEvent::Frame {
            frame: serde_json::json!({
                "type": "work:stream",
                "channelId": "ch_1",
                "turnId": "wt_1",
            }),
        })
        .unwrap();
        assert_eq!(
            frame_json,
            serde_json::json!({
                "type": "frame",
                "frame": {
                    "type": "work:stream",
                    "channelId": "ch_1",
                    "turnId": "wt_1",
                }
            })
        );

        let connected_json =
            serde_json::to_value(LocalBridgeWorkStreamEvent::State { connected: true }).unwrap();
        assert_eq!(
            connected_json,
            serde_json::json!({ "type": "state", "connected": true })
        );

        let disconnected_json =
            serde_json::to_value(LocalBridgeWorkStreamEvent::State { connected: false }).unwrap();
        assert_eq!(
            disconnected_json,
            serde_json::json!({ "type": "state", "connected": false })
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn registration_id_scoped_unsubscribe_and_generation_gate() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::net::UnixListener;

        static NEXT_GEN_SOCK: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_GEN_SOCK.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "alook-lbw-gen-{}-{seq}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();

        let (release_conn1_tx, release_conn1_rx) = watch::channel(false);
        let (release_conn2_frame2_tx, release_conn2_frame2_rx) = watch::channel(false);
        let sse_conn_num = Arc::new(AtomicU64::new(0));
        let sse_conn_num_srv = sse_conn_num.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut rx1 = release_conn1_rx.clone();
                let mut rx2 = release_conn2_frame2_rx.clone();
                let sse_counter = sse_conn_num_srv.clone();
                tokio::spawn(async move {
                    let mut tmp = [0u8; 1024];
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&tmp[..n]);
                    if req.starts_with("GET /v1/health ") {
                        let body = r#"{"ok":true,"protocolVersion":1,"machineId":"cm_pinned_1"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        return;
                    }
                    assert!(
                        req.starts_with("GET /v1/work/events?machineId=cm_pinned_1 "),
                        "expected pinned machineId in SSE request, got: {req:?}"
                    );
                    let conn_num = sse_counter.fetch_add(1, Ordering::AcqRel) + 1;
                    let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\r\n";
                    let _ = stream.write_all(headers.as_bytes()).await;
                    let _ = stream.flush().await;
                    if conn_num == 1 {
                        // First (stale) connection emits a delayed frame & closes after replacement
                        let _ = rx1.changed().await;
                        let _ = stream
                            .write_all(b"data: {\"type\":\"work:stream\",\"turnId\":\"stale_turn\"}\n\n")
                            .await;
                        let _ = stream.flush().await;
                    } else {
                        let _ = stream
                            .write_all(b"data: {\"type\":\"work:stream\",\"turnId\":\"fresh_turn_1\"}\n\n")
                            .await;
                        let _ = stream.flush().await;
                        let _ = rx2.changed().await;
                        let _ = stream
                            .write_all(b"data: {\"type\":\"work:stream\",\"turnId\":\"fresh_turn_2\"}\n\n")
                            .await;
                        let _ = stream.flush().await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                });
            }
        });

        let endpoint = path.to_string_lossy().into_owned();
        let state = LocalBridgeWorkState::default();

        let events_1 = Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_1_c = events_1.clone();
        let reg_1 = state.subscribe_with_sink(endpoint.clone(), move |ev| {
            events_1_c.lock().unwrap().push(ev);
            true
        });
        assert_eq!(reg_1, 1);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while events_1.lock().unwrap().is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *events_1.lock().unwrap(),
            vec![LocalBridgeWorkStreamEvent::State { connected: true }]
        );

        // Replace with a second subscription (simulating React StrictMode remount)
        let events_2 = Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_2_c = events_2.clone();
        let reg_2 = state.subscribe_with_sink(endpoint, move |ev| {
            events_2_c.lock().unwrap().push(ev);
            true
        });
        assert_eq!(reg_2, 2);

        // Release connection 1's delayed frame; reg_1 must NEVER receive it or a disconnect event.
        let _ = release_conn1_tx.send(true);

        let deadline2 = tokio::time::Instant::now() + Duration::from_secs(2);
        while events_2.lock().unwrap().len() < 2 && tokio::time::Instant::now() < deadline2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        // Stale unsubscribe with reg_1 MUST NOT stop reg_2!
        state.unsubscribe(Some(reg_1));
        assert!(state.inner.lock().unwrap().is_some());

        // Trigger second frame on reg_2 to prove reg_2 is still alive and receiving
        let _ = release_conn2_frame2_tx.send(true);
        let deadline3 = tokio::time::Instant::now() + Duration::from_secs(2);
        while events_2.lock().unwrap().len() < 3 && tokio::time::Instant::now() < deadline3 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        tokio::time::sleep(Duration::from_millis(30)).await;
        // reg_1 never received stale_turn or connected: false
        assert_eq!(
            *events_1.lock().unwrap(),
            vec![LocalBridgeWorkStreamEvent::State { connected: true }]
        );

        let ev2 = events_2.lock().unwrap().clone();
        assert_eq!(ev2.len(), 3);
        assert_eq!(ev2[0], LocalBridgeWorkStreamEvent::State { connected: true });
        assert!(matches!(
            &ev2[1],
            LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "fresh_turn_1"
        ));
        assert!(matches!(
            &ev2[2],
            LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "fresh_turn_2"
        ));

        // Matching registration_id DOES stop reg_2 cleanly
        state.unsubscribe(Some(reg_2));
        assert!(state.inner.lock().unwrap().is_none());

        // Unconditional unsubscribe(None) is safe when empty and stops active subs
        state.unsubscribe(None);
        assert!(state.inner.lock().unwrap().is_none());

        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sse_clears_pin_on_disconnect_reprobes_health_rejects_foreign_owner_and_adopts_new_same_owner_machine() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::net::UnixListener;

        static NEXT_PIN_SOCK: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_PIN_SOCK.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "alook-lbw-pin-{}-{seq}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();

        let sse_requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let sse_requests_srv = sse_requests.clone();
        let health_calls = Arc::new(AtomicU64::new(0));
        let health_calls_srv = health_calls.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let reqs = sse_requests_srv.clone();
                let hcalls = health_calls_srv.clone();
                tokio::spawn(async move {
                    let mut tmp = [0u8; 1024];
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&tmp[..n]).into_owned();
                    let first_line = req.lines().next().unwrap_or("").to_string();
                    if first_line.starts_with("GET /v1/health ") {
                        let call = hcalls.fetch_add(1, Ordering::AcqRel) + 1;
                        let body = match call {
                            1 => r#"{"ok":true,"protocolVersion":1,"machineId":"cm_orig","ownerUserId":"u_alice"}"#,
                            // Probe 2: foreign owner -> must be rejected without opening SSE!
                            2 => r#"{"ok":true,"protocolVersion":1,"machineId":"cm_bob_evil","ownerUserId":"u_bob"}"#,
                            // Probe 3: same owner re-paired new machine -> must adopt cm_new!
                            _ => r#"{"ok":true,"protocolVersion":1,"machineId":"cm_new","ownerUserId":"u_alice"}"#,
                        };
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        return;
                    }
                    reqs.lock().unwrap().push(first_line.clone());
                    let turn = if first_line.contains("cm_new") { "new_turn" } else { "orig_turn" };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: {{\"type\":\"work:stream\",\"turnId\":\"{turn}\",\"streamSeq\":0}}\n\n"
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        let _account_lock = crate::local_bridge::ACTIVE_ACCOUNT_TEST_LOCK.lock().await;
        let auth_gen = crate::local_bridge::set_active_account_user_id(Some("u_alice".to_string()));
        let target = ResolvedBridgeTarget {
            endpoint: path.to_string_lossy().into_owned(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };
        let (tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_c = events.clone();
        let reader = tokio::spawn(run_sse_reader_loop_for_target(
            target,
            Some(auth_gen),
            WORK_SSE_READ_IDLE_TIMEOUT,
            rx,
            move |ev| {
                events_c.lock().unwrap().push(ev);
                true
            },
        ));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            if sse_requests.lock().unwrap().iter().any(|r| r.contains("cm_new")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;

        let _ = tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(1), reader).await;

        assert!(health_calls.load(Ordering::Acquire) >= 3);
        let captured_reqs = sse_requests.lock().unwrap().clone();
        assert!(captured_reqs.iter().any(|line| line == "GET /v1/work/events?machineId=cm_orig HTTP/1.1"));
        assert!(!captured_reqs.iter().any(|line| line.contains("cm_bob_evil")), "must never open SSE for foreign owner");
        assert!(captured_reqs.iter().any(|line| line == "GET /v1/work/events?machineId=cm_new HTTP/1.1"));

        let captured_events = events.lock().unwrap().clone();
        assert!(captured_events.iter().any(|ev| matches!(ev, LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "orig_turn")));
        assert!(captured_events.iter().any(|ev| matches!(ev, LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "new_turn")));

        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sse_read_idle_timeout_triggers_disconnect_and_reconnect() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use tokio::net::UnixListener;

        static NEXT_IDLE_SOCK: AtomicU64 = AtomicU64::new(1);
        let seq = NEXT_IDLE_SOCK.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "alook-lbw-idle-{}-{seq}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();

        let sse_attempt = Arc::new(AtomicU64::new(0));
        let sse_attempt_srv = sse_attempt.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let attempts = sse_attempt_srv.clone();
                tokio::spawn(async move {
                    let mut tmp = [0u8; 1024];
                    let Ok(n) = stream.read(&mut tmp).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&tmp[..n]);
                    if req.starts_with("GET /v1/health ") {
                        let body = r#"{"ok":true,"protocolVersion":1,"machineId":"cm_idle_1"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        return;
                    }
                    let attempt = attempts.fetch_add(1, Ordering::AcqRel) + 1;
                    let headers =
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\r\n";
                    let _ = stream.write_all(headers.as_bytes()).await;
                    if attempt == 1 {
                        // Emit one frame, then freeze silently (keep socket open with no keepalive).
                        let _ = stream
                            .write_all(
                                b"data: {\"type\":\"work:stream\",\"turnId\":\"before_freeze\"}\n\n",
                            )
                            .await;
                        let _ = stream.flush().await;
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    } else {
                        let _ = stream
                            .write_all(
                                b"data: {\"type\":\"work:stream\",\"turnId\":\"after_reconnect\"}\n\n",
                            )
                            .await;
                        let _ = stream.flush().await;
                        tokio::time::sleep(Duration::from_secs(30)).await;
                    }
                });
            }
        });

        let endpoint = path.to_string_lossy().into_owned();
        let (tx, rx) = watch::channel(false);
        let events = Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_c = events.clone();
        let reader = tokio::spawn(run_sse_reader_loop_with_idle_timeout(
            endpoint,
            Duration::from_millis(100),
            rx,
            move |ev| {
                events_c.lock().unwrap().push(ev);
                true
            },
        ));

        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while events.lock().unwrap().len() < 5 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }

        let _ = tx.send(true);
        let _ = tokio::time::timeout(Duration::from_secs(1), reader).await;

        assert!(sse_attempt.load(Ordering::Acquire) >= 2);
        let captured = events.lock().unwrap().clone();
        assert!(
            captured.len() >= 5,
            "expected connect -> frame -> disconnect -> reconnect -> frame, got: {captured:?}"
        );
        assert_eq!(
            captured[0],
            LocalBridgeWorkStreamEvent::State { connected: true }
        );
        assert!(matches!(
            &captured[1],
            LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "before_freeze"
        ));
        assert_eq!(
            captured[2],
            LocalBridgeWorkStreamEvent::State { connected: false }
        );
        assert_eq!(
            captured[3],
            LocalBridgeWorkStreamEvent::State { connected: true }
        );
        assert!(matches!(
            &captured[4],
            LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "after_reconnect"
        ));

        server.abort();
        let _ = std::fs::remove_file(&path);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sse_terminates_immediately_when_auth_session_generation_changes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        let path = std::env::temp_dir().join(format!(
            "alook-sse-authgen-{}.sock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("GET /v1/health ") {
                        let body = r#"{"ok":true,"protocolVersion":1,"machineId":"cm_gen1","ownerUserId":"u_alice"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if req.starts_with("GET /v1/work/events") {
                        let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\r\n";
                        let _ = stream.write_all(headers.as_bytes()).await;
                        let _ = stream
                            .write_all(b"event: frame\ndata: {\"turnId\":\"before_logout\"}\n\n")
                            .await;
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        let _ = stream
                            .write_all(b"event: frame\ndata: {\"turnId\":\"after_logout_must_drop\"}\n\n")
                            .await;
                    }
                });
            }
        });

        let _account_lock = crate::local_bridge::ACTIVE_ACCOUNT_TEST_LOCK.lock().await;
        let auth_gen = crate::local_bridge::set_active_account_user_id(Some("u_alice".to_string()));
        let target = ResolvedBridgeTarget {
            endpoint: path.to_string_lossy().into_owned(),
            token_path: None,
            expected_owner: Some("u_alice".to_string()),
        };
        let state = LocalBridgeWorkState::default();
        let events = Arc::new(Mutex::new(Vec::<LocalBridgeWorkStreamEvent>::new()));
        let events_c = events.clone();
        state.subscribe_target_with_sink(target, Some(auth_gen), move |ev| {
            events_c.lock().unwrap().push(ev);
            true
        });

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while events.lock().unwrap().len() < 2 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // Account switches -> increment generation & cancel active SSE.
        let _ = crate::local_bridge::set_active_account_user_id(Some("u_bob".to_string()));
        state.on_auth_session_changed();
        tokio::time::sleep(Duration::from_millis(120)).await;

        let captured = events.lock().unwrap().clone();
        assert!(!captured.iter().any(|ev| matches!(
            ev,
            LocalBridgeWorkStreamEvent::Frame { frame } if frame["turnId"] == "after_logout_must_drop"
        )));

        let _ = crate::local_bridge::set_active_account_user_id(None);
        server.abort();
        let _ = std::fs::remove_file(&path);
    }
}
