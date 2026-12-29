use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TELEMETRY_ENDPOINT: &str = crate::app_origin::PRODUCTION_TELEMETRY_ENDPOINT;
#[cfg(desktop)]
const ANALYTICS_ENDPOINT: &str = crate::app_origin::PRODUCTION_ANALYTICS_ENDPOINT;
#[cfg(desktop)]
const NATIVE_CLIENT_HEADER: &str = "X-Alook-Client";
#[cfg(desktop)]
const NATIVE_CLIENT_VALUE: &str = "native";
#[cfg(target_os = "android")]
const PENDING_CRASH_FILENAME: &str = "pending-rust-crash.json";
#[cfg(not(target_os = "android"))]
const PENDING_CRASH_FILENAME: &str = "pending-crash.json";
#[cfg(any(target_os = "android", test))]
const PENDING_NON_FATAL_FILENAME: &str = "pending-rust-nonfatal.jsonl";
#[cfg(any(target_os = "android", test))]
const PENDING_ANALYTICS_FILENAME: &str = "pending-rust-analytics.jsonl";

const MAX_MESSAGE_CHARS: usize = 256;
const MAX_FRAME_CHARS: usize = 160;
const MAX_STACK_FRAMES: usize = 8;
const MAX_PENDING_WRITE_BYTES: usize = 4 * 1024;
const MAX_PENDING_READ_BYTES: u64 = 8 * 1024;
const MAX_PENDING_AGE_SECS: u64 = 7 * 24 * 60 * 60;
const MAX_UPLOAD_ATTEMPTS: u8 = 3;
#[cfg(any(target_os = "android", test))]
const MAX_JSONL_QUEUE_LINES: usize = 10;
#[cfg(any(target_os = "android", test))]
const MAX_JSONL_QUEUE_BYTES: usize = 8 * 1024;

const SESSION_MAX_NON_FATAL_EVENTS: usize = 10;
const SESSION_MAX_ANALYTICS_EVENTS: usize = 24;
const SESSION_MAX_OK_EVENTS_PER_KEY: usize = 4;
const SESSION_DEDUP_WINDOW: Duration = Duration::from_secs(60);

#[cfg(desktop)]
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(desktop)]
const HTTP_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

static CRASH_DIR: OnceLock<PathBuf> = OnceLock::new();
static APP_VERSION: OnceLock<String> = OnceLock::new();
static SESSION_DEDUP: OnceLock<Mutex<SessionDedup>> = OnceLock::new();
static ANALYTICS_DEDUP: OnceLock<Mutex<SessionDedup>> = OnceLock::new();
static NOTIF_DEDUP: OnceLock<Mutex<SessionDedup>> = OnceLock::new();
static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
#[cfg(any(target_os = "android", test))]
static JSONL_QUEUE_LOCK: Mutex<()> = Mutex::new(());
#[cfg(desktop)]
static HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeErrorState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_attempt: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notif_stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notif_outcome: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeErrorEvent {
    pub platform: String,
    pub kind: String,
    pub app_version: String,
    pub surface: String,
    pub boundary: String,
    pub name: String,
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stack: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<NativeErrorState>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeAnalyticsEvent {
    pub kind: String, pub name: String, pub client_type: String, pub platform: String, pub app_version: String,
    #[serde(skip_serializing_if = "String::is_empty")] pub surface: String,
    #[serde(skip_serializing_if = "String::is_empty")] pub target: String,
    #[serde(skip_serializing_if = "String::is_empty")] pub outcome: String,
    #[serde(skip_serializing_if = "String::is_empty")] pub error_code: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub duration_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct PendingCrashRecord {
    created_at_epoch_secs: u64,
    attempts: u8,
    event: NativeErrorEvent,
}

#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UploadDisposition {
    Delete,
    RetryOrDrop,
}

#[derive(Default)]
struct SessionDedup {
    sent_count: usize,
    last_sent_by_key: HashMap<String, Instant>,
    sent_count_by_key: HashMap<String, usize>,
}

impl SessionDedup {
    fn allow(&mut self, key: &str, now: Instant) -> bool {
        self.allow_with_cap(key, now, SESSION_MAX_NON_FATAL_EVENTS, None)
    }

    fn allow_analytics(&mut self, key: &str, outcome: &str, now: Instant) -> bool {
        let max_per_key = (outcome == "ok").then_some(SESSION_MAX_OK_EVENTS_PER_KEY);
        self.allow_with_cap(key, now, SESSION_MAX_ANALYTICS_EVENTS, max_per_key)
    }

    fn allow_with_cap(
        &mut self,
        key: &str,
        now: Instant,
        max_events: usize,
        max_per_key: Option<usize>,
    ) -> bool {
        if self.sent_count >= max_events
            || self
                .last_sent_by_key
                .get(key)
                .is_some_and(|p| now.duration_since(*p) < SESSION_DEDUP_WINDOW)
        {
            return false;
        }
        if let Some(limit) = max_per_key {
            if self.sent_count_by_key.get(key).copied().unwrap_or(0) >= limit {
                return false;
            }
        }
        self.sent_count += 1;
        self.last_sent_by_key.insert(key.to_string(), now);
        if max_per_key.is_some() {
            *self.sent_count_by_key.entry(key.to_string()).or_insert(0) += 1;
        }
        true
    }
}

fn analytics_platform() -> &'static str {
    match std::env::consts::OS { "macos" => "macos", "windows" => "windows", "ios" => "ios", "android" => "android", _ => "linux" }
}

fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "desktop_macos",
        "windows" => "desktop_windows",
        "linux" => "desktop_linux",
        "ios" => "ios",
        "android" => "android",
        _ => "desktop_linux",
    }
}

#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
fn native_user_agent(app_version: &str) -> String {
    let os_label = match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        "ios" => "iOS",
        "android" => "Android",
        _ => "Linux",
    };
    format!("AlookNative/{app_version} ({os_label})")
}

fn current_app_version() -> String {
    APP_VERSION
        .get()
        .cloned()
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string())
}

fn current_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn should_enable_telemetry(
    is_test: bool,
    is_debug: bool,
    is_tauri_dev: bool,
    endpoint: &str,
    get_env: impl Fn(&str) -> Option<String>,
) -> bool {
    if is_test || is_debug || is_tauri_dev {
        return false;
    }
    if endpoint != TELEMETRY_ENDPOINT {
        return false;
    }
    let has_non_empty = |key: &str| {
        get_env(key)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    };
    if has_non_empty("CI")
        || has_non_empty("ALOOK_CACHE_RESET_SMOKE_DIR")
        || has_non_empty("ALOOK_CACHE_RESET_SMOKE_PORT")
        || has_non_empty("ALOOK_CACHE_RESET_SMOKE_ID")
    {
        return false;
    }
    if let Some(disabled) = get_env("ALOOK_DISABLE_NATIVE_TELEMETRY") {
        let normalized = disabled.trim().to_ascii_lowercase();
        if matches!(normalized.as_str(), "1" | "true" | "yes") {
            return false;
        }
    }
    true
}

fn telemetry_enabled() -> bool {
    should_enable_telemetry(
        cfg!(test),
        cfg!(debug_assertions),
        crate::app_origin::is_dev_mode(),
        TELEMETRY_ENDPOINT,
        |key| std::env::var(key).ok(),
    )
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    input.chars().take(max_chars).collect()
}

fn is_path_terminator(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '"' | '\'' | ')' | '>' | ',' | ';')
}

fn bytes_start_with_ascii_ci(slice: &[u8], prefix: &[u8]) -> bool {
    slice
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
}

fn strip_user_home_prefix(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let rest_bytes = &bytes[i..];
        let lower_prefix_len = if bytes_start_with_ascii_ci(rest_bytes, b"/users/") {
            Some(7)
        } else if bytes_start_with_ascii_ci(rest_bytes, b"/home/") {
            Some(6)
        } else if rest_bytes.len() >= 9
            && rest_bytes[0].is_ascii_alphabetic()
            && rest_bytes[1] == b':'
            && (rest_bytes[2] == b'\\' || rest_bytes[2] == b'/')
            && bytes_start_with_ascii_ci(&rest_bytes[3..], b"users")
            && (rest_bytes[8] == b'\\' || rest_bytes[8] == b'/')
        {
            Some(9)
        } else {
            None
        };

        if let Some(prefix_len) = lower_prefix_len {
            let start = i + prefix_len;
            let is_win_drive = prefix_len == 9;
            let max_scan = (start + 64).min(bytes.len());
            let mut end = start;
            let mut sep_end = None;
            let mut scan = start;
            while scan < max_scan {
                let ch = input[scan..].chars().next().unwrap_or(' ');
                if ch == '/' || ch == '\\' {
                    if is_win_drive || !input[start..scan].contains(' ') {
                        sep_end = Some(scan);
                    }
                    break;
                }
                if ch == '\r' || ch == '\n' || matches!(ch, '"' | '\'' | ')' | '>' | ',' | ';') {
                    break;
                }
                scan += ch.len_utf8();
            }
            if let Some(sep_pos) = sep_end {
                end = sep_pos;
            } else {
                while end < bytes.len() {
                    let ch = input[end..].chars().next().unwrap_or(' ');
                    if ch == '/' || ch == '\\' || is_path_terminator(ch) {
                        break;
                    }
                    end += ch.len_utf8();
                }
            }
            out.push_str("[home]");
            i = end;
            continue;
        }

        if bytes_start_with_ascii_ci(rest_bytes, b"/var/mobile/containers/") {
            let mut end = i + 23;
            while end < bytes.len() {
                let ch = input[end..].chars().next().unwrap_or(' ');
                if is_path_terminator(ch) {
                    break;
                }
                end += ch.len_utf8();
            }
            out.push_str("[container]");
            i = end;
            continue;
        }

        if bytes_start_with_ascii_ci(rest_bytes, b"/data/user/") {
            let mut end = i + 11;
            while end < bytes.len() {
                let ch = input[end..].chars().next().unwrap_or(' ');
                if is_path_terminator(ch) {
                    break;
                }
                end += ch.len_utf8();
            }
            out.push_str("[container]");
            i = end;
            continue;
        }

        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn strip_urls_and_queries(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest_bytes = &bytes[i..];
        let is_url = bytes_start_with_ascii_ci(rest_bytes, b"https://")
            || bytes_start_with_ascii_ci(rest_bytes, b"http://")
            || bytes_start_with_ascii_ci(rest_bytes, b"wss://")
            || bytes_start_with_ascii_ci(rest_bytes, b"ws://")
            || bytes_start_with_ascii_ci(rest_bytes, b"file://")
            || bytes_start_with_ascii_ci(rest_bytes, b"ai.alook://")
            || bytes_start_with_ascii_ci(rest_bytes, b"ai.alook.desktop://")
            || bytes_start_with_ascii_ci(rest_bytes, b"alook-recovery://")
            || bytes_start_with_ascii_ci(rest_bytes, b"tauri://")
            || bytes_start_with_ascii_ci(rest_bytes, b"intent://");
        if is_url {
            let mut end = i;
            while end < bytes.len() {
                let ch = input[end..].chars().next().unwrap_or(' ');
                if is_path_terminator(ch) {
                    break;
                }
                end += ch.len_utf8();
            }
            out.push_str("[url]");
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap_or(' ');
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_token_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-' | '.' | '~' | '+' | '/' | '=')
}

fn looks_like_ipv4(word: &str) -> bool {
    let trimmed = word.trim_matches(|c: char| !c.is_ascii_digit() && c != '.');
    let mut parts = trimmed.split('.');
    let mut count = 0;
    for part in &mut parts {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if part.parse::<u16>().ok().is_none_or(|val| val > 255) {
            return false;
        }
        count += 1;
    }
    count == 4
}

fn looks_like_jwt(word: &str) -> bool {
    let trimmed = word.trim_matches(|c: char| !is_token_char(c));
    if !trimmed.starts_with("eyJ") {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('.').collect();
    parts.len() == 3 && parts[0].len() >= 8 && parts[1].len() >= 8 && parts[2].len() >= 4
}

fn looks_like_secret_prefixed(word: &str) -> bool {
    for segment in word.split(['=', ':']) {
        let trimmed = segment.trim_matches(|c: char| !is_token_char(c));
        let lower = trimmed.to_ascii_lowercase();
        for prefix in ["alook_", "cmk_", "cmt_", "crk_", "sk_", "anon_", "bearer_"] {
            if lower.starts_with(prefix) && trimmed.len() >= prefix.len() + 4 {
                return true;
            }
        }
    }
    false
}

fn looks_like_email(word: &str) -> bool {
    let trimmed = word.trim_matches(|c: char| {
        !(c.is_ascii_alphanumeric() || matches!(c, '@' | '.' | '_' | '-' | '+' | '%'))
    });
    let Some((local, domain)) = trimmed.split_once('@') else {
        return false;
    };
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

fn looks_like_query_secret(word: &str) -> bool {
    let lower = word.to_ascii_lowercase();
    lower.contains("token=")
        || lower.contains("target=")
        || lower.contains("secret=")
        || lower.contains("code=")
        || lower.contains("state=")
        || lower.contains("attempt=")
        || lower.contains("ticket=")
        || lower.contains("nonce=")
        || lower.contains("verifier=")
        || lower.contains("ott=")
}

pub(crate) fn redact_text(raw: &str, max_chars: usize) -> String {
    let stripped = strip_urls_and_queries(&strip_user_home_prefix(raw));
    let mut tokens_out: Vec<String> = Vec::new();
    let mut redact_next = false;

    for word in stripped.split_whitespace() {
        if redact_next {
            tokens_out.push("[r]".to_string());
            redact_next = false;
            continue;
        }
        if word.eq_ignore_ascii_case("bearer") {
            tokens_out.push("Bearer".to_string());
            redact_next = true;
            continue;
        }
        if looks_like_email(word)
            || looks_like_jwt(word)
            || looks_like_secret_prefixed(word)
            || looks_like_ipv4(word)
            || looks_like_query_secret(word)
        {
            tokens_out.push("[r]".to_string());
        } else {
            tokens_out.push(word.to_string());
        }
    }

    truncate_chars(&tokens_out.join(" "), max_chars)
}

fn scrub_source_path(raw: &str) -> String {
    let normalized = raw.replace('\\', "/");
    for marker in [
        "/src/desktop/src-tauri/",
        "/src/desktop/",
        "/.cargo/registry/src/",
        "/.cargo/git/checkouts/",
        "/rustc/",
    ] {
        if let Some(pos) = normalized.find(marker) {
            let tail = &normalized[pos + 1..];
            if marker == "/rustc/" {
                if let Some(rest) = tail.strip_prefix("rustc/") {
                    if let Some((_, after_hash)) = rest.split_once('/') {
                        return format!("rustc/{after_hash}");
                    }
                }
            } else if marker == "/.cargo/registry/src/" {
                if let Some(rest) = tail.strip_prefix(".cargo/registry/src/") {
                    if let Some((_, after_index)) = rest.split_once('/') {
                        return format!("cargo/{after_index}");
                    }
                }
            }
            return tail.to_string();
        }
    }
    redact_text(&normalized, MAX_FRAME_CHARS)
}

fn scrub_backtrace_frames(location_frame: Option<String>, backtrace_text: &str) -> Vec<String> {
    let mut frames = Vec::with_capacity(MAX_STACK_FRAMES);
    if let Some(loc) = location_frame {
        let clean = truncate_chars(&loc, MAX_FRAME_CHARS);
        if !clean.is_empty() {
            frames.push(clean);
        }
    }

    let mut pending_symbol: Option<String> = None;
    for raw_line in backtrace_text.lines() {
        if frames.len() >= MAX_STACK_FRAMES {
            break;
        }
        let line = raw_line.trim();
        if line.is_empty() || line.eq_ignore_ascii_case("disabled backtrace") {
            continue;
        }
        if let Some(path_part) = line.strip_prefix("at ") {
            let scrubbed_path = scrub_source_path(path_part.trim());
            let entry = match pending_symbol.take() {
                Some(symbol) => format!("{symbol} ({scrubbed_path})"),
                None => scrubbed_path,
            };
            let clean = truncate_chars(&redact_text(&entry, MAX_FRAME_CHARS), MAX_FRAME_CHARS);
            if !clean.is_empty() && !frames.contains(&clean) {
                frames.push(clean);
            }
            continue;
        }
        if let Some((_, after_colon)) = line.split_once(':') {
            let candidate = after_colon.trim();
            if candidate.is_empty()
                || candidate.starts_with("std::backtrace")
                || candidate.starts_with("core::panicking")
                || candidate.starts_with("std::panicking")
                || candidate.starts_with("rust_begin_unwind")
            {
                pending_symbol = None;
                continue;
            }
            if let Some(prev) = pending_symbol.take() {
                let clean = truncate_chars(&redact_text(&prev, MAX_FRAME_CHARS), MAX_FRAME_CHARS);
                if !clean.is_empty() && !frames.contains(&clean) && frames.len() < MAX_STACK_FRAMES
                {
                    frames.push(clean);
                }
            }
            pending_symbol = Some(candidate.to_string());
        }
    }

    if frames.len() < MAX_STACK_FRAMES {
        if let Some(prev) = pending_symbol.take() {
            let clean = truncate_chars(&redact_text(&prev, MAX_FRAME_CHARS), MAX_FRAME_CHARS);
            if !clean.is_empty() && !frames.contains(&clean) {
                frames.push(clean);
            }
        }
    }

    frames.truncate(MAX_STACK_FRAMES);
    frames
}

pub(crate) fn sanitize_surface(url: Option<&str>) -> String {
    let Some(raw) = url else {
        return "/other".to_string();
    };
    let Ok(parsed) = url::Url::parse(raw) else {
        return "/other".to_string();
    };
    let path = parsed.path();
    if path == "/c" || path.starts_with("/c/") {
        if path.starts_with("/c/channels/") {
            "/c/channel".to_string()
        } else if path.starts_with("/c/dms/") {
            "/c/dm".to_string()
        } else if path.starts_with("/c/me") {
            "/c/me".to_string()
        } else if path.starts_with("/c/invite") {
            "/c/invite".to_string()
        } else {
            "/c".to_string()
        }
    } else if path == "/sign-in" || path.starts_with("/sign-in/") {
        "/sign-in".to_string()
    } else {
        "/other".to_string()
    }
}

fn build_panic_event(
    app_version: &str,
    payload_message: &str,
    location: Option<(&str, u32, u32)>,
    backtrace_text: &str,
) -> NativeErrorEvent {
    let location_frame = location.map(|(file, line, col)| {
        format!("panic at {}:{line}:{col}", scrub_source_path(file))
    });
    let message = redact_text(payload_message, MAX_MESSAGE_CHARS);
    let stack = scrub_backtrace_frames(location_frame, backtrace_text);

    NativeErrorEvent {
        platform: current_platform().to_string(),
        kind: "rust_panic".to_string(),
        app_version: app_version.to_string(),
        surface: "/other".to_string(),
        boundary: "rust_panic".to_string(),
        name: "RustPanic".to_string(),
        code: "panic_hook".to_string(),
        message: if message.is_empty() {
            "Rust panic".to_string()
        } else {
            message
        },
        stack,
        state: None,
    }
}

fn serialize_bounded_record(mut record: PendingCrashRecord) -> Option<Vec<u8>> {
    let mut encoded = serde_json::to_vec(&record).ok()?;
    if encoded.len() <= MAX_PENDING_WRITE_BYTES {
        return Some(encoded);
    }
    record.event.stack.truncate(4);
    encoded = serde_json::to_vec(&record).ok()?;
    if encoded.len() <= MAX_PENDING_WRITE_BYTES {
        return Some(encoded);
    }
    record.event.stack.clear();
    record.event.message = truncate_chars(&record.event.message, 128);
    encoded = serde_json::to_vec(&record).ok()?;
    (encoded.len() <= MAX_PENDING_WRITE_BYTES).then_some(encoded)
}

fn write_atomic_windows_safe(path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let seq = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("telemetry");
    let tmp = path.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    if fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, path).is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(&tmp);
    fs::write(path, bytes)
}

#[cfg(any(target_os = "android", test))]
fn append_bounded_jsonl_to(dir: &Path, filename: &str, line_json: &str) -> bool {
    if line_json.is_empty() || line_json.contains('\n') || line_json.len() > MAX_JSONL_QUEUE_BYTES {
        return false;
    }
    let _guard = JSONL_QUEUE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let path = dir.join(filename);
    let mut lines: Vec<String> = fs::read_to_string(&path).ok().filter(|r| r.len() <= MAX_JSONL_QUEUE_BYTES)
        .map(|r| r.lines().map(str::trim).filter(|l| l.starts_with('{') && l.ends_with('}')).map(ToOwned::to_owned).collect())
        .unwrap_or_default();
    lines.push(line_json.to_string());
    if lines.len() > MAX_JSONL_QUEUE_LINES { lines.drain(..lines.len() - MAX_JSONL_QUEUE_LINES); }
    let mut payload = lines.join("\n");
    while payload.len() > MAX_JSONL_QUEUE_BYTES && lines.len() > 1 { lines.remove(0); payload = lines.join("\n"); }
    payload.len() <= MAX_JSONL_QUEUE_BYTES && write_atomic_windows_safe(&path, payload.as_bytes()).is_ok()
}

fn write_pending_crash_to(dir: &Path, event: NativeErrorEvent, now_epoch_secs: u64) -> bool {
    let record = PendingCrashRecord {
        created_at_epoch_secs: now_epoch_secs,
        attempts: 0,
        event,
    };
    let Some(bytes) = serialize_bounded_record(record) else {
        return false;
    };
    let dest = dir.join(PENDING_CRASH_FILENAME);
    write_atomic_windows_safe(&dest, &bytes).is_ok()
}

#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
fn load_valid_pending_crash(dir: &Path, now_epoch_secs: u64) -> Option<PendingCrashRecord> {
    let path = dir.join(PENDING_CRASH_FILENAME);
    let metadata = match fs::metadata(&path) {
        Ok(meta) => meta,
        Err(_) => return None,
    };
    if !metadata.is_file() || metadata.len() > MAX_PENDING_READ_BYTES {
        let _ = fs::remove_file(&path);
        return None;
    }
    let bytes = match fs::read(&path) {
        Ok(data) => data,
        Err(_) => {
            let _ = fs::remove_file(&path);
            return None;
        }
    };
    let record = match serde_json::from_slice::<PendingCrashRecord>(&bytes) {
        Ok(parsed) => parsed,
        Err(_) => {
            let _ = fs::remove_file(&path);
            return None;
        }
    };
    let age = now_epoch_secs.saturating_sub(record.created_at_epoch_secs);
    if age > MAX_PENDING_AGE_SECS || record.attempts >= MAX_UPLOAD_ATTEMPTS {
        let _ = fs::remove_file(&path);
        return None;
    }
    Some(record)
}

#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
fn classify_upload_status(status: Option<u16>) -> UploadDisposition {
    match status {
        Some(200..=299) => UploadDisposition::Delete,
        Some(code @ 400..=499) if code != 408 && code != 429 => UploadDisposition::Delete,
        _ => UploadDisposition::RetryOrDrop,
    }
}

#[cfg_attr(not(any(desktop, test)), allow(dead_code))]
fn apply_pending_upload_outcome(
    dir: &Path,
    mut record: PendingCrashRecord,
    status: Option<u16>,
) {
    let path = dir.join(PENDING_CRASH_FILENAME);
    match classify_upload_status(status) {
        UploadDisposition::Delete => {
            let _ = fs::remove_file(&path);
        }
        UploadDisposition::RetryOrDrop => {
            record.attempts = record.attempts.saturating_add(1);
            if record.attempts >= MAX_UPLOAD_ATTEMPTS {
                let _ = fs::remove_file(&path);
            } else if let Some(bytes) = serialize_bounded_record(record) {
                let _ = write_atomic_windows_safe(&path, &bytes);
            } else {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

pub fn install_panic_hook() {
    if !telemetry_enabled() {
        return;
    }
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if !telemetry_enabled() {
                return;
            }
            let Some(dir) = CRASH_DIR.get() else {
                return;
            };
            let payload_message = if let Some(msg) = info.payload().downcast_ref::<&str>() {
                *msg
            } else if let Some(msg) = info.payload().downcast_ref::<String>() {
                msg.as_str()
            } else {
                "non-string panic payload"
            };
            let location = info
                .location()
                .map(|loc| (loc.file(), loc.line(), loc.column()));
            let backtrace = std::backtrace::Backtrace::force_capture().to_string();
            let event = build_panic_event(&current_app_version(), payload_message, location, &backtrace);
            let _ = write_pending_crash_to(dir, event, current_epoch_secs());
        }));
        previous(info);
    }));
}

#[cfg(desktop)]
fn build_http_client() -> Result<reqwest::Client, reqwest::Error> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
        .timeout(HTTP_REQUEST_TIMEOUT)
        .build()
}

#[cfg(desktop)]
fn shared_http_client() -> Option<&'static reqwest::Client> {
    if let Some(client) = HTTP_CLIENT.get() {
        return Some(client);
    }
    let built = build_http_client().ok()?;
    let _ = HTTP_CLIENT.set(built);
    HTTP_CLIENT.get()
}

#[cfg(desktop)]
async fn post_json_batch(endpoint: &str, app_version: &str, body: serde_json::Value) -> Option<u16> {
    let client = shared_http_client()?;
    let user_agent = native_user_agent(app_version);
    let response = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(NATIVE_CLIENT_HEADER, NATIVE_CLIENT_VALUE)
        .header(reqwest::header::USER_AGENT, user_agent)
        .json(&body)
        .send()
        .await
        .ok()?;
    Some(response.status().as_u16())
}

#[cfg(desktop)]
async fn post_event(event: NativeErrorEvent) -> Option<u16> {
    let app_version = event.app_version.clone();
    post_json_batch(TELEMETRY_ENDPOINT, &app_version, serde_json::json!({ "events": [event] })).await
}

#[cfg(desktop)]
pub fn setup(handle: &tauri::AppHandle) {
    let _ = APP_VERSION.set(handle.package_info().version.to_string());
    if let Ok(dir) = tauri::Manager::path(handle).app_local_data_dir() {
        let _ = CRASH_DIR.set(dir.clone());
        if telemetry_enabled() {
            tauri::async_runtime::spawn(async move {
                let Some(record) = load_valid_pending_crash(&dir, current_epoch_secs()) else {
                    return;
                };
                let status = post_event(record.event.clone()).await;
                apply_pending_upload_outcome(&dir, record, status);
            });
        }
    }
}

#[cfg(any(target_os = "android", test))]
fn resolve_android_crash_dir(app_local_data_dir: &Path) -> PathBuf {
    if app_local_data_dir
        .file_name()
        .is_some_and(|name| name == "files")
    {
        app_local_data_dir.to_path_buf()
    } else {
        app_local_data_dir.join("files")
    }
}

#[cfg(target_os = "ios")]
fn ios_flush_pending_crash(file_path: &Path) {
    use objc2::{msg_send, runtime::AnyClass, sel};
    use objc2_foundation::NSString;

    let Some(path_str) = file_path.to_str() else {
        return;
    };
    unsafe {
        let Some(class) = AnyClass::get(c"AlookNativeTelemetry") else {
            return;
        };
        if !class
            .metaclass()
            .responds_to(sel!(flushPendingCrashAtPath:))
        {
            return;
        }
        let ns_path = NSString::from_str(path_str);
        let _: () = msg_send![class, flushPendingCrashAtPath: &*ns_path];
    }
}

#[cfg(target_os = "ios")]
fn ios_submit_json(is_analytics: bool, json: &str) {
    use objc2::{msg_send, runtime::AnyClass, sel};
    use objc2_foundation::NSString;
    let selector = if is_analytics { sel!(submitAnalyticsJson:) } else { sel!(submitEventJson:) };
    unsafe {
        if let Some(class) = AnyClass::get(c"AlookNativeTelemetry") {
            if class.metaclass().responds_to(selector) {
                let ns_json = NSString::from_str(json);
                if is_analytics { let _: () = msg_send![class, submitAnalyticsJson: &*ns_json]; }
                else { let _: () = msg_send![class, submitEventJson: &*ns_json]; }
            }
        }
    }
}

#[cfg(target_os = "ios")]
fn ios_submit_event(event: &NativeErrorEvent) {
    if let Ok(json) = serde_json::to_string(event) { ios_submit_json(false, &json); }
}

#[cfg(target_os = "ios")]
fn ios_submit_analytics(event: &NativeAnalyticsEvent) {
    if let Ok(json) = serde_json::to_string(event) { ios_submit_json(true, &json); }
}

#[cfg(target_os = "ios")]
pub fn setup(handle: &tauri::AppHandle) {
    let _ = APP_VERSION.set(handle.package_info().version.to_string());
    if let Ok(dir) = tauri::Manager::path(handle).app_local_data_dir() {
        let _ = CRASH_DIR.set(dir.clone());
        if telemetry_enabled() {
            ios_flush_pending_crash(&dir.join(PENDING_CRASH_FILENAME));
        }
    }
}

#[cfg(target_os = "android")]
pub fn setup(handle: &tauri::AppHandle) {
    let _ = APP_VERSION.set(handle.package_info().version.to_string());
    if let Ok(dir) = tauri::Manager::path(handle).app_local_data_dir() {
        let _ = CRASH_DIR.set(resolve_android_crash_dir(&dir));
    }
}

pub fn report_non_fatal(
    kind: &str,
    boundary: &str,
    name: &str,
    code: &str,
    message: &str,
    surface_url: Option<&str>,
    recovery_attempt: Option<u32>,
) {
    report_non_fatal_with_dedup_key(
        kind, boundary, name, (code, code), message, surface_url, recovery_attempt,
    );
}

pub(crate) fn report_non_fatal_with_dedup_key(
    kind: &str,
    boundary: &str,
    name: &str,
    (code, dedup_key_suffix): (&str, &str),
    message: &str,
    surface_url: Option<&str>,
    recovery_attempt: Option<u32>,
) {
    if !telemetry_enabled() {
        return;
    }
    let dedup_key = format!("{kind}:{boundary}:{dedup_key_suffix}");
    let allowed = SESSION_DEDUP
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .allow(&dedup_key, Instant::now());
    if !allowed {
        return;
    }

    let event = NativeErrorEvent {
        platform: current_platform().to_string(),
        kind: kind.to_string(),
        app_version: current_app_version(),
        surface: sanitize_surface(surface_url),
        boundary: boundary.to_string(),
        name: name.to_string(),
        code: code.to_string(),
        message: redact_text(message, MAX_MESSAGE_CHARS),
        stack: Vec::new(),
        state: recovery_attempt.map(|attempt| NativeErrorState {
            recovery_attempt: Some(attempt),
            ..NativeErrorState::default()
        }),
    };

    dispatch_error_event(event);
}

fn dispatch_error_event(event: NativeErrorEvent) {
    #[cfg(desktop)]
    {
        tauri::async_runtime::spawn(async move {
            let _ = post_event(event).await;
        });
    }
    #[cfg(target_os = "ios")]
    {
        ios_submit_event(&event);
    }
    #[cfg(target_os = "android")]
    if let (Some(dir), Ok(json)) = (CRASH_DIR.get(), serde_json::to_string(&event)) {
        let _ = append_bounded_jsonl_to(dir, PENDING_NON_FATAL_FILENAME, &json);
    }
}

pub(crate) fn build_notification_pipeline_event(
    stage: &str,
    outcome: &str,
    duration_ms: Option<u64>,
) -> Option<NativeErrorEvent> {
    if !matches!(
        stage,
        "permission" | "register" | "present" | "tap" | "dismiss" | "badge"
    ) || !matches!(
        outcome,
        "ok" | "suppressed" | "denied" | "error" | "timeout" | "stale"
    ) {
        return None;
    }
    Some(NativeErrorEvent {
        platform: current_platform().to_string(),
        kind: "notification_pipeline".to_string(),
        app_version: current_app_version(),
        surface: "/c".to_string(),
        boundary: "notification_pipeline".to_string(),
        name: "NotificationPipeline".to_string(),
        code: format!("{stage}_{outcome}"),
        message: format!("Notification {stage}: {outcome}"),
        stack: Vec::new(),
        state: Some(NativeErrorState {
            notif_stage: Some(stage.to_string()),
            notif_outcome: Some(outcome.to_string()),
            duration_ms: duration_ms.map(|ms| ms.min(86_400_000)),
            ..NativeErrorState::default()
        }),
    })
}

pub(crate) fn report_notification_pipeline(stage: &str, outcome: &str, duration_ms: Option<u64>) {
    if !telemetry_enabled() {
        return;
    }
    let Some(event) = build_notification_pipeline_event(stage, outcome, duration_ms) else {
        return;
    };
    let dedup_key = format!("notification_pipeline:{stage}:{outcome}");
    let allowed = NOTIF_DEDUP
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .allow_analytics(&dedup_key, outcome, Instant::now());
    if !allowed {
        return;
    }
    dispatch_error_event(event);
}

pub(crate) fn sanitize_analytics_slug(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() || looks_like_ipv4(trimmed) {
        return String::new();
    }
    let mut normalized = String::with_capacity(trimmed.len().min(48));
    let mut prev_underscore = false;
    for ch in trimmed.chars() {
        let lower = ch.to_ascii_lowercase();
        let mapped = if lower.is_ascii_lowercase()
            || lower.is_ascii_digit()
            || matches!(lower, '_' | '.' | '-')
        {
            lower
        } else {
            '_'
        };
        if mapped == '_' {
            if !prev_underscore && !normalized.is_empty() {
                normalized.push('_');
                prev_underscore = true;
            }
        } else {
            normalized.push(mapped);
            prev_underscore = false;
        }
    }
    let start = normalized
        .find(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        .unwrap_or(normalized.len());
    let mut slug = normalized[start..].trim_end_matches('_').to_string();
    if slug.len() > 48 {
        slug.truncate(48);
        while slug.ends_with('_') {
            slug.pop();
        }
    }
    if slug.is_empty()
        || !slug.as_bytes()[0].is_ascii_alphanumeric()
        || slug.bytes().all(|b| b.is_ascii_digit())
        || looks_like_ipv4(&slug)
    {
        return String::new();
    }
    slug
}

pub(crate) fn build_analytics_event(kind: &str, name: &str, surface: &str, target: &str, outcome: &str, error_code: Option<&str>, duration_ms: Option<u64>) -> Option<NativeAnalyticsEvent> {
    if !matches!(kind, "operation" | "lifecycle") || name.is_empty() { return None; }
    Some(NativeAnalyticsEvent {
        kind: kind.into(), name: name.into(), client_type: if cfg!(desktop) { "desktop" } else { "mobile" }.into(),
        platform: analytics_platform().into(), app_version: current_app_version(),
        surface: sanitize_analytics_slug(surface),
        target: sanitize_analytics_slug(target),
        outcome: outcome.into(),
        error_code: error_code.map(sanitize_analytics_slug).unwrap_or_default(),
        duration_ms: duration_ms.filter(|ms| *ms > 0).map(|ms| ms.min(86_400_000)),
    })
}

pub fn report_analytics_event(kind: &str, name: &str, surface: &str, target: &str, outcome: &str, error_code: Option<&str>, duration_ms: Option<u64>) {
    if !telemetry_enabled() { return; }
    let Some(event) = build_analytics_event(kind, name, surface, target, outcome, error_code, duration_ms) else { return; };
    let dedup_key = format!(
        "{}:{}:{}:{}:{}",
        event.name, event.surface, event.target, event.outcome, event.error_code
    );
    let allowed = ANALYTICS_DEDUP
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .allow_analytics(&dedup_key, &event.outcome, Instant::now());
    if !allowed { return; }
    #[cfg(desktop)]
    tauri::async_runtime::spawn(async move {
        let v = event.app_version.clone();
        let _ = post_json_batch(ANALYTICS_ENDPOINT, &v, serde_json::json!({ "events": [event] })).await;
    });
    #[cfg(target_os = "ios")]
    ios_submit_analytics(&event);
    #[cfg(target_os = "android")]
    if let (Some(dir), Ok(json)) = (CRASH_DIR.get(), serde_json::to_string(&event)) {
        let _ = append_bounded_jsonl_to(dir, PENDING_ANALYTICS_FILENAME, &json);
    }
}

#[cfg(desktop)]
pub(crate) fn report_daemon_lifecycle_event(event: &str, message: &str) {
    let dedup_suffix = format!("lifecycle:{event}");
    report_non_fatal_with_dedup_key(
        "daemon_lifecycle_event",
        "desktop_daemon_lifecycle",
        "DaemonLifecycleEvent",
        (event, &dedup_suffix),
        message,
        Some(crate::app_origin::PRODUCTION_APP_TARGET),
        None,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "alook-native-telemetry-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("temp dir creation must succeed");
        dir
    }

    #[test]
    fn redacts_paths_tokens_emails_ipv4_and_urls_across_platforms() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig12345678";
        let raw = format!(
            "Panic in /Users/alice/dev/app.rs and /home/bob/work/x.rs and C:\\Users\\charlie\\AppData\\Local\\a.exe \
             for alice@example.com Bearer {jwt} alook_secret_key_99 anon_session_123 \
             peer 192.168.1.42 https://alook.ai/c/invite/invSecret?token=abc /var/mobile/Containers/Data/Application/UUID/a.db \
             /data/user/0/ai.alook.android/files/x.json release 0.1.113"
        );
        let clean = redact_text(&raw, 1024);
        for forbidden in [
            "alice",
            "bob",
            "charlie",
            jwt,
            "alook_secret_key_99",
            "anon_session_123",
            "192.168.1.42",
            "invSecret",
            "token=abc",
            "UUID",
            "ai.alook.android",
        ] {
            assert!(!clean.contains(forbidden), "leaked {forbidden} in: {clean}");
        }
        assert!(clean.contains("release 0.1.113"), "semver preserved: {clean}");
    }

    #[test]
    fn caps_stack_frames_at_8_and_scrubs_source_paths() {
        let mut fake_bt = String::new();
        for i in 0..14 {
            fake_bt.push_str(&format!(
                "  {i}: alook_desktop_lib::module::fn_{i}\n             at /Users/alice/repo/src/desktop/src-tauri/src/lib.rs:{}\n",
                100 + i
            ));
        }
        let event = build_panic_event(
            "0.1.113",
            "index out of bounds for /Users/alice/secret.txt",
            Some(("/Users/alice/repo/src/desktop/src-tauri/src/updater.rs", 651, 9)),
            &fake_bt,
        );
        assert_eq!(event.kind, "rust_panic");
        assert_eq!(event.boundary, "rust_panic");
        assert_eq!(event.app_version, "0.1.113");
        assert_eq!(event.stack.len(), MAX_STACK_FRAMES);
        assert_eq!(
            event.stack[0],
            "panic at src/desktop/src-tauri/src/updater.rs:651:9"
        );
        for frame in &event.stack {
            assert!(!frame.contains("alice"), "leaked username in frame: {frame}");
            assert!(frame.chars().count() <= MAX_FRAME_CHARS);
        }
        assert!(!event.message.contains("alice"));
    }

    #[test]
    fn atomic_single_slot_write_replace_and_eviction_on_age_and_attempts() {
        let dir = unique_temp_dir("atomic");
        let ev1 = build_panic_event("0.1.113", "first panic", None, "");
        let ev2 = build_panic_event("0.1.113", "second panic", None, "");

        assert!(write_pending_crash_to(&dir, ev1, 1_000));
        assert!(write_pending_crash_to(&dir, ev2.clone(), 1_100));

        // Single slot overwritten cleanly on repeated crash
        let loaded = load_valid_pending_crash(&dir, 1_200).expect("record should load");
        assert_eq!(loaded.event.message, ev2.message);
        assert_eq!(loaded.attempts, 0);

        // Retry increments attempts and deletes once >= 3
        apply_pending_upload_outcome(&dir, loaded, Some(503));
        let attempt1 = load_valid_pending_crash(&dir, 1_250).expect("attempt 1 remains");
        assert_eq!(attempt1.attempts, 1);
        apply_pending_upload_outcome(&dir, attempt1, None);
        let attempt2 = load_valid_pending_crash(&dir, 1_300).expect("attempt 2 remains");
        assert_eq!(attempt2.attempts, 2);
        apply_pending_upload_outcome(&dir, attempt2, Some(429));
        assert!(!dir.join(PENDING_CRASH_FILENAME).exists());

        // Permanent 4xx deletes immediately
        assert!(write_pending_crash_to(&dir, ev2.clone(), 2_000));
        let rec400 = load_valid_pending_crash(&dir, 2_010).expect("record exists");
        apply_pending_upload_outcome(&dir, rec400, Some(400));
        assert!(!dir.join(PENDING_CRASH_FILENAME).exists());

        // 204 deletes immediately
        assert!(write_pending_crash_to(&dir, ev2.clone(), 3_000));
        let rec204 = load_valid_pending_crash(&dir, 3_010).expect("record exists");
        apply_pending_upload_outcome(&dir, rec204, Some(204));
        assert!(!dir.join(PENDING_CRASH_FILENAME).exists());

        // Older than 7 days is dropped
        assert!(write_pending_crash_to(&dir, ev2, 100));
        assert!(load_valid_pending_crash(&dir, 100 + MAX_PENDING_AGE_SECS + 1).is_none());
        assert!(!dir.join(PENDING_CRASH_FILENAME).exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_strict_mute_gates_for_debug_test_smoke_ci_and_opt_out() {
        let none = |_: &str| None;
        assert!(should_enable_telemetry(
            false,
            false,
            false,
            TELEMETRY_ENDPOINT,
            none
        ));
        assert!(!should_enable_telemetry(
            true,
            false,
            false,
            TELEMETRY_ENDPOINT,
            none
        ));
        assert!(!should_enable_telemetry(
            false,
            true,
            false,
            TELEMETRY_ENDPOINT,
            none
        ));
        assert!(!should_enable_telemetry(
            false,
            false,
            true,
            TELEMETRY_ENDPOINT,
            none
        ));
        assert!(!should_enable_telemetry(
            false,
            false,
            false,
            "http://localhost:3000/api/client-errors",
            none
        ));
        for blocked_var in [
            "CI",
            "ALOOK_CACHE_RESET_SMOKE_DIR",
            "ALOOK_CACHE_RESET_SMOKE_PORT",
            "ALOOK_CACHE_RESET_SMOKE_ID",
        ] {
            assert!(!should_enable_telemetry(
                false,
                false,
                false,
                TELEMETRY_ENDPOINT,
                |k| (k == blocked_var).then(|| "1".to_string())
            ));
        }
        assert!(!should_enable_telemetry(
            false,
            false,
            false,
            TELEMETRY_ENDPOINT,
            |k| (k == "ALOOK_DISABLE_NATIVE_TELEMETRY").then(|| "1".to_string())
        ));
        // Under cfg(test), telemetry_enabled() is always false
        assert!(!telemetry_enabled());
    }

    #[test]
    fn session_dedup_enforces_window_and_session_cap() {
        let mut dedup = SessionDedup::default();
        let t0 = Instant::now();
        assert!(dedup.allow("webview_terminated:webview_recovery:render_process_exited", t0));
        assert!(!dedup.allow(
            "webview_terminated:webview_recovery:render_process_exited",
            t0 + Duration::from_secs(30)
        ));
        assert!(dedup.allow(
            "webview_terminated:webview_recovery:render_process_exited",
            t0 + Duration::from_secs(61)
        ));

        for i in 0..20 {
            let _ = dedup.allow(&format!("k:{i}"), t0 + Duration::from_secs(120 + i as u64));
        }
        assert_eq!(dedup.sent_count, SESSION_MAX_NON_FATAL_EVENTS);
    }

    #[test]
    fn user_agent_and_batch_json_match_api_contract() {
        let ua = native_user_agent("0.1.113");
        assert!(ua.starts_with("AlookNative/0.1.113 ("));
        assert!(ua.ends_with(')'));

        let ev = build_panic_event("0.1.113", "boom", None, "");
        let json = serde_json::to_value(serde_json::json!({ "events": [ev] })).unwrap();
        let first = &json["events"][0];
        assert_eq!(first["kind"], "rust_panic");
        assert_eq!(first["appVersion"], "0.1.113");
        assert_eq!(first["boundary"], "rust_panic");
        assert_eq!(first["surface"], "/other");
        assert!(first.get("userId").is_none());
    }

    #[cfg(desktop)]
    #[test]
    fn build_http_client_succeeds_without_updater_init() {
        let client = build_http_client();
        assert!(client.is_ok(), "reqwest client must build cleanly without updater init: {client:?}");
    }

    #[test]
    fn redacts_multibyte_utf8_and_delimited_secret_prefixes_without_panicking() {
        let mac_user = "\u{5f20}\u{4f1f}"; // cjk-fixture
        let win_user = "\u{65e5}\u{672c}\u{8a9e}"; // cjk-fixture
        let mac_prefix = "/Users/";
        let win_prefix = "C:\\Users\\";
        let samples = [
            "网络连接失败——请稍后重试… “Alook” 🚀🔥".to_string(), // cjk-fixture
            format!("更新失败：{mac_prefix}{mac_user}/Library/Application Support/Alook/db.sqlite"), // cjk-fixture
            format!("エラー発生 {win_prefix}{win_user}\\AppData\\Local\\Alook\\cache.bin — 完了…"), // cjk-fixture
            "🚀https://alook.ai/c/invite/invTok99🔥 中文后缀".to_string(), // cjk-fixture
            format!("“http://localhost:3000/c?token=abc” 和 file://{mac_prefix}{mac_user}/a.txt"), // cjk-fixture
            "key=alook_secret_99 auth=anon_12345 token:Bearer_xyz123 status=ok src/lib.rs:42"
                .to_string(),
        ];
        for sample in &samples {
            let clean = redact_text(sample, 256);
            assert!(!clean.contains(mac_user), "leaked CJK macOS home in: {clean}");
            assert!(!clean.contains(win_user), "leaked CJK Windows home in: {clean}");
            assert!(!clean.contains("invTok99"), "leaked invite token in: {clean}");
            assert!(!clean.contains("alook_secret_99"), "leaked delimited alook key in: {clean}");
            assert!(!clean.contains("anon_12345"), "leaked delimited anon key in: {clean}");
            assert!(!clean.contains("Bearer_xyz123"), "leaked delimited bearer token in: {clean}");
        }
        let delimited = redact_text(&samples[5], 256);
        assert!(delimited.contains("status=ok"), "must preserve normal key=value: {delimited}");
        assert!(delimited.contains("src/lib.rs:42"), "must preserve file:line: {delimited}");
    }

    #[test]
    fn android_crash_dir_aligns_with_kotlin_files_dir() {
        let data_dir = PathBuf::from("/data/user/0/ai.alook.android");
        assert_eq!(
            resolve_android_crash_dir(&data_dir),
            PathBuf::from("/data/user/0/ai.alook.android/files")
        );
        let already_files = PathBuf::from("/data/user/0/ai.alook.android/files");
        assert_eq!(resolve_android_crash_dir(&already_files), already_files);
    }

    #[test]
    fn redacts_spaced_windows_usernames_and_websocket_urls() {
        let win_spaced = redact_text(
            "failed opening C:\\Users\\John Doe\\AppData\\Local\\Alook\\runtime\\current.json",
            256,
        );
        assert_eq!(
            win_spaced,
            "failed opening [home]\\AppData\\Local\\Alook\\runtime\\current.json"
        );
        assert!(!win_spaced.contains("John") && !win_spaced.contains("Doe"));

        let ws_clean = redact_text(
            "socket error wss://alook.ai/api/ws/community-daemon?token=sec1 and ws://127.0.0.1:8789/ws?id=2",
            256,
        );
        assert_eq!(ws_clean, "socket error [url] and [url]");
        assert!(!ws_clean.contains("sec1") && !ws_clean.contains("8789"));

        let bounded_posix = redact_text("failed at /Users/alice reading /var/log/alook.log", 256);
        assert_eq!(bounded_posix, "failed at [home] reading /var/log/alook.log");
    }

    #[test]
    fn builds_exempt_analytics_events_and_rejects_non_exempt_kinds() {
        assert!(build_analytics_event("feature", "native.startup", "finished", "cold", "ok", None, Some(100)).is_none());
        assert!(build_analytics_event("interaction", "native.startup", "finished", "cold", "ok", None, Some(100)).is_none());
        assert!(build_analytics_event("operation", "", "s", "t", "ok", None, None).is_none());

        let ev = build_analytics_event("lifecycle", "native.startup", "finished", "cold", "ok", None, Some(99_999_999)).unwrap();
        assert_eq!(ev.kind, "lifecycle");
        assert_eq!(ev.name, "native.startup");
        assert_eq!(ev.duration_ms, Some(86_400_000));
        let json = serde_json::to_value(&ev).unwrap();
        assert!(json.get("actorId").is_none());
        assert!(json.get("errorCode").is_none());

        let zero_dur = build_analytics_event("operation", "native.permissions", "computer_use", "ax_sc_status", "error", Some("both_denied"), Some(0)).unwrap();
        assert_eq!(zero_dur.duration_ms, None);
        assert_eq!(zero_dur.error_code, "both_denied");
    }

    #[test]
    fn appends_bounded_jsonl_queue_and_evicts_oldest_entries() {
        let dir = unique_temp_dir("jsonl");
        assert!(!append_bounded_jsonl_to(&dir, PENDING_NON_FATAL_FILENAME, ""));
        assert!(!append_bounded_jsonl_to(&dir, PENDING_NON_FATAL_FILENAME, "{\"a\":1}\n{\"b\":2}"));
        for i in 0..14 {
            assert!(append_bounded_jsonl_to(&dir, PENDING_NON_FATAL_FILENAME, &format!("{{\"seq\":{i}}}")));
        }
        let raw = fs::read_to_string(dir.join(PENDING_NON_FATAL_FILENAME)).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), MAX_JSONL_QUEUE_LINES);
        assert_eq!(lines[0], "{\"seq\":4}");
        assert_eq!(lines[9], "{\"seq\":13}");
        assert!(append_bounded_jsonl_to(&dir, PENDING_ANALYTICS_FILENAME, "{\"kind\":\"lifecycle\"}"));
        assert!(dir.join(PENDING_ANALYTICS_FILENAME).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn session_dedup_respects_custom_analytics_cap() {
        let mut dedup = SessionDedup::default();
        let t0 = Instant::now();
        for i in 0..30 {
            let _ = dedup.allow_with_cap(
                &format!("ev:{i}"),
                t0 + Duration::from_secs(i as u64),
                SESSION_MAX_ANALYTICS_EVENTS,
                None,
            );
        }
        assert_eq!(dedup.sent_count, SESSION_MAX_ANALYTICS_EVENTS);
    }

    #[test]
    fn session_dedup_caps_admitted_ok_events_per_key_without_throttling_other_keys_or_failures() {
        let mut dedup = SessionDedup::default();
        let t0 = Instant::now();
        let wake_ok = "native.local_bridge:wake:ipc:ok:";

        // 4 rapid ok calls within <60s admit only 1 and consume only 1 of the 4 per-key slots.
        assert!(dedup.allow_analytics(wake_ok, "ok", t0));
        assert!(!dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(1)));
        assert!(!dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(15)));
        assert!(!dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(59)));
        assert_eq!(dedup.sent_count, 1);

        // Next 3 calls spaced >60s apart all emit (slots 2, 3, 4); a 5th >60s call is capped.
        assert!(dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(61)));
        assert!(dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(122)));
        assert!(dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(183)));
        assert!(!dedup.allow_analytics(wake_ok, "ok", t0 + Duration::from_secs(244)));
        assert_eq!(dedup.sent_count, SESSION_MAX_OK_EVENTS_PER_KEY);

        // Distinct ok keys and failure/timeout outcomes continue emitting without being starved.
        let other_ok = "native.startup:finished:cold:ok:";
        let wake_timeout = "native.local_bridge:wake:ipc:timeout:ipc_timeout";
        let wake_err = "native.local_bridge:wake:ipc:error:http_503";
        assert!(dedup.allow_analytics(other_ok, "ok", t0 + Duration::from_secs(245)));
        for step in 0..6u64 {
            let ts = t0 + Duration::from_secs(300 + step * 61);
            assert!(dedup.allow_analytics(wake_timeout, "timeout", ts));
            assert!(dedup.allow_analytics(wake_err, "error", ts));
        }
        assert_eq!(dedup.sent_count, SESSION_MAX_OK_EVENTS_PER_KEY + 1 + 12);
    }

    #[test]
    fn sanitizes_analytics_slugs_and_rejects_numeric_and_ipv4() {
        assert_eq!(sanitize_analytics_slug("Capability_Probe"), "capability_probe");
        assert_eq!(sanitize_analytics_slug("/Users/Alice/My File.rs"), "users_alice_my_file.rs");
        assert_eq!(sanitize_analytics_slug("___leading-ok_"), "leading-ok");
        assert_eq!(sanitize_analytics_slug("12345678"), "");
        assert_eq!(sanitize_analytics_slug("192.168.1.42"), "");
        assert_eq!(sanitize_analytics_slug("___...---"), "");
        let long = "A".repeat(70);
        let sanitized_long = sanitize_analytics_slug(&long);
        assert_eq!(sanitized_long.len(), 48);
        assert!(sanitized_long.bytes().all(|b| b == b'a'));

        let ev = build_analytics_event(
            "operation",
            "native.update",
            "Auto Check",
            "192.168.1.42",
            "error",
            Some("12345"),
            Some(50),
        )
        .unwrap();
        assert_eq!(ev.surface, "auto_check");
        assert_eq!(ev.target, "");
        assert_eq!(ev.error_code, "");
    }

    #[test]
    fn concurrent_jsonl_appends_preserve_valid_lines_without_tmp_collision() {
        let dir = unique_temp_dir("jsonl-concurrent");
        let handles: Vec<_> = (0..6)
            .map(|tid| {
                let d = dir.clone();
                std::thread::spawn(move || {
                    for i in 0..5 {
                        assert!(append_bounded_jsonl_to(
                            &d,
                            PENDING_NON_FATAL_FILENAME,
                            &format!("{{\"t\":{tid},\"i\":{i}}}"),
                        ));
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
        let raw = fs::read_to_string(dir.join(PENDING_NON_FATAL_FILENAME)).unwrap();
        let lines: Vec<&str> = raw.lines().collect();
        assert_eq!(lines.len(), MAX_JSONL_QUEUE_LINES);
        for line in lines {
            let parsed: serde_json::Value = serde_json::from_str(line).expect("each line must be valid JSON");
            assert!(parsed.is_object());
        }
        let leftover_tmps = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp."))
            .count();
        assert_eq!(leftover_tmps, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(desktop)]
    #[test]
    fn reuses_cached_http_client_instance() {
        let first = shared_http_client().expect("cached client must initialize");
        let second = shared_http_client().expect("cached client must remain available");
        assert!(std::ptr::eq(first, second));
    }

    #[test]
    fn redacts_custom_schemes_and_oauth_query_secrets() {
        let raw = "callback ai.alook://auth/native/return?code=sec1&state=st1&ott=o1 \
            ai.alook.desktop://notification/open?ticket=t1 alook-recovery://boot?nonce=n1 \
            tauri://localhost/c?verifier=v1 intent://open#Intent;end \
            code=rawCode state=rawState attempt=rawAttempt ticket=rawTicket \
            nonce=rawNonce verifier=rawVerifier ott=rawOtt";
        let clean = redact_text(raw, 512);
        for forbidden in [
            "sec1",
            "st1",
            "o1",
            "t1",
            "n1",
            "v1",
            "rawCode",
            "rawState",
            "rawAttempt",
            "rawTicket",
            "rawNonce",
            "rawVerifier",
            "rawOtt",
            "ai.alook://",
            "alook-recovery://",
            "intent://",
        ] {
            assert!(!clean.contains(forbidden), "leaked {forbidden} in: {clean}");
        }
    }

    #[test]
    fn notification_pipeline_event_emits_zero_pii_enums_and_rejects_unknown_values() {
        let event = build_notification_pipeline_event("present", "ok", Some(35)).unwrap();
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["kind"], "notification_pipeline");
        assert_eq!(json["boundary"], "notification_pipeline");
        assert_eq!(json["state"]["notifStage"], "present");
        assert_eq!(json["state"]["notifOutcome"], "ok");
        assert_eq!(json["state"]["durationMs"], 35);
        assert!(json.get("userId").is_none());
        assert!(build_notification_pipeline_event("bad_stage", "ok", None).is_none());
        assert!(build_notification_pipeline_event("present", "bad_outcome", None).is_none());
    }
}
