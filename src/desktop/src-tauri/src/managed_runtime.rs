use crate::daemon_manifest::{
    is_valid_sha256_hex, managed_semver_gte, parse_managed_semver,
    validate_allowed_redirect_url, validate_allowed_release_url, PreparedStreamVerifier,
};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tar::{Archive, EntryType};
use tempfile::NamedTempFile;
use zip::ZipArchive;

pub(crate) const ALOOK_MANAGED_ROOT_ENV: &str = "ALOOK_MANAGED_ROOT";
pub(crate) const ALOOK_DAEMON_SLOT_ID_ENV: &str = "ALOOK_DAEMON_SLOT_ID";
pub(crate) const ALOOK_RELEASE_CHANNEL_ENV: &str = "ALOOK_RELEASE_CHANNEL";
pub(crate) const ALOOK_RELEASE_BASE_URL_ENV: &str = "ALOOK_RELEASE_BASE_URL";
pub(crate) const NODE_EXTRA_CA_CERTS_ENV: &str = "NODE_EXTRA_CA_CERTS";

pub(crate) const SLOT_MAX_COMPRESSED_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const SLOT_MAX_UNCOMPRESSED_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const SLOT_MAX_SINGLE_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const SLOT_MAX_ENTRIES: usize = 256;
pub(crate) const SLOT_MAX_PATH_DEPTH: usize = 8;

pub(crate) const NODE_MAX_COMPRESSED_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const NODE_MAX_SINGLE_FILE_BYTES: u64 = 160 * 1024 * 1024;
pub(crate) const NODE_MAX_ENTRIES: usize = 8_192;

const MAX_REDIRECT_HOPS: usize = 2;
const SMALL_FETCH_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_DOWNLOAD_HEADER_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT: Duration = Duration::from_secs(30);
const DEFAULT_DOWNLOAD_SOURCE_TOTAL_CAP: Duration = Duration::from_secs(600);
const DEFAULT_DOWNLOAD_MAX_RESUMES_PER_SOURCE: u8 = 3;
const LOCK_STALE_CORRUPT_AGE: Duration = Duration::from_secs(15);
const LOCK_POLL_INTERVAL: Duration = Duration::from_millis(25);
const MAX_CURRENT_JSON_BYTES: u64 = 64 * 1024;
/// Bounded retry schedule (~2.95s total) for Windows Defender / AV directory-rename locks
/// (`ERROR_ACCESS_DENIED` / `ERROR_SHARING_VIOLATION`) during staged runtime publication.
const DIR_RENAME_RETRY_DELAYS_MS: &[u64] = &[50, 100, 200, 350, 500, 750, 1000];

const SLOT_EXECUTABLE_ALLOWLIST: &[&str] = &[
    "dist/cli/index.js",
    "dist/assets/computer-driver/macos/alook-computer-macos",
];

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

const STRIPPED_EXACT_ENV_KEYS: &[&str] = &[
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_INSPECT",
    "NODE_INSPECT_RESUME_ON_START",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "APPDIR",
    "APPIMAGE",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManagedCurrentPointer {
    pub(crate) schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) node_version: Option<String>,
    pub(crate) current_slot: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) previous_slot: Option<String>,
    pub(crate) min_security_version: String,
    pub(crate) highest_manifest_timestamp: u64,
    pub(crate) updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CurrentLockRecord {
    pid: u32,
    owner_token: String,
    acquired_at: String,
}

pub(crate) fn resolve_default_managed_root() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var(ALOOK_MANAGED_ROOT_ENV) {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let trimmed = local.trim();
            if !trimmed.is_empty() {
                return Some(PathBuf::from(trimmed).join("Alook").join("runtime"));
            }
        }
        std::env::var("USERPROFILE").ok().and_then(|home| {
            let trimmed = home.trim();
            (!trimmed.is_empty()).then(|| {
                PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("Alook")
                    .join("runtime")
            })
        })
    }
    #[cfg(not(windows))]
    {
        std::env::var("HOME").ok().and_then(|home| {
            let trimmed = home.trim();
            (!trimmed.is_empty()).then(|| PathBuf::from(trimmed).join(".alook").join("runtime"))
        })
    }
}

pub(crate) fn managed_slots_dir(managed_root: &Path) -> PathBuf {
    managed_root.join("slots")
}

pub(crate) fn managed_slot_dir(managed_root: &Path, version: &str) -> Result<PathBuf, String> {
    if parse_managed_semver(version).is_none() {
        return Err(format!("invalid managed slot version: {version}"));
    }
    Ok(managed_slots_dir(managed_root).join(version))
}

pub(crate) fn managed_node_dir(managed_root: &Path, node_version: &str) -> Result<PathBuf, String> {
    let normalized = node_version.trim().trim_start_matches('v');
    if parse_managed_semver(normalized).is_none() || !normalized.starts_with("22.") {
        return Err(format!("invalid managed Node 22 version: {node_version}"));
    }
    Ok(managed_root.join("node").join(format!("v{normalized}")))
}

pub(crate) fn managed_current_json_path(managed_root: &Path) -> PathBuf {
    managed_root.join("current.json")
}

pub(crate) fn managed_current_lock_path(managed_root: &Path) -> PathBuf {
    managed_root.join("current.lock")
}

pub(crate) fn managed_staging_dir(managed_root: &Path) -> PathBuf {
    managed_root.join("staging")
}

pub(crate) fn managed_bin_dir(managed_root: &Path) -> PathBuf {
    managed_root.join("bin")
}

fn ensure_single_private_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing symlink directory {}", dir.display()));
        }
        if !meta.file_type().is_dir() {
            return Err(format!("expected directory at {}", dir.display()));
        }
    } else {
        fs::create_dir_all(dir)
            .map_err(|err| format!("failed creating directory {}: {err}", dir.display()))?;
        let meta = fs::symlink_metadata(dir)
            .map_err(|err| format!("failed inspecting directory {}: {err}", dir.display()))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
            return Err(format!("refusing non-directory or symlink at {}", dir.display()));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|err| format!("failed setting 0700 on {}: {err}", dir.display()))?;
    }
    Ok(())
}

pub(crate) fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    let mut chain = Vec::<&Path>::new();
    let mut found_alook = false;
    for ancestor in dir.ancestors() {
        chain.push(ancestor);
        if ancestor.file_name().and_then(|name| name.to_str()) == Some(".alook") {
            found_alook = true;
            break;
        }
    }
    if found_alook {
        chain.reverse();
        for segment in chain {
            ensure_single_private_dir(segment)?;
        }
        Ok(())
    } else {
        ensure_single_private_dir(dir)
    }
}

/// Ensure `~/.alook` (when present as an ancestor) and the daemon data directory (`~/.alook/daemon`)
/// both exist as non-symlink private directories (`0700` on POSIX), even under `umask 0002`.
pub(crate) fn ensure_private_daemon_data_dirs(data_dir: &Path) -> Result<(), String> {
    ensure_private_dir(data_dir)
}

#[cfg(any(windows, test))]
pub(crate) fn is_windows_av_lock_error_code(code: Option<i32>) -> bool {
    matches!(code, Some(5 | 32))
}

fn is_retryable_dir_rename_error(err: &io::Error) -> bool {
    #[cfg(windows)]
    {
        is_windows_av_lock_error_code(err.raw_os_error())
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

fn rename_dir_with_retry_impl<F, R, S>(
    src: &Path,
    dst: &Path,
    retry_delays_ms: &[u64],
    is_retryable: F,
    mut rename_fn: R,
    mut sleep_fn: S,
) -> io::Result<()>
where
    F: Fn(&io::Error) -> bool,
    R: FnMut(&Path, &Path) -> io::Result<()>,
    S: FnMut(Duration),
{
    let mut attempt = 0usize;
    loop {
        match rename_fn(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) if is_retryable(&err) && attempt < retry_delays_ms.len() => {
                sleep_fn(Duration::from_millis(retry_delays_ms[attempt]));
                attempt += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

pub(crate) fn rename_dir_with_retry(src: &Path, dst: &Path) -> io::Result<()> {
    rename_dir_with_retry_impl(
        src,
        dst,
        DIR_RENAME_RETRY_DELAYS_MS,
        is_retryable_dir_rename_error,
        |s, d| fs::rename(s, d),
        std::thread::sleep,
    )
}

fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        if let Ok(dir) = File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(windows)]
fn atomic_replace_file_windows(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
    const RETRY_DELAYS_MS: &[u64] = &[15, 35, 75, 150, 300];
    let mut attempt = 0usize;
    loop {
        let res = unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if res.is_ok() {
            return Ok(());
        }
        let err = io::Error::last_os_error();
        let code = err.raw_os_error().unwrap_or(0);
        // ERROR_ACCESS_DENIED (5) or ERROR_SHARING_VIOLATION (32) under AV scan.
        if (code == 5 || code == 32) && attempt < RETRY_DELAYS_MS.len() {
            std::thread::sleep(Duration::from_millis(RETRY_DELAYS_MS[attempt]));
            attempt += 1;
            continue;
        }
        return Err(format!(
            "MoveFileExW {} -> {} failed: {err}",
            src.display(),
            dst.display()
        ));
    }
}

pub(crate) fn write_private_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| format!("target path missing parent: {}", target.display()))?;
    ensure_private_dir(parent)?;

    let mut temp = NamedTempFile::new_in(parent)
        .map_err(|err| format!("failed creating temp file in {}: {err}", parent.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o600))
            .map_err(|err| format!("failed setting 0600 on temp file: {err}"))?;
    }
    temp.write_all(bytes)
        .map_err(|err| format!("failed writing temp file: {err}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|err| format!("failed fsyncing temp file: {err}"))?;

    #[cfg(windows)]
    {
        let temp_path = temp.into_temp_path();
        if let Err(err) = atomic_replace_file_windows(&temp_path, target) {
            let _ = fs::remove_file(&temp_path);
            return Err(err);
        }
    }
    #[cfg(not(windows))]
    {
        temp.persist(target)
            .map_err(|err| format!("failed renaming temp file to {}: {}", target.display(), err.error))?;
    }
    sync_parent_dir(target);
    Ok(())
}

fn pid_is_definitely_dead(pid: u32) -> bool {
    crate::daemon_local_machines::process_liveness(pid)
        == crate::daemon_local_machines::ProcessLiveness::Dead
}

fn now_unix_nanos() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
}

fn format_unix_millis_iso_utc(total_millis: u128) -> String {
    let (millis, total_secs) = ((total_millis % 1_000) as u32, (total_millis / 1_000) as i64);
    let (days, sod) = (total_secs.div_euclid(86_400), total_secs.rem_euclid(86_400) as u32);
    let (hour, minute, second) = (sod / 3_600, (sod % 3_600) / 60, sod % 60);
    // Howard Hinnant civil-from-days algorithm (Gregorian UTC calendar).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = (yoe as i64) + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub(crate) fn now_iso_utc() -> String {
    format_unix_millis_iso_utc(SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis())
}

pub(crate) fn random_hex(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    getrandom::fill(&mut buf).map_err(|err| format!("failed generating random bytes: {err}"))?;
    let mut out = String::with_capacity(num_bytes * 2);
    for b in buf {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

pub(crate) fn publish_private_file_exclusive(target_path: &Path, payload: &[u8]) -> io::Result<()> {
    let parent = target_path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target path has no parent"))?;
    let name = target_path.file_name().and_then(|n| n.to_str()).unwrap_or("lock");
    let token = random_hex(16).map_err(io::Error::other)?;
    let temp_path = parent.join(format!(".{name}.tmp.{}.{token}", std::process::id()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = opts.open(&temp_path).and_then(|mut file| {
        file.write_all(payload)?;
        file.sync_all()?;
        drop(file);
        fs::hard_link(&temp_path, target_path)
    });
    let _ = fs::remove_file(&temp_path);
    res
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum StaleCurrentLockFingerprint { ValidToken(String), CorruptBytes(Vec<u8>) }

fn inspect_stale_current_lock(lock_path: &Path, min_corrupt_age: Duration) -> Option<StaleCurrentLockFingerprint> {
    let meta = fs::symlink_metadata(lock_path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let bytes = fs::read(lock_path).ok()?;
    if let Ok(rec) = serde_json::from_slice::<CurrentLockRecord>(&bytes) {
        return pid_is_definitely_dead(rec.pid).then_some(StaleCurrentLockFingerprint::ValidToken(rec.owner_token));
    }
    let aged = meta.modified().ok()?.elapsed().unwrap_or_default() >= min_corrupt_age;
    aged.then_some(StaleCurrentLockFingerprint::CorruptBytes(bytes))
}

fn try_evict_stale_current_lock(
    managed_root: &Path, expected: &StaleCurrentLockFingerprint, min_corrupt_age: Duration,
) -> Result<bool, String> {
    let evict_path = managed_root.join("current.evict.lock");
    if fs::symlink_metadata(&evict_path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("symlink_rejected: {}", evict_path.display()));
    }
    let mut opts = OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let evict_file = opts.open(&evict_path)
        .map_err(|err| format!("failed opening {}: {err}", evict_path.display()))?;
    match evict_file.try_lock() {
        Ok(()) => {
            let lock_path = managed_current_lock_path(managed_root);
            if fs::symlink_metadata(&lock_path).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(format!("symlink_rejected: {}", lock_path.display()));
            }
            if inspect_stale_current_lock(&lock_path, min_corrupt_age).as_ref() != Some(expected) {
                return Ok(false);
            }
            let tmp = managed_root.join(format!("current.lock.evict.{}.{}", std::process::id(), random_hex(16)?));
            match fs::rename(&lock_path, &tmp) {
                Ok(()) => { let _ = fs::remove_file(&tmp); Ok(true) }
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(true),
                Err(err) => Err(format!("failed evicting stale current.lock: {err}")),
            }
        }
        Err(fs::TryLockError::WouldBlock) => Ok(false),
        Err(fs::TryLockError::Error(err)) => Err(format!("failed locking {}: {err}", evict_path.display())),
    }
}

struct ManagedCurrentLockGuard {
    lock_path: PathBuf,
    owner_token: String,
}

impl Drop for ManagedCurrentLockGuard {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.lock_path)
            .is_ok_and(|m| !m.file_type().is_symlink() && m.is_file())
        {
            if let Ok(raw) = fs::read_to_string(&self.lock_path) {
                if let Ok(rec) = serde_json::from_str::<CurrentLockRecord>(&raw) {
                    if rec.owner_token == self.owner_token {
                        let _ = fs::remove_file(&self.lock_path);
                    }
                }
            }
        }
    }
}

pub(crate) fn with_managed_current_lock<T, F>(
    managed_root: &Path,
    timeout: Duration,
    action: F,
) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String>,
{
    ensure_private_dir(managed_root)?;
    let lock_path = managed_current_lock_path(managed_root);
    let owner_token = random_hex(16)?;
    let payload = serde_json::to_vec(&CurrentLockRecord {
        pid: std::process::id(),
        owner_token: owner_token.clone(),
        acquired_at: now_iso_utc(),
    })
    .map_err(|err| format!("failed serializing lock record: {err}"))?;

    let deadline = Instant::now() + timeout;
    loop {
        match publish_private_file_exclusive(&lock_path, &payload) {
            Ok(()) => break,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                if fs::symlink_metadata(&lock_path).is_ok_and(|m| m.file_type().is_symlink()) {
                    return Err(format!("symlink_rejected: {}", lock_path.display()));
                }
                if let Some(stale) = inspect_stale_current_lock(&lock_path, LOCK_STALE_CORRUPT_AGE) {
                    if Instant::now() < deadline {
                        match try_evict_stale_current_lock(managed_root, &stale, LOCK_STALE_CORRUPT_AGE)? {
                            true if Instant::now() < deadline => continue,
                            _ => {}
                        }
                    }
                }
                if Instant::now() >= deadline {
                    return Err(format!(
                        "timed out acquiring {}",
                        lock_path.display()
                    ));
                }
                std::thread::sleep(LOCK_POLL_INTERVAL);
            }
            Err(err) => {
                return Err(format!(
                    "failed acquiring {}: {err}",
                    lock_path.display()
                ));
            }
        }
    }

    let _guard = ManagedCurrentLockGuard { lock_path, owner_token };
    action()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ManagedCurrentPointerRead { Valid(ManagedCurrentPointer), Missing, Corrupt(String) }

pub(crate) fn read_managed_current_pointer_classified(
    managed_root: &Path,
) -> Result<ManagedCurrentPointerRead, String> {
    let path = managed_current_json_path(managed_root);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(ManagedCurrentPointerRead::Missing),
        Err(err) => return Err(format!("io_error: failed stat on {}: {err}", path.display())),
    };
    if meta.file_type().is_symlink() { return Err(format!("symlink_rejected: {}", path.display())); }
    if !meta.is_file() { return Err(format!("non_regular_file: {}", path.display())); }
    if meta.len() > MAX_CURRENT_JSON_BYTES { return Ok(ManagedCurrentPointerRead::Corrupt("oversized_current_json".into())); }
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == io::ErrorKind::InvalidData => return Ok(ManagedCurrentPointerRead::Corrupt("invalid_utf8".into())),
        Err(err) => return Err(format!("io_error: failed reading {}: {err}", path.display())),
    };
    let pointer: ManagedCurrentPointer = match serde_json::from_str(&raw) {
        Ok(pointer) => pointer,
        Err(_) => return Ok(ManagedCurrentPointerRead::Corrupt("invalid_json".into())),
    };
    if pointer.schema_version != 1 {
        return Ok(ManagedCurrentPointerRead::Corrupt("unsupported_schema_version".into()));
    }
    if parse_managed_semver(&pointer.current_slot).is_none()
        || parse_managed_semver(&pointer.min_security_version).is_none()
        || pointer.previous_slot.as_deref().is_some_and(|p| parse_managed_semver(p).is_none())
    {
        return Ok(ManagedCurrentPointerRead::Corrupt("invalid_semver".into()));
    }
    Ok(ManagedCurrentPointerRead::Valid(pointer))
}

pub(crate) fn read_managed_current_pointer(managed_root: &Path) -> Result<Option<ManagedCurrentPointer>, String> {
    match read_managed_current_pointer_classified(managed_root)? {
        ManagedCurrentPointerRead::Valid(pointer) => Ok(Some(pointer)),
        ManagedCurrentPointerRead::Missing => Ok(None),
        ManagedCurrentPointerRead::Corrupt(reason) => Err(format!("corrupt current.json: {reason}")),
    }
}

pub(crate) fn rollback_managed_current_pointer_to_previous(
    managed_root: &Path, failed_slot_id: &str,
) -> Result<Option<ManagedCurrentPointer>, String> {
    with_managed_current_lock(managed_root, Duration::from_secs(10), || {
        let ManagedCurrentPointerRead::Valid(pointer) = read_managed_current_pointer_classified(managed_root)? else {
            return Ok(None);
        };
        let Some(prev) = pointer.previous_slot.as_deref() else { return Ok(None); };
        if pointer.current_slot != failed_slot_id
            || prev == failed_slot_id
            || !managed_semver_gte(prev, &pointer.min_security_version).unwrap_or(false)
        {
            return Ok(None);
        }
        let prev_entry = managed_slot_dir(managed_root, prev)?.join("dist").join("cli").join("index.js");
        if !fs::symlink_metadata(&prev_entry).map(|m| !m.file_type().is_symlink() && m.is_file()).unwrap_or(false) {
            return Ok(None);
        }
        let rolled = ManagedCurrentPointer {
            current_slot: prev.to_string(),
            previous_slot: None,
            updated_at: now_iso_utc(),
            ..pointer
        };
        write_managed_current_pointer(managed_root, &rolled)?;
        Ok(Some(rolled))
    })
}

pub(crate) fn write_managed_current_pointer_floor_only(managed_root: &Path, pointer: &ManagedCurrentPointer) -> Result<(), String> {
    write_managed_current_pointer_with_floor(managed_root, pointer, false)
}

pub(crate) fn write_managed_current_pointer(managed_root: &Path, pointer: &ManagedCurrentPointer) -> Result<(), String> {
    write_managed_current_pointer_with_floor(managed_root, pointer, true)
}

fn write_managed_current_pointer_with_floor(managed_root: &Path, pointer: &ManagedCurrentPointer, enforce_floor: bool) -> Result<(), String> {
    if pointer.schema_version != 1 { return Err("current.json schemaVersion must be 1".to_string()); }
    if parse_managed_semver(&pointer.current_slot).is_none() || parse_managed_semver(&pointer.min_security_version).is_none() { return Err("invalid semver in current.json".to_string()); }
    if enforce_floor && !managed_semver_gte(&pointer.current_slot, &pointer.min_security_version)? { return Err("currentSlot cannot be below minSecurityVersion".to_string()); }
    let mut bytes = serde_json::to_vec_pretty(pointer).map_err(|err| format!("failed serializing current.json: {err}"))?;
    bytes.push(b'\n');
    write_private_bytes_atomic(&managed_current_json_path(managed_root), &bytes)
}

pub(crate) fn validate_and_normalize_archive_path(
    raw_path: &str,
    is_dir: bool,
    max_depth: usize,
) -> Result<String, String> {
    if raw_path.is_empty()
        || raw_path
            .bytes()
            .any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("archive path contains NUL or control characters".to_string());
    }
    if raw_path.contains('\\') {
        return Err(format!("archive path contains backslash: {raw_path}"));
    }
    if raw_path.starts_with('/')
        || raw_path.starts_with("//")
        || (raw_path.len() >= 2
            && raw_path.as_bytes()[0].is_ascii_alphabetic()
            && raw_path.as_bytes()[1] == b':')
    {
        return Err(format!("archive path must be relative: {raw_path}"));
    }
    let stripped = raw_path.trim_start_matches("./").trim_end_matches('/');
    if stripped.is_empty() {
        if is_dir {
            return Ok(String::new());
        }
        return Err("archive file entry has empty path".to_string());
    }
    let segments: Vec<&str> = stripped.split('/').collect();
    if segments.len() > max_depth {
        return Err(format!(
            "archive path exceeds max depth ({max_depth}): {raw_path}"
        ));
    }
    for seg in &segments {
        if seg.is_empty() || *seg == "." || *seg == ".." {
            return Err(format!("archive path contains unsafe traversal: {raw_path}"));
        }
        if seg.contains(':') {
            return Err(format!(
                "archive path contains forbidden colon/ADS character: {raw_path}"
            ));
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err(format!(
                "archive path has trailing dot or space: {raw_path}"
            ));
        }
        let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
        if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
            return Err(format!(
                "archive path uses Windows reserved device name: {raw_path}"
            ));
        }
    }
    Ok(segments.join("/"))
}

#[cfg(unix)]
pub(crate) fn unix_open_flags(nonblock: bool) -> i32 {
    let (nofollow, nb) = if cfg!(target_os = "macos") {
        (0x0100, 0x0004)
    } else if cfg!(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm"))) {
        (0o100000, 0o004000)
    } else if cfg!(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86"))) {
        (0o400000, 0o004000)
    } else {
        (0, 0)
    };
    if nonblock { nofollow | nb } else { nofollow }
}

fn open_exclusive_nofollow_file(dest: &Path, executable: bool) -> Result<File, String> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(if executable { 0o755 } else { 0o644 });
        let flags = unix_open_flags(false);
        if flags != 0 {
            opts.custom_flags(flags);
        }
    }
    #[cfg(not(unix))]
    let _ = executable;

    opts.open(dest)
        .map_err(|err| format!("failed creating extracted file {}: {err}", dest.display()))
}

fn copy_bounded<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    max_file_bytes: u64,
    total_written: &mut u64,
    max_total_bytes: u64,
) -> Result<u64, String> {
    let mut buf = [0u8; 32 * 1024];
    let mut file_written = 0u64;
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|err| format!("failed reading archive entry stream: {err}"))?;
        if n == 0 {
            break;
        }
        file_written = file_written
            .checked_add(n as u64)
            .ok_or_else(|| "archive file byte count overflow".to_string())?;
        if file_written > max_file_bytes {
            return Err(format!(
                "archive file exceeded single-file byte cap ({max_file_bytes})"
            ));
        }
        *total_written = total_written
            .checked_add(n as u64)
            .ok_or_else(|| "archive total byte count overflow".to_string())?;
        if *total_written > max_total_bytes {
            return Err(format!(
                "archive exceeded total uncompressed byte cap ({max_total_bytes})"
            ));
        }
        writer
            .write_all(&buf[..n])
            .map_err(|err| format!("failed writing extracted file: {err}"))?;
    }
    Ok(file_written)
}

#[cfg(test)]
pub(crate) fn extract_managed_slot_targz(
    archive_path: &Path,
    managed_root: &Path,
    version: &str,
) -> Result<PathBuf, String> {
    extract_managed_slot_targz_replacing(archive_path, managed_root, version, false)
}

#[cfg(test)]
pub(crate) fn extract_managed_slot_targz_replacing(
    archive_path: &Path,
    managed_root: &Path,
    version: &str,
    force_replace: bool,
) -> Result<PathBuf, String> {
    let final_slot_dir = managed_slot_dir(managed_root, version)?;
    if !force_replace && final_slot_dir.join("dist").join("cli").join("index.js").is_file() {
        return Ok(final_slot_dir);
    }
    let stage_dir = extract_managed_slot_targz_to_staging(archive_path, managed_root, version)?;
    publish_staged_managed_slot(&stage_dir, managed_root, version, force_replace)
}

/// Extract a verified daemon slot `.tar.gz` into a private `0700` staging directory so callers
/// can health-probe the staged entrypoint BEFORE replacing any existing target slot directory.
pub(crate) fn extract_managed_slot_targz_to_staging(
    archive_path: &Path,
    managed_root: &Path,
    version: &str,
) -> Result<PathBuf, String> {
    let _ = managed_slot_dir(managed_root, version)?;
    ensure_private_dir(&managed_slots_dir(managed_root))?;
    let staging_parent = managed_staging_dir(managed_root);
    ensure_private_dir(&staging_parent)?;
    let stage_dir = staging_parent.join(format!("slot-{version}-{}", now_unix_nanos()));
    ensure_private_dir(&stage_dir)?;

    let extract_res = (|| -> Result<(), String> {
        let meta = fs::symlink_metadata(archive_path)
            .map_err(|err| format!("failed stat on slot archive: {err}"))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err("slot archive must be a regular non-symlink file".to_string());
        }
        if meta.len() > SLOT_MAX_COMPRESSED_BYTES {
            return Err("slot archive exceeds compressed byte cap".to_string());
        }

        let file = File::open(archive_path)
            .map_err(|err| format!("failed opening slot archive: {err}"))?;
        let decoder = GzDecoder::new(file);
        let mut archive = Archive::new(decoder);

        let mut seen_case_folded = HashSet::<String>::new();
        let mut entry_count = 0usize;
        let mut total_bytes = 0u64;

        let entries = archive
            .entries()
            .map_err(|err| format!("failed reading tar entries: {err}"))?;
        for entry_res in entries {
            let mut entry =
                entry_res.map_err(|err| format!("corrupt tar entry header: {err}"))?;
            entry_count += 1;
            if entry_count > SLOT_MAX_ENTRIES {
                return Err(format!(
                    "slot archive exceeded max entry count ({SLOT_MAX_ENTRIES})"
                ));
            }
            let entry_type = entry.header().entry_type();
            let raw_path = entry
                .path()
                .map_err(|err| format!("invalid tar entry path: {err}"))?
                .to_string_lossy()
                .into_owned();
            match entry_type {
                EntryType::Directory => {
                    let rel = validate_and_normalize_archive_path(
                        &raw_path,
                        true,
                        SLOT_MAX_PATH_DEPTH,
                    )?;
                    if !rel.is_empty() {
                        let lowered = rel.to_ascii_lowercase();
                        if !seen_case_folded.insert(lowered) {
                            return Err(format!("duplicate/case-colliding archive path: {rel}"));
                        }
                        fs::create_dir_all(stage_dir.join(&rel))
                            .map_err(|err| format!("failed creating dir {rel}: {err}"))?;
                    }
                }
                EntryType::Regular | EntryType::Continuous => {
                    let rel = validate_and_normalize_archive_path(
                        &raw_path,
                        false,
                        SLOT_MAX_PATH_DEPTH,
                    )?;
                    let lowered = rel.to_ascii_lowercase();
                    if !seen_case_folded.insert(lowered) {
                        return Err(format!("duplicate/case-colliding archive path: {rel}"));
                    }
                    let dest = stage_dir.join(&rel);
                    if let Some(parent) = dest.parent() {
                        fs::create_dir_all(parent)
                            .map_err(|err| format!("failed creating parent dir: {err}"))?;
                    }
                    let executable = SLOT_EXECUTABLE_ALLOWLIST.contains(&rel.as_str());
                    let mut out = open_exclusive_nofollow_file(&dest, executable)?;
                    copy_bounded(
                        &mut entry,
                        &mut out,
                        SLOT_MAX_SINGLE_FILE_BYTES,
                        &mut total_bytes,
                        SLOT_MAX_UNCOMPRESSED_BYTES,
                    )?;
                    out.sync_all()
                        .map_err(|err| format!("failed syncing {rel}: {err}"))?;
                }
                _ => {
                    return Err(format!(
                        "forbidden tar entry type {:?} at {raw_path}",
                        entry_type
                    ));
                }
            }
        }

        for required in [
            "package.json",
            "dist/cli/index.js",
            "dist/assets/quickjs/package.json",
        ] {
            if !stage_dir.join(required).is_file() {
                return Err(format!(
                    "extracted daemon slot missing required file: {required}"
                ));
            }
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    Ok(stage_dir)
}

fn is_complete_staged_entry(path: &Path, require_executable: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else { return false };
    if meta.file_type().is_symlink() || !meta.is_file() { return false; }
    #[cfg(unix)]
    if require_executable {
        use std::os::unix::fs::PermissionsExt;
        return meta.permissions().mode() & 0o111 != 0;
    }
    let _ = require_executable;
    true
}

/// Atomically publish a health-verified staged daemon slot into `<managedRoot>/slots/<version>`.
pub(crate) fn publish_staged_managed_slot(
    stage_dir: &Path,
    managed_root: &Path,
    version: &str,
    force_replace: bool,
) -> Result<PathBuf, String> {
    let final_slot_dir = managed_slot_dir(managed_root, version)?;
    let staging_parent = managed_staging_dir(managed_root);
    ensure_private_dir(&managed_slots_dir(managed_root))?;
    ensure_private_dir(&staging_parent)?;
    let required_entry = final_slot_dir.join("dist").join("cli").join("index.js");

    if (force_replace || !is_complete_staged_entry(&required_entry, false))
        && fs::symlink_metadata(&final_slot_dir).is_ok()
    {
        let backup_dir = staging_parent.join(format!("slot-replaced-{version}-{}", now_unix_nanos()));
        rename_dir_with_retry(&final_slot_dir, &backup_dir).map_err(|err| {
            let _ = fs::remove_dir_all(stage_dir);
            format!(
                "failed moving aside broken slot {}: {err}",
                final_slot_dir.display()
            )
        })?;
        if let Err(err) = rename_dir_with_retry(stage_dir, &final_slot_dir) {
            let _ = rename_dir_with_retry(&backup_dir, &final_slot_dir);
            let _ = fs::remove_dir_all(stage_dir);
            return Err(format!(
                "failed replacing slot {}: {err}",
                final_slot_dir.display()
            ));
        }
        let _ = fs::remove_dir_all(&backup_dir);
        sync_parent_dir(&final_slot_dir);
        return Ok(final_slot_dir);
    }

    if let Err(err) = rename_dir_with_retry(stage_dir, &final_slot_dir) {
        let _ = fs::remove_dir_all(stage_dir);
        if is_complete_staged_entry(&required_entry, false) {
            return Ok(final_slot_dir);
        }
        return Err(format!(
            "failed publishing staged slot to {}: {err}",
            final_slot_dir.display()
        ));
    }
    sync_parent_dir(&final_slot_dir);
    Ok(final_slot_dir)
}

/// Extract minimal POSIX Node 22 runtime (`bin/node` + `LICENSE`) into a private staging directory.
pub(crate) fn extract_minimal_node_targz_to_staging(
    archive_path: &Path,
    managed_root: &Path,
    node_version: &str,
) -> Result<PathBuf, String> {
    let _ = managed_node_dir(managed_root, node_version)?;
    ensure_private_dir(&managed_root.join("node"))?;
    let staging_parent = managed_staging_dir(managed_root);
    ensure_private_dir(&staging_parent)?;
    let stage_dir = staging_parent.join(format!("node-{node_version}-{}", now_unix_nanos()));
    ensure_private_dir(&stage_dir)?;

    let extract_res = (|| -> Result<(), String> {
        let file = File::open(archive_path)
            .map_err(|err| format!("failed opening Node archive: {err}"))?;
        let decoder = GzDecoder::new(file);
        let mut archive = Archive::new(decoder);

        let mut seen_case_folded = HashSet::<String>::new();
        let mut entry_count = 0usize;
        let mut total_bytes = 0u64;
        let mut found_node = false;

        let entries = archive
            .entries()
            .map_err(|err| format!("failed reading Node tar entries: {err}"))?;
        for entry_res in entries {
            let mut entry =
                entry_res.map_err(|err| format!("corrupt Node tar entry: {err}"))?;
            entry_count += 1;
            if entry_count > NODE_MAX_ENTRIES {
                return Err("Node archive exceeded entry cap".to_string());
            }
            let entry_type = entry.header().entry_type();
            let raw_path = entry
                .path()
                .map_err(|err| format!("invalid Node tar path: {err}"))?
                .to_string_lossy()
                .into_owned();
            // Validate every path (even entries we skip) so traversal/malicious entries always fail closed.
            let is_dir = entry_type == EntryType::Directory;
            let norm = validate_and_normalize_archive_path(&raw_path, is_dir, 16)?;
            if norm.is_empty() || is_dir {
                continue;
            }
            // Strip single top-level directory (`node-v22.x.y-.../`).
            let Some((_top, inner)) = norm.split_once('/') else {
                continue;
            };
            let target_rel = match inner {
                "bin/node" => Some(("bin/node", true)),
                "LICENSE" => Some(("LICENSE", false)),
                _ => None,
            };
            let Some((rel, executable)) = target_rel else {
                continue;
            };
            if !matches!(entry_type, EntryType::Regular | EntryType::Continuous) {
                return Err(format!(
                    "Node runtime entry {rel} must be a regular file (got {:?})",
                    entry_type
                ));
            }
            if !seen_case_folded.insert(rel.to_ascii_lowercase()) {
                return Err(format!("duplicate Node archive entry: {rel}"));
            }
            let dest = stage_dir.join(rel);
            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("failed creating Node dir: {err}"))?;
            }
            let mut out = open_exclusive_nofollow_file(&dest, executable)?;
            copy_bounded(
                &mut entry,
                &mut out,
                NODE_MAX_SINGLE_FILE_BYTES,
                &mut total_bytes,
                NODE_MAX_SINGLE_FILE_BYTES + 1024 * 1024,
            )?;
            out.sync_all()
                .map_err(|err| format!("failed syncing {rel}: {err}"))?;
            if rel == "bin/node" {
                found_node = true;
            }
        }
        if !found_node {
            return Err("Node .tar.gz archive missing bin/node".to_string());
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    Ok(stage_dir)
}

/// Atomically publish a health-verified staged Node runtime directory into `<managedRoot>/node/v<ver>`.
pub(crate) fn publish_staged_managed_node(
    stage_dir: &Path,
    managed_root: &Path,
    node_version: &str,
    is_windows_archive: bool,
    force_replace: bool,
) -> Result<PathBuf, String> {
    let final_node_dir = managed_node_dir(managed_root, node_version)?;
    let final_bin = if is_windows_archive {
        final_node_dir.join("node.exe")
    } else {
        final_node_dir.join("bin").join("node")
    };
    ensure_private_dir(&managed_root.join("node"))?;
    let staging_parent = managed_staging_dir(managed_root);
    ensure_private_dir(&staging_parent)?;

    if (force_replace || !is_complete_staged_entry(&final_bin, !is_windows_archive))
        && fs::symlink_metadata(&final_node_dir).is_ok()
    {
        let backup_dir =
            staging_parent.join(format!("node-replaced-{node_version}-{}", now_unix_nanos()));
        rename_dir_with_retry(&final_node_dir, &backup_dir).map_err(|err| {
            let _ = fs::remove_dir_all(stage_dir);
            format!(
                "failed moving aside broken Node runtime {}: {err}",
                final_node_dir.display()
            )
        })?;
        if let Err(err) = rename_dir_with_retry(stage_dir, &final_node_dir) {
            let _ = rename_dir_with_retry(&backup_dir, &final_node_dir);
            let _ = fs::remove_dir_all(stage_dir);
            return Err(format!(
                "failed replacing Node runtime {}: {err}",
                final_node_dir.display()
            ));
        }
        let _ = fs::remove_dir_all(&backup_dir);
        sync_parent_dir(&final_node_dir);
        return Ok(final_bin);
    }

    if let Err(err) = rename_dir_with_retry(stage_dir, &final_node_dir) {
        let _ = fs::remove_dir_all(stage_dir);
        if is_complete_staged_entry(&final_bin, !is_windows_archive) {
            return Ok(final_bin);
        }
        return Err(format!(
            "failed publishing Node runtime to {}: {err}",
            final_node_dir.display()
        ));
    }
    sync_parent_dir(&final_node_dir);
    Ok(final_bin)
}

#[cfg(test)]
pub(crate) fn extract_minimal_node_targz(
    archive_path: &Path,
    managed_root: &Path,
    node_version: &str,
) -> Result<PathBuf, String> {
    let final_node_dir = managed_node_dir(managed_root, node_version)?;
    let final_bin = final_node_dir.join("bin").join("node");
    if final_bin.is_file() {
        return Ok(final_bin);
    }
    let stage_dir = extract_minimal_node_targz_to_staging(archive_path, managed_root, node_version)?;
    publish_staged_managed_node(&stage_dir, managed_root, node_version, false, false)
}

/// Extract minimal Windows Node 22 runtime (`node.exe` + `LICENSE`) into a private staging directory.
/// Compiled across all desktop targets so Linux/macOS/Windows CI all execute `.zip` security fault tests
/// and `cargo machete` stays clean.
pub(crate) fn extract_minimal_node_zip_to_staging(
    archive_path: &Path,
    managed_root: &Path,
    node_version: &str,
) -> Result<PathBuf, String> {
    let _ = managed_node_dir(managed_root, node_version)?;
    ensure_private_dir(&managed_root.join("node"))?;
    let staging_parent = managed_staging_dir(managed_root);
    ensure_private_dir(&staging_parent)?;
    let stage_dir = staging_parent.join(format!("node-win-{node_version}-{}", now_unix_nanos()));
    ensure_private_dir(&stage_dir)?;

    let extract_res = (|| -> Result<(), String> {
        let file = File::open(archive_path)
            .map_err(|err| format!("failed opening Node zip archive: {err}"))?;
        let mut archive = ZipArchive::new(file)
            .map_err(|err| format!("corrupt Node zip archive: {err}"))?;
        if archive.len() > NODE_MAX_ENTRIES {
            return Err("Node zip archive exceeded entry cap".to_string());
        }

        let mut seen_all_paths = HashSet::<String>::new();
        let mut seen_extracted = HashSet::<String>::new();
        let mut total_bytes = 0u64;
        let mut found_node_exe = false;

        for idx in 0..archive.len() {
            let mut entry = archive
                .by_index(idx)
                .map_err(|err| format!("failed reading zip entry {idx}: {err}"))?;
            let raw_name = entry
                .name()
                .map_err(|err| format!("invalid zip entry name at {idx}: {err}"))?
                .into_owned();
            let is_dir = entry.is_dir();

            // Reject any Unix symlink stored inside the zip (S_IFLNK = 0o120000).
            if let Some(mode) = entry.unix_mode() {
                if (mode & 0o170000) == 0o120000 {
                    return Err(format!("forbidden symlink entry in zip archive: {raw_name}"));
                }
            }

            let norm = validate_and_normalize_archive_path(&raw_name, is_dir, 16)?;
            if !norm.is_empty() && !seen_all_paths.insert(norm.to_ascii_lowercase()) {
                return Err(format!(
                    "duplicate/case-colliding entry in zip archive: {raw_name}"
                ));
            }
            if is_dir || norm.is_empty() {
                continue;
            }
            let Some((_top, inner)) = norm.split_once('/') else {
                continue;
            };
            let target_rel = match inner {
                "node.exe" => Some("node.exe"),
                "LICENSE" => Some("LICENSE"),
                _ => None,
            };
            let Some(rel) = target_rel else {
                continue;
            };
            if !seen_extracted.insert(rel.to_ascii_lowercase()) {
                return Err(format!("duplicate Node zip payload: {rel}"));
            }
            let dest = stage_dir.join(rel);
            let mut out = open_exclusive_nofollow_file(&dest, rel == "node.exe")?;
            copy_bounded(
                &mut entry,
                &mut out,
                NODE_MAX_SINGLE_FILE_BYTES,
                &mut total_bytes,
                NODE_MAX_SINGLE_FILE_BYTES + 1024 * 1024,
            )?;
            out.sync_all()
                .map_err(|err| format!("failed syncing {rel}: {err}"))?;
            if rel == "node.exe" {
                found_node_exe = true;
            }
        }
        if !found_node_exe {
            return Err("Node .zip archive missing node.exe".to_string());
        }
        Ok(())
    })();

    if let Err(err) = extract_res {
        let _ = fs::remove_dir_all(&stage_dir);
        return Err(err);
    }

    Ok(stage_dir)
}

#[cfg(test)]
pub(crate) fn extract_minimal_node_zip(
    archive_path: &Path,
    managed_root: &Path,
    node_version: &str,
) -> Result<PathBuf, String> {
    let final_node_dir = managed_node_dir(managed_root, node_version)?;
    let final_exe = final_node_dir.join("node.exe");
    if final_exe.is_file() {
        return Ok(final_exe);
    }
    let stage_dir = extract_minimal_node_zip_to_staging(archive_path, managed_root, node_version)?;
    publish_staged_managed_node(&stage_dir, managed_root, node_version, true, false)
}

pub(crate) struct VerifiedDownloadSpec<'a> {
    pub(crate) primary_url: &'a str,
    pub(crate) fallback_url: Option<&'a str>,
    pub(crate) dest_dir: &'a Path,
    pub(crate) max_bytes: u64,
    pub(crate) expected_sha256: &'a str,
    pub(crate) minisign: Option<&'a PreparedStreamVerifier>,
    pub(crate) allow_localhost_http: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct DownloadPolicy {
    pub(crate) header_timeout: Duration,
    pub(crate) idle_read_timeout: Duration,
    pub(crate) source_total_cap: Duration,
    pub(crate) max_resumes_per_source: u8,
}

impl Default for DownloadPolicy {
    fn default() -> Self {
        Self {
            header_timeout: DEFAULT_DOWNLOAD_HEADER_TIMEOUT,
            idle_read_timeout: DEFAULT_DOWNLOAD_IDLE_READ_TIMEOUT,
            source_total_cap: DEFAULT_DOWNLOAD_SOURCE_TOTAL_CAP,
            max_resumes_per_source: DEFAULT_DOWNLOAD_MAX_RESUMES_PER_SOURCE,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DownloadSubstage {
    HeaderTimeout,
    IdleTimeout,
    TotalTimeout,
    Connect,
    Redirect,
    HttpStatus(u16),
    StreamRead,
    StreamTruncated,
    SizeCap,
    Sha256Mismatch,
    MinisignFailed,
    Io,
}

impl DownloadSubstage {
    pub(crate) fn as_summary_token(self) -> String {
        match self {
            Self::HeaderTimeout => "header_timeout".to_string(),
            Self::IdleTimeout => "idle_timeout".to_string(),
            Self::TotalTimeout => "total_timeout".to_string(),
            Self::Connect => "connect".to_string(),
            Self::Redirect => "redirect".to_string(),
            Self::HttpStatus(code) => format!("http_{code}"),
            Self::StreamRead => "stream_read_failed".to_string(),
            Self::StreamTruncated => "stream_truncated".to_string(),
            Self::SizeCap => "size_cap".to_string(),
            Self::Sha256Mismatch => "sha256_mismatch".to_string(),
            Self::MinisignFailed => "minisign_failed".to_string(),
            Self::Io => "io_error".to_string(),
        }
    }

    pub(crate) fn is_verification_failure(self) -> bool {
        matches!(self, Self::Sha256Mismatch | Self::MinisignFailed)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SourceAttemptTelemetry {
    pub(crate) label: &'static str,
    pub(crate) substage: DownloadSubstage,
    pub(crate) elapsed_ms: u64,
    pub(crate) received_bytes: u64,
    pub(crate) retries: u8,
}

#[derive(Clone, Debug)]
pub(crate) struct DownloadFailure {
    pub(crate) message: String,
    pub(crate) failed_url: Option<String>,
    pub(crate) final_substage: DownloadSubstage,
    pub(crate) attempts: Vec<SourceAttemptTelemetry>,
}

impl DownloadFailure {
    pub(crate) fn is_verification_failure(&self) -> bool {
        self.final_substage.is_verification_failure()
    }

    pub(crate) fn format_dl_summary(&self) -> String {
        self.attempts
            .iter()
            .map(|a| {
                format!(
                    "{}:{}/{}ms/{}B/r{}",
                    a.label,
                    a.substage.as_summary_token(),
                    a.elapsed_ms,
                    a.received_bytes,
                    a.retries
                )
            })
            .collect::<Vec<_>>()
            .join(",")
    }
}

impl std::fmt::Display for DownloadFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

struct SingleSourceFailure {
    substage: DownloadSubstage,
    message: String,
    elapsed_ms: u64,
    received_bytes: u64,
    retries: u8,
}

fn remaining_step_budget(source_deadline: Instant, step_timeout: Duration) -> Option<Duration> {
    let now = Instant::now();
    if now >= source_deadline {
        return None;
    }
    Some(source_deadline.saturating_duration_since(now).min(step_timeout))
}

fn parse_strong_etag(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let raw = headers.get(reqwest::header::ETAG)?.to_str().ok()?.trim();
    if raw.starts_with("W/") || raw.starts_with("w/") {
        return None;
    }
    if raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2 {
        Some(raw.to_string())
    } else {
        None
    }
}

fn parse_last_modified(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let raw = headers
        .get(reqwest::header::LAST_MODIFIED)?
        .to_str()
        .ok()?
        .trim();
    (!raw.is_empty()).then(|| raw.to_string())
}

fn has_non_identity_content_encoding(headers: &reqwest::header::HeaderMap) -> bool {
    for val in headers.get_all(reqwest::header::CONTENT_ENCODING) {
        let Ok(raw) = val.to_str() else {
            return true;
        };
        for token in raw.split(',').map(str::trim).filter(|t| !t.is_empty()) {
            if !token.eq_ignore_ascii_case("identity") {
                return true;
            }
        }
    }
    false
}

fn parse_content_range(header_val: &str) -> Result<(u64, u64, u64), String> {
    let trimmed = header_val.trim();
    if trimmed.len() < 6 || !trimmed[..6].eq_ignore_ascii_case("bytes ") {
        return Err(format!("unsupported Content-Range unit: {trimmed}"));
    }
    let rest = trimmed[6..].trim();
    let Some((range_part, total_part)) = rest.split_once('/') else {
        return Err(format!("malformed Content-Range: {trimmed}"));
    };
    if total_part.trim() == "*" {
        return Err("Content-Range unknown total (*) rejected".to_string());
    }
    let total = total_part
        .trim()
        .parse::<u64>()
        .map_err(|_| format!("invalid Content-Range total: {trimmed}"))?;
    let Some((start_part, end_part)) = range_part.split_once('-') else {
        return Err(format!("malformed Content-Range bounds: {trimmed}"));
    };
    let start = start_part
        .trim()
        .parse::<u64>()
        .map_err(|_| format!("invalid Content-Range start: {trimmed}"))?;
    let end = end_part
        .trim()
        .parse::<u64>()
        .map_err(|_| format!("invalid Content-Range end: {trimmed}"))?;
    if start > end || end >= total {
        return Err(format!("out-of-bounds Content-Range: {trimmed}"));
    }
    Ok((start, end, total))
}

fn reset_temp_file(temp: &mut NamedTempFile) -> Result<(), (DownloadSubstage, String)> {
    temp.as_file_mut()
        .set_len(0)
        .and_then(|()| temp.as_file_mut().seek(SeekFrom::Start(0)).map(|_| ()))
        .map_err(|err| {
            (
                DownloadSubstage::Io,
                format!("failed resetting download temp file: {err}"),
            )
        })
}

async fn verify_synced_download_file(
    temp: NamedTempFile,
    expected_sha256: String,
    minisign: Option<PreparedStreamVerifier>,
    final_url: String,
) -> Result<NamedTempFile, (DownloadSubstage, String)> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut temp = temp;
        temp.as_file()
            .sync_all()
            .map_err(|err| (DownloadSubstage::Io, format!("failed syncing downloaded file: {err}")))?;
        temp.as_file_mut()
            .seek(SeekFrom::Start(0))
            .map_err(|err| (DownloadSubstage::Io, format!("failed rewinding downloaded file: {err}")))?;

        let mut sha = Sha256::new();
        let mut sig_stream = match minisign.as_ref() {
            Some(verifier) => Some(
                verifier
                    .start_stream()
                    .map_err(|err| (DownloadSubstage::MinisignFailed, err))?,
            ),
            None => None,
        };
        let mut buf = [0u8; 32 * 1024];
        loop {
            let n = temp
                .as_file_mut()
                .read(&mut buf)
                .map_err(|err| (DownloadSubstage::Io, format!("failed reading downloaded file for verify: {err}")))?;
            if n == 0 {
                break;
            }
            sha.update(&buf[..n]);
            if let Some(stream) = sig_stream.as_mut() {
                stream.update(&buf[..n]);
            }
        }
        let digest = sha.finalize();
        let mut actual_hex = String::with_capacity(64);
        for b in digest {
            use std::fmt::Write;
            let _ = write!(&mut actual_hex, "{b:02x}");
        }
        if actual_hex != expected_sha256 {
            return Err((
                DownloadSubstage::Sha256Mismatch,
                format!(
                    "SHA-256 mismatch for {final_url}: expected {expected_sha256}, got {actual_hex}"
                ),
            ));
        }
        if let Some(mut stream) = sig_stream {
            stream
                .finalize()
                .map_err(|err| {
                    (
                        DownloadSubstage::MinisignFailed,
                        format!("Minisign stream verification failed: {err}"),
                    )
                })?;
        }
        Ok(temp)
    })
    .await
    .map_err(|err| {
        (
            DownloadSubstage::Io,
            format!("download sync task failed: {err}"),
        )
    })?
}

/// Download a verified file and emit cumulative per-attempt written bytes plus optional
/// `Content-Length` through `on_progress`. Resets to `0` before any fallback URL attempt.
pub(crate) async fn download_verified_file_with_progress<F>(
    client: &reqwest::Client,
    spec: &VerifiedDownloadSpec<'_>,
    on_progress: &mut F,
) -> Result<NamedTempFile, DownloadFailure>
where
    F: FnMut(u64, Option<u64>) + Send,
{
    download_verified_file_with_policy(client, spec, DownloadPolicy::default(), on_progress).await
}

pub(crate) async fn download_verified_file_with_policy<F>(
    client: &reqwest::Client,
    spec: &VerifiedDownloadSpec<'_>,
    policy: DownloadPolicy,
    on_progress: &mut F,
) -> Result<NamedTempFile, DownloadFailure>
where
    F: FnMut(u64, Option<u64>) + Send,
{
    if !is_valid_sha256_hex(spec.expected_sha256) {
        return Err(DownloadFailure {
            message: "expected_sha256 must be 64 lowercase hex characters".to_string(),
            failed_url: Some(spec.primary_url.to_string()),
            final_substage: DownloadSubstage::Sha256Mismatch,
            attempts: Vec::new(),
        });
    }
    if let Err(err) = ensure_private_dir(spec.dest_dir) {
        return Err(DownloadFailure {
            message: err,
            failed_url: Some(spec.primary_url.to_string()),
            final_substage: DownloadSubstage::Io,
            attempts: Vec::new(),
        });
    }

    let mut sources: Vec<(&'static str, &str)> = vec![("p", spec.primary_url)];
    if let Some(fb) = spec.fallback_url {
        sources.push(("f", fb));
    }

    let mut attempts = Vec::with_capacity(sources.len());
    let mut last_message = String::from("no download URLs provided");
    let mut last_url = Some(spec.primary_url.to_string());
    let mut last_substage = DownloadSubstage::Connect;

    for (idx, (label, url)) in sources.into_iter().enumerate() {
        if idx > 0 {
            on_progress(0, None);
        }
        match download_single_verified_url(client, url, spec, policy, on_progress).await {
            Ok(file) => return Ok(file),
            Err(fail) => {
                last_message = fail.message;
                last_url = Some(url.to_string());
                last_substage = fail.substage;
                attempts.push(SourceAttemptTelemetry {
                    label,
                    substage: fail.substage,
                    elapsed_ms: fail.elapsed_ms,
                    received_bytes: fail.received_bytes,
                    retries: fail.retries,
                });
            }
        }
    }
    Err(DownloadFailure {
        message: last_message,
        failed_url: last_url,
        final_substage: last_substage,
        attempts,
    })
}

struct DownloadTransferState {
    temp: NamedTempFile,
    started: Instant,
    deadline: Instant,
    written: u64,
    total_received: u64,
    expected_total: Option<u64>,
    strong_etag: Option<String>,
    if_range_validator: Option<String>,
    resumes_used: u8,
}

impl DownloadTransferState {
    fn new(dest_dir: &Path, total_cap: Duration) -> Result<Self, SingleSourceFailure> {
        let started = Instant::now();
        let temp = NamedTempFile::new_in(dest_dir).map_err(|err| SingleSourceFailure {
            substage: DownloadSubstage::Io,
            message: format!("failed creating download temp file: {err}"),
            elapsed_ms: started.elapsed().as_millis() as u64,
            received_bytes: 0,
            retries: 0,
        })?;
        Ok(Self {
            temp,
            started,
            deadline: started + total_cap,
            written: 0,
            total_received: 0,
            expected_total: None,
            strong_etag: None,
            if_range_validator: None,
            resumes_used: 0,
        })
    }

    fn fail(&self, substage: DownloadSubstage, message: impl Into<String>) -> SingleSourceFailure {
        SingleSourceFailure {
            substage,
            message: message.into(),
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            received_bytes: self.total_received,
            retries: self.resumes_used,
        }
    }

    fn reset(&mut self, on_progress: &mut impl FnMut(u64, Option<u64>)) -> Result<(), SingleSourceFailure> {
        reset_temp_file(&mut self.temp).map_err(|(sub, msg)| self.fail(sub, msg))?;
        self.written = 0;
        self.expected_total = None;
        self.strong_etag = None;
        self.if_range_validator = None;
        on_progress(0, None);
        Ok(())
    }

    fn validate_partial(&self, headers: &reqwest::header::HeaderMap, max_bytes: u64) -> Result<(u64, u64), String> {
        if has_non_identity_content_encoding(headers) {
            return Err("206 response carried non-identity Content-Encoding".to_string());
        }
        let raw_cr = headers
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .ok_or_else(|| "206 response missing Content-Range header".to_string())?;
        let (start, end, total) = parse_content_range(raw_cr)?;
        if start != self.written {
            return Err(format!("206 Content-Range start ({start}) != written ({})", self.written));
        }
        if total > max_bytes {
            return Err(format!("206 Content-Range total ({total}) exceeds byte cap ({max_bytes})"));
        }
        if let Some(exp) = self.expected_total {
            if exp != total {
                return Err(format!("206 Content-Range total ({total}) != expected ({exp})"));
            }
        }
        if let (Some(expected_tag), Some(raw_tag)) =
            (self.strong_etag.as_deref(), headers.get(reqwest::header::ETAG))
        {
            let tag_str = raw_tag.to_str().map_err(|_| "206 ETag header not valid UTF-8".to_string())?.trim();
            if tag_str != expected_tag {
                return Err("206 ETag mismatch against initial response".to_string());
            }
        }
        Ok((end + 1, total))
    }
}

async fn download_single_verified_url<F>(
    client: &reqwest::Client,
    initial_url: &str,
    spec: &VerifiedDownloadSpec<'_>,
    policy: DownloadPolicy,
    on_progress: &mut F,
) -> Result<NamedTempFile, SingleSourceFailure>
where
    F: FnMut(u64, Option<u64>) + Send,
{
    let mut st = DownloadTransferState::new(spec.dest_dir, policy.source_total_cap)?;

    let final_url_str = 'attempt: loop {
        let mut current_url = validate_allowed_release_url(initial_url, spec.allow_localhost_http)
            .map_err(|err| st.fail(DownloadSubstage::Redirect, err))?;
        let want_range = st.written > 0;
        let mut response = None;

        for hop in 0..=MAX_REDIRECT_HOPS {
            let Some(step_budget) = remaining_step_budget(st.deadline, policy.header_timeout) else {
                return Err(st.fail(DownloadSubstage::TotalTimeout, format!("download total_timeout for {current_url}")));
            };
            let mut req = client.get(current_url.clone());
            if want_range {
                req = req.header(reqwest::header::RANGE, format!("bytes={}-", st.written));
                if let Some(ref validator) = st.if_range_validator {
                    req = req.header(reqwest::header::IF_RANGE, validator.as_str());
                }
            }
            let resp = match tokio::time::timeout(step_budget, req.send()).await {
                Ok(Ok(resp)) => resp,
                Ok(Err(err)) => {
                    if want_range && st.resumes_used < policy.max_resumes_per_source {
                        st.resumes_used += 1;
                        continue 'attempt;
                    }
                    return Err(st.fail(DownloadSubstage::Connect, format!("download error sending request for {current_url}: {err}")));
                }
                Err(_) => {
                    let hit_total = Instant::now() >= st.deadline;
                    if !hit_total && want_range && st.resumes_used < policy.max_resumes_per_source {
                        st.resumes_used += 1;
                        continue 'attempt;
                    }
                    let (sub, tag) = if hit_total {
                        (DownloadSubstage::TotalTimeout, "total_timeout")
                    } else {
                        (DownloadSubstage::HeaderTimeout, "header_timeout")
                    };
                    return Err(st.fail(sub, format!("download {tag} for {current_url}")));
                }
            };
            let status = resp.status();
            if status.is_redirection() {
                if hop >= MAX_REDIRECT_HOPS {
                    return Err(st.fail(DownloadSubstage::Redirect, format!("too many redirects downloading {initial_url}")));
                }
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| st.fail(DownloadSubstage::Redirect, "redirect response missing Location header"))?;
                let resolved = current_url
                    .join(loc)
                    .map_err(|err| st.fail(DownloadSubstage::Redirect, format!("invalid redirect Location '{loc}': {err}")))?;
                current_url = validate_allowed_redirect_url(resolved.as_str(), spec.allow_localhost_http)
                    .map_err(|err| st.fail(DownloadSubstage::Redirect, err))?;
                continue;
            }
            response = Some(resp);
            break;
        }

        let mut resp = response.ok_or_else(|| st.fail(DownloadSubstage::Redirect, "redirect loop exhausted"))?;
        let status = resp.status();
        let response_end_exclusive: Option<u64>;

        if status == reqwest::StatusCode::OK {
            let content_len = resp.content_length();
            if content_len.is_some_and(|len| len > spec.max_bytes) {
                return Err(st.fail(
                    DownloadSubstage::SizeCap,
                    format!("download Content-Length ({}) exceeds byte cap ({})", content_len.unwrap_or(0), spec.max_bytes),
                ));
            }
            if st.written > 0 {
                reset_temp_file(&mut st.temp).map_err(|(sub, msg)| st.fail(sub, msg))?;
                st.written = 0;
                on_progress(0, content_len);
            }
            st.expected_total = content_len;
            st.strong_etag = parse_strong_etag(resp.headers());
            st.if_range_validator = st.strong_etag.clone().or_else(|| parse_last_modified(resp.headers()));
            response_end_exclusive = content_len;
        } else if status == reqwest::StatusCode::PARTIAL_CONTENT && want_range {
            match st.validate_partial(resp.headers(), spec.max_bytes) {
                Ok((end_excl, total)) => {
                    st.expected_total = Some(total);
                    response_end_exclusive = Some(end_excl);
                }
                Err(reason) => {
                    if reason.contains("byte cap") {
                        return Err(st.fail(DownloadSubstage::SizeCap, reason));
                    }
                    st.reset(on_progress)?;
                    if st.resumes_used < policy.max_resumes_per_source {
                        st.resumes_used += 1;
                        continue 'attempt;
                    }
                    return Err(st.fail(DownloadSubstage::StreamRead, format!("download stream_read_failed for {current_url}: {reason}")));
                }
            }
        } else if want_range
            && matches!(status, reqwest::StatusCode::PRECONDITION_FAILED | reqwest::StatusCode::RANGE_NOT_SATISFIABLE)
        {
            st.reset(on_progress)?;
            if st.resumes_used < policy.max_resumes_per_source {
                st.resumes_used += 1;
                continue 'attempt;
            }
            return Err(st.fail(DownloadSubstage::HttpStatus(status.as_u16()), format!("download failed for {current_url}: HTTP {}", status.as_u16())));
        } else {
            return Err(st.fail(DownloadSubstage::HttpStatus(status.as_u16()), format!("download failed for {current_url}: HTTP {}", status.as_u16())));
        }

        loop {
            let Some(step_budget) = remaining_step_budget(st.deadline, policy.idle_read_timeout) else {
                return Err(st.fail(DownloadSubstage::TotalTimeout, format!("download total_timeout for {current_url}")));
            };
            match tokio::time::timeout(step_budget, resp.chunk()).await {
                Err(_) => {
                    let hit_total = Instant::now() >= st.deadline;
                    if !hit_total && st.written > 0 && st.resumes_used < policy.max_resumes_per_source {
                        st.resumes_used += 1;
                        continue 'attempt;
                    }
                    let (sub, tag) = if hit_total {
                        (DownloadSubstage::TotalTimeout, "total_timeout")
                    } else {
                        (DownloadSubstage::IdleTimeout, "idle_timeout")
                    };
                    return Err(st.fail(sub, format!("download {tag} for {current_url}")));
                }
                Ok(Err(err)) => {
                    if st.written > 0 && st.resumes_used < policy.max_resumes_per_source {
                        st.resumes_used += 1;
                        continue 'attempt;
                    }
                    return Err(st.fail(DownloadSubstage::StreamRead, format!("download stream_read_failed for {current_url}: {err}")));
                }
                Ok(Ok(Some(chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    let next_written = st.written.checked_add(chunk.len() as u64)
                        .ok_or_else(|| st.fail(DownloadSubstage::SizeCap, "download byte counter overflow"))?;
                    if next_written > spec.max_bytes {
                        return Err(st.fail(DownloadSubstage::SizeCap, format!("download exceeded byte cap ({})", spec.max_bytes)));
                    }
                    if let Some(end_excl) = response_end_exclusive {
                        if next_written > end_excl {
                            if want_range && st.resumes_used < policy.max_resumes_per_source {
                                st.reset(on_progress)?;
                                st.resumes_used += 1;
                                continue 'attempt;
                            }
                            return Err(st.fail(
                                DownloadSubstage::StreamRead,
                                format!("download stream_read_failed for {current_url}: exceeded declared range end ({end_excl})"),
                            ));
                        }
                    }
                    st.temp.write_all(&chunk)
                        .map_err(|err| st.fail(DownloadSubstage::Io, format!("failed writing download chunk: {err}")))?;
                    st.written = next_written;
                    st.total_received = st.total_received.saturating_add(chunk.len() as u64);
                    on_progress(st.written, st.expected_total.map(|len| len.max(st.written)));
                }
                Ok(Ok(None)) => {
                    let expected_end = response_end_exclusive.or(st.expected_total);
                    if let Some(target) = expected_end.filter(|&t| st.written < t) {
                        if st.written > 0 && st.resumes_used < policy.max_resumes_per_source {
                            st.resumes_used += 1;
                            continue 'attempt;
                        }
                        return Err(st.fail(
                            DownloadSubstage::StreamTruncated,
                            format!("download stream_truncated for {current_url}: wrote {} of {target} bytes", st.written),
                        ));
                    }
                    if let Some(total) = st.expected_total.filter(|&t| st.written < t) {
                        if st.resumes_used < policy.max_resumes_per_source {
                            st.resumes_used += 1;
                            continue 'attempt;
                        }
                        return Err(st.fail(
                            DownloadSubstage::StreamTruncated,
                            format!("download stream_truncated for {current_url}: wrote {} of {total} bytes", st.written),
                        ));
                    }
                    break 'attempt current_url.to_string();
                }
            }
        }
    };

    let elapsed_started = st.started;
    let total_received = st.total_received;
    let resumes_used = st.resumes_used;
    verify_synced_download_file(
        st.temp,
        spec.expected_sha256.to_string(),
        spec.minisign.cloned(),
        final_url_str,
    )
    .await
    .map_err(|(substage, message)| SingleSourceFailure {
        substage,
        message,
        elapsed_ms: elapsed_started.elapsed().as_millis() as u64,
        received_bytes: total_received,
        retries: resumes_used,
    })
}

/// Fetch a small release metadata or signature file (`manifest*.json`, `.minisig`) while
/// following up to `MAX_REDIRECT_HOPS` redirects strictly through the allowlisted release hosts.
pub(crate) async fn fetch_small_text(
    client: &reqwest::Client,
    initial_url: &str,
    max_bytes: usize,
    allow_localhost_http: bool,
) -> Result<Vec<u8>, String> {
    fetch_small_text_with_timeout(
        client,
        initial_url,
        max_bytes,
        allow_localhost_http,
        SMALL_FETCH_TIMEOUT,
    )
    .await
}

async fn fetch_small_text_with_timeout(
    client: &reqwest::Client,
    initial_url: &str,
    max_bytes: usize,
    allow_localhost_http: bool,
    timeout: Duration,
) -> Result<Vec<u8>, String> {
    tokio::time::timeout(timeout, async move {
        let mut current_url = validate_allowed_release_url(initial_url, allow_localhost_http)?;
        let mut response = None;

        for hop in 0..=MAX_REDIRECT_HOPS {
            let resp = client
                .get(current_url.clone())
                .send()
                .await
                .map_err(|err| format!("failed fetching {current_url}: {err}"))?;
            let status = resp.status();
            if status.is_redirection() {
                if hop >= MAX_REDIRECT_HOPS {
                    return Err(format!("too many redirects fetching {initial_url}"));
                }
                let loc = resp
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .ok_or_else(|| "redirect response missing Location header".to_string())?;
                let resolved = current_url
                    .join(loc)
                    .map_err(|err| format!("invalid redirect Location '{loc}': {err}"))?;
                current_url =
                    validate_allowed_redirect_url(resolved.as_str(), allow_localhost_http)?;
                continue;
            }
            if !status.is_success() {
                return Err(format!("HTTP {} fetching {current_url}", status.as_u16()));
            }
            response = Some(resp);
            break;
        }

        let mut resp = response.ok_or_else(|| "redirect loop exhausted".to_string())?;
        if let Some(len) = resp.content_length() {
            if len > max_bytes as u64 {
                return Err(format!("response exceeded {max_bytes} bytes: {current_url}"));
            }
        }
        let mut out = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|err| format!("stream error fetching {current_url}: {err}"))?
        {
            if out.len() + chunk.len() > max_bytes {
                return Err(format!("response exceeded {max_bytes} bytes: {current_url}"));
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    })
    .await
    .map_err(|_| {
        format!(
            "timed out fetching {initial_url} after {}ms",
            timeout.as_millis()
        )
    })?
}

pub(crate) fn build_no_redirect_http_client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| format!("failed constructing HTTP client: {err}"))
}

#[cfg(any(windows, test))]
pub(crate) fn sha256_file_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|err| format!("failed opening {} for hashing: {err}", path.display()))?;
    let mut sha = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|err| format!("failed reading {} for hashing: {err}", path.display()))?;
        if n == 0 {
            break;
        }
        sha.update(&buf[..n]);
    }
    let digest = sha.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

/// Write space-free POSIX wrapper `<managedRoot>/bin/alook` (`0755`).
/// Returns `(wrapper_path, changed)` where `changed` is `false` on an unchanged warm re-run.
#[cfg(any(not(windows), test))]
pub(crate) fn install_posix_cli_wrapper(managed_root: &Path) -> Result<(PathBuf, bool), String> {
    let bin_dir = managed_bin_dir(managed_root);
    ensure_private_dir(&bin_dir)?;
    let wrapper_path = bin_dir.join("alook");
    let script = r#"#!/bin/sh
set -eu
ROOT="${ALOOK_MANAGED_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}"
PTR="$ROOT/current.json"
if [ ! -f "$PTR" ]; then
  echo "alook: missing managed runtime pointer: $PTR" >&2
  exit 1
fi
unset NODE_OPTIONS NODE_PATH NODE_INSPECT NODE_INSPECT_RESUME_ON_START LD_PRELOAD LD_LIBRARY_PATH APPDIR APPIMAGE
for var in $(env | awk -F= '/^DYLD_/{print $1}'); do
  unset "$var"
done
if [ -n "${NODE_EXTRA_CA_CERTS:-}" ]; then
  if [ -L "$NODE_EXTRA_CA_CERTS" ] || [ ! -f "$NODE_EXTRA_CA_CERTS" ]; then
    unset NODE_EXTRA_CA_CERTS
  fi
fi
NODE_VER=$(sed -n 's/.*"nodeVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PTR" | head -n 1)
CUR_SLOT=$(sed -n 's/.*"currentSlot"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PTR" | head -n 1)
PREV_SLOT=$(sed -n 's/.*"previousSlot"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PTR" | head -n 1)
MIN_SEC=$(sed -n 's/.*"minSecurityVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PTR" | head -n 1)
semver_ge() {
  a="${1#v}"; b="${2#v}"
  [ -z "$b" ] && return 1
  [ -z "$a" ] && return 1
  a="${a%%+*}"; b="${b%%+*}"
  a_main="${a%%-*}"; b_main="${b%%-*}"
  a_pre=""; b_pre=""
  [ "$a" != "$a_main" ] && a_pre="${a#*-}"
  [ "$b" != "$b_main" ] && b_pre="${b#*-}"
  IFS=.; set -- $a_main; a1="${1:-0}"; a2="${2:-0}"; a3="${3:-0}"
  set -- $b_main; b1="${1:-0}"; b2="${2:-0}"; b3="${3:-0}"; unset IFS
  case "$a1$a2$a3$b1$b2$b3" in *[!0-9]*) return 1 ;; esac
  [ "$a1" -gt "$b1" ] && return 0; [ "$a1" -lt "$b1" ] && return 1
  [ "$a2" -gt "$b2" ] && return 0; [ "$a2" -lt "$b2" ] && return 1
  [ "$a3" -gt "$b3" ] && return 0; [ "$a3" -lt "$b3" ] && return 1
  [ -z "$a_pre" ] && return 0
  [ -z "$b_pre" ] && return 1
  while [ -n "$a_pre" ] || [ -n "$b_pre" ]; do
    [ -z "$a_pre" ] && return 1
    [ -z "$b_pre" ] && return 0
    ap="${a_pre%%.*}"; bp="${b_pre%%.*}"
    if [ "$ap" = "$a_pre" ]; then a_pre=""; else a_pre="${a_pre#*.}"; fi
    if [ "$bp" = "$b_pre" ]; then b_pre=""; else b_pre="${b_pre#*.}"; fi
    [ "$ap" = "$bp" ] && continue
    case "$ap" in *[!0-9]*|"") a_num=0 ;; *) a_num=1 ;; esac
    case "$bp" in *[!0-9]*|"") b_num=0 ;; *) b_num=1 ;; esac
    if [ "$a_num" -eq 1 ] && [ "$b_num" -eq 1 ]; then
      [ "$ap" -gt "$bp" ] && return 0 || return 1
    elif [ "$a_num" -eq 1 ]; then
      return 1
    elif [ "$b_num" -eq 1 ]; then
      return 0
    else
      [ "$(printf '%s\n%s\n' "$ap" "$bp" | LC_ALL=C sort | head -n 1)" = "$bp" ] && return 0 || return 1
    fi
  done
  return 0
}
NODE_BIN="$ROOT/node/v${NODE_VER#v}/bin/node"
SLOT_ID=""
ENTRY=""
if [ -n "$CUR_SLOT" ] && semver_ge "$CUR_SLOT" "$MIN_SEC" && [ -f "$ROOT/slots/$CUR_SLOT/dist/cli/index.js" ]; then
  SLOT_ID="$CUR_SLOT"
  ENTRY="$ROOT/slots/$SLOT_ID/dist/cli/index.js"
elif [ -n "$PREV_SLOT" ] && semver_ge "$PREV_SLOT" "$MIN_SEC" && [ -f "$ROOT/slots/$PREV_SLOT/dist/cli/index.js" ]; then
  SLOT_ID="$PREV_SLOT"
  ENTRY="$ROOT/slots/$SLOT_ID/dist/cli/index.js"
fi
if [ ! -x "$NODE_BIN" ] || [ ! -f "$ENTRY" ]; then
  echo "alook: managed runtime slot unavailable under $ROOT" >&2
  exit 1
fi
export ALOOK_INSTALL_SOURCE="managed-slot"
export ALOOK_MANAGED_ROOT="$ROOT"
export ALOOK_DAEMON_SLOT_ID="$SLOT_ID"
exec "$NODE_BIN" --use-system-ca "$ENTRY" "$@"
"#;
    let already_up_to_date = match fs::symlink_metadata(&wrapper_path) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            let perms_ok = {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    (meta.permissions().mode() & 0o777) == 0o755
                }
                #[cfg(not(unix))]
                {
                    true
                }
            };
            perms_ok && fs::read(&wrapper_path).ok().as_deref() == Some(script.as_bytes())
        }
        _ => false,
    };
    if already_up_to_date {
        return Ok((wrapper_path, false));
    }
    write_private_bytes_atomic(&wrapper_path, script.as_bytes())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&wrapper_path, fs::Permissions::from_mode(0o755))
            .map_err(|err| format!("failed setting 0755 on {}: {err}", wrapper_path.display()))?;
    }
    Ok((wrapper_path, true))
}

/// Deploy and verify the bundled Windows `alook-cli-shim.exe` into `<managedRoot>/bin/alook.exe`.
/// Returns `(deployed_path, changed)` where `changed` is `false` when target already matched SHA-256.
#[cfg(any(windows, test))]
pub(crate) fn install_and_verify_windows_cli_shim(
    bundled_shim: &Path,
    managed_root: &Path,
) -> Result<(PathBuf, bool), String> {
    let bundled_meta = fs::symlink_metadata(bundled_shim)
        .map_err(|err| format!("bundled alook-cli-shim.exe missing: {err}"))?;
    if bundled_meta.file_type().is_symlink() || !bundled_meta.is_file() {
        return Err("bundled alook-cli-shim.exe must be a regular non-symlink file".to_string());
    }
    let expected_hash = sha256_file_hex(bundled_shim)?;
    let bin_dir = managed_bin_dir(managed_root);
    ensure_private_dir(&bin_dir)?;
    let target = bin_dir.join("alook.exe");

    let needs_copy = match fs::symlink_metadata(&target) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            sha256_file_hex(&target).ok().as_deref() != Some(expected_hash.as_str())
        }
        _ => true,
    };
    if needs_copy {
        let bytes = fs::read(bundled_shim)
            .map_err(|err| format!("failed reading bundled alook-cli-shim.exe: {err}"))?;
        write_private_bytes_atomic(&target, &bytes)?;
    }
    let deployed_hash = sha256_file_hex(&target)?;
    if deployed_hash != expected_hash {
        return Err("deployed alook.exe failed SHA-256 verification".to_string());
    }
    Ok((target, needs_copy))
}

#[cfg(windows)]
pub(crate) fn detect_windows_arm64_host() -> bool {
    use windows::Win32::System::SystemInformation::{IMAGE_FILE_MACHINE, IMAGE_FILE_MACHINE_ARM64};
    use windows::Win32::System::Threading::{GetCurrentProcess, IsWow64Process2};

    let mut process_machine = IMAGE_FILE_MACHINE(0);
    let mut native_machine = IMAGE_FILE_MACHINE(0);
    let ok = unsafe {
        IsWow64Process2(
            GetCurrentProcess(),
            &mut process_machine,
            Some(&mut native_machine),
        )
    }
    .is_ok();
    ok && native_machine == IMAGE_FILE_MACHINE_ARM64
}

#[cfg(not(windows))]
pub(crate) fn detect_windows_arm64_host() -> bool {
    false
}

#[cfg(windows)]
pub(crate) fn resolve_short_path_if_available(path: &Path) -> PathBuf {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetShortPathNameW;

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let needed = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), None) };
    if needed == 0 {
        return path.to_path_buf();
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe { GetShortPathNameW(PCWSTR(wide.as_ptr()), Some(&mut buf)) };
    if written == 0 || written >= needed {
        return path.to_path_buf();
    }
    PathBuf::from(OsString::from_wide(&buf[..written as usize]))
}

#[cfg(not(windows))]
pub(crate) fn resolve_short_path_if_available(path: &Path) -> PathBuf {
    path.to_path_buf()
}

pub(crate) fn sanitize_managed_daemon_env(
    entries: impl IntoIterator<Item = (String, String)>,
) -> Vec<(String, String)> {
    let mut seen = HashMap::<String, usize>::new();
    let mut out = Vec::<(String, String)>::new();

    for (key, value) in entries {
        let upper = key.to_ascii_uppercase();
        if upper.starts_with("DYLD_") || STRIPPED_EXACT_ENV_KEYS.contains(&upper.as_str()) {
            continue;
        }
        if upper == NODE_EXTRA_CA_CERTS_ENV {
            let trimmed = value.trim();
            let valid = !trimmed.is_empty()
                && fs::symlink_metadata(trimmed)
                    .map(|m| !m.file_type().is_symlink() && m.is_file())
                    .unwrap_or(false);
            if !valid {
                continue;
            }
        }
        if let Some(&idx) = seen.get(&upper) {
            out[idx] = (key, value);
        } else {
            seen.insert(upper, out.len());
            out.push((key, value));
        }
    }
    out
}

pub(crate) fn managed_node_args_for_entry(
    slot_cli_entry: &Path,
    extra_args: &[String],
) -> Vec<OsString> {
    let mut args = Vec::with_capacity(2 + extra_args.len());
    args.push(OsString::from("--use-system-ca"));
    args.push(slot_cli_entry.as_os_str().to_os_string());
    for arg in extra_args {
        args.push(OsString::from(arg));
    }
    args
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use tar::{Builder, Header};
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn make_temp_root(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "alook-managed-rt-{label}-{}-{}",
            std::process::id(),
            now_unix_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_targz(path: &Path, entries: &[(&str, EntryType, &[u8])]) {
        let file = File::create(path).unwrap();
        let enc = GzEncoder::new(file, Compression::default());
        let mut tar = Builder::new(enc);
        for (name, kind, data) in entries {
            let mut header = Header::new_gnu();
            header.set_entry_type(*kind);
            header.set_size(if *kind == EntryType::Regular {
                data.len() as u64
            } else {
                0
            });
            header.set_mode(0o644);
            header.set_cksum();
            if *kind == EntryType::Symlink || *kind == EntryType::Link {
                tar.append_link(&mut header, *name, "target").unwrap();
            } else {
                tar.append_data(&mut header, *name, *data).unwrap();
            }
        }
        tar.into_inner().unwrap().finish().unwrap();
    }

    fn write_zip(path: &Path, entries: &[(&str, Option<u32>, &[u8])]) {
        let file = File::create(path).unwrap();
        let mut writer = ZipWriter::new(file);
        for (name, unix_mode, data) in entries {
            let mut opts = SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            if let Some(mode) = unix_mode {
                opts = opts.unix_permissions(*mode);
            }
            writer.start_file(*name, opts).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn rejects_hostile_archive_paths_and_reserved_names() {
        for bad in [
            "../escape.js",
            "a/../../escape.js",
            "/etc/passwd",
            "//server/share/file",
            "C:/Windows/System32/cmd.exe",
            "dist\\cli\\index.js",
            "dist/file:ads.txt",
            "dist/CON.js",
            "dist/NUL",
            "dist/com1.txt",
            "dist/trailing.",
            "dist/trailing ",
            "a/b/c/d/e/f/g/h/i.js",
            "bad\0name",
        ] {
            assert!(
                validate_and_normalize_archive_path(bad, false, SLOT_MAX_PATH_DEPTH).is_err(),
                "expected reject for {bad}"
            );
        }
        assert_eq!(
            validate_and_normalize_archive_path("./dist/cli/index.js", false, SLOT_MAX_PATH_DEPTH)
                .unwrap(),
            "dist/cli/index.js"
        );
    }

    #[test]
    fn extracts_valid_slot_targz_and_rejects_symlinks_hardlinks_and_case_collisions() {
        let root = make_temp_root("slot-tar");
        let good_tar = root.join("good.tar.gz");
        write_targz(
            &good_tar,
            &[
                ("package.json", EntryType::Regular, br#"{"type":"module"}"#),
                ("dist/cli/index.js", EntryType::Regular, b"#!/usr/bin/env node\n"),
                ("dist/assets/quickjs/package.json", EntryType::Regular, br#"{"type":"commonjs"}"#),
                ("dist/assets/computer-driver/macos/alook-computer-macos", EntryType::Regular, b"bin"),
            ],
        );

        let managed = root.join("runtime");
        let slot = extract_managed_slot_targz(&good_tar, &managed, "0.1.120").unwrap();
        assert!(slot.join("dist/cli/index.js").is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let cli_mode = fs::metadata(slot.join("dist/cli/index.js")).unwrap().permissions().mode() & 0o777;
            let helper_mode = fs::metadata(slot.join("dist/assets/computer-driver/macos/alook-computer-macos")).unwrap().permissions().mode() & 0o777;
            let pkg_mode = fs::metadata(slot.join("package.json")).unwrap().permissions().mode() & 0o777;
            assert_eq!(cli_mode, 0o755);
            assert_eq!(helper_mode, 0o755);
            assert_eq!(pkg_mode, 0o644);
        }

        // Symlink rejected.
        let sym_tar = root.join("sym.tar.gz");
        write_targz(&sym_tar, &[("dist/link", EntryType::Symlink, b"")]);
        assert!(extract_managed_slot_targz(&sym_tar, &managed, "0.1.121").is_err());

        // Hardlink rejected.
        let hard_tar = root.join("hard.tar.gz");
        write_targz(&hard_tar, &[("dist/hard", EntryType::Link, b"")]);
        assert!(extract_managed_slot_targz(&hard_tar, &managed, "0.1.122").is_err());

        // Case-folded duplicate collision rejected.
        let dup_tar = root.join("dup.tar.gz");
        write_targz(
            &dup_tar,
            &[
                ("package.json", EntryType::Regular, b"{}"),
                ("dist/A.js", EntryType::Regular, b"1"),
                ("dist/a.js", EntryType::Regular, b"2"),
            ],
        );
        let dup_err = extract_managed_slot_targz(&dup_tar, &managed, "0.1.123").unwrap_err();
        assert!(dup_err.contains("case-colliding"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extracts_minimal_node_targz_and_zip_and_rejects_zip_symlinks_and_collisions() {
        let root = make_temp_root("node-archives");
        let managed = root.join("runtime");

        // POSIX Node .tar.gz
        let node_tgz = root.join("node.tar.gz");
        write_targz(
            &node_tgz,
            &[
                ("node-v22.24.0-darwin-arm64/bin/node", EntryType::Regular, b"fake-node"),
                ("node-v22.24.0-darwin-arm64/LICENSE", EntryType::Regular, b"MIT"),
                ("node-v22.24.0-darwin-arm64/lib/node_modules/npm/index.js", EntryType::Regular, b"skipped"),
            ],
        );
        let node_bin = extract_minimal_node_targz(&node_tgz, &managed, "22.24.0").unwrap();
        assert!(node_bin.is_file());
        assert!(managed.join("node/v22.24.0/LICENSE").is_file());
        assert!(!managed.join("node/v22.24.0/lib").exists());

        // Windows Node .zip (compiled & tested on all desktop OSes!)
        let managed_win = root.join("runtime-win");
        let node_zip = root.join("node-win.zip");
        write_zip(
            &node_zip,
            &[
                ("node-v22.24.0-win-x64/node.exe", Some(0o100755), b"MZ-fake-node"),
                ("node-v22.24.0-win-x64/LICENSE", Some(0o100644), b"MIT"),
                ("node-v22.24.0-win-x64/npm.cmd", Some(0o100644), b"skipped"),
            ],
        );
        let win_exe = extract_minimal_node_zip(&node_zip, &managed_win, "22.24.0").unwrap();
        assert!(win_exe.is_file());
        assert!(managed_win.join("node/v22.24.0/LICENSE").is_file());
        assert!(!managed_win.join("node/v22.24.0/npm.cmd").exists());

        // Zip with Unix symlink must fail closed.
        let sym_zip = root.join("sym.zip");
        write_zip(&sym_zip, &[("node-v22.24.0-win-x64/link", Some(0o120777), b"target")]);
        assert!(extract_minimal_node_zip(&sym_zip, &managed_win, "22.24.1").is_err());

        // Zip with case-folded collision must fail closed.
        let dup_zip = root.join("dup.zip");
        write_zip(
            &dup_zip,
            &[
                ("node-v22.24.0-win-x64/Node.exe", Some(0o100755), b"1"),
                ("node-v22.24.0-win-x64/node.exe", Some(0o100755), b"2"),
            ],
        );
        let dup_err = extract_minimal_node_zip(&dup_zip, &managed_win, "22.24.2").unwrap_err();
        assert!(dup_err.contains("case-colliding"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn manages_current_lock_stale_eviction_atomic_pointer_leases_and_gc() {
        let root = make_temp_root("lock-gc");
        let managed = root.join("runtime");
        ensure_private_dir(&managed).unwrap();

        // Write a stale lock owned by a dead PID and verify automatic eviction.
        fs::write(
            managed_current_lock_path(&managed),
            r#"{"pid":99999999,"ownerToken":"stale","acquiredAt":"0"}"#,
        )
        .unwrap();

        let pointer = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".to_string()),
            current_slot: "0.1.120".to_string(),
            previous_slot: Some("0.1.119".to_string()),
            min_security_version: "0.1.113".to_string(),
            highest_manifest_timestamp: 1798000100,
            updated_at: "2026-12-23T00:00:00Z".to_string(),
        };
        with_managed_current_lock(&managed, Duration::from_secs(2), || {
            write_managed_current_pointer(&managed, &pointer)
        })
        .unwrap();

        assert!(!managed_current_lock_path(&managed).exists());
        assert_eq!(read_managed_current_pointer(&managed).unwrap(), Some(pointer));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sanitizes_env_and_installs_wrappers_with_hash_verification() {
        let root = make_temp_root("env-wrap");
        let ca_file = root.join("ca.pem");
        fs::write(&ca_file, b"cert").unwrap();

        let sanitized = sanitize_managed_daemon_env(vec![
            ("NODE_OPTIONS".to_string(), "--inspect".to_string()),
            ("NODE_PATH".to_string(), "/tmp/bad".to_string()),
            ("DYLD_LIBRARY_PATH".to_string(), "/tmp/bad".to_string()),
            ("LD_PRELOAD".to_string(), "/tmp/bad.so".to_string()),
            ("APPIMAGE".to_string(), "/tmp/a.AppImage".to_string()),
            ("NODE_EXTRA_CA_CERTS".to_string(), ca_file.to_string_lossy().to_string()),
            ("PATH".to_string(), "/usr/bin".to_string()),
        ]);
        let keys: Vec<&str> = sanitized.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, vec!["NODE_EXTRA_CA_CERTS", "PATH"]);

        let managed = root.join("runtime");
        let (posix_wrapper, posix_changed_first) = install_posix_cli_wrapper(&managed).unwrap();
        assert!(posix_wrapper.is_file());
        assert!(posix_changed_first);
        let (posix_wrapper_again, posix_changed_second) =
            install_posix_cli_wrapper(&managed).unwrap();
        assert_eq!(posix_wrapper_again, posix_wrapper);
        assert!(!posix_changed_second);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&posix_wrapper, fs::Permissions::from_mode(0o644)).unwrap();
            let (_, posix_changed_after_chmod) = install_posix_cli_wrapper(&managed).unwrap();
            assert!(posix_changed_after_chmod);
            assert_eq!(
                fs::metadata(&posix_wrapper).unwrap().permissions().mode() & 0o777,
                0o755
            );
        }

        let fake_bundled = root.join("alook-cli-shim.exe");
        fs::write(&fake_bundled, b"MZ-signed-shim-payload").unwrap();
        let (deployed, win_changed_first) =
            install_and_verify_windows_cli_shim(&fake_bundled, &managed).unwrap();
        assert!(win_changed_first);
        assert_eq!(
            sha256_file_hex(&deployed).unwrap(),
            sha256_file_hex(&fake_bundled).unwrap()
        );
        let (deployed_again, win_changed_second) =
            install_and_verify_windows_cli_shim(&fake_bundled, &managed).unwrap();
        assert_eq!(deployed_again, deployed);
        assert!(!win_changed_second);

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn fetch_small_text_follows_allowlisted_redirects_and_rejects_disallowed_hosts_or_oversize()
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    if first_line.starts_with("GET /redirect-ok ") {
                        let resp = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://{addr}/target.minisig\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if first_line.starts_with("GET /target.minisig ") {
                        let body = "untrusted comment: ok\nsig\ntrusted comment: ok\nglobal\n";
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if first_line.starts_with("GET /redirect-evil ") {
                        let resp = "HTTP/1.1 302 Found\r\nLocation: https://evil.example/forged.minisig\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                        let _ = socket.write_all(resp.as_bytes()).await;
                    } else if first_line.starts_with("GET /too-large ") {
                        let body = "x".repeat(256);
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = socket.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });

        let client = build_no_redirect_http_client().unwrap();
        let bytes = fetch_small_text(&client, &format!("http://{addr}/redirect-ok"), 4096, true)
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8(bytes).unwrap(),
            "untrusted comment: ok\nsig\ntrusted comment: ok\nglobal\n"
        );

        let evil_err =
            fetch_small_text(&client, &format!("http://{addr}/redirect-evil"), 4096, true)
                .await
                .unwrap_err();
        assert!(evil_err.contains("disallowed redirect") || evil_err.contains("allowlist"));

        let large_err =
            fetch_small_text(&client, &format!("http://{addr}/too-large"), 64, true)
                .await
                .unwrap_err();
        assert!(large_err.contains("exceeded"));

        server.abort();
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn posix_cli_wrapper_enforces_min_security_version_and_preserves_args() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let root = make_temp_root("posix-wrapper-minsec");
        let (wrapper, _) = install_posix_cli_wrapper(&root).unwrap();
        let fake_node = root.join("node/v22.24.0/bin/node");
        fs::create_dir_all(fake_node.parent().unwrap()).unwrap();
        fs::write(
            &fake_node,
            "#!/bin/sh\nprintf '%s|%s|%s' \"$ALOOK_DAEMON_SLOT_ID\" \"$3\" \"$4\"\n",
        )
        .unwrap();
        fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();

        for ver in ["0.1.114", "0.1.116"] {
            let entry = root.join(format!("slots/{ver}/dist/cli/index.js"));
            fs::create_dir_all(entry.parent().unwrap()).unwrap();
            fs::write(&entry, b"export {};").unwrap();
        }

        // Missing currentSlot + previousSlot (0.1.114) < minSecurityVersion (0.1.115) -> rejected.
        write_managed_current_pointer(
            &root,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".to_string()),
                current_slot: "0.1.120".to_string(),
                previous_slot: Some("0.1.114".to_string()),
                min_security_version: "0.1.115".to_string(),
                highest_manifest_timestamp: 1_798_000_000,
                updated_at: "2026-12-23T00:00:00Z".to_string(),
            },
        )
        .unwrap();
        let rejected_prev = Command::new(&wrapper).arg("status").output().unwrap();
        assert!(!rejected_prev.status.success());

        // Present currentSlot (0.1.114) < minSecurityVersion (0.1.115) in tampered current.json -> rejected.
        fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.114","minSecurityVersion":"0.1.115","highestManifestTimestamp":1798000000,"updatedAt":"2026-12-23T00:00:00Z"}"#,
        )
        .unwrap();
        let rejected_cur = Command::new(&wrapper).arg("status").output().unwrap();
        assert!(!rejected_cur.status.success());

        // Missing currentSlot + previousSlot (0.1.116) >= minSecurityVersion (0.1.115) -> allowed with verbatim args.
        write_managed_current_pointer(
            &root,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".to_string()),
                current_slot: "0.1.120".to_string(),
                previous_slot: Some("0.1.116".to_string()),
                min_security_version: "0.1.115".to_string(),
                highest_manifest_timestamp: 1_798_000_000,
                updated_at: "2026-12-23T00:00:00Z".to_string(),
            },
        )
        .unwrap();
        let ok = Command::new(&wrapper)
            .args(["hello world", "a&b"])
            .output()
            .unwrap();
        assert!(ok.status.success(), "stderr: {}", String::from_utf8_lossy(&ok.stderr));
        assert_eq!(String::from_utf8_lossy(&ok.stdout), "0.1.116|hello world|a&b");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn staged_slot_and_node_replacement_preserve_existing_on_abort_and_repair_corrupt_node() {
        let root = make_temp_root("safe-stage");

        // Existing slot 0.1.115 on disk.
        let existing_entry = root.join("slots/0.1.115/dist/cli/index.js");
        fs::create_dir_all(existing_entry.parent().unwrap()).unwrap();
        fs::write(&existing_entry, b"export const v = 'original';").unwrap();

        // Extract replacement into staging ONLY -> existing slot remains 100% untouched until publish.
        let slot_tar = root.join("slot.tar.gz");
        write_targz(
            &slot_tar,
            &[
                ("package.json", EntryType::Regular, br#"{"version":"0.1.115"}"#),
                ("dist/cli/index.js", EntryType::Regular, b"export const v = 'replacement';"),
                ("dist/assets/quickjs/package.json", EntryType::Regular, br#"{"type":"commonjs"}"#),
            ],
        );
        let stage_dir = extract_managed_slot_targz_to_staging(&slot_tar, &root, "0.1.115").unwrap();
        assert_eq!(fs::read_to_string(&existing_entry).unwrap(), "export const v = 'original';");
        // Simulating failed health probe: discarding stage_dir leaves original intact.
        fs::remove_dir_all(&stage_dir).unwrap();
        assert_eq!(fs::read_to_string(&existing_entry).unwrap(), "export const v = 'original';");

        // Re-extract and publish with force_replace -> replaces atomically.
        let stage_dir2 = extract_managed_slot_targz_to_staging(&slot_tar, &root, "0.1.115").unwrap();
        publish_staged_managed_slot(&stage_dir2, &root, "0.1.115", true).unwrap();
        assert_eq!(fs::read_to_string(&existing_entry).unwrap(), "export const v = 'replacement';");

        // Corrupted Node binary is repaired cleanly by staged replacement (POSIX tar.gz & Windows zip).
        let broken_node = root.join("node/v22.24.0/bin/node");
        fs::create_dir_all(broken_node.parent().unwrap()).unwrap();
        fs::write(&broken_node, b"corrupt-bytes").unwrap();
        let node_tar = root.join("node.tar.gz");
        write_targz(
            &node_tar,
            &[
                ("node-v22.24.0-darwin-arm64/bin/node", EntryType::Regular, b"healthy-node"),
                ("node-v22.24.0-darwin-arm64/LICENSE", EntryType::Regular, b"MIT"),
            ],
        );
        let node_stage = extract_minimal_node_targz_to_staging(&node_tar, &root, "22.24.0").unwrap();
        assert_eq!(fs::read(&broken_node).unwrap(), b"corrupt-bytes");
        let repaired = publish_staged_managed_node(&node_stage, &root, "22.24.0", false, true).unwrap();
        assert_eq!(fs::read(&repaired).unwrap(), b"healthy-node");

        let broken_win = root.join("node/v22.25.0/node.exe");
        fs::create_dir_all(broken_win.parent().unwrap()).unwrap();
        fs::write(&broken_win, b"corrupt-exe").unwrap();
        let node_zip = root.join("node.zip");
        write_zip(
            &node_zip,
            &[
                ("node-v22.25.0-win-x64/node.exe", None, b"MZ-healthy"),
                ("node-v22.25.0-win-x64/LICENSE", None, b"MIT"),
            ],
        );
        let win_stage = extract_minimal_node_zip_to_staging(&node_zip, &root, "22.25.0").unwrap();
        let repaired_win = publish_staged_managed_node(&win_stage, &root, "22.25.0", true, true).unwrap();
        assert_eq!(fs::read(&repaired_win).unwrap(), b"MZ-healthy");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_dir_with_retry_retries_windows_av_lock_and_fast_fails_other_errors() {
        assert!(is_windows_av_lock_error_code(Some(5)));
        assert!(is_windows_av_lock_error_code(Some(32)));
        assert!(!is_windows_av_lock_error_code(Some(2)));
        assert!(!is_windows_av_lock_error_code(Some(183)));
        assert!(!is_windows_av_lock_error_code(None));

        // Retries transient os error 5 & 32 and succeeds on 3rd attempt.
        let mut attempts = 0usize;
        let mut sleeps = Vec::<Duration>::new();
        let ok = rename_dir_with_retry_impl(
            Path::new("src"),
            Path::new("dst"),
            &[10, 20, 40],
            |err| is_windows_av_lock_error_code(err.raw_os_error()),
            |_s, _d| {
                attempts += 1;
                match attempts {
                    1 => Err(io::Error::from_raw_os_error(5)),
                    2 => Err(io::Error::from_raw_os_error(32)),
                    _ => Ok(()),
                }
            },
            |delay| sleeps.push(delay),
        );
        assert!(ok.is_ok());
        assert_eq!(attempts, 3);
        assert_eq!(sleeps, vec![Duration::from_millis(10), Duration::from_millis(20)]);

        // Non-retryable error (e.g. ENOENT / os error 2) fails fast on 1st attempt with zero sleeps.
        let mut non_retry_attempts = 0usize;
        let mut non_retry_sleeps = Vec::<Duration>::new();
        let err = rename_dir_with_retry_impl(
            Path::new("src"),
            Path::new("dst"),
            &[10, 20, 40],
            |e| is_windows_av_lock_error_code(e.raw_os_error()),
            |_s, _d| {
                non_retry_attempts += 1;
                Err(io::Error::from_raw_os_error(2))
            },
            |delay| non_retry_sleeps.push(delay),
        )
        .unwrap_err();
        assert_eq!(err.raw_os_error(), Some(2));
        assert_eq!(non_retry_attempts, 1);
        assert!(non_retry_sleeps.is_empty());

        // Exhausting all retry slots returns the last AV lock error after 1 + delays.len() attempts.
        let mut exhausted_attempts = 0usize;
        let mut exhausted_sleeps = Vec::<Duration>::new();
        let exhausted = rename_dir_with_retry_impl(
            Path::new("src"),
            Path::new("dst"),
            &[10, 20],
            |e| is_windows_av_lock_error_code(e.raw_os_error()),
            |_s, _d| {
                exhausted_attempts += 1;
                Err(io::Error::from_raw_os_error(5))
            },
            |delay| exhausted_sleeps.push(delay),
        )
        .unwrap_err();
        assert_eq!(exhausted.raw_os_error(), Some(5));
        assert_eq!(exhausted_attempts, 3);
        assert_eq!(
            exhausted_sleeps,
            vec![Duration::from_millis(10), Duration::from_millis(20)]
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_private_daemon_data_dirs_tightens_umask_0002_dirs_and_rejects_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = make_temp_root("umask-0002");
        let dot_alook = root.join(".alook");
        let daemon_dir = dot_alook.join("daemon");

        // Simulate Ubuntu umask 0002 pre-existing group-writable 0775 directories.
        fs::create_dir_all(&daemon_dir).unwrap();
        fs::set_permissions(&dot_alook, fs::Permissions::from_mode(0o775)).unwrap();
        fs::set_permissions(&daemon_dir, fs::Permissions::from_mode(0o775)).unwrap();
        assert_eq!(fs::symlink_metadata(&dot_alook).unwrap().permissions().mode() & 0o777, 0o775);
        assert_eq!(fs::symlink_metadata(&daemon_dir).unwrap().permissions().mode() & 0o777, 0o775);

        ensure_private_daemon_data_dirs(&daemon_dir).unwrap();
        assert_eq!(fs::symlink_metadata(&dot_alook).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::symlink_metadata(&daemon_dir).unwrap().permissions().mode() & 0o777, 0o700);

        // Fresh cold-start creation (neither .alook nor .alook/daemon exists yet) yields 0700 on both.
        let fresh_home = root.join("fresh-home");
        fs::create_dir_all(&fresh_home).unwrap();
        let fresh_dot_alook = fresh_home.join(".alook");
        let fresh_daemon = fresh_dot_alook.join("daemon");
        ensure_private_daemon_data_dirs(&fresh_daemon).unwrap();
        assert_eq!(fs::symlink_metadata(&fresh_dot_alook).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::symlink_metadata(&fresh_daemon).unwrap().permissions().mode() & 0o777, 0o700);

        // Symlinked .alook or .alook/daemon must fail closed.
        let real_target = root.join("outside");
        fs::create_dir_all(&real_target).unwrap();
        let link_home = root.join("link-home");
        fs::create_dir_all(&link_home).unwrap();
        symlink(&real_target, link_home.join(".alook")).unwrap();
        assert!(ensure_private_daemon_data_dirs(&link_home.join(".alook/daemon")).is_err());

        let leaf_home = root.join("leaf-link-home");
        fs::create_dir_all(leaf_home.join(".alook")).unwrap();
        symlink(&real_target, leaf_home.join(".alook/daemon")).unwrap();
        assert!(ensure_private_daemon_data_dirs(&leaf_home.join(".alook/daemon")).is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_verified_file_with_progress_streams_bytes_and_resets_on_fallback() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let root = make_temp_root("dl-progress");
        let payload = vec![b'A'; 4096];
        let mut sha = Sha256::new();
        sha.update(&payload);
        let expected_sha: String = sha.finalize().iter().map(|b| format!("{b:02x}")).collect();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.clone();
        let server = tokio::spawn(async move {
            for attempt in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 512];
                let _ = sock.read(&mut req_buf).await;
                if attempt == 0 {
                    // Primary sends partial body with wrong hash so download falls back.
                    let bad = vec![b'B'; 1024];
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bad.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(&bad).await.unwrap();
                } else {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        server_payload.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(&server_payload).await.unwrap();
                }
            }
        });

        let client = build_no_redirect_http_client().unwrap();
        let primary = format!("http://{addr}/primary.bin");
        let fallback = format!("http://{addr}/fallback.bin");
        let mut events = Vec::<(u64, Option<u64>)>::new();
        let file = download_verified_file_with_progress(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &primary,
                fallback_url: Some(&fallback),
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: None,
                allow_localhost_http: true,
            },
            &mut |written, total| events.push((written, total)),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(fs::read(file.path()).unwrap(), payload);
        // Must have recorded the reset to (0, None) before fallback and final 4096 bytes.
        assert!(events.contains(&(0, None)));
        assert_eq!(events.last(), Some(&(4096, Some(4096))));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn publish_private_file_exclusive_and_serialized_evict_lock_prevent_racer_unlink() {
        let root = make_temp_root("r9-evict-lock");
        let lock_path = managed_current_lock_path(&root);
        let stale_payload = serde_json::to_vec(&CurrentLockRecord {
            pid: 999_999_991,
            owner_token: "stale-token-a".to_string(),
            acquired_at: "1".to_string(),
        })
        .unwrap();
        publish_private_file_exclusive(&lock_path, &stale_payload).unwrap();
        let dup = publish_private_file_exclusive(&lock_path, &stale_payload).unwrap_err();
        assert_eq!(dup.kind(), io::ErrorKind::AlreadyExists);

        // Contended OS File::try_lock() on current.evict.lock must serialize concurrent evictors
        // without unlinking current.lock; dropping the handle releases the kernel lock cleanly.
        let stale_fp = inspect_stale_current_lock(&lock_path, Duration::from_secs(0)).unwrap();
        assert_eq!(stale_fp, StaleCurrentLockFingerprint::ValidToken("stale-token-a".to_string()));
        let evict_path = root.join("current.evict.lock");
        let held_evict = OpenOptions::new().create(true).read(true).write(true).open(&evict_path).unwrap();
        held_evict.try_lock().unwrap();
        assert!(!try_evict_stale_current_lock(&root, &stale_fp, Duration::from_secs(0)).unwrap());
        assert!(lock_path.exists());
        drop(held_evict);

        // Racer A inspects stale-token-a, then another actor replaces current.lock with a newer token
        // before Racer A calls try_evict_stale_current_lock -> eviction MUST refuse and preserve the new lock!
        let fresh_payload = serde_json::to_vec(&CurrentLockRecord {
            pid: std::process::id(),
            owner_token: "fresh-racer-b".to_string(),
            acquired_at: "2".to_string(),
        })
        .unwrap();
        fs::write(&lock_path, &fresh_payload).unwrap();
        assert!(!try_evict_stale_current_lock(&root, &stale_fp, Duration::from_secs(0)).unwrap());
        let remaining: CurrentLockRecord =
            serde_json::from_str(&fs::read_to_string(&lock_path).unwrap()).unwrap();
        assert_eq!(remaining.owner_token, "fresh-racer-b");

        // Holding a live current.lock must enforce deadline without hanging.
        let timed_out = with_managed_current_lock(&root, Duration::from_millis(60), || Ok(()));
        assert!(timed_out.unwrap_err().contains("timed out acquiring"));

        // Stale dead-PID current.lock recovers via OS-locked current.evict.lock (keeping stable inode).
        fs::write(&lock_path, &stale_payload).unwrap();
        let ran = with_managed_current_lock(&root, Duration::from_secs(2), || Ok(42u32)).unwrap();
        assert_eq!(ran, 42);
        assert!(!lock_path.exists());
        assert!(evict_path.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn corrupt_current_json_fails_closed_and_rollback_is_lock_verified_one_shot() {
        let root = make_temp_root("corrupt-and-rollback");
        let current_path = managed_current_json_path(&root);

        fs::write(&current_path, "{broken-json").unwrap();
        assert_eq!(
            read_managed_current_pointer_classified(&root).unwrap(),
            ManagedCurrentPointerRead::Corrupt("invalid_json".to_string())
        );
        assert!(read_managed_current_pointer(&root).unwrap_err().contains("corrupt current.json"));

        fs::write(&current_path, vec![b' '; (MAX_CURRENT_JSON_BYTES as usize) + 1]).unwrap();
        assert_eq!(
            read_managed_current_pointer_classified(&root).unwrap(),
            ManagedCurrentPointerRead::Corrupt("oversized_current_json".to_string())
        );

        let bad_semver = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".into()),
            current_slot: "not-a-semver".into(),
            previous_slot: None,
            min_security_version: "0.1.0".into(),
            highest_manifest_timestamp: 100,
            updated_at: "2026-01-01T00:00:00Z".into(),
        };
        fs::write(&current_path, serde_json::to_vec(&bad_semver).unwrap()).unwrap();
        assert_eq!(
            read_managed_current_pointer_classified(&root).unwrap(),
            ManagedCurrentPointerRead::Corrupt("invalid_semver".to_string())
        );

        // Set up valid current=0.2.0, previous=0.1.9 with regular entrypoint.
        let prev_entry = managed_slot_dir(&root, "0.1.9").unwrap().join("dist").join("cli").join("index.js");
        fs::create_dir_all(prev_entry.parent().unwrap()).unwrap();
        fs::write(&prev_entry, "console.log('ok');").unwrap();
        let ptr = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".into()),
            current_slot: "0.2.0".into(),
            previous_slot: Some("0.1.9".into()),
            min_security_version: "0.1.5".into(),
            highest_manifest_timestamp: 500,
            updated_at: "2026-01-01T00:00:00Z".into(),
        };
        write_managed_current_pointer(&root, &ptr).unwrap();

        // Wrong failed_slot_id -> no-op.
        assert!(rollback_managed_current_pointer_to_previous(&root, "0.1.8").unwrap().is_none());
        // Matching failed_slot_id -> rolls back once and clears previous_slot.
        let rolled = rollback_managed_current_pointer_to_previous(&root, "0.2.0").unwrap().unwrap();
        assert_eq!(rolled.current_slot, "0.1.9");
        assert_eq!(rolled.previous_slot, None);
        assert_eq!(rolled.min_security_version, "0.1.5");
        assert_eq!(rolled.highest_manifest_timestamp, 500);
        // Second call is a no-op (one-shot).
        assert!(rollback_managed_current_pointer_to_previous(&root, "0.1.9").unwrap().is_none());

        // Previous below min_security_version -> refused.
        let below_floor = ManagedCurrentPointer {
            current_slot: "0.2.0".into(),
            previous_slot: Some("0.1.9".into()),
            min_security_version: "0.2.0".into(),
            ..rolled
        };
        write_managed_current_pointer(&root, &below_floor).unwrap();
        assert!(rollback_managed_current_pointer_to_previous(&root, "0.2.0").unwrap().is_none());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn current_lock_releases_on_panic_fails_closed_on_symlinks_and_emits_rfc3339_utc() {
        assert_eq!(format_unix_millis_iso_utc(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_unix_millis_iso_utc(1_709_208_000_123), "2024-02-29T12:00:00.123Z");
        let now_str = now_iso_utc();
        assert!(now_str.ends_with('Z') && now_str.len() == 24 && &now_str[10..11] == "T");
        assert_eq!(random_hex(16).unwrap().len(), 32);

        let root = make_temp_root("lock-raii-and-symlink");
        let lock_path = managed_current_lock_path(&root);
        let panic_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = with_managed_current_lock(&root, Duration::from_secs(2), || -> Result<(), String> {
                assert!(lock_path.exists());
                panic!("simulated panic while holding lock");
            });
        }));
        assert!(panic_res.is_err());
        assert!(!lock_path.exists(), "RAII Drop must release current.lock on panic");

        #[cfg(unix)]
        {
            let target = root.join("victim.txt");
            fs::write(&target, "keep").unwrap();

            // Symlink at current.lock fails closed immediately without waiting for timeout.
            std::os::unix::fs::symlink(&target, &lock_path).unwrap();
            let started = Instant::now();
            let err = with_managed_current_lock(&root, Duration::from_secs(5), || Ok(())).unwrap_err();
            assert!(err.contains("symlink_rejected"), "unexpected err: {err}");
            assert!(started.elapsed() < Duration::from_secs(1));
            let _ = fs::remove_file(&lock_path);

            // Symlink at current.evict.lock fails closed immediately when evicting stale lock.
            let stale_payload = serde_json::to_vec(&CurrentLockRecord {
                pid: 999_999_991,
                owner_token: "stale-sym".to_string(),
                acquired_at: now_iso_utc(),
            })
            .unwrap();
            publish_private_file_exclusive(&lock_path, &stale_payload).unwrap();
            let evict_link = root.join("current.evict.lock");
            std::os::unix::fs::symlink(&target, &evict_link).unwrap();
            let started2 = Instant::now();
            let err2 = with_managed_current_lock(&root, Duration::from_secs(5), || Ok(())).unwrap_err();
            assert!(err2.contains("symlink_rejected"), "unexpected err: {err2}");
            assert!(started2.elapsed() < Duration::from_secs(1));
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn publish_staged_slot_and_node_replace_proven_incomplete_non_empty_target_dirs() {
        let root = make_temp_root("replace-incomplete-targets");

        // Half-extracted non-empty slot dir (missing dist/cli/index.js) must be replaced even when force_replace=false.
        let slot_dir = managed_slot_dir(&root, "0.1.120").unwrap();
        fs::create_dir_all(&slot_dir).unwrap();
        fs::write(slot_dir.join("partial.tmp"), "leftover").unwrap();
        let staged_slot = managed_staging_dir(&root).join("staged-slot");
        let staged_entry = staged_slot.join("dist").join("cli").join("index.js");
        fs::create_dir_all(staged_entry.parent().unwrap()).unwrap();
        fs::write(&staged_entry, "// complete slot").unwrap();
        let published_slot = publish_staged_managed_slot(&staged_slot, &root, "0.1.120", false).unwrap();
        assert_eq!(published_slot, slot_dir);
        assert_eq!(fs::read_to_string(slot_dir.join("dist/cli/index.js")).unwrap(), "// complete slot");
        assert!(!slot_dir.join("partial.tmp").exists());

        // Half-extracted non-empty Node dir (missing bin/node or node.exe) must also be replaced.
        let node_dir = managed_node_dir(&root, "22.24.0").unwrap();
        fs::create_dir_all(&node_dir).unwrap();
        fs::write(node_dir.join("LICENSE"), "partial").unwrap();
        let staged_node = managed_staging_dir(&root).join("staged-node");
        let is_win = cfg!(windows);
        let staged_bin = if is_win { staged_node.join("node.exe") } else { staged_node.join("bin").join("node") };
        fs::create_dir_all(staged_bin.parent().unwrap()).unwrap();
        fs::write(&staged_bin, b"node-binary").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&staged_bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let published_bin = publish_staged_managed_node(&staged_node, &root, "22.24.0", is_win, false).unwrap();
        assert!(published_bin.is_file());
        assert!(!node_dir.join("LICENSE").exists());

        #[cfg(unix)]
        assert_ne!(unix_open_flags(false), 0);
        #[cfg(unix)]
        assert_ne!(unix_open_flags(true), unix_open_flags(false));

        let _ = fs::remove_dir_all(&root);
    }

    async fn read_http_request_head(sock: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let mut buf = Vec::new();
        let mut tmp = [0u8; 1024];
        while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < 8192 {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        String::from_utf8_lossy(&buf).into_owned()
    }

    fn sha256_bytes_hex(bytes: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(bytes);
        let mut out = String::with_capacity(64);
        for b in h.finalize() {
            use std::fmt::Write;
            let _ = write!(&mut out, "{b:02x}");
        }
        out
    }

    #[tokio::test]
    async fn download_slow_steady_stream_succeeds_while_stalled_stream_hits_idle_timeout() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let root = make_temp_root("dl-slow-vs-stall");
        let payload = vec![0x5a_u8; 3072];
        let expected_sha = sha256_bytes_hex(&payload);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_payload = payload.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                let body = server_payload.clone();
                tokio::spawn(async move {
                    let req = read_http_request_head(&mut sock).await;
                    let first = req.lines().next().unwrap_or("");
                    if first.starts_with("GET /slow ") {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        for chunk in body.chunks(256) {
                            let _ = sock.write_all(chunk).await;
                            let _ = sock.flush().await;
                            tokio::time::sleep(Duration::from_millis(90)).await;
                        }
                    } else if first.starts_with("GET /stall ") {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(&body[..256]).await;
                        let _ = sock.flush().await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                });
            }
        });

        let client = build_no_redirect_http_client().unwrap();
        let policy = DownloadPolicy {
            header_timeout: Duration::from_secs(2),
            idle_read_timeout: Duration::from_millis(450),
            source_total_cap: Duration::from_secs(5),
            max_resumes_per_source: 0,
        };

        // 12 chunks * 90ms (11 gaps = ~990ms > 2x 450ms idle_read_timeout) succeeds cleanly.
        let slow_url = format!("http://{addr}/slow");
        let slow_started = Instant::now();
        let file = download_verified_file_with_policy(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &slow_url,
                fallback_url: None,
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: None,
                allow_localhost_http: true,
            },
            policy,
            &mut |_, _| {},
        )
        .await
        .unwrap();
        assert!(slow_started.elapsed() >= policy.idle_read_timeout);
        assert_eq!(fs::read(file.path()).unwrap(), payload);

        // Stalled stream aborts at idle_read_timeout with structured IdleTimeout telemetry.
        let stall_url = format!("http://{addr}/stall");
        let started = Instant::now();
        let err = download_verified_file_with_policy(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &stall_url,
                fallback_url: None,
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: None,
                allow_localhost_http: true,
            },
            policy,
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(err.final_substage, DownloadSubstage::IdleTimeout);
        assert!(!err.is_verification_failure());
        assert!(err.format_dl_summary().starts_with("p:idle_timeout/"));
        assert!(err.format_dl_summary().contains("/256B/r0"));

        server.abort();
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_range_resume_with_if_range_and_minisign_verifies_full_disk_file() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        const K1_PUB: &str = "RWQSEhISEhISEtBKsjJ0K7SrOhNovUYV5ObQIkq3GgFrr4UgozLJd4c3";
        const SAMPLE_PAYLOAD: &[u8] = b"alook-managed-slot-test-payload";
        const TARBALL_SIG_K1: &str = "untrusted comment: signature from test key\nRUQSEhISEhISEl5zb6ZB5spyrQUtfAZX/2SE560Z0JSV8nWvnSldWYz3ODen7IUG2NenBb3bb73294TDQBGHdeJDhfEsFBOMswY=\ntrusted comment: timestamp:1798000100\tfile:alook-daemon-0.1.120.tar.gz\tversion:0.1.120\nAn7trrV7dNMr5vKzuEuhbyJxtXLM3RC1dBIMgF9mSsSsvHAqIBz/RYpjUIgE8Gt7TeVF7Run1d8lIDv6Wj22BA==\n";

        let root = make_temp_root("dl-range-minisign");
        let expected_sha = sha256_bytes_hex(SAMPLE_PAYLOAD);
        let verifier = PreparedStreamVerifier::new(
            TARBALL_SIG_K1,
            &[K1_PUB],
            Some("alook-daemon-0.1.120.tar.gz"),
            Some("0.1.120"),
        )
        .unwrap();

        let seen_headers = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_clone = Arc::clone(&seen_headers);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for attempt in 0..3usize {
                let (mut sock, _) = listener.accept().await.unwrap();
                let req = read_http_request_head(&mut sock).await;
                seen_clone.lock().unwrap().push(req);
                let total = SAMPLE_PAYLOAD.len();
                match attempt {
                    0 => {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nETag: \"strong-v1\"\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                        );
                        sock.write_all(hdr.as_bytes()).await.unwrap();
                        sock.write_all(&SAMPLE_PAYLOAD[..10]).await.unwrap();
                    }
                    1 => {
                        // Sub-range 206 (10..20) forces a second Range resume and tests Content-Range total reporting.
                        let slice = &SAMPLE_PAYLOAD[10..20];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nETag: \"strong-v1\"\r\nContent-Range: bytes 10-19/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            slice.len()
                        );
                        sock.write_all(hdr.as_bytes()).await.unwrap();
                        sock.write_all(slice).await.unwrap();
                    }
                    _ => {
                        let slice = &SAMPLE_PAYLOAD[20..];
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nETag: \"strong-v1\"\r\nContent-Range: bytes 20-{}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            total - 1,
                            slice.len()
                        );
                        sock.write_all(hdr.as_bytes()).await.unwrap();
                        sock.write_all(slice).await.unwrap();
                    }
                }
            }
        });

        let client = build_no_redirect_http_client().unwrap();
        let url = format!("http://{addr}/alook-daemon-0.1.120.tar.gz");
        let mut progress = Vec::<(u64, Option<u64>)>::new();
        let file = download_verified_file_with_policy(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &url,
                fallback_url: None,
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: Some(&verifier),
                allow_localhost_http: true,
            },
            DownloadPolicy {
                header_timeout: Duration::from_secs(2),
                idle_read_timeout: Duration::from_secs(2),
                source_total_cap: Duration::from_secs(5),
                max_resumes_per_source: 3,
            },
            &mut |written, total| progress.push((written, total)),
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(fs::read(file.path()).unwrap(), SAMPLE_PAYLOAD);
        let reqs = seen_headers.lock().unwrap();
        assert_eq!(reqs.len(), 3);
        let r1 = reqs[1].to_ascii_lowercase();
        assert!(r1.contains("range: bytes=10-"), "missing Range header: {}", reqs[1]);
        assert!(r1.contains("if-range: \"strong-v1\""), "missing If-Range header: {}", reqs[1]);
        let r2 = reqs[2].to_ascii_lowercase();
        assert!(r2.contains("range: bytes=20-"), "missing 2nd Range header: {}", reqs[2]);
        // Progress totals during 206 responses MUST use Content-Range total (31), never slice Content-Length (10 or 11).
        let expected_len = SAMPLE_PAYLOAD.len() as u64;
        assert!(progress.iter().all(|&(_, total)| total == Some(expected_len)), "unexpected totals: {progress:?}");
        assert_eq!(progress.last(), Some(&(expected_len, Some(expected_len))));

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_resets_safely_on_200_412_416_and_invalid_206_responses() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let root = make_temp_root("dl-range-resets");
        let payload = vec![0x3c_u8; 2048];
        let expected_sha = sha256_bytes_hex(&payload);
        let client = build_no_redirect_http_client().unwrap();
        let policy = DownloadPolicy {
            header_timeout: Duration::from_secs(2),
            idle_read_timeout: Duration::from_secs(2),
            source_total_cap: Duration::from_secs(5),
            max_resumes_per_source: 3,
        };

        // 5 scenarios on resume: server ignores Range (200), 412, 416, 206 unknown total (*), 206 non-identity Content-Encoding.
        let scenarios = [
            "200_ignore_range",
            "412_precondition",
            "416_unsatisfiable",
            "206_unknown_total",
            "206_gzip_encoding",
        ];

        for scenario in scenarios {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let body = payload.clone();
            let mode = scenario;

            let server = tokio::spawn(async move {
                let mut req_idx = 0usize;
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else { break };
                    let req = read_http_request_head(&mut sock).await;
                    let total = body.len();
                    if req_idx == 0 {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                        );
                        sock.write_all(hdr.as_bytes()).await.unwrap();
                        sock.write_all(&body[..512]).await.unwrap();
                    } else if req_idx == 1 {
                        assert!(req.to_ascii_lowercase().contains("range: bytes=512-"), "expected Range on {mode}");
                        match mode {
                            "200_ignore_range" => {
                                let hdr = format!(
                                    "HTTP/1.1 200 OK\r\nETag: \"v2\"\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                                );
                                sock.write_all(hdr.as_bytes()).await.unwrap();
                                sock.write_all(&body).await.unwrap();
                                break;
                            }
                            "412_precondition" => {
                                sock.write_all(b"HTTP/1.1 412 Precondition Failed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                            }
                            "416_unsatisfiable" => {
                                sock.write_all(b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                            }
                            "206_unknown_total" => {
                                let hdr = format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 512-{}/*\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    total - 1,
                                    total - 512
                                );
                                sock.write_all(hdr.as_bytes()).await.unwrap();
                            }
                            "206_gzip_encoding" => {
                                let hdr = format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Encoding: gzip\r\nContent-Range: bytes 512-{}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    total - 1,
                                    total - 512
                                );
                                sock.write_all(hdr.as_bytes()).await.unwrap();
                            }
                            _ => unreachable!(),
                        }
                    } else {
                        // After 412/416/invalid-206 reset, next request MUST be clean GET from byte 0 (no Range).
                        assert!(!req.to_ascii_lowercase().contains("\r\nrange:"), "stale Range header on {mode}: {req}");
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                        );
                        sock.write_all(hdr.as_bytes()).await.unwrap();
                        sock.write_all(&body).await.unwrap();
                        break;
                    }
                    req_idx += 1;
                }
            });

            let url = format!("http://{addr}/node-v22.24.0.tar.gz");
            let file = download_verified_file_with_policy(
                &client,
                &VerifiedDownloadSpec {
                    primary_url: &url,
                    fallback_url: None,
                    dest_dir: &root,
                    max_bytes: 1024 * 1024,
                    expected_sha256: &expected_sha,
                    minisign: None,
                    allow_localhost_http: true,
                },
                policy,
                &mut |_, _| {},
            )
            .await
            .unwrap_or_else(|e| panic!("scenario {scenario} failed: {e}"));
            server.await.unwrap();
            assert_eq!(fs::read(file.path()).unwrap(), payload, "payload mismatch on {scenario}");
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn download_rejects_corrupted_resumed_bytes_and_records_dual_source_telemetry() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let root = make_temp_root("dl-corrupt-and-dual-telem");
        let payload = vec![0x77_u8; 2048];
        let expected_sha = sha256_bytes_hex(&payload);
        let client = build_no_redirect_http_client().unwrap();
        let policy = DownloadPolicy {
            header_timeout: Duration::from_secs(2),
            idle_read_timeout: Duration::from_millis(450),
            source_total_cap: Duration::from_secs(5),
            max_resumes_per_source: 2,
        };

        // 1) Corrupted resumed half is caught by post-sync full-file disk SHA-256 verification.
        let listener1 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr1 = listener1.local_addr().unwrap();
        let body1 = payload.clone();
        let srv1 = tokio::spawn(async move {
            for attempt in 0..2usize {
                let (mut sock, _) = listener1.accept().await.unwrap();
                let _ = read_http_request_head(&mut sock).await;
                if attempt == 0 {
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nETag: \"c1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body1.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(&body1[..1024]).await.unwrap();
                } else {
                    let mut bad_tail = body1[1024..].to_vec();
                    bad_tail[0] ^= 0xff;
                    let hdr = format!(
                        "HTTP/1.1 206 Partial Content\r\nETag: \"c1\"\r\nContent-Range: bytes 1024-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body1.len() - 1,
                        body1.len(),
                        bad_tail.len()
                    );
                    sock.write_all(hdr.as_bytes()).await.unwrap();
                    sock.write_all(&bad_tail).await.unwrap();
                }
            }
        });
        let corrupt_url = format!("http://{addr1}/corrupt.tar.gz");
        let corrupt_err = download_verified_file_with_policy(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &corrupt_url,
                fallback_url: None,
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: None,
                allow_localhost_http: true,
            },
            policy,
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        srv1.await.unwrap();
        assert_eq!(corrupt_err.final_substage, DownloadSubstage::Sha256Mismatch);
        assert!(corrupt_err.is_verification_failure());

        // 2) Primary 503 + fallback idle timeout reports both p: and f: entries in format_dl_summary().
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let body2 = payload.clone();
        let srv2 = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener2.accept().await else { break };
                let body = body2.clone();
                tokio::spawn(async move {
                    let req = read_http_request_head(&mut sock).await;
                    if req.starts_with("GET /primary.tar.gz ") {
                        let _ = sock.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    } else {
                        let hdr = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.flush().await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                });
            }
        });
        let primary_url = format!("http://{addr2}/primary.tar.gz");
        let fallback_url = format!("http://{addr2}/fallback.tar.gz");
        let dual_err = download_verified_file_with_policy(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &primary_url,
                fallback_url: Some(&fallback_url),
                dest_dir: &root,
                max_bytes: 1024 * 1024,
                expected_sha256: &expected_sha,
                minisign: None,
                allow_localhost_http: true,
            },
            policy,
            &mut |_, _| {},
        )
        .await
        .unwrap_err();
        srv2.abort();
        assert_eq!(dual_err.final_substage, DownloadSubstage::IdleTimeout);
        assert_eq!(dual_err.failed_url.as_deref(), Some(fallback_url.as_str()));
        let summary = dual_err.format_dl_summary();
        assert!(summary.contains("p:http_503/") && summary.contains(",f:idle_timeout/"), "unexpected summary: {summary}");

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn fetch_small_text_enforces_whole_call_timeout_on_trickle_stream() {
        use tokio::io::AsyncWriteExt;
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = read_http_request_head(&mut sock).await;
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\n").await;
                for _ in 0..50 {
                    if sock.write_all(b"x").await.is_err() {
                        break;
                    }
                    let _ = sock.flush().await;
                    tokio::time::sleep(Duration::from_millis(60)).await;
                }
            }
        });

        let client = build_no_redirect_http_client().unwrap();
        let started = Instant::now();
        let err = fetch_small_text_with_timeout(
            &client,
            &format!("http://{addr}/manifest.json"),
            4096,
            true,
            Duration::from_millis(180),
        )
        .await
        .unwrap_err();
        server.abort();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(err.contains("timed out fetching"), "unexpected err: {err}");
    }
}
