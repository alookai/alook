#![cfg_attr(not(mobile), allow(dead_code))]

use crate::file_save::safe_name;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::fs::OpenOptions;
use std::{
    collections::{HashSet, VecDeque},
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::ipc::InvokeBody;

pub const SHARE_INTAKE_DIR_NAME: &str = "share-intake";
pub const SHARE_IN_MAX_FILES: usize = 10;
pub const SHARE_IN_MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
pub const SHARE_IN_MAX_CHUNK_BYTES: u32 = 256 * 1024;
pub const SHARE_IN_MAX_TEXT_BYTES: usize = 32 * 1024;
pub const SHARE_IN_MAX_URL_BYTES: usize = 4_096;
pub const SHARE_IN_MAX_MIME_LEN: usize = 127;
pub const SHARE_IN_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const SHARE_IN_MANIFEST_MAX_BYTES: u64 = 256 * 1024;
const SHARE_IN_STAGING_GRACE_SECS: u64 = 30;
const SHARE_IN_STAGING_PREFIX: &str = ".staging-";
pub const SHARE_IN_MAX_CONSUMED_IDS: usize = 64;

#[derive(Default)]
pub struct ConsumedBatches {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl ConsumedBatches {
    pub fn mark(&mut self, batch_id: &str) {
        let canonical = batch_id.to_ascii_lowercase();
        if self.set.insert(canonical.clone()) {
            self.order.push_back(canonical);
            while self.order.len() > SHARE_IN_MAX_CONSUMED_IDS {
                if let Some(oldest) = self.order.pop_front() {
                    self.set.remove(&oldest);
                }
            }
        }
    }

    pub fn snapshot(&self) -> HashSet<String> {
        self.set.clone()
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnlistenInput {
    pub registration_id: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BatchIdInput {
    pub batch_id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadChunkInput {
    pub batch_id: String,
    pub file_id: String,
    pub offset: u64,
    pub length: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareInFileMeta {
    pub file_id: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareInBatch {
    pub batch_id: String,
    pub received_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub files: Vec<ShareInFileMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated_file_count: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareInChunk {
    pub offset: u64,
    pub data: String,
    pub eof: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StagedFileEntry {
    file_id: String,
    staged_name: String,
    name: String,
    mime: String,
    bytes: u64,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StagedManifest {
    batch_id: String,
    received_at_ms: u64,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    files: Vec<StagedFileEntry>,
    #[serde(default)]
    truncated_file_count: Option<u32>,
    #[serde(default)]
    content_fingerprint: Option<String>,
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

pub fn parse_json_input<T: for<'de> Deserialize<'de>>(body: &InvokeBody) -> Result<T, String> {
    let InvokeBody::Json(value) = body else {
        return Err("invalid_request".into());
    };
    serde_json::from_value(value.clone()).map_err(|_| "invalid_request".to_owned())
}

pub fn valid_uuid_v4(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (index, byte) in bytes.iter().enumerate() {
        match index {
            8 | 13 | 18 | 23 => {
                if *byte != b'-' {
                    return false;
                }
            }
            14 => {
                if *byte != b'4' {
                    return false;
                }
            }
            19 => {
                if !matches!(*byte, b'8' | b'9' | b'a' | b'b' | b'A' | b'B') {
                    return false;
                }
            }
            _ => {
                if !byte.is_ascii_hexdigit() {
                    return false;
                }
            }
        }
    }
    true
}

#[cfg(any(target_os = "ios", test))]
pub fn is_share_in_deep_link(url: &url::Url) -> bool {
    if !url.scheme().eq_ignore_ascii_case("ai.alook") {
        return false;
    }
    if !matches!(url.host_str(), Some(host) if host.eq_ignore_ascii_case("share-in")) {
        return false;
    }
    if url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "" | "/")
    {
        return false;
    }
    let mut seen_id = false;
    for (key, value) in url.query_pairs() {
        if key != "id" || seen_id || !valid_uuid_v4(&value) {
            return false;
        }
        seen_id = true;
    }
    true
}

pub fn valid_file_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub fn valid_staged_name(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("item-") else {
        return false;
    };
    let Some(digits) = rest.strip_suffix(".bin") else {
        return false;
    };
    matches!(digits.parse::<usize>(), Ok(slot) if slot < SHARE_IN_MAX_FILES)
        && digits == digits.trim_start_matches('0').max("0")
}

pub fn normalize_mime(raw: &str) -> String {
    let candidate = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if candidate.len() <= SHARE_IN_MAX_MIME_LEN {
        let mut parts = candidate.split('/');
        if let (Some(ty), Some(sub), None) = (parts.next(), parts.next(), parts.next()) {
            let valid_part = |part: &str| {
                !part.is_empty()
                    && part != "*"
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
            };
            if valid_part(ty) && valid_part(sub) {
                return candidate;
            }
        }
    }
    "application/octet-stream".to_owned()
}

pub fn normalize_optional_text(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.bytes().any(|b| b == 0) {
        return Err("invalid_manifest".into());
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > SHARE_IN_MAX_TEXT_BYTES {
        return Err("invalid_manifest".into());
    }
    Ok(Some(trimmed.to_owned()))
}

pub fn normalize_optional_url(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(value) = raw else {
        return Ok(None);
    };
    if value.bytes().any(|b| b == 0) {
        return Err("invalid_manifest".into());
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.len() > SHARE_IN_MAX_URL_BYTES {
        return Err("invalid_manifest".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "invalid_manifest".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("invalid_manifest".into());
    }
    Ok(Some(trimmed.to_owned()))
}

#[cfg(unix)]
fn open_regular_nofollow(path: &Path) -> Result<File, String> {
    use std::os::unix::fs::OpenOptionsExt;

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    const O_NOFOLLOW: i32 = 0x0100;
    #[cfg(all(
        any(target_os = "android", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "arm")
    ))]
    const O_NOFOLLOW: i32 = 0o0100000;
    #[cfg(all(
        any(target_os = "android", target_os = "linux"),
        not(any(target_arch = "aarch64", target_arch = "arm"))
    ))]
    const O_NOFOLLOW: i32 = 0o0400000;

    let meta = fs::symlink_metadata(path).map_err(|_| "not_found".to_owned())?;
    if !meta.file_type().is_file() {
        return Err("invalid_file".into());
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(path)
        .map_err(|_| "not_found".to_owned())?;
    let opened_meta = file.metadata().map_err(|_| "invalid_file".to_owned())?;
    if !opened_meta.file_type().is_file() {
        return Err("invalid_file".into());
    }
    Ok(file)
}

#[cfg(not(unix))]
fn open_regular_nofollow(path: &Path) -> Result<File, String> {
    let meta = fs::symlink_metadata(path).map_err(|_| "not_found".to_owned())?;
    if !meta.file_type().is_file() {
        return Err("invalid_file".into());
    }
    File::open(path).map_err(|_| "not_found".to_owned())
}

fn ensure_contained_non_symlink_dir(root: &Path, batch_id: &str) -> Result<PathBuf, String> {
    if !valid_uuid_v4(batch_id) {
        return Err("invalid_request".into());
    }
    let canonical_batch = batch_id.to_ascii_lowercase();
    let dir = root.join(&canonical_batch);
    let meta = fs::symlink_metadata(&dir).map_err(|_| "not_found".to_owned())?;
    if !meta.file_type().is_dir() {
        return Err("not_found".into());
    }
    let root_canon = fs::canonicalize(root).map_err(|_| "not_found".to_owned())?;
    let dir_canon = fs::canonicalize(&dir).map_err(|_| "not_found".to_owned())?;
    if dir_canon.parent() != Some(root_canon.as_path()) {
        return Err("invalid_request".into());
    }
    Ok(dir_canon)
}

fn read_manifest_from_dir(batch_dir: &Path, expected_batch_id: &str) -> Result<StagedManifest, String> {
    let manifest_path = batch_dir.join("manifest.json");
    let file = open_regular_nofollow(&manifest_path)?;
    let size = file
        .metadata()
        .map_err(|_| "invalid_manifest".to_owned())?
        .len();
    if size == 0 || size > SHARE_IN_MANIFEST_MAX_BYTES {
        return Err("invalid_manifest".into());
    }
    let mut raw = Vec::with_capacity(size as usize);
    file.take(SHARE_IN_MANIFEST_MAX_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|_| "invalid_manifest".to_owned())?;
    if raw.len() as u64 > SHARE_IN_MANIFEST_MAX_BYTES {
        return Err("invalid_manifest".into());
    }
    let manifest: StagedManifest =
        serde_json::from_slice(&raw).map_err(|_| "invalid_manifest".to_owned())?;
    if !valid_uuid_v4(&manifest.batch_id)
        || manifest.batch_id.to_ascii_lowercase() != expected_batch_id
        || manifest.received_at_ms == 0
    {
        return Err("invalid_manifest".into());
    }
    Ok(manifest)
}

fn validate_staged_batch(
    batch_dir: &Path,
    expected_batch_id: &str,
    now_ms: u64,
) -> Result<(ShareInBatch, StagedManifest), String> {
    let manifest = read_manifest_from_dir(batch_dir, expected_batch_id)?;
    if manifest.received_at_ms.saturating_add(SHARE_IN_TTL_MS) < now_ms {
        return Err("expired".into());
    }
    let text = normalize_optional_text(manifest.text.clone())?;
    let url = normalize_optional_url(manifest.url.clone())?;
    if let Some(ref fingerprint) = manifest.content_fingerprint {
        if fingerprint.is_empty()
            || fingerprint.len() > 128
            || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err("invalid_manifest".into());
        }
    }
    if manifest.files.len() > SHARE_IN_MAX_FILES {
        return Err("invalid_manifest".into());
    }
    let mut seen_ids = std::collections::HashSet::new();
    let mut files = Vec::with_capacity(manifest.files.len());
    for entry in &manifest.files {
        if !valid_file_id(&entry.file_id)
            || !seen_ids.insert(entry.file_id.as_str())
            || !valid_staged_name(&entry.staged_name)
            || entry.bytes == 0
            || entry.bytes > SHARE_IN_MAX_FILE_BYTES
        {
            return Err("invalid_manifest".into());
        }
        let item_path = batch_dir.join(&entry.staged_name);
        let item_meta = fs::symlink_metadata(&item_path).map_err(|_| "invalid_manifest".to_owned())?;
        if !item_meta.file_type().is_file() || item_meta.len() != entry.bytes {
            return Err("invalid_manifest".into());
        }
        let width = match entry.width {
            Some(0) => return Err("invalid_manifest".into()),
            other => other,
        };
        let height = match entry.height {
            Some(0) => return Err("invalid_manifest".into()),
            other => other,
        };
        files.push(ShareInFileMeta {
            file_id: entry.file_id.clone(),
            name: safe_name(&entry.name),
            mime: normalize_mime(&entry.mime),
            bytes: entry.bytes,
            width,
            height,
        });
    }
    if text.is_none() && url.is_none() && files.is_empty() {
        return Err("invalid_manifest".into());
    }
    let truncated_file_count = match manifest.truncated_file_count {
        Some(0) => None,
        other => other,
    };
    let batch = ShareInBatch {
        batch_id: expected_batch_id.to_owned(),
        received_at_ms: manifest.received_at_ms,
        text,
        url,
        files,
        truncated_file_count,
    };
    Ok((batch, manifest))
}

fn is_staging_dir_name(name: &str) -> bool {
    name.strip_prefix(SHARE_IN_STAGING_PREFIX)
        .is_some_and(|rest| valid_uuid_v4(rest) && rest == rest.to_ascii_lowercase())
}

fn is_within_staging_grace(dir: &Path, now_sys: SystemTime) -> bool {
    let Ok(modified) = fs::symlink_metadata(dir).and_then(|m| m.modified()) else {
        return false;
    };
    match now_sys.duration_since(modified) {
        Ok(age) => age < Duration::from_secs(SHARE_IN_STAGING_GRACE_SECS),
        Err(_) => true,
    }
}

fn is_fresh_staging_dir(dir: &Path, now_sys: SystemTime) -> bool {
    if fs::symlink_metadata(dir.join("manifest.json")).is_ok() {
        return false;
    }
    is_within_staging_grace(dir, now_sys)
}

#[cfg(test)]
pub fn peek_oldest_valid_batch(root: &Path, now_ms: u64) -> Result<Option<ShareInBatch>, String> {
    peek_oldest_valid_batch_excluding(root, now_ms, &HashSet::new())
}

pub fn peek_oldest_valid_batch_excluding(
    root: &Path,
    now_ms: u64,
    excluded_ids: &HashSet<String>,
) -> Result<Option<ShareInBatch>, String> {
    peek_oldest_valid_batch_at(root, now_ms, SystemTime::now(), excluded_ids)
}

fn peek_oldest_valid_batch_at(
    root: &Path,
    now_ms: u64,
    now_sys: SystemTime,
    excluded_ids: &HashSet<String>,
) -> Result<Option<ShareInBatch>, String> {
    if !root.exists() {
        return Ok(None);
    }
    let entries = fs::read_dir(root).map_err(|_| "storage_unavailable".to_owned())?;
    let mut valid_batches = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_dir() {
            let _ = fs::remove_file(&path);
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            let _ = fs::remove_dir_all(&path);
            continue;
        };
        if is_staging_dir_name(&name) {
            if !is_within_staging_grace(&path, now_sys) {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        }
        if !valid_uuid_v4(&name) || name != name.to_ascii_lowercase() {
            let _ = fs::remove_dir_all(&path);
            continue;
        }
        if excluded_ids.contains(&name) {
            continue;
        }
        match validate_staged_batch(&path, &name, now_ms) {
            Ok((batch, _)) => valid_batches.push(batch),
            Err(_) => {
                if !is_fresh_staging_dir(&path, now_sys) {
                    let _ = fs::remove_dir_all(&path);
                }
            }
        }
    }
    valid_batches.sort_by(|a, b| {
        a.received_at_ms
            .cmp(&b.received_at_ms)
            .then_with(|| a.batch_id.cmp(&b.batch_id))
    });
    Ok(valid_batches.into_iter().next())
}

pub fn read_batch_chunk(
    root: &Path,
    input: &ReadChunkInput,
    now_ms: u64,
) -> Result<ShareInChunk, String> {
    if !valid_uuid_v4(&input.batch_id)
        || !valid_file_id(&input.file_id)
        || input.length == 0
        || input.length > SHARE_IN_MAX_CHUNK_BYTES
    {
        return Err("invalid_request".into());
    }
    let batch_id = input.batch_id.to_ascii_lowercase();
    let batch_dir = ensure_contained_non_symlink_dir(root, &batch_id)?;
    let (_, manifest) = validate_staged_batch(&batch_dir, &batch_id, now_ms)?;
    let entry = manifest
        .files
        .iter()
        .find(|item| item.file_id == input.file_id)
        .ok_or_else(|| "not_found".to_owned())?;
    if input.offset > entry.bytes {
        return Err("invalid_request".into());
    }
    let remaining = entry.bytes - input.offset;
    let to_read = remaining.min(u64::from(input.length)) as usize;
    let item_path = batch_dir.join(&entry.staged_name);
    let mut file = open_regular_nofollow(&item_path)?;
    if file.metadata().map_err(|_| "invalid_file".to_owned())?.len() != entry.bytes {
        return Err("invalid_file".into());
    }
    let mut buf = vec![0u8; to_read];
    if to_read > 0 {
        file.seek(SeekFrom::Start(input.offset))
            .map_err(|_| "read_failed".to_owned())?;
        file.read_exact(&mut buf)
            .map_err(|_| "read_failed".to_owned())?;
    }
    let eof = input.offset.saturating_add(to_read as u64) >= entry.bytes;
    Ok(ShareInChunk {
        offset: input.offset,
        data: STANDARD.encode(&buf),
        eof,
    })
}

pub fn delete_batch(root: &Path, batch_id: &str) -> Result<(), String> {
    if !valid_uuid_v4(batch_id) {
        return Err("invalid_request".into());
    }
    if !root.exists() {
        return Ok(());
    }
    let canonical = batch_id.to_ascii_lowercase();
    let target = root.join(&canonical);
    let Ok(meta) = fs::symlink_metadata(&target) else {
        return Ok(());
    };
    if meta.file_type().is_symlink() {
        fs::remove_file(&target).map_err(|_| "cleanup_failed".to_owned())?;
        return Ok(());
    }
    let batch_dir = ensure_contained_non_symlink_dir(root, &canonical)?;
    fs::remove_dir_all(batch_dir).map_err(|_| "cleanup_failed".to_owned())
}

pub fn discard_all_batches(root: &Path) -> Result<(), String> {
    if !root.exists() {
        return Ok(());
    }
    let entries = fs::read_dir(root).map_err(|_| "cleanup_failed".to_owned())?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_dir() {
            fs::remove_dir_all(&path).map_err(|_| "cleanup_failed".to_owned())?;
        } else {
            fs::remove_file(&path).map_err(|_| "cleanup_failed".to_owned())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
