use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use crate::daemon_commands::{
    daemon_failure_message, run_daemon, valid_machine_id, DaemonPairGuard, DAEMON_PAIR_IN_FLIGHT,
};
use crate::daemon_manifest::parse_loose_semver;

const MAX_METADATA_FILE_BYTES: u64 = 16 * 1024;
const MAX_OWNER_USER_ID_LEN: usize = 128;

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalDaemonBusyReason {
    PairInFlight,
    CoarseLock,
    LaunchLock,
    ReplaceLock,
    PidAccessDenied,
    PidFileCorrupt,
    PidFileUnreadable,
    PidProbeError,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonMachine {
    pub machine_id: String,
    pub owner_user_id: Option<String>,
    pub running: bool,
    pub busy: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub busy_reason: Option<LocalDaemonBusyReason>,
    pub has_launch_record: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_source: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LocalDaemonDiscovery {
    pub(crate) machines: Vec<LocalDaemonMachine>,
    pub(crate) known_machine_ids: Vec<String>,
    pub(crate) has_legacy_unidentified_pairing: bool,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalDaemonDiscoveryOutcome { Known(LocalDaemonDiscovery), Unknown { reason: String } }
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum LocalDaemonDiscoveryResponse { Known { machines: Vec<LocalDaemonMachine> }, Unknown { reason: String } }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PidUnknownReason {
    AccessDenied,
    FileCorrupt,
    FileUnreadable,
    ProbeError,
}

impl PidUnknownReason {
    pub(crate) fn as_busy_reason(self) -> LocalDaemonBusyReason {
        match self {
            Self::AccessDenied => LocalDaemonBusyReason::PidAccessDenied,
            Self::FileCorrupt => LocalDaemonBusyReason::PidFileCorrupt,
            Self::FileUnreadable => LocalDaemonBusyReason::PidFileUnreadable,
            Self::ProbeError => LocalDaemonBusyReason::PidProbeError,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PidFileLiveness {
    Alive,
    Dead,
    Unknown(PidUnknownReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProcessLiveness { Alive, Dead, AccessDenied, Unknown }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DeletedLocalMachineCleanupOutcome { Cleaned, PartialFail, Rotated, UnknownLiveness, SkippedRunning }
impl DeletedLocalMachineCleanupOutcome {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Cleaned => "cleaned", Self::PartialFail => "partial_fail", Self::Rotated => "rotated",
            Self::UnknownLiveness => "unknown_liveness", Self::SkippedRunning => "skipped_running",
        }
    }
}
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeletedLocalMachineCleanupResult { pub outcome: String }

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalDaemonStartOutcome {
    Started { message: String, boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming> },
    AlreadyRunning { message: String },
    Busy { message: String },
    Failed { message: String, failure_stage: Option<String>, credential_delivered: bool },
}

impl LocalDaemonStartOutcome {
    fn failed(msg: impl Into<String>, stage: &str, delivered: bool) -> Self {
        Self::Failed { message: msg.into(), failure_stage: Some(stage.into()), credential_delivered: delivered }
    }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonStartResult {
    pub status: String,
    pub success: bool,
    pub already_running: bool,
    pub busy: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_stage: Option<String>,
    #[serde(default)]
    pub credential_delivered: bool,
}

fn error_code_for_start_stage(stage: Option<&str>) -> &'static str {
    match stage {
        Some("data_dir_unavailable") => "data_dir_unavailable",
        Some("discovery_unknown") => "discovery_unknown",
        Some("account_changed") => "account_switched",
        _ => "daemon_start_failed",
    }
}

impl From<LocalDaemonStartOutcome> for LocalDaemonStartResult {
    fn from(outcome: LocalDaemonStartOutcome) -> Self {
        let (
            status,
            success,
            already_running,
            busy,
            message,
            error_code,
            boot_timing,
            failure_stage,
            credential_delivered,
        ) = match outcome {
            LocalDaemonStartOutcome::Started { message, boot_timing } => {
                ("started", true, false, false, message, None, boot_timing, None, false)
            }
            LocalDaemonStartOutcome::AlreadyRunning { message } => {
                ("already_running", true, true, false, message, None, None, None, false)
            }
            LocalDaemonStartOutcome::Busy { message } => (
                "busy",
                false,
                false,
                true,
                message,
                Some("daemon_busy".into()),
                None,
                Some("busy".into()),
                false,
            ),
            LocalDaemonStartOutcome::Failed { message, failure_stage, credential_delivered } => {
                let code = error_code_for_start_stage(failure_stage.as_deref()).to_string();
                ("failed", false, false, false, message, Some(code), None, failure_stage, credential_delivered)
            }
        };
        Self {
            status: status.into(),
            success,
            already_running,
            busy,
            message,
            error_code,
            boot_timing,
            failure_stage,
            credential_delivered,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CredentialFileRecord {
    schema_version: Option<u64>,
    credential: Option<String>,
    machine_id: Option<String>,
    owner_user_id: Option<String>,
    server_url: Option<String>,
    ws_url: Option<String>,
    daemon_version: Option<String>,
    install_source: Option<String>,
}

pub(crate) fn normalize_install_source(raw: Option<&str>) -> Option<String> {
    match raw.map(str::trim) {
        Some("npm" | "external") => Some("external".to_string()),
        Some("managed-slot" | "managed") => Some("managed".to_string()),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PidFileRecord {
    pid: Option<u64>,
    owner_token: Option<String>,
}

#[cfg(unix)]
pub(crate) fn process_liveness(pid: u32) -> ProcessLiveness {
    let Ok(raw_pid) = i32::try_from(pid) else { return ProcessLiveness::Dead };
    if raw_pid <= 1 { return ProcessLiveness::Dead; }
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    if unsafe { kill(raw_pid, 0) == 0 } { return ProcessLiveness::Alive; }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(3) => ProcessLiveness::Dead,
        Some(1) => ProcessLiveness::AccessDenied,
        _ => ProcessLiveness::Unknown,
    }
}

#[cfg(windows)]
pub(crate) fn process_liveness(pid: u32) -> ProcessLiveness {
    use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    if pid <= 1 { return ProcessLiveness::Dead; }
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(h) => {
            let mut code = 0u32;
            let ok = unsafe { GetExitCodeProcess(h, &mut code) }.is_ok();
            let _ = unsafe { CloseHandle(h) };
            if !ok { ProcessLiveness::Unknown } else if code == 259 { ProcessLiveness::Alive } else { ProcessLiveness::Dead }
        }
        Err(e) if e.code() == ERROR_ACCESS_DENIED.to_hresult() => ProcessLiveness::AccessDenied,
        Err(e) if e.code() == ERROR_INVALID_PARAMETER.to_hresult() => ProcessLiveness::Dead,
        Err(_) => ProcessLiveness::Unknown,
    }
}

pub(crate) fn is_process_alive(pid: u32) -> bool { process_liveness(pid) != ProcessLiveness::Dead }

fn read_bounded_regular_file(path: &Path) -> Option<String> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_METADATA_FILE_BYTES {
        return None;
    }
    let mut raw = String::new();
    std::fs::File::open(path).ok()?.take(MAX_METADATA_FILE_BYTES + 1).read_to_string(&mut raw).ok()?;
    ((raw.len() as u64) <= MAX_METADATA_FILE_BYTES).then_some(raw)
}

const STALE_CORRUPT_PIDFILE_AGE: std::time::Duration = std::time::Duration::from_secs(15);

fn pidfile_liveness_with<F: FnMut(u32) -> ProcessLiveness>(
    path: &Path,
    corrupt_grace: Option<std::time::Duration>,
    probe: &mut F,
) -> PidFileLiveness {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_file() && m.len() <= MAX_METADATA_FILE_BYTES => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return PidFileLiveness::Dead,
        _ => return PidFileLiveness::Unknown(PidUnknownReason::FileUnreadable),
    };
    let Some(raw) = read_bounded_regular_file(path) else {
        return PidFileLiveness::Unknown(PidUnknownReason::FileUnreadable);
    };
    if let Ok(parsed) = serde_json::from_str::<PidFileRecord>(&raw) {
        if let Some(pid) = parsed.pid.and_then(|v| u32::try_from(v).ok()) {
            return if pid > 1 && i32::try_from(pid).is_ok() {
                match probe(pid) {
                    ProcessLiveness::Alive => PidFileLiveness::Alive,
                    ProcessLiveness::Dead => PidFileLiveness::Dead,
                    ProcessLiveness::AccessDenied => PidFileLiveness::Unknown(PidUnknownReason::AccessDenied),
                    ProcessLiveness::Unknown => PidFileLiveness::Unknown(PidUnknownReason::ProbeError),
                }
            } else {
                PidFileLiveness::Dead
            };
        }
    }
    let Some(grace) = corrupt_grace else {
        return PidFileLiveness::Unknown(PidUnknownReason::FileCorrupt);
    };
    if let Some(pid) = malformed_pid_hint(&raw) {
        match probe(pid) {
            ProcessLiveness::Dead => {}
            ProcessLiveness::Alive => return PidFileLiveness::Unknown(PidUnknownReason::FileCorrupt),
            ProcessLiveness::AccessDenied => return PidFileLiveness::Unknown(PidUnknownReason::AccessDenied),
            ProcessLiveness::Unknown => return PidFileLiveness::Unknown(PidUnknownReason::ProbeError),
        }
    }
    match meta.modified().ok().and_then(|t| t.elapsed().ok()) {
        Some(age) if age >= grace => PidFileLiveness::Dead,
        _ => PidFileLiveness::Unknown(PidUnknownReason::FileCorrupt),
    }
}

/// Parity with `malformedPidHint` (`/"pid"\s*:\s*(\d+)/`) in `src/daemon/src/cli/daemon-state.ts`.
fn malformed_pid_hint(raw: &str) -> Option<u32> {
    let mut offset = 0usize;
    while let Some(rel) = raw[offset..].find("\"pid\"") {
        let after_key = offset + rel + "\"pid\"".len();
        let rest = raw[after_key..].trim_start();
        if let Some(after_colon) = rest.strip_prefix(':') {
            let digits_start = after_colon.trim_start();
            let digit_len = digits_start.bytes().take_while(u8::is_ascii_digit).count();
            if digit_len > 0 {
                return digits_start[..digit_len]
                    .parse::<u32>()
                    .ok()
                    .filter(|&pid| pid > 1 && i32::try_from(pid).is_ok());
            }
        }
        offset = after_key;
    }
    None
}

/// Read-only liveness probe for lock files (`.start.lock`, `daemon.launch.lock`,
/// `daemon.replace.lock`) during discovery. Keeps symlinks, non-regular/oversized/unreadable
/// files, young locks (`< corrupt_grace`), and live/unknown PID hints fail-closed, while
/// treating aged corrupt/0-byte locks with no live PID hint as `Dead` so `alook daemon start`
/// can clear them via `clearStaleOwnership`/`checkReplacementLock`.
fn lockfile_liveness_with<F: FnMut(u32) -> ProcessLiveness>(
    path: &Path,
    corrupt_grace: std::time::Duration,
    probe: &mut F,
) -> ProcessLiveness {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_file() && m.len() <= MAX_METADATA_FILE_BYTES => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ProcessLiveness::Dead,
        _ => return ProcessLiveness::Unknown,
    };
    let Some(raw) = read_bounded_regular_file(path) else {
        return ProcessLiveness::Unknown;
    };
    if let Ok(parsed) = serde_json::from_str::<PidFileRecord>(&raw) {
        if let Some(pid) = parsed
            .pid
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&pid| pid > 1 && i32::try_from(pid).is_ok())
        {
            return probe(pid);
        }
    }
    if let Some(pid) = malformed_pid_hint(&raw) {
        match probe(pid) {
            ProcessLiveness::Dead => {}
            other => return other,
        }
    }
    match meta.modified().ok().and_then(|t| t.elapsed().ok()) {
        Some(age) if age >= corrupt_grace => ProcessLiveness::Dead,
        _ => ProcessLiveness::Unknown,
    }
}

fn normalize_url(value: &str) -> &str {
    value.trim().trim_end_matches('/')
}

fn parse_credential_record(
    path: &Path,
    expected_machine_id: &str,
    expected_server_url: &str,
    expected_ws_url: &str,
) -> Result<Option<(Option<String>, bool, Option<String>)>, &'static str> {
    let raw = read_bounded_regular_file(path).ok_or("credential_unreadable")?;
    let parsed: CredentialFileRecord = serde_json::from_str(&raw).map_err(|_| "credential_corrupt")?;
    let credential = parsed.credential.as_deref().ok_or("credential_invalid")?;
    if !credential.starts_with("cmk_") || credential.len() <= 4 { return Err("credential_invalid"); }
    let machine_id = parsed.machine_id.as_deref().ok_or("credential_mismatch")?;
    if machine_id != expected_machine_id || !valid_machine_id(machine_id) { return Err("credential_mismatch"); }
    let expected_server = normalize_url(expected_server_url);
    let expected_ws = normalize_url(expected_ws_url);
    if parsed.server_url.as_deref().map(normalize_url).is_some_and(|url| !url.is_empty() && url != expected_server)
        || parsed.ws_url.as_deref().map(normalize_url).is_some_and(|url| !url.is_empty() && url != expected_ws)
    {
        return Ok(None);
    }
    let owner_user_id = parsed
        .owner_user_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_OWNER_USER_ID_LEN)
        .map(str::to_string);
    let has_launch_record = parsed.schema_version == Some(1)
        && parsed.server_url.as_deref().is_some_and(|url| normalize_url(url) == expected_server)
        && parsed.ws_url.as_deref().is_some_and(|url| normalize_url(url) == expected_ws)
        && parsed.daemon_version.as_deref().and_then(parse_loose_semver).is_some();
    let install_source = normalize_install_source(parsed.install_source.as_deref());
    Ok(Some((owner_user_id, has_launch_record, install_source)))
}

pub(crate) fn discover_local_daemons_with<F: FnMut(u32) -> ProcessLiveness>(
    base_dir: Option<&Path>, expected_server_url: &str, expected_ws_url: &str, pair_in_flight: bool, mut probe: F,
) -> LocalDaemonDiscoveryOutcome {
    let Some(base_dir) = base_dir else { return LocalDaemonDiscoveryOutcome::Unknown { reason: "data_dir_unavailable".into() }; };
    let daemons_dir = base_dir.join("daemons");
    let (mut machines, mut known_machine_ids, mut has_legacy_unidentified_pairing) = (Vec::new(), Vec::new(), false);
    match std::fs::symlink_metadata(&daemons_dir) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return LocalDaemonDiscoveryOutcome::Unknown { reason: "daemons_dir_unreadable".into() },
        Ok(m) if m.file_type().is_symlink() || !m.file_type().is_dir() => return LocalDaemonDiscoveryOutcome::Unknown { reason: "daemons_dir_unsafe".into() },
        Ok(_) => {
            let Ok(entries) = std::fs::read_dir(&daemons_dir) else { return LocalDaemonDiscoveryOutcome::Unknown { reason: "daemons_dir_read_failed".into() }; };
            let coarse_busy = lockfile_liveness_with(&daemons_dir.join(".start.lock"), STALE_CLEANUP_LOCK_AGE, &mut probe) != ProcessLiveness::Dead;
            for entry_res in entries {
                let Ok(entry) = entry_res else { return LocalDaemonDiscoveryOutcome::Unknown { reason: "daemons_dir_entry_read_failed".into() }; };
                let entry_path = entry.path();
                let Some(name) = entry.file_name().to_str().map(str::to_string) else { continue };
                if let Some(stem) = name.strip_suffix(".pid") {
                    if entry_path.is_file() {
                        if valid_machine_id(stem) { known_machine_ids.push(stem.to_string()); } else { has_legacy_unidentified_pairing = true; }
                    }
                    continue;
                }
                if let Some(machine_id) = name.strip_suffix(".credential.json") {
                    if !valid_machine_id(machine_id) { continue; }
                    let (owner_user_id, has_launch_record, install_source) = match parse_credential_record(&entry_path, machine_id, expected_server_url, expected_ws_url) {
                        Ok(Some(v)) => { known_machine_ids.push(machine_id.to_string()); v }
                        Ok(None) => { known_machine_ids.push(machine_id.to_string()); continue; }
                        Err(reason) => return LocalDaemonDiscoveryOutcome::Unknown { reason: reason.into() },
                    };
                    let machine_dir = daemons_dir.join(machine_id);
                    let pid_l = pidfile_liveness_with(
                        &machine_dir.join("daemon.pid"),
                        Some(STALE_CORRUPT_PIDFILE_AGE),
                        &mut probe,
                    );
                    let busy_reason = if pair_in_flight {
                        Some(LocalDaemonBusyReason::PairInFlight)
                    } else if coarse_busy {
                        Some(LocalDaemonBusyReason::CoarseLock)
                    } else if let PidFileLiveness::Unknown(reason) = pid_l {
                        Some(reason.as_busy_reason())
                    } else if lockfile_liveness_with(&machine_dir.join("daemon.launch.lock"), STALE_CLEANUP_LOCK_AGE, &mut probe) != ProcessLiveness::Dead {
                        Some(LocalDaemonBusyReason::LaunchLock)
                    } else if lockfile_liveness_with(&machine_dir.join("daemon.replace.lock"), STALE_CLEANUP_LOCK_AGE, &mut probe) != ProcessLiveness::Dead {
                        Some(LocalDaemonBusyReason::ReplaceLock)
                    } else {
                        None
                    };
                    machines.push(LocalDaemonMachine {
                        machine_id: machine_id.to_string(),
                        owner_user_id,
                        running: pid_l == PidFileLiveness::Alive,
                        busy: busy_reason.is_some(),
                        busy_reason,
                        has_launch_record,
                        install_source,
                    });
                    continue;
                }
                if entry_path.is_dir() && valid_machine_id(&name)
                    && (entry_path.join("daemon.pid").is_file() || entry_path.join("credential.json").is_file()) {
                    known_machine_ids.push(name);
                }
            }
        }
    }
    match std::fs::metadata(base_dir.join("machine.key")) {
        Ok(m) if m.is_file() && m.len() > 0 => has_legacy_unidentified_pairing = true,
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return LocalDaemonDiscoveryOutcome::Unknown { reason: "legacy_key_unreadable".into() },
    }
    known_machine_ids.sort();
    known_machine_ids.dedup();
    machines.sort_by(|a, b| a.machine_id.cmp(&b.machine_id));
    LocalDaemonDiscoveryOutcome::Known(LocalDaemonDiscovery { machines, known_machine_ids, has_legacy_unidentified_pairing })
}

pub(crate) fn discover_local_daemons_in(base_dir: Option<&Path>, expected_server_url: &str, expected_ws_url: &str, pair_in_flight: bool) -> LocalDaemonDiscoveryOutcome {
    discover_local_daemons_with(base_dir, expected_server_url, expected_ws_url, pair_in_flight, process_liveness)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum InspectReconnectOwnership {
    Absent,
    Owned { install_source: Option<String> },
}

/// Fail-closed ownership check for `daemon_pair` reconnect (`machine_id: Some(id)`):
/// distinguishes a truly absent local instance (`Absent`) from an owned record (`Owned`)
/// or an unreadable, corrupt, legacy-unowned, wrong-environment, or foreign-account local record.
pub(crate) fn inspect_reconnect_local_ownership(
    base_dir: &Path,
    machine_id: &str,
    expected_server_url: &str,
    expected_ws_url: &str,
    active_owner: &str,
) -> Result<InspectReconnectOwnership, String> {
    if !valid_machine_id(machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let owner = active_owner.trim();
    if owner.is_empty() {
        return Err("active desktop account is required".to_string());
    }
    let daemons_dir = base_dir.join("daemons");
    let cred_path = daemons_dir.join(format!("{machine_id}.credential.json"));
    match std::fs::symlink_metadata(&cred_path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let machine_dir = daemons_dir.join(machine_id);
            match std::fs::symlink_metadata(&machine_dir) {
                Err(dir_err) if dir_err.kind() == std::io::ErrorKind::NotFound => {}
                Ok(_) => {
                    return Err(
                        "Local machine directory exists without a readable credential record."
                            .to_string(),
                    );
                }
                Err(_) => {
                    return Err("Unable to verify local machine directory ownership.".to_string());
                }
            }
            let legacy_key = base_dir.join("machine.key");
            match std::fs::symlink_metadata(&legacy_key) {
                Err(key_err) if key_err.kind() == std::io::ErrorKind::NotFound => {
                    Ok(InspectReconnectOwnership::Absent)
                }
                Ok(_) => Err(
                    "Legacy local machine credential cannot be verified for this account."
                        .to_string(),
                ),
                Err(_) => Err("Unable to verify legacy local machine credential.".to_string()),
            }
        }
        Err(_) => Err("Unable to verify local machine ownership.".to_string()),
        Ok(_) => {
            let Ok(Some((record_owner, _, install_source))) =
                parse_credential_record(&cred_path, machine_id, expected_server_url, expected_ws_url)
            else {
                return Err(
                    "Local machine record is unreadable or belongs to another environment."
                        .to_string(),
                );
            };
            match record_owner.as_deref() {
                Some(found) if found == owner => Ok(InspectReconnectOwnership::Owned { install_source }),
                Some(_) => Err("This machine belongs to a different account.".to_string()),
                None => Err(
                    "Unable to confirm local machine ownership for this account.".to_string(),
                ),
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LocalStartPlan {
    AlreadyRunning,
    Busy,
    Ready(Vec<String>),
    Unavailable(&'static str),
}

pub(crate) fn plan_local_daemon_start(
    machines: &[LocalDaemonMachine],
    machine_id: &str,
    data_dir: &Path,
    active_owner: Option<&str>,
) -> Result<LocalStartPlan, String> {
    if !valid_machine_id(machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let Some(owner) = active_owner.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(LocalStartPlan::Unavailable("Active desktop account is required."));
    };
    let Some(base_dir) = data_dir.to_str().filter(|value| !value.is_empty()) else {
        return Ok(LocalStartPlan::Unavailable("Alook local data folder path is invalid."));
    };
    let Some(entry) = machines.iter().find(|item| item.machine_id == machine_id) else {
        return Ok(LocalStartPlan::Unavailable("This machine is not connected on this computer."));
    };
    if entry.owner_user_id.as_deref() != Some(owner) {
        return Ok(LocalStartPlan::Unavailable("This machine belongs to a different account."));
    }
    if entry.running {
        return Ok(LocalStartPlan::AlreadyRunning);
    }
    if entry.busy {
        return Ok(LocalStartPlan::Busy);
    }
    if !entry.has_launch_record {
        return Ok(LocalStartPlan::Unavailable("This machine needs to be reconnected manually."));
    }
    Ok(LocalStartPlan::Ready(vec![
        "daemon".to_string(),
        "start".to_string(),
        "--id".to_string(),
        machine_id.to_string(),
        "--base-dir".to_string(),
        base_dir.to_string(),
    ]))
}

struct CleanupLaunchLockGuard {
    lock_path: PathBuf,
    owner_token: String,
    remove_dir_on_drop: Option<PathBuf>,
}
impl Drop for CleanupLaunchLockGuard {
    fn drop(&mut self) {
        if let Some(raw) = read_bounded_regular_file(&self.lock_path) {
            if let Ok(parsed) = serde_json::from_str::<PidFileRecord>(&raw) {
                if parsed.owner_token.as_deref() == Some(self.owner_token.as_str()) {
                    let _ = std::fs::remove_file(&self.lock_path);
                }
            }
        }
        if let Some(dir) = &self.remove_dir_on_drop {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

const STALE_CLEANUP_LOCK_AGE: std::time::Duration = std::time::Duration::from_secs(2);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CleanupLaunchLockRecord<'a> {
    pid: u32,
    machine_id: &'a str,
    started_at: String,
    owner_token: &'a str,
}

fn publish_cleanup_launch_lock(lock_path: &Path, machine_id: &str) -> Result<String, std::io::Error> {
    let owner_token = crate::managed_runtime::random_hex(16).map_err(std::io::Error::other)?;
    let payload = serde_json::to_vec(&CleanupLaunchLockRecord {
        pid: std::process::id(),
        machine_id,
        started_at: crate::managed_runtime::now_iso_utc(),
        owner_token: &owner_token,
    })
    .map_err(std::io::Error::other)?;
    crate::managed_runtime::publish_private_file_exclusive(lock_path, &payload)?;
    Ok(owner_token)
}

fn is_stale_launch_lock_file<F: FnMut(u32) -> ProcessLiveness>(
    lock_path: &Path, min_stale_age: std::time::Duration, probe: &mut F,
) -> Result<Option<bool>, String> {
    let meta = match std::fs::symlink_metadata(lock_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("failed inspecting {}: {e}", lock_path.display())),
    };
    if meta.file_type().is_symlink() { return Err(format!("symlink_rejected: {}", lock_path.display())); }
    let aged = meta.is_file() && meta.modified().ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age >= min_stale_age);
    Ok(Some(aged && pidfile_liveness_with(lock_path, None, probe) == PidFileLiveness::Dead))
}

fn try_evict_stale_launch_lock_with<F: FnMut(u32) -> ProcessLiveness>(
    machine_dir: &Path, lock_path: &Path, expected_content: &str, min_stale_age: std::time::Duration, probe: &mut F,
) -> Result<bool, String> {
    let evict_lock_path = machine_dir.join("daemon.launch.evict.lock");
    if std::fs::symlink_metadata(&evict_lock_path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("symlink_rejected: {}", evict_lock_path.display()));
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
    let evict_file = opts.open(&evict_lock_path).map_err(|e| format!("failed opening {}: {e}", evict_lock_path.display()))?;
    let outcome = match evict_file.try_lock() {
        Ok(()) => match is_stale_launch_lock_file(lock_path, min_stale_age, probe)? {
            None => Ok(true),
            Some(false) => Ok(false),
            Some(true) if read_bounded_regular_file(lock_path).as_deref() != Some(expected_content) => Ok(false),
            Some(true) => {
                let suffix = crate::managed_runtime::random_hex(12)?;
                let tmp = machine_dir.join(format!(".daemon.launch.lock.evict.{}.{suffix}", std::process::id()));
                match std::fs::rename(lock_path, &tmp) {
                    Ok(()) => { let _ = std::fs::remove_file(&tmp); Ok(true) }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
                    Err(e) => Err(format!("failed evicting stale daemon.launch.lock: {e}")),
                }
            }
        },
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(e)) => Err(format!("failed locking {}: {e}", evict_lock_path.display())),
    };
    drop(evict_file);
    outcome
}

fn try_acquire_cleanup_launch_lock_with<F: FnMut(u32) -> ProcessLiveness>(
    machine_dir: &Path, machine_id: &str, created_dir: bool, min_stale_age: std::time::Duration, probe: &mut F,
) -> Result<Option<CleanupLaunchLockGuard>, String> {
    if created_dir { std::fs::create_dir_all(machine_dir).map_err(|e| format!("failed preparing machine directory: {e}"))?; }
    let lock_path = machine_dir.join("daemon.launch.lock");
    let remove_dir_on_drop = created_dir.then(|| machine_dir.to_path_buf());
    match publish_cleanup_launch_lock(&lock_path, machine_id) {
        Ok(owner_token) => Ok(Some(CleanupLaunchLockGuard { lock_path, owner_token, remove_dir_on_drop })),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            if !matches!(is_stale_launch_lock_file(&lock_path, min_stale_age, probe)?, Some(true)) {
                return Ok(None);
            }
            let Some(snapshot_text) = read_bounded_regular_file(&lock_path) else { return Ok(None); };
            if !try_evict_stale_launch_lock_with(machine_dir, &lock_path, &snapshot_text, min_stale_age, probe)? {
                return Ok(None);
            }
            match publish_cleanup_launch_lock(&lock_path, machine_id) {
                Ok(owner_token) => Ok(Some(CleanupLaunchLockGuard { lock_path, owner_token, remove_dir_on_drop })),
                Err(e2) if e2.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
                Err(e2) => Err(format!("failed acquiring daemon.launch.lock: {e2}")),
            }
        }
        Err(e) => Err(format!("failed acquiring daemon.launch.lock: {e}")),
    }
}

fn remove_regular_file_checked(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_file() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err("not_found".into()),
        _ => return Err("unsafe_or_unreadable_file".into()),
    }
    std::fs::remove_file(path).map_err(|e| if e.kind() == std::io::ErrorKind::NotFound { "not_found".into() } else { format!("unlink_failed:{}", e.kind()) })
}

fn cleanup_deleted_local_machine_impl<F: FnMut(u32) -> ProcessLiveness, R: FnMut(&Path) -> Result<(), String>>(
    base_dir: &Path, machine_id: &str, active_owner: &str, expected_server_url: &str, expected_ws_url: &str,
    min_stale_age: std::time::Duration, mut probe: F, mut remove_cred: R,
) -> Result<(DeletedLocalMachineCleanupOutcome, Option<String>), String> {
    if !valid_machine_id(machine_id) { return Err("invalid Community machine identity".into()); }
    let owner = active_owner.trim();
    if owner.is_empty() { return Err("active desktop account is required".into()); }
    let daemons_dir = base_dir.join("daemons");
    match std::fs::symlink_metadata(&daemons_dir) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_dir() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((DeletedLocalMachineCleanupOutcome::Rotated, None)),
        _ => return Ok((DeletedLocalMachineCleanupOutcome::PartialFail, None)),
    }
    let (cred_path, machine_dir) = (daemons_dir.join(format!("{machine_id}.credential.json")), daemons_dir.join(machine_id));
    let has_machine_dir = match std::fs::symlink_metadata(&machine_dir) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_dir() => true,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        _ => return Ok((DeletedLocalMachineCleanupOutcome::PartialFail, None)),
    };
    let Some(lock_guard) = try_acquire_cleanup_launch_lock_with(&machine_dir, machine_id, !has_machine_dir, min_stale_age, &mut probe)? else {
        return Ok((DeletedLocalMachineCleanupOutcome::SkippedRunning, None));
    };
    let install_source = match std::fs::symlink_metadata(&cred_path) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_file() => {
            let Ok(Some((cred_owner, _, source))) = parse_credential_record(&cred_path, machine_id, expected_server_url, expected_ws_url) else {
                return Ok((DeletedLocalMachineCleanupOutcome::Rotated, None));
            };
            if cred_owner.as_deref() != Some(owner) {
                return Ok((DeletedLocalMachineCleanupOutcome::Rotated, None));
            }
            source
        }
        Ok(_) => return Err("Refusing to access unsafe credential file.".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((DeletedLocalMachineCleanupOutcome::Rotated, None)),
        Err(_) => return Err("Unable to inspect local machine credential.".into()),
    };
    let (pid_l, rep_l) = (
        pidfile_liveness_with(&machine_dir.join("daemon.pid"), None, &mut probe),
        pidfile_liveness_with(&machine_dir.join("daemon.replace.lock"), None, &mut probe),
    );
    if matches!(pid_l, PidFileLiveness::Unknown(_)) || matches!(rep_l, PidFileLiveness::Unknown(_)) {
        return Ok((DeletedLocalMachineCleanupOutcome::UnknownLiveness, install_source));
    }
    if pid_l == PidFileLiveness::Alive || rep_l == PidFileLiveness::Alive {
        return Ok((DeletedLocalMachineCleanupOutcome::SkippedRunning, install_source));
    }
    if let Err(err) = remove_cred(&cred_path) {
        return Ok((if err == "not_found" { DeletedLocalMachineCleanupOutcome::Rotated } else { DeletedLocalMachineCleanupOutcome::PartialFail }, install_source));
    }
    let mut failed = 0usize;
    if has_machine_dir {
        if let Ok(entries) = std::fs::read_dir(&machine_dir) {
            for entry_res in entries {
                let Ok(entry) = entry_res else { failed += 1; continue; };
                if entry.file_name() == "daemon.launch.lock" { continue; }
                let path = entry.path();
                let res = match std::fs::symlink_metadata(&path) {
                    Ok(m) if m.file_type().is_dir() => std::fs::remove_dir_all(&path),
                    Ok(_) => std::fs::remove_file(&path),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    Err(e) => Err(e),
                };
                if res.is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) { failed += 1; }
            }
        } else if machine_dir.exists() { failed += 1; }
    }
    if std::fs::remove_file(machine_dir.join("daemon.launch.evict.lock"))
        .is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound)
    {
        failed += 1;
    }
    drop(lock_guard);
    if std::fs::remove_dir(&machine_dir).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound) { failed += 1; }
    Ok((if failed == 0 { DeletedLocalMachineCleanupOutcome::Cleaned } else { DeletedLocalMachineCleanupOutcome::PartialFail }, install_source))
}

#[cfg(test)]
fn cleanup_deleted_local_machine_with_ops<F: FnMut(u32) -> ProcessLiveness, R: FnMut(&Path) -> Result<(), String>>(
    base_dir: &Path, machine_id: &str, active_owner: &str, expected_server_url: &str, expected_ws_url: &str,
    min_stale_age: std::time::Duration, probe: F, remove_cred: R,
) -> Result<DeletedLocalMachineCleanupOutcome, String> {
    cleanup_deleted_local_machine_impl(base_dir, machine_id, active_owner, expected_server_url, expected_ws_url, min_stale_age, probe, remove_cred).map(|(outcome, _)| outcome)
}

#[cfg(test)]
pub(crate) fn cleanup_deleted_local_machine_with<F: FnMut(u32) -> ProcessLiveness>(
    base_dir: &Path, machine_id: &str, active_owner: &str, expected_server_url: &str, expected_ws_url: &str, probe: F,
) -> Result<DeletedLocalMachineCleanupOutcome, String> {
    cleanup_deleted_local_machine_with_ops(base_dir, machine_id, active_owner, expected_server_url, expected_ws_url, STALE_CLEANUP_LOCK_AGE, probe, remove_regular_file_checked)
}

fn map_local_machine_error(
    message: impl Into<String>,
) -> crate::ipc_error::TauriCommandError {
    let msg = message.into();
    if msg == "untrusted_caller" {
        return crate::ipc_error::TauriCommandError::new("untrusted_caller", "Caller is not trusted");
    }
    let lower = msg.to_ascii_lowercase();
    let code = if msg.starts_with("[account_switched]")
        || lower.contains("active account")
        || lower.contains("account changed")
    {
        "account_switched"
    } else if msg == "Alook local data folder is unavailable." {
        "data_dir_unavailable"
    } else if lower.contains("machine identity") {
        "invalid_machine_id"
    } else {
        "daemon_start_failed"
    };
    crate::ipc_error::TauriCommandError::new(code, msg)
}

#[tauri::command]
pub async fn daemon_local_machines(
    window: tauri::WebviewWindow,
) -> Result<LocalDaemonDiscoveryResponse, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    let data_dir = crate::local_bridge::resolve_daemon_data_dir();
    let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    Ok(match discover_local_daemons_in(data_dir.as_deref(), server_url, ws_url, DAEMON_PAIR_IN_FLIGHT.load(Ordering::SeqCst)) {
        LocalDaemonDiscoveryOutcome::Known(d) => LocalDaemonDiscoveryResponse::Known { machines: d.machines },
        LocalDaemonDiscoveryOutcome::Unknown { reason } => LocalDaemonDiscoveryResponse::Unknown { reason },
    })
}

#[tauri::command]
pub async fn daemon_cleanup_deleted_local_machine(
    window: tauri::WebviewWindow,
    machine_id: String,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
) -> Result<DeletedLocalMachineCleanupResult, crate::ipc_error::TauriCommandError> {
    daemon_cleanup_deleted_local_machine_inner(
        window,
        machine_id,
        expected_owner_user_id,
        auth_generation,
    )
    .await
    .map_err(map_local_machine_error)
}

async fn daemon_cleanup_deleted_local_machine_inner(
    window: tauri::WebviewWindow, machine_id: String, expected_owner_user_id: Option<String>, auth_generation: Option<u64>,
) -> Result<DeletedLocalMachineCleanupResult, String> {
    crate::native_command_guard::guard(&window)?;
    if !valid_machine_id(&machine_id) { return Err("invalid Community machine identity".into()); }
    let (owner, auth_gen) = crate::local_bridge::require_matching_active_account_snapshot(expected_owner_user_id.as_deref(), auth_generation)?;
    let Some(data_dir) = crate::local_bridge::resolve_daemon_data_dir() else { return Err("Alook local data folder is unavailable.".into()); };
    let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    let (machine_id_c, owner_c) = (machine_id.clone(), owner.clone());
    let (outcome, source) = tauri::async_runtime::spawn_blocking(move || {
        cleanup_deleted_local_machine_impl(
            &data_dir, &machine_id_c, &owner_c, server_url, ws_url,
            STALE_CLEANUP_LOCK_AGE, process_liveness, remove_regular_file_checked,
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    if outcome == DeletedLocalMachineCleanupOutcome::PartialFail {
        let msg = crate::daemon_coordinator::format_daemon_lifecycle_event_message(
            "cleanup_partial_fail",
            source.as_deref().unwrap_or("unknown"),
            None,
            None,
            None,
        );
        crate::native_telemetry::report_daemon_lifecycle_event("cleanup_partial_fail", &msg);
    }
    Ok(DeletedLocalMachineCleanupResult { outcome: outcome.as_str().to_string() })
}

#[tauri::command]
pub async fn daemon_start_local(
    window: tauri::WebviewWindow,
    machine_id: String,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
    coordinator: tauri::State<'_, crate::daemon_coordinator::DaemonCoordinatorState>,
) -> Result<LocalDaemonStartResult, crate::ipc_error::TauriCommandError> {
    daemon_start_local_inner(
        window,
        machine_id,
        expected_owner_user_id,
        auth_generation,
        coordinator,
    )
    .await
    .map_err(map_local_machine_error)
}

async fn daemon_start_local_inner(
    window: tauri::WebviewWindow,
    machine_id: String,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
    coordinator: tauri::State<'_, crate::daemon_coordinator::DaemonCoordinatorState>,
) -> Result<LocalDaemonStartResult, String> {
    crate::native_command_guard::guard(&window)?;
    if !valid_machine_id(&machine_id) {
        return Err("invalid Community machine identity".to_string());
    }
    let (owner, auth_gen) = crate::local_bridge::require_matching_active_account_snapshot(
        expected_owner_user_id.as_deref(),
        auth_generation,
    )?;
    let Some(_pair_guard) = DaemonPairGuard::acquire(&DAEMON_PAIR_IN_FLIGHT) else {
        return Ok(LocalDaemonStartOutcome::Busy { message: "A connection request is already in progress.".into() }.into());
    };
    let Some(data_dir) = crate::local_bridge::resolve_daemon_data_dir() else {
        return Ok(LocalDaemonStartOutcome::failed("Alook local data folder is unavailable.", "data_dir_unavailable", false).into());
    };
    let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    let machines = match discover_local_daemons_in(Some(&data_dir), server_url, ws_url, false) {
        LocalDaemonDiscoveryOutcome::Known(d) => d.machines,
        LocalDaemonDiscoveryOutcome::Unknown { .. } => {
            return Ok(LocalDaemonStartOutcome::failed("Unable to inspect local Alook connector state.", "discovery_unknown", false).into());
        }
    };
    let preferred_source = machines.iter().find(|m| m.machine_id == machine_id).and_then(|m| m.install_source.clone());
    let args = match plan_local_daemon_start(&machines, &machine_id, &data_dir, Some(&owner))? {
        LocalStartPlan::AlreadyRunning => return Ok(LocalDaemonStartOutcome::AlreadyRunning { message: "This computer is already connected.".into() }.into()),
        LocalStartPlan::Busy => return Ok(LocalDaemonStartOutcome::Busy { message: "A connection request is already in progress.".into() }.into()),
        LocalStartPlan::Unavailable(reason) => return Ok(LocalDaemonStartOutcome::failed(reason, "unavailable", false).into()),
        LocalStartPlan::Ready(args) => args,
    };

    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    if let Err(err) = crate::managed_runtime::ensure_private_daemon_data_dirs(&data_dir) {
        return Ok(LocalDaemonStartOutcome::failed(err, "data_dir_prepare", false).into());
    }

    if !crate::app_origin::is_dev_mode() {
        return Ok(match crate::daemon_coordinator::run_daemon_command_external_first(
            &args, None, &data_dir, Some(&machine_id), Some(&owner), Some(auth_gen),
            crate::daemon_coordinator::DaemonLaunchTargetMode::ExistingMachine { install_source: preferred_source },
            Some(&coordinator),
        ).await {
            Ok(receipt) => {
                crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
                LocalDaemonStartOutcome::Started { message: "This computer is connected.".into(), boot_timing: receipt.boot_timing }
            }
            Err(f) => LocalDaemonStartOutcome::failed(f.message, f.stage.as_str(), f.credential_delivered),
        }.into());
    }

    let output = run_daemon(&args).await?;
    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    Ok(if output.success {
        LocalDaemonStartOutcome::Started { message: "This computer is connected.".into(), boot_timing: None }
    } else {
        LocalDaemonStartOutcome::failed(daemon_failure_message(&output.stdout, &output.stderr), "runtime_launch", false)
    }.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};

    const PROD_SERVER: &str = "https://alook.ai";
    const PROD_WS: &str = "wss://alook.ai/api/ws/community-daemon";
    const DEV_SERVER: &str = "http://localhost:3000";
    const DEV_WS: &str = "ws://localhost:8789/api/ws/community-daemon";

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alook-local-machines-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("daemons")).unwrap();
        dir
    }

    fn write_cred(base_dir: &Path, machine_id: &str, json: &str) {
        std::fs::write(
            base_dir.join("daemons").join(format!("{machine_id}.credential.json")),
            json,
        )
        .unwrap();
    }

    fn inspect_local_daemon_machines_in(
        base_dir: &Path,
        expected_server_url: &str,
        expected_ws_url: &str,
        pair_in_flight: bool,
    ) -> Vec<LocalDaemonMachine> {
        match discover_local_daemons_in(Some(base_dir), expected_server_url, expected_ws_url, pair_in_flight) {
            LocalDaemonDiscoveryOutcome::Known(d) => d.machines,
            LocalDaemonDiscoveryOutcome::Unknown { .. } => Vec::new(),
        }
    }

    #[test]
    fn discovers_valid_credentials_isolates_endpoints_and_never_exposes_secrets() {
        let root = make_temp_dir("discover");
        write_cred(
            &root,
            "cm_prod00001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_prod_1","machineId":"cm_prod00001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        write_cred(
            &root,
            "cm_dev000002",
            r#"{"schemaVersion":1,"credential":"cmk_secret_dev_2","machineId":"cm_dev000002","ownerUserId":"u_alice","serverUrl":"http://localhost:3000","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        write_cred(
            &root,
            "cm_legacy003",
            r#"{"credential":"cmk_secret_legacy_3","machineId":"cm_legacy003"}"#,
        );

        let prod = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(
            prod,
            vec![
                LocalDaemonMachine {
                    machine_id: "cm_legacy003".to_string(),
                    owner_user_id: None,
                    running: false,
                    busy: false,
                    busy_reason: None,
                    has_launch_record: false,
                    install_source: None,
                },
                LocalDaemonMachine {
                    machine_id: "cm_prod00001".to_string(),
                    owner_user_id: Some("u_alice".to_string()),
                    running: false,
                    busy: false,
                    busy_reason: None,
                    has_launch_record: true,
                    install_source: None,
                },
            ]
        );
        let serialized = serde_json::to_string(&prod).unwrap();
        assert!(!serialized.contains("cmk_"));

        let dev = inspect_local_daemon_machines_in(&root, DEV_SERVER, DEV_WS, false);
        assert_eq!(
            dev,
            vec![
                LocalDaemonMachine {
                    machine_id: "cm_dev000002".to_string(),
                    owner_user_id: Some("u_alice".to_string()),
                    running: false,
                    busy: false,
                    busy_reason: None,
                    has_launch_record: true,
                    install_source: None,
                },
                LocalDaemonMachine {
                    machine_id: "cm_legacy003".to_string(),
                    owner_user_id: None,
                    running: false,
                    busy: false,
                    busy_reason: None,
                    has_launch_record: false,
                    install_source: None,
                },
            ]
        );

        // Explicit installSource normalization: missing/unknown never proves external.
        assert_eq!(normalize_install_source(Some("npm")).as_deref(), Some("external"));
        assert_eq!(normalize_install_source(Some("external")).as_deref(), Some("external"));
        assert_eq!(normalize_install_source(Some("managed-slot")).as_deref(), Some("managed"));
        assert_eq!(normalize_install_source(Some("managed")).as_deref(), Some("managed"));
        assert_eq!(normalize_install_source(Some("unknown")), None);
        assert_eq!(normalize_install_source(None), None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn is_process_alive_rejects_pid_zero_and_one() {
        assert!(!is_process_alive(0));
        assert!(!is_process_alive(1));
        assert!(!is_process_alive(u32::MAX));
        assert!(!is_process_alive((i32::MAX as u32) + 1));
        assert!(is_process_alive(std::process::id()));

        let root = make_temp_dir("pid-guard");
        write_cred(
            &root,
            "cm_pidguard1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_guard","machineId":"cm_pidguard1","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        let machine_dir = root.join("daemons/cm_pidguard1");
        std::fs::create_dir_all(&machine_dir).unwrap();
        for invalid_pid in [0u32, 1u32] {
            std::fs::write(
                machine_dir.join("daemon.pid"),
                format!(r#"{{"pid":{invalid_pid},"machineId":"cm_pidguard1"}}"#),
            )
            .unwrap();
            let machines = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
            assert_eq!(machines.len(), 1);
            assert!(!machines[0].running, "pid {invalid_pid} must not be treated as running");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn detects_live_pid_dead_pid_and_active_lock_files() {
        let root = make_temp_dir("liveness");
        write_cred(
            &root,
            "cm_live00001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_live","machineId":"cm_live00001","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.105"}"#,
        );
        let machine_dir = root.join("daemons/cm_live00001");
        std::fs::create_dir_all(&machine_dir).unwrap();

        #[cfg(unix)]
        let mut child = Command::new("sh")
            .args(["-c", "sleep 30"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        #[cfg(windows)]
        let mut child = Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let live_pid = child.id();
        std::fs::write(
            machine_dir.join("daemon.pid"),
            format!(r#"{{"pid":{live_pid},"machineId":"cm_live00001"}}"#),
        )
        .unwrap();

        let running = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(running.len(), 1);
        assert!(running[0].running);
        assert!(!running[0].busy);

        let _ = child.kill();
        let _ = child.wait();

        let dead = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert_eq!(dead.len(), 1);
        assert!(!dead[0].running);
        assert!(!dead[0].busy);

        std::fs::write(
            machine_dir.join("daemon.launch.lock"),
            format!(r#"{{"pid":{},"machineId":"cm_live00001"}}"#, std::process::id()),
        )
        .unwrap();
        let locked = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert!(!locked[0].running);
        assert!(locked[0].busy);

        let _ = std::fs::remove_file(machine_dir.join("daemon.launch.lock"));
        let in_flight = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, true);
        assert!(in_flight[0].busy);

        std::fs::write(
            root.join("daemons/.start.lock"),
            format!(r#"{{"pid":{},"machineId":"coarse"}}"#, std::process::id()),
        )
        .unwrap();
        let coarse = inspect_local_daemon_machines_in(&root, PROD_SERVER, PROD_WS, false);
        assert!(coarse[0].busy);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn plan_local_daemon_start_guards_running_busy_missing_legacy_and_invalid_ids() {
        let machines = vec![
            LocalDaemonMachine {
                machine_id: "cm_ready0001".into(),
                owner_user_id: Some("u_1".into()),
                running: false,
                busy: false,
                busy_reason: None,
                has_launch_record: true,
                install_source: Some("external".into()),
            },
            LocalDaemonMachine {
                machine_id: "cm_running02".into(),
                owner_user_id: Some("u_1".into()),
                running: true,
                busy: false,
                busy_reason: None,
                has_launch_record: true,
                install_source: Some("managed".into()),
            },
            LocalDaemonMachine {
                machine_id: "cm_busy00003".into(),
                owner_user_id: Some("u_1".into()),
                running: false,
                busy: true,
                busy_reason: Some(LocalDaemonBusyReason::LaunchLock),
                has_launch_record: true,
                install_source: None,
            },
            LocalDaemonMachine {
                machine_id: "cm_legacy004".into(),
                owner_user_id: None,
                running: false,
                busy: false,
                busy_reason: None,
                has_launch_record: false,
                install_source: None,
            },
        ];

        let data_dir = Path::new("/tmp/alook-daemon-test");
        assert_eq!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, Some("u_1")).unwrap(),
            LocalStartPlan::Ready(vec![
                "daemon".into(),
                "start".into(),
                "--id".into(),
                "cm_ready0001".into(),
                "--base-dir".into(),
                "/tmp/alook-daemon-test".into(),
            ])
        );
        // Fail closed when active owner is missing or mismatched.
        assert!(matches!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, None).unwrap(),
            LocalStartPlan::Unavailable(_)
        ));
        assert!(matches!(
            plan_local_daemon_start(&machines, "cm_ready0001", data_dir, Some("u_other")).unwrap(),
            LocalStartPlan::Unavailable(_)
        ));
        assert_eq!(plan_local_daemon_start(&machines, "cm_running02", data_dir, Some("u_1")).unwrap(), LocalStartPlan::AlreadyRunning);
        assert_eq!(plan_local_daemon_start(&machines, "cm_busy00003", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Busy);
        assert!(matches!(plan_local_daemon_start(&machines, "cm_legacy004", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Unavailable(_)));
        assert!(matches!(plan_local_daemon_start(&machines, "cm_missing05", data_dir, Some("u_1")).unwrap(), LocalStartPlan::Unavailable(_)));
        for invalid in ["bad-id", "cm_bad spaces", "../escape"] {
            assert!(plan_local_daemon_start(&machines, invalid, data_dir, Some("u_1")).is_err());
        }
    }

    #[test]
    fn reconnect_ownership_distinguishes_absent_from_foreign_corrupt_unowned_and_orphan() {
        let root = make_temp_dir("reconnect-owner");

        // Truly absent local instance -> Absent.
        assert_eq!(
            inspect_reconnect_local_ownership(&root, "cm_absent01", PROD_SERVER, PROD_WS, "u_alice").unwrap(),
            InspectReconnectOwnership::Absent
        );

        // Matching owned legacy record (missing installSource) -> Owned { install_source: None }; foreign owner -> Err.
        write_cred(
            &root,
            "cm_alice001",
            r#"{"schemaVersion":1,"credential":"cmk_secret_a","machineId":"cm_alice001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.114"}"#,
        );
        assert_eq!(
            inspect_reconnect_local_ownership(&root, "cm_alice001", PROD_SERVER, PROD_WS, "u_alice").unwrap(),
            InspectReconnectOwnership::Owned { install_source: None }
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_alice001", PROD_SERVER, PROD_WS, "u_bob")
                .is_err()
        );

        // Missing ownerUserId -> fail closed.
        write_cred(
            &root,
            "cm_unowned1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_u","machineId":"cm_unowned1","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_unowned1", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Corrupt JSON -> fail closed.
        write_cred(&root, "cm_corrupt1", "{not valid json");
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_corrupt1", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Wrong server environment -> fail closed.
        write_cred(
            &root,
            "cm_wrongenv",
            r#"{"schemaVersion":1,"credential":"cmk_secret_d","machineId":"cm_wrongenv","ownerUserId":"u_alice","serverUrl":"http://localhost:3000","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_wrongenv", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Matching (or omitted) serverUrl with explicit mismatched wsUrl -> fail closed.
        write_cred(
            &root,
            "cm_wrongws1",
            r#"{"schemaVersion":1,"credential":"cmk_secret_w1","machineId":"cm_wrongws1","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://staging.alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        let ws_err = inspect_reconnect_local_ownership(
            &root,
            "cm_wrongws1",
            PROD_SERVER,
            PROD_WS,
            "u_alice",
        )
        .unwrap_err();
        assert!(ws_err.contains("environment"), "unexpected err: {ws_err}");

        write_cred(
            &root,
            "cm_wrongws2",
            r#"{"schemaVersion":1,"credential":"cmk_secret_w2","machineId":"cm_wrongws2","ownerUserId":"u_alice","wsUrl":"ws://localhost:8789/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_wrongws2", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Orphan machine directory without credential -> fail closed.
        std::fs::create_dir_all(root.join("daemons/cm_orphan01")).unwrap();
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_orphan01", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        // Legacy machine.key present -> fail closed for absent id.
        std::fs::write(root.join("machine.key"), "cmk_legacy").unwrap();
        assert!(
            inspect_reconnect_local_ownership(&root, "cm_absent01", PROD_SERVER, PROD_WS, "u_alice")
                .is_err()
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn local_daemon_commands_are_allowed_by_compiled_tauri_acl() {
        use tauri::ipc::Origin;

        let build_rs = include_str!("../build.rs");
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let commands = [
            "daemon_local_machines",
            "daemon_start_local",
            "daemon_cleanup_deleted_local_machine",
        ];
        for cmd in commands {
            let quoted = format!("\"{cmd}\"");
            assert!(build_rs.contains(&quoted), "build.rs missing {cmd}");
            assert!(desktop_perms.contains(&quoted), "permissions/desktop-commands.toml missing {cmd}");
        }

        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let production = Origin::Remote { url: url::Url::parse("https://alook.ai/c").unwrap() };
        let untrusted = Origin::Remote { url: url::Url::parse("https://evil.example/c").unwrap() };
        for cmd in commands {
            assert!(authority.resolve_access(cmd, "main", "main", &production).is_some());
            assert!(authority.resolve_access(cmd, "other", "other", &production).is_none());
            assert!(authority.resolve_access(cmd, "main", "main", &untrusted).is_none());
        }
    }

    #[test]
    fn local_daemon_start_result_serializes_optional_boot_timing() {
        let already: LocalDaemonStartResult = LocalDaemonStartOutcome::AlreadyRunning {
            message: "This computer is already connected.".to_string(),
        }
        .into();
        let without_timing = serde_json::to_value(already).unwrap();
        assert!(without_timing.get("bootTiming").is_none());
        assert_eq!(without_timing["status"], "already_running");
        assert_eq!(without_timing["success"], true);
        assert_eq!(without_timing["alreadyRunning"], true);
        assert_eq!(without_timing["busy"], false);

        let busy: LocalDaemonStartResult = LocalDaemonStartOutcome::Busy {
            message: "A connection request is already in progress.".to_string(),
        }
        .into();
        let busy_json = serde_json::to_value(busy).unwrap();
        assert_eq!(busy_json["status"], "busy");
        assert_eq!(busy_json["success"], false);
        assert_eq!(busy_json["alreadyRunning"], false);
        assert_eq!(busy_json["busy"], true);

        let failed: LocalDaemonStartResult = LocalDaemonStartOutcome::Failed {
            message: "Launch failed.".to_string(),
            failure_stage: Some("runtime_launch".to_string()),
            credential_delivered: true,
        }
        .into();
        let failed_json = serde_json::to_value(failed).unwrap();
        assert_eq!(failed_json["status"], "failed");
        assert_eq!(failed_json["success"], false);
        assert_eq!(failed_json["busy"], false);
        assert_eq!(failed_json["failureStage"], "runtime_launch");
        assert_eq!(failed_json["credentialDelivered"], true);

        let started: LocalDaemonStartResult = LocalDaemonStartOutcome::Started {
            message: "This computer is connected.".to_string(),
            boot_timing: Some(crate::daemon_coordinator::DaemonStartupBootTiming {
                path_refresh_ms: 14,
                path_source: crate::daemon_coordinator::DaemonStartupBootPathSource::Cache,
                discovery_total_ms: 210,
                healthy_count: 1,
                slowest_probe_id: crate::daemon_coordinator::DaemonStartupBootProbeId::CodexCli,
                slowest_probe_ms: 195,
            }),
        }
        .into();
        let with_timing = serde_json::to_value(started).unwrap();
        assert_eq!(with_timing["status"], "started");
        assert_eq!(
            with_timing["bootTiming"],
            serde_json::json!({
                "pathRefreshMs": 14,
                "pathSource": "cache",
                "discoveryTotalMs": 210,
                "healthyCount": 1,
                "slowestProbeId": "codex-cli",
                "slowestProbeMs": 195,
            })
        );
    }

    #[test]
    fn cleanup_guards_owner_liveness_lock_and_fail_stops_before_dir_removal() {
        let root = make_temp_dir("cleanup");
        let id = "cm_clean0001";
        write_cred(&root, id, r#"{"schemaVersion":1,"credential":"cmk_secret_c","machineId":"cm_clean0001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#);
        let machine_dir = root.join("daemons").join(id);
        std::fs::create_dir_all(&machine_dir).unwrap();
        std::fs::write(machine_dir.join("daemon.pid"), r#"{"pid":424242,"machineId":"cm_clean0001"}"#).unwrap();
        std::fs::write(machine_dir.join("state.json"), b"keep").unwrap();

        // Young (<2s) or Alive/Unknown launch.lock -> SkippedRunning without evicting.
        std::fs::write(machine_dir.join("daemon.launch.lock"), r#"{"pid":424242,"machineId":"cm_clean0001"}"#).unwrap();
        assert_eq!(cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(), DeletedLocalMachineCleanupOutcome::SkippedRunning);
        assert_eq!(cleanup_deleted_local_machine_with_ops(&root, id, "u_alice", PROD_SERVER, PROD_WS, std::time::Duration::ZERO, |_| ProcessLiveness::Unknown, remove_regular_file_checked).unwrap(), DeletedLocalMachineCleanupOutcome::SkippedRunning);
        assert!(machine_dir.join("daemon.launch.lock").exists());
        std::fs::remove_file(machine_dir.join("daemon.launch.lock")).unwrap();

        assert_eq!(cleanup_deleted_local_machine_with(&root, id, "u_bob", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(), DeletedLocalMachineCleanupOutcome::Rotated);
        assert_eq!(cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Unknown).unwrap(), DeletedLocalMachineCleanupOutcome::UnknownLiveness);
        assert_eq!(cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Alive).unwrap(), DeletedLocalMachineCleanupOutcome::SkippedRunning);

        // Fail-stop: unlink error or mid-flight missing cred aborts BEFORE removing machineDir & releases launch.lock.
        assert_eq!(cleanup_deleted_local_machine_with_ops(&root, id, "u_alice", PROD_SERVER, PROD_WS, STALE_CLEANUP_LOCK_AGE, |_| ProcessLiveness::Dead, |_| Err("unlink_failed".into())).unwrap(), DeletedLocalMachineCleanupOutcome::PartialFail);
        assert_eq!(cleanup_deleted_local_machine_with_ops(&root, id, "u_alice", PROD_SERVER, PROD_WS, STALE_CLEANUP_LOCK_AGE, |_| ProcessLiveness::Dead, |_| Err("not_found".into())).unwrap(), DeletedLocalMachineCleanupOutcome::Rotated);
        assert!(root.join("daemons/cm_clean0001.credential.json").exists() && machine_dir.join("state.json").exists() && !machine_dir.join("daemon.launch.lock").exists());

        // Aged stale Dead launch.lock evicts once safely and cleans cleanly.
        std::fs::write(machine_dir.join("daemon.launch.lock"), r#"{"pid":424242,"machineId":"cm_clean0001"}"#).unwrap();
        assert_eq!(cleanup_deleted_local_machine_with_ops(&root, id, "u_alice", PROD_SERVER, PROD_WS, std::time::Duration::ZERO, |_| ProcessLiveness::Dead, remove_regular_file_checked).unwrap(), DeletedLocalMachineCleanupOutcome::Cleaned);
        assert!(!root.join("daemons/cm_clean0001.credential.json").exists() && !machine_dir.exists());

        // Missing cred upfront MUST NOT delete machine_dir; non-dir / symlink machine_dir fails closed as PartialFail.
        let nocred_dir = root.join("daemons/cm_nocred001");
        std::fs::create_dir_all(&nocred_dir).unwrap();
        std::fs::write(nocred_dir.join("keep.txt"), b"x").unwrap();
        assert_eq!(cleanup_deleted_local_machine_with(&root, "cm_nocred001", "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(), DeletedLocalMachineCleanupOutcome::Rotated);
        assert!(nocred_dir.join("keep.txt").exists());
        std::fs::write(root.join("daemons/cm_nondir001"), b"file").unwrap();
        assert_eq!(cleanup_deleted_local_machine_with(&root, "cm_nondir001", "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(), DeletedLocalMachineCleanupOutcome::PartialFail);
        #[cfg(unix)] {
            let outside = make_temp_dir("sym-outside");
            std::fs::write(outside.join("victim.txt"), b"keep").unwrap();
            std::os::unix::fs::symlink(&outside, root.join("daemons/cm_symdir001")).unwrap();
            assert_eq!(cleanup_deleted_local_machine_with(&root, "cm_symdir001", "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(), DeletedLocalMachineCleanupOutcome::PartialFail);
            assert!(outside.join("victim.txt").exists());
            let _ = std::fs::remove_dir_all(&outside);
        }

        // Discovery preserves Unknown on missing data dir, corrupt credential, and Unknown pid -> busy=true.
        assert!(matches!(discover_local_daemons_in(None, PROD_SERVER, PROD_WS, false), LocalDaemonDiscoveryOutcome::Unknown { .. }));
        write_cred(&root, "cm_unkn00001", r#"{"schemaVersion":1,"credential":"cmk_u","machineId":"cm_unkn00001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#);
        let udir = root.join("daemons/cm_unkn00001");
        std::fs::create_dir_all(&udir).unwrap();
        std::fs::write(udir.join("daemon.pid"), r#"{"pid":555555,"machineId":"cm_unkn00001"}"#).unwrap();
        match discover_local_daemons_with(Some(&root), PROD_SERVER, PROD_WS, false, |_| ProcessLiveness::Unknown) {
            LocalDaemonDiscoveryOutcome::Known(d) => { assert!(!d.machines[0].running && d.machines[0].busy); }
            other => panic!("expected Known with busy=true, got {other:?}"),
        }
        write_cred(&root, "cm_corrupt04", "not-json");
        assert!(matches!(discover_local_daemons_in(Some(&root), PROD_SERVER, PROD_WS, false), LocalDaemonDiscoveryOutcome::Unknown { .. }));

        // Launch lock writes RFC3339 startedAt + ownerToken, verifies ownerToken on Drop,
        // and serializes eviction via daemon.launch.evict.lock (failing closed on symlinks).
        let lock_dir = root.join("daemons/cm_locktest1");
        std::fs::create_dir_all(&lock_dir).unwrap();
        let mut dead_probe = |_: u32| ProcessLiveness::Dead;
        let guard = try_acquire_cleanup_launch_lock_with(&lock_dir, "cm_locktest1", false, std::time::Duration::ZERO, &mut dead_probe)
            .unwrap()
            .unwrap();
        let lock_file = lock_dir.join("daemon.launch.lock");
        let parsed_lock: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&lock_file).unwrap()).unwrap();
        let started_at = parsed_lock["startedAt"].as_str().unwrap();
        assert!(started_at.ends_with('Z') && started_at.contains('T'));
        assert_eq!(parsed_lock["ownerToken"].as_str().unwrap().len(), 32);

        // Replacing lock file with a foreign ownerToken prevents Drop from deleting the foreign lock.
        let foreign_json = r#"{"pid":12345,"machineId":"cm_locktest1","startedAt":"2026-01-01T00:00:00.000Z","ownerToken":"foreign-owner"}"#;
        std::fs::write(&lock_file, foreign_json).unwrap();
        drop(guard);
        assert_eq!(std::fs::read_to_string(&lock_file).unwrap(), foreign_json);

        // Contended daemon.launch.evict.lock prevents eviction cleanly.
        let evict_path = lock_dir.join("daemon.launch.evict.lock");
        let held_evict = std::fs::OpenOptions::new().create(true).read(true).write(true).open(&evict_path).unwrap();
        held_evict.try_lock().unwrap();
        assert!(
            try_acquire_cleanup_launch_lock_with(&lock_dir, "cm_locktest1", false, std::time::Duration::ZERO, &mut dead_probe)
                .unwrap()
                .is_none()
        );
        assert!(lock_file.exists());
        drop(held_evict);

        #[cfg(unix)]
        {
            let _ = std::fs::remove_file(&evict_path);
            let decoy = root.join("decoy.txt");
            std::fs::write(&decoy, "keep").unwrap();
            std::os::unix::fs::symlink(&decoy, &evict_path).unwrap();
            let err = try_acquire_cleanup_launch_lock_with(&lock_dir, "cm_locktest1", false, std::time::Duration::ZERO, &mut dead_probe)
                .err()
                .expect("symlinked daemon.launch.evict.lock must fail closed");
            assert!(err.contains("symlink_rejected"), "unexpected err: {err}");
            let _ = std::fs::remove_file(&evict_path);
        }

        // End-to-end cleanup after stale-lock eviction removes daemon.launch.evict.lock and deletes machine_dir cleanly.
        let (server_url, ws_url) = ("https://alook.ai", "wss://alook.ai/api/ws/community-daemon");
        let stale_id = "cm_stalecln";
        let stale_dir = root.join("daemons").join(stale_id);
        std::fs::create_dir_all(&stale_dir).unwrap();
        std::fs::write(
            root.join("daemons").join(format!("{stale_id}.credential.json")),
            format!(r#"{{"schemaVersion":1,"credential":"cmk_x","machineId":"{stale_id}","ownerUserId":"u_alice","serverUrl":"{server_url}","wsUrl":"{ws_url}","installSource":"external"}}"#),
        ).unwrap();
        std::fs::write(stale_dir.join("daemon.launch.lock"), r#"{"pid":99999999,"machineId":"cm_stalecln","startedAt":"2026-01-01T00:00:00.000Z"}"#).unwrap();
        let (stale_outcome, stale_source) = cleanup_deleted_local_machine_impl(
            &root, stale_id, "u_alice", server_url, ws_url, std::time::Duration::ZERO,
            |_| ProcessLiveness::Dead, remove_regular_file_checked,
        ).unwrap();
        assert_eq!(stale_outcome, DeletedLocalMachineCleanupOutcome::Cleaned);
        assert_eq!(stale_source.as_deref(), Some("external"));
        assert!(!stale_dir.exists(), "machine_dir must be removed cleanly after evicting stale lock");

        let _ = std::fs::remove_dir_all(&root);
    }

    fn set_file_mtime(path: &Path, time: std::time::SystemTime) {
        std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(time)
            .unwrap();
    }

    #[test]
    fn busy_reason_reports_all_five_values_precedence_and_json_serialization() {
        let root = make_temp_dir("busy-reason");
        let id = "cm_reason001";
        write_cred(
            &root,
            id,
            r#"{"schemaVersion":1,"credential":"cmk_secret_r","machineId":"cm_reason001","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        let machine_dir = root.join("daemons").join(id);
        std::fs::create_dir_all(&machine_dir).unwrap();

        let discover = |pair_in_flight: bool, probe: fn(u32) -> ProcessLiveness| match discover_local_daemons_with(
            Some(&root),
            PROD_SERVER,
            PROD_WS,
            pair_in_flight,
            probe,
        ) {
            LocalDaemonDiscoveryOutcome::Known(d) => d.machines.into_iter().next().unwrap(),
            other => panic!("expected Known, got {other:?}"),
        };

        // Idle -> busy=false, busy_reason=None, omitted in JSON.
        let idle = discover(false, |_| ProcessLiveness::Dead);
        assert!(!idle.busy && idle.busy_reason.is_none());
        let idle_json = serde_json::to_value(&idle).unwrap();
        assert!(idle_json.get("busyReason").is_none());

        // ReplaceLock only.
        std::fs::write(machine_dir.join("daemon.replace.lock"), r#"{"pid":1001}"#).unwrap();
        let rep = discover(false, |pid| if pid == 1001 { ProcessLiveness::Alive } else { ProcessLiveness::Dead });
        assert!(rep.busy && rep.busy_reason == Some(LocalDaemonBusyReason::ReplaceLock));
        assert_eq!(serde_json::to_value(&rep).unwrap()["busyReason"], "replace_lock");

        // LaunchLock outranks ReplaceLock.
        std::fs::write(machine_dir.join("daemon.launch.lock"), r#"{"pid":1002}"#).unwrap();
        let launch = discover(false, |pid| if pid == 1001 || pid == 1002 { ProcessLiveness::Alive } else { ProcessLiveness::Dead });
        assert!(launch.busy && launch.busy_reason == Some(LocalDaemonBusyReason::LaunchLock));
        assert_eq!(serde_json::to_value(&launch).unwrap()["busyReason"], "launch_lock");

        // PidProbeError / PidAccessDenied / PidFileCorrupt / PidFileUnreadable outrank LaunchLock and ReplaceLock.
        std::fs::write(machine_dir.join("daemon.pid"), r#"{"pid":1003}"#).unwrap();
        let pid_u = discover(false, |pid| match pid {
            1003 => ProcessLiveness::Unknown,
            1001 | 1002 => ProcessLiveness::Alive,
            _ => ProcessLiveness::Dead,
        });
        assert!(pid_u.busy && !pid_u.running && pid_u.busy_reason == Some(LocalDaemonBusyReason::PidProbeError));
        assert_eq!(serde_json::to_value(&pid_u).unwrap()["busyReason"], "pid_probe_error");

        let pid_denied = discover(false, |pid| match pid {
            1003 => ProcessLiveness::AccessDenied,
            1001 | 1002 => ProcessLiveness::Alive,
            _ => ProcessLiveness::Dead,
        });
        assert!(pid_denied.busy && !pid_denied.running && pid_denied.busy_reason == Some(LocalDaemonBusyReason::PidAccessDenied));
        assert_eq!(serde_json::to_value(&pid_denied).unwrap()["busyReason"], "pid_access_denied");

        // CoarseLock outranks Pid* unknown sub-reasons, LaunchLock, and ReplaceLock.
        std::fs::write(root.join("daemons/.start.lock"), r#"{"pid":1004}"#).unwrap();
        let coarse = discover(false, |pid| match pid {
            1003 => ProcessLiveness::Unknown,
            1001 | 1002 | 1004 => ProcessLiveness::Alive,
            _ => ProcessLiveness::Dead,
        });
        assert!(coarse.busy && coarse.busy_reason == Some(LocalDaemonBusyReason::CoarseLock));
        assert_eq!(serde_json::to_value(&coarse).unwrap()["busyReason"], "coarse_lock");

        // PairInFlight outranks everything.
        let pair = discover(true, |pid| match pid {
            1003 => ProcessLiveness::Unknown,
            1001 | 1002 | 1004 => ProcessLiveness::Alive,
            _ => ProcessLiveness::Dead,
        });
        assert!(pair.busy && pair.busy_reason == Some(LocalDaemonBusyReason::PairInFlight));
        assert_eq!(serde_json::to_value(&pair).unwrap()["busyReason"], "pair_in_flight");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn malformed_pid_hint_matches_daemon_state_scanner_parity() {
        assert_eq!(malformed_pid_hint(r#"{"pid": 424242"#), Some(424242));
        assert_eq!(malformed_pid_hint("{\"pid\"\t:\n 98765, \"broken"), Some(98765));
        assert_eq!(
            malformed_pid_hint(r#"{"note":"mentions \"pid\" text","pid":"bad","pid": 54321"#),
            Some(54321)
        );
        assert_eq!(malformed_pid_hint(r#"{"pid": 0}"#), None);
        assert_eq!(malformed_pid_hint(r#"{"pid": 1}"#), None);
        // Matches JS regex first-match semantics: first `"pid": 1` invalid -> None.
        assert_eq!(malformed_pid_hint(r#"{"pid": 1, "pid": 4242}"#), None);
        assert_eq!(malformed_pid_hint(r#"{"pid": 2147483648}"#), None);
        assert_eq!(malformed_pid_hint(r#"{"pid": 99999999999999999999}"#), None);
        assert_eq!(malformed_pid_hint(r#"{"pid": -5}"#), None);
        assert_eq!(malformed_pid_hint(""), None);
        assert_eq!(malformed_pid_hint("corrupt-garbage"), None);
    }

    #[test]
    fn aged_vs_young_corrupt_locks_pid_hints_unsafe_files_and_fail_closed_pid_and_cleanup() {
        let root = make_temp_dir("corrupt-locks");
        let id = "cm_corrupt01";
        write_cred(
            &root,
            id,
            r#"{"schemaVersion":1,"credential":"cmk_secret_k","machineId":"cm_corrupt01","ownerUserId":"u_alice","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        );
        let machine_dir = root.join("daemons").join(id);
        std::fs::create_dir_all(&machine_dir).unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(60);

        let discover_one = |probe: fn(u32) -> ProcessLiveness| match discover_local_daemons_with(
            Some(&root),
            PROD_SERVER,
            PROD_WS,
            false,
            probe,
        ) {
            LocalDaemonDiscoveryOutcome::Known(d) => d.machines.into_iter().next().unwrap(),
            other => panic!("expected Known, got {other:?}"),
        };

        // 1) All 3 lock files: young (< 2s) and future-mtime corrupt/0-byte/missing-pid fail closed;
        //    aged (>= 2s) corrupt/0-byte/missing-pid recover as Dead so plan_local_daemon_start is Ready.
        let lock_cases = [
            (root.join("daemons/.start.lock"), LocalDaemonBusyReason::CoarseLock),
            (machine_dir.join("daemon.launch.lock"), LocalDaemonBusyReason::LaunchLock),
            (machine_dir.join("daemon.replace.lock"), LocalDaemonBusyReason::ReplaceLock),
        ];
        for (lock_path, expected_reason) in &lock_cases {
            for payload in ["", "{truncated", r#"{"machineId":"cm_corrupt01"}"#, r#"{"pid":0}"#, r#"{"pid":1}"#] {
                std::fs::write(lock_path, payload).unwrap();
                let young = discover_one(|_| ProcessLiveness::Dead);
                assert!(young.busy && young.busy_reason == Some(*expected_reason), "young {lock_path:?} {payload:?}");

                set_file_mtime(lock_path, future);
                let skewed = discover_one(|_| ProcessLiveness::Dead);
                assert!(skewed.busy && skewed.busy_reason == Some(*expected_reason), "future {lock_path:?} {payload:?}");

                set_file_mtime(lock_path, past);
                let aged = discover_one(|_| ProcessLiveness::Dead);
                assert!(!aged.busy && aged.busy_reason.is_none(), "aged {lock_path:?} {payload:?}");
                assert!(matches!(
                    plan_local_daemon_start(&[aged], id, &root, Some("u_alice")).unwrap(),
                    LocalStartPlan::Ready(_)
                ));
            }

            // Aged corrupt lock with `"pid"` hint: Alive / Unknown stay busy, Dead recovers.
            std::fs::write(lock_path, r#"{"pid": 77777, "truncated"#).unwrap();
            set_file_mtime(lock_path, past);
            let hint_alive = discover_one(|pid| if pid == 77777 { ProcessLiveness::Alive } else { ProcessLiveness::Dead });
            assert!(hint_alive.busy && hint_alive.busy_reason == Some(*expected_reason));
            let hint_unknown = discover_one(|pid| if pid == 77777 { ProcessLiveness::Unknown } else { ProcessLiveness::Dead });
            assert!(hint_unknown.busy && hint_unknown.busy_reason == Some(*expected_reason));
            let hint_dead = discover_one(|_| ProcessLiveness::Dead);
            assert!(!hint_dead.busy && hint_dead.busy_reason.is_none());

            // Aged oversized (> 16 KiB) lock stays fail-closed.
            std::fs::write(lock_path, vec![b' '; (MAX_METADATA_FILE_BYTES as usize) + 1]).unwrap();
            set_file_mtime(lock_path, past);
            let oversized = discover_one(|_| ProcessLiveness::Dead);
            assert!(oversized.busy && oversized.busy_reason == Some(*expected_reason));

            // Aged non-UTF-8 unreadable lock stays fail-closed.
            std::fs::write(lock_path, [0xffu8, 0xfe, 0xfd]).unwrap();
            set_file_mtime(lock_path, past);
            let non_utf8 = discover_one(|_| ProcessLiveness::Dead);
            assert!(non_utf8.busy && non_utf8.busy_reason == Some(*expected_reason));

            std::fs::remove_file(lock_path).unwrap();

            // Aged symlink pointing to an aged empty file stays fail-closed.
            #[cfg(unix)]
            {
                let target = root.join("aged-symlink-target.txt");
                std::fs::write(&target, "").unwrap();
                set_file_mtime(&target, past);
                std::os::unix::fs::symlink(&target, lock_path).unwrap();
                let sym = discover_one(|_| ProcessLiveness::Dead);
                assert!(sym.busy && sym.busy_reason == Some(*expected_reason));
                std::fs::remove_file(lock_path).unwrap();
                let _ = std::fs::remove_file(&target);
            }

            // Non-regular directory at lock path stays fail-closed.
            std::fs::create_dir(lock_path).unwrap();
            let dir_lock = discover_one(|_| ProcessLiveness::Dead);
            assert!(dir_lock.busy && dir_lock.busy_reason == Some(*expected_reason));
            std::fs::remove_dir(lock_path).unwrap();
        }

        // 2) daemon.pid: young (< 15s) corrupt/0-byte/missing-pid stay fail-closed (PidFileCorrupt);
        //    aged (>= 15s) corrupt/0-byte/missing-pid with no live hint recover in discovery;
        //    aged live/unknown/access-denied hint & unreadable/oversized/symlink stay fail-closed.
        let pid_path = machine_dir.join("daemon.pid");
        let aged_pid_past = std::time::SystemTime::now() - std::time::Duration::from_secs(20);
        for payload in ["", "{corrupt", r#"{"machineId":"cm_corrupt01"}"#] {
            std::fs::write(&pid_path, payload).unwrap();
            set_file_mtime(&pid_path, past);
            let young_m = discover_one(|_| ProcessLiveness::Dead);
            assert!(!young_m.running && young_m.busy && young_m.busy_reason == Some(LocalDaemonBusyReason::PidFileCorrupt));
            assert_eq!(plan_local_daemon_start(&[young_m], id, &root, Some("u_alice")).unwrap(), LocalStartPlan::Busy);

            set_file_mtime(&pid_path, aged_pid_past);
            let aged_m = discover_one(|_| ProcessLiveness::Dead);
            assert!(!aged_m.running && !aged_m.busy && aged_m.busy_reason.is_none());
            assert!(matches!(plan_local_daemon_start(&[aged_m], id, &root, Some("u_alice")).unwrap(), LocalStartPlan::Ready(_)));
        }
        std::fs::write(&pid_path, r#"{"pid": 77777, "truncated"#).unwrap();
        set_file_mtime(&pid_path, aged_pid_past);
        assert_eq!(discover_one(|_| ProcessLiveness::Alive).busy_reason, Some(LocalDaemonBusyReason::PidFileCorrupt));
        assert_eq!(discover_one(|_| ProcessLiveness::AccessDenied).busy_reason, Some(LocalDaemonBusyReason::PidAccessDenied));
        assert_eq!(discover_one(|_| ProcessLiveness::Unknown).busy_reason, Some(LocalDaemonBusyReason::PidProbeError));
        assert_eq!(discover_one(|_| ProcessLiveness::Dead).busy_reason, None);

        std::fs::write(&pid_path, [0xffu8, 0xfe, 0xfd]).unwrap();
        set_file_mtime(&pid_path, aged_pid_past);
        assert_eq!(discover_one(|_| ProcessLiveness::Dead).busy_reason, Some(LocalDaemonBusyReason::PidFileUnreadable));

        std::fs::write(&pid_path, r#"{"pid": 88888}"#).unwrap();
        set_file_mtime(&pid_path, aged_pid_past);
        let pid_denied = discover_one(|_| ProcessLiveness::AccessDenied);
        assert!(!pid_denied.running && pid_denied.busy && pid_denied.busy_reason == Some(LocalDaemonBusyReason::PidAccessDenied));
        let pid_err = discover_one(|_| ProcessLiveness::Unknown);
        assert!(!pid_err.running && pid_err.busy && pid_err.busy_reason == Some(LocalDaemonBusyReason::PidProbeError));
        std::fs::remove_file(&pid_path).unwrap();

        // 3) cleanup_deleted_local_machine MUST stay strictly fail-closed on EVERY PidUnknown sub-reason
        //    (FileCorrupt even when aged >= 20s, AccessDenied, ProbeError, FileUnreadable) & aged corrupt locks.
        std::fs::write(machine_dir.join("state.json"), b"keep").unwrap();
        for payload in ["", "{corrupt"] {
            std::fs::write(machine_dir.join("daemon.launch.lock"), payload).unwrap();
            set_file_mtime(&machine_dir.join("daemon.launch.lock"), past);
            assert_eq!(
                cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(),
                DeletedLocalMachineCleanupOutcome::SkippedRunning
            );
            assert!(machine_dir.join("daemon.launch.lock").exists());
            assert!(root.join(format!("daemons/{id}.credential.json")).exists());
            std::fs::remove_file(machine_dir.join("daemon.launch.lock")).unwrap();

            std::fs::write(machine_dir.join("daemon.replace.lock"), payload).unwrap();
            set_file_mtime(&machine_dir.join("daemon.replace.lock"), aged_pid_past);
            assert_eq!(
                cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(),
                DeletedLocalMachineCleanupOutcome::UnknownLiveness
            );
            assert!(root.join(format!("daemons/{id}.credential.json")).exists());
            std::fs::remove_file(machine_dir.join("daemon.replace.lock")).unwrap();

            std::fs::write(&pid_path, payload).unwrap();
            set_file_mtime(&pid_path, aged_pid_past);
            assert_eq!(
                cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(),
                DeletedLocalMachineCleanupOutcome::UnknownLiveness
            );
            assert!(root.join(format!("daemons/{id}.credential.json")).exists());
            std::fs::remove_file(&pid_path).unwrap();
        }
        // Explicit fail-closed guard on AccessDenied, ProbeError, and FileUnreadable (non-UTF-8 / oversized).
        std::fs::write(&pid_path, r#"{"pid": 88888}"#).unwrap();
        for probe_outcome in [ProcessLiveness::AccessDenied, ProcessLiveness::Unknown] {
            assert_eq!(
                cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| probe_outcome).unwrap(),
                DeletedLocalMachineCleanupOutcome::UnknownLiveness
            );
            assert!(root.join(format!("daemons/{id}.credential.json")).exists());
        }
        std::fs::write(&pid_path, [0xffu8, 0xfe, 0xfd]).unwrap();
        set_file_mtime(&pid_path, aged_pid_past);
        assert_eq!(
            cleanup_deleted_local_machine_with(&root, id, "u_alice", PROD_SERVER, PROD_WS, |_| ProcessLiveness::Dead).unwrap(),
            DeletedLocalMachineCleanupOutcome::UnknownLiveness
        );
        assert!(root.join(format!("daemons/{id}.credential.json")).exists());
        std::fs::remove_file(&pid_path).unwrap();

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn serializes_local_daemon_start_result_error_code_and_maps_ipc_errors() {
        let started: LocalDaemonStartResult = LocalDaemonStartOutcome::Started {
            message: "This computer is connected.".into(),
            boot_timing: None,
        }
        .into();
        let started_json = serde_json::to_value(&started).unwrap();
        assert!(started_json.get("errorCode").is_none());
        assert_eq!(started_json["message"], "This computer is connected.");

        let busy: LocalDaemonStartResult = LocalDaemonStartOutcome::Busy {
            message: "Already pairing.".into(),
        }
        .into();
        let busy_json = serde_json::to_value(&busy).unwrap();
        assert_eq!(busy_json["errorCode"], "daemon_busy");
        assert_eq!(busy_json["message"], "Already pairing.");

        let failed: LocalDaemonStartResult =
            LocalDaemonStartOutcome::failed("Data dir missing", "data_dir_unavailable", false).into();
        let failed_json = serde_json::to_value(&failed).unwrap();
        assert_eq!(failed_json["errorCode"], "data_dir_unavailable");
        assert_eq!(failed_json["message"], "Data dir missing");

        assert_eq!(map_local_machine_error("untrusted_caller").code, "untrusted_caller");
        assert_eq!(
            map_local_machine_error("invalid Community machine identity").code,
            "invalid_machine_id"
        );
        assert_eq!(
            map_local_machine_error("[account_switched] active account changed").code,
            "account_switched"
        );
        assert_eq!(
            map_local_machine_error("Alook local data folder is unavailable.").code,
            "data_dir_unavailable"
        );
    }
}
