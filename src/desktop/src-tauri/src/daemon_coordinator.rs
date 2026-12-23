use crate::daemon_commands::{
    daemon_endpoints_for, daemon_failure_message, resolve_environment,
    spawn_detached_managed_process, DaemonRuntimeCapability,
};
use crate::daemon_local_machines::{inspect_local_daemon_machines_in, is_process_alive};
use crate::daemon_manifest::{
    compare_managed_semver, managed_semver_gte, select_node_runtime_target,
    verify_signed_daemon_manifest, ManagedReleaseChannel, PreparedStreamVerifier,
    SignedDaemonManifest, DAEMON_MINISIGN_PUBLIC_KEYS, DEFAULT_RELEASE_BASE_URL,
    MANIFEST_MAX_BYTES, MINISIG_MAX_BYTES,
};
use crate::daemon_pair_guard::{
    evaluate_pair_confirmation, resolve_existing_paired_daemons, PairConfirmationPolicy,
};
use crate::local_bridge::{
    active_account_user_id, ensure_active_account_unchanged, resolve_daemon_data_dir,
    set_active_account_user_id,
};
use crate::local_bridge_work::LocalBridgeWorkState;
use crate::managed_runtime::{
    build_no_redirect_http_client, detect_windows_arm64_host, download_verified_file,
    ensure_private_daemon_data_dirs, ensure_private_dir, extract_managed_slot_targz_to_staging,
    extract_minimal_node_targz_to_staging, extract_minimal_node_zip_to_staging, fetch_small_text,
    managed_node_args_for_entry, managed_node_dir, managed_slot_dir, managed_staging_dir,
    publish_staged_managed_node, publish_staged_managed_slot, read_managed_current_pointer,
    resolve_default_managed_root, resolve_short_path_if_available, sanitize_managed_daemon_env,
    with_managed_current_lock, write_managed_current_pointer, ManagedCurrentPointer,
    VerifiedDownloadSpec, ALOOK_DAEMON_SLOT_ID_ENV, ALOOK_MANAGED_ROOT_ENV,
    ALOOK_RELEASE_BASE_URL_ENV, ALOOK_RELEASE_CHANNEL_ENV, NODE_MAX_COMPRESSED_BYTES,
    SLOT_MAX_COMPRESSED_BYTES,
};
#[cfg(windows)]
use crate::managed_runtime::install_and_verify_windows_cli_shim;
#[cfg(not(windows))]
use crate::managed_runtime::install_posix_cli_wrapper;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State, WebviewWindow};

const RECEIPT_POLL_TIMEOUT: Duration = Duration::from_secs(12);
const RECEIPT_POLL_INTERVAL: Duration = Duration::from_millis(100);
/// Shares `DAEMON_PAIR_TIMEOUT` (60s) as single source of truth, aligned below Web's 75s ceiling.
const DAEMON_START_TIMEOUT: Duration = crate::daemon_commands::DAEMON_PAIR_TIMEOUT;
const SLOT_HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_MANAGED_NODE_VERSION_LABEL: &str = "v22.24.0";

const MACOS_HELPER_ENV: &str = "ALOOK_COMPUTER_MACOS_HELPER";
const HELPER_DISABLED_ENV: &str = "ALOOK_COMPUTER_HELPER_DISABLED";
const EXTERNAL_HELPER_ENV_EXACT: &[&str] = &[
    "ALOOK_COMPUTER_MACOS_HELPER",
    "ALOOK_COMPUTER_WINDOWS_HELPER",
    "ALOOK_COMPUTER_LINUX_HELPER",
];

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoPairEligibility {
    pub eligible: bool,
    pub pair_guard_blocked: bool,
    pub pair_in_progress: bool,
    pub has_owned_local_machine: bool,
    pub manual_stop_suppressed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DaemonStartupReceipt {
    pub(crate) schema_version: u32,
    pub(crate) phase: String,
    pub(crate) machine_id: String,
    #[serde(default)]
    pub(crate) owner_user_id: Option<String>,
    pub(crate) pid: u32,
    pub(crate) install_source: String,
    pub(crate) daemon_version: String,
    #[serde(default)]
    pub(crate) error: Option<DaemonStartupReceiptError>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DaemonStartupReceiptError {
    pub(crate) error_class: String,
    pub(crate) error: String,
}

#[derive(Clone, Debug)]
pub(crate) struct ManagedLaunchPaths {
    pub(crate) managed_root: PathBuf,
    pub(crate) node_bin: PathBuf,
    pub(crate) node_version: String,
    pub(crate) slot_id: String,
    pub(crate) cli_entry: PathBuf,
    pub(crate) alook_cli: Option<PathBuf>,
    pub(crate) channel: ManagedReleaseChannel,
    pub(crate) from_cache: bool,
}

#[derive(Default)]
struct CoordinatorRuntimeInner {
    phase: String,
    last_error: Option<String>,
}

pub struct DaemonCoordinatorState {
    inner: Mutex<CoordinatorRuntimeInner>,
    background_upgrade_lock: Arc<tokio::sync::Mutex<()>>,
}

impl Default for DaemonCoordinatorState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(CoordinatorRuntimeInner {
                phase: "idle".to_string(),
                last_error: None,
            }),
            background_upgrade_lock: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

impl DaemonCoordinatorState {
    pub(crate) fn set_phase(&self, phase: &str, last_error: Option<String>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.phase = phase.to_string();
            guard.last_error = last_error;
        }
    }

    pub(crate) fn background_upgrade_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        self.background_upgrade_lock.clone()
    }
}

fn fallback_background_upgrade_lock() -> Arc<tokio::sync::Mutex<()>> {
    static LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
    LOCK.get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

fn random_hex(num_bytes: usize) -> String {
    let mut buf = vec![0u8; num_bytes];
    let _ = getrandom::fill(&mut buf);
    let mut out = String::with_capacity(num_bytes * 2);
    for b in buf {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub(crate) fn evaluate_auto_pair_eligibility_in(
    data_dir: &Path,
    owner_user_id: &str,
    server_url: &str,
    ws_url: &str,
) -> AutoPairEligibility {
    let existing_discovery = resolve_existing_paired_daemons(Some(data_dir));
    let pair_guard_blocked = matches!(
        evaluate_pair_confirmation(&existing_discovery, None),
        PairConfirmationPolicy::RequireNativeConfirmation { .. }
    );

    let pair_in_progress =
        crate::daemon_commands::DAEMON_PAIR_IN_FLIGHT.load(std::sync::atomic::Ordering::SeqCst);
    let local_machines = inspect_local_daemon_machines_in(data_dir, server_url, ws_url, false);
    let has_owned_local_machine = local_machines
        .iter()
        .any(|m| m.owner_user_id.as_deref() == Some(owner_user_id));

    let eligible = !pair_guard_blocked && !pair_in_progress && !has_owned_local_machine;

    AutoPairEligibility {
        eligible,
        pair_guard_blocked,
        pair_in_progress,
        has_owned_local_machine,
        manual_stop_suppressed: false,
    }
}

pub(crate) fn resolve_release_channel() -> ManagedReleaseChannel {
    if let Ok(raw) = std::env::var(ALOOK_RELEASE_CHANNEL_ENV) {
        if raw.trim().eq_ignore_ascii_case("prerelease") {
            return ManagedReleaseChannel::Prerelease;
        }
        if raw.trim().eq_ignore_ascii_case("stable") {
            return ManagedReleaseChannel::Stable;
        }
    }
    if env!("CARGO_PKG_VERSION").contains('-') {
        ManagedReleaseChannel::Prerelease
    } else {
        ManagedReleaseChannel::Stable
    }
}

fn resolve_release_base_url() -> (String, bool) {
    if let Ok(raw) = std::env::var(ALOOK_RELEASE_BASE_URL_ENV) {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            let allow_local = trimmed.starts_with("http://127.0.0.1")
                || trimmed.starts_with("http://localhost");
            return (trimmed.to_string(), allow_local);
        }
    }
    (DEFAULT_RELEASE_BASE_URL.to_string(), false)
}

/// Strip any external `ALOOK_COMPUTER_HELPER*` / `ALOOK_COMPUTER_*_HELPER` env vars in managed
/// mode, and on macOS pass EITHER the Team-ID-verified bundled helper path OR
/// `ALOOK_COMPUTER_HELPER_DISABLED=1` so the daemon never falls back to an unverified app bundle.
pub(crate) fn apply_managed_computer_helper_env(
    env_entries: &mut Vec<(String, String)>,
    is_macos: bool,
    verified_macos_helper: Option<&Path>,
) {
    env_entries.retain(|(key, _)| {
        let upper = key.to_ascii_uppercase();
        !upper.starts_with("ALOOK_COMPUTER_HELPER")
            && !EXTERNAL_HELPER_ENV_EXACT.contains(&upper.as_str())
    });
    if is_macos {
        if let Some(helper) = verified_macos_helper {
            env_entries.push((
                MACOS_HELPER_ENV.to_string(),
                helper.to_string_lossy().into_owned(),
            ));
        } else {
            env_entries.push((HELPER_DISABLED_ENV.to_string(), "1".to_string()));
        }
    }
}

fn slot_meets_security_floor(slot_version: &str, min_security_version: &str) -> bool {
    managed_semver_gte(slot_version, min_security_version).unwrap_or(false)
}

fn is_regular_non_symlink_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| !meta.file_type().is_symlink() && meta.is_file())
        .unwrap_or(false)
}

pub(crate) fn resolve_existing_managed_launch_checked(
    managed_root: &Path,
    bypass_cached_slot: bool,
) -> Option<ManagedLaunchPaths> {
    if bypass_cached_slot {
        return None;
    }
    let pointer = read_managed_current_pointer(managed_root).ok().flatten()?;
    let node_version = pointer.node_version?.trim().trim_start_matches('v').to_string();
    let node_dir = managed_node_dir(managed_root, &node_version).ok()?;
    let node_bin = if cfg!(windows) {
        node_dir.join("node.exe")
    } else {
        node_dir.join("bin").join("node")
    };
    if !is_regular_non_symlink_file(&node_bin) {
        return None;
    }

    let (slot_id, cli_entry) = {
        let primary_dir = managed_slot_dir(managed_root, &pointer.current_slot).ok()?;
        let primary_entry = primary_dir.join("dist").join("cli").join("index.js");
        if slot_meets_security_floor(&pointer.current_slot, &pointer.min_security_version)
            && is_regular_non_symlink_file(&primary_entry)
        {
            (pointer.current_slot, primary_entry)
        } else if let Some(prev) = pointer.previous_slot {
            if !slot_meets_security_floor(&prev, &pointer.min_security_version) {
                return None;
            }
            let prev_dir = managed_slot_dir(managed_root, &prev).ok()?;
            let prev_entry = prev_dir.join("dist").join("cli").join("index.js");
            if is_regular_non_symlink_file(&prev_entry) {
                (prev, prev_entry)
            } else {
                return None;
            }
        } else {
            return None;
        }
    };

    let alook_cli = ensure_cli_wrapper_path(managed_root).ok();
    Some(ManagedLaunchPaths {
        managed_root: managed_root.to_path_buf(),
        node_bin,
        node_version,
        slot_id,
        cli_entry,
        alook_cli,
        channel: resolve_release_channel(),
        from_cache: true,
    })
}

fn resolve_existing_managed_launch(managed_root: &Path) -> Option<ManagedLaunchPaths> {
    resolve_existing_managed_launch_checked(managed_root, false)
}

fn ensure_cli_wrapper_path(managed_root: &Path) -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                let bundled = exe_dir.join("alook-cli-shim.exe");
                if bundled.is_file() {
                    let deployed = install_and_verify_windows_cli_shim(&bundled, managed_root)?;
                    return Ok(resolve_short_path_if_available(&deployed));
                }
            }
        }
        let existing = managed_root.join("bin").join("alook.exe");
        if existing.is_file() {
            return Ok(resolve_short_path_if_available(&existing));
        }
        Err("alook-cli-shim.exe not bundled in current installation".to_string())
    }
    #[cfg(not(windows))]
    {
        let wrapper = install_posix_cli_wrapper(managed_root)?;
        Ok(resolve_short_path_if_available(&wrapper))
    }
}

pub(crate) fn should_apply_slot_upgrade(
    current: &ManagedCurrentPointer,
    manifest: &SignedDaemonManifest,
) -> bool {
    // Mandatory security floor upgrade if active slot fell below the new minSecurityVersion.
    if !slot_meets_security_floor(&current.current_slot, &manifest.daemon.min_security_version) {
        return true;
    }
    if matches!(
        compare_managed_semver(&manifest.daemon.version, &current.current_slot),
        Ok(CmpOrdering::Greater)
    ) {
        return true;
    }
    if let Some(node_rt) = manifest.node_runtime.as_ref() {
        let candidate_node = node_rt.version.trim().trim_start_matches('v');
        let current_node = current
            .node_version
            .as_deref()
            .map(|v| v.trim().trim_start_matches('v'));
        if current_node != Some(candidate_node)
            && current_node.is_none_or(|cur| {
                matches!(
                    compare_managed_semver(candidate_node, cur),
                    Ok(CmpOrdering::Greater)
                )
            })
        {
            return true;
        }
    }
    false
}

fn should_persist_manifest_metadata(
    current: &ManagedCurrentPointer,
    manifest: &SignedDaemonManifest,
    manifest_timestamp: u64,
) -> bool {
    if matches!(
        compare_managed_semver(&manifest.daemon.min_security_version, &current.min_security_version),
        Ok(CmpOrdering::Greater)
    ) {
        return true;
    }
    if manifest_timestamp > current.highest_manifest_timestamp {
        return true;
    }
    if let Some(prev) = current.previous_slot.as_deref() {
        if !slot_meets_security_floor(prev, &manifest.daemon.min_security_version) {
            return true;
        }
    }
    false
}

fn max_semver_floor(existing: &str, candidate: &str) -> String {
    if matches!(
        compare_managed_semver(existing, candidate),
        Ok(CmpOrdering::Greater)
    ) {
        existing.to_string()
    } else {
        candidate.to_string()
    }
}

pub(crate) fn persist_manifest_security_floor(
    managed_root: &Path,
    min_security_version: &str,
    manifest_timestamp: u64,
    published_at: &str,
) -> Result<Option<ManagedCurrentPointer>, String> {
    with_managed_current_lock(managed_root, Duration::from_secs(10), || {
        let Some(current) = read_managed_current_pointer(managed_root)? else {
            return Ok(None);
        };
        let next_min_sec = max_semver_floor(&current.min_security_version, min_security_version);
        let next_ts = current.highest_manifest_timestamp.max(manifest_timestamp);
        let next_prev = current
            .previous_slot
            .clone()
            .filter(|prev| slot_meets_security_floor(prev, &next_min_sec));

        if next_min_sec == current.min_security_version
            && next_ts == current.highest_manifest_timestamp
            && next_prev == current.previous_slot
        {
            return Ok(None);
        }

        let updated = ManagedCurrentPointer {
            schema_version: current.schema_version,
            node_version: current.node_version,
            current_slot: current.current_slot,
            previous_slot: next_prev,
            min_security_version: next_min_sec,
            highest_manifest_timestamp: next_ts,
            updated_at: published_at.to_string(),
        };
        write_managed_current_pointer(managed_root, &updated)?;
        Ok(Some(updated))
    })
}

pub(crate) fn validate_version_probe_stdout(
    stdout: &str,
    expected_version: &str,
    label: &str,
) -> Result<(), String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Err(format!("{label} health check returned empty stdout"));
    }
    if trimmed.starts_with('{') || trimmed.starts_with('[') || trimmed.contains('\n') {
        return Err(format!(
            "{label} health check returned unexpected output instead of version"
        ));
    }
    let normalized_expected = expected_version.trim().trim_start_matches('v');
    let normalized_actual = trimmed.trim_start_matches('v');
    if normalized_actual != normalized_expected {
        return Err(format!(
            "{label} health check version mismatch: expected {normalized_expected}, got {normalized_actual}"
        ));
    }
    Ok(())
}

async fn verify_node_binary_health(
    node_bin: &Path,
    expected_node_version: &str,
) -> Result<(), String> {
    if !is_regular_non_symlink_file(node_bin) {
        return Err("managed Node runtime binary is missing".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::symlink_metadata(node_bin)
            .map_err(|err| format!("failed stat on Node binary: {err}"))?
            .permissions()
            .mode();
        if mode & 0o111 == 0 {
            return Err("managed Node runtime binary is not executable".to_string());
        }
    }
    let node_bin = node_bin.to_path_buf();
    let probe_args = vec![OsString::from("--version")];
    let probe_env = sanitize_managed_daemon_env(std::env::vars());
    let output = tauri::async_runtime::spawn_blocking(move || {
        spawn_detached_managed_process(
            &node_bin,
            &probe_args,
            &probe_env,
            None,
            SLOT_HEALTH_CHECK_TIMEOUT,
            "Managed Node runtime health check timed out.".to_string(),
        )
    })
    .await
    .map_err(|err| err.to_string())??;
    if !output.success {
        return Err(format!(
            "managed Node runtime health check failed: {}",
            daemon_failure_message(&output.stdout, &output.stderr)
        ));
    }
    validate_version_probe_stdout(&output.stdout, expected_node_version, "managed Node runtime")
}

async fn verify_staged_slot_health(
    node_bin: &Path,
    cli_entry: &Path,
    expected_version: &str,
) -> Result<(), String> {
    if !is_regular_non_symlink_file(node_bin) {
        return Err("managed Node runtime binary is missing".to_string());
    }
    if !is_regular_non_symlink_file(cli_entry) {
        return Err("managed daemon entrypoint is missing".to_string());
    }
    let node_bin = node_bin.to_path_buf();
    let probe_args = managed_node_args_for_entry(cli_entry, &["--version".to_string()]);
    let probe_env = sanitize_managed_daemon_env(std::env::vars());
    let output = tauri::async_runtime::spawn_blocking(move || {
        spawn_detached_managed_process(
            &node_bin,
            &probe_args,
            &probe_env,
            None,
            SLOT_HEALTH_CHECK_TIMEOUT,
            "Managed daemon slot health check timed out.".to_string(),
        )
    })
    .await
    .map_err(|err| err.to_string())??;
    if !output.success {
        return Err(format!(
            "managed daemon slot health check failed: {}",
            daemon_failure_message(&output.stdout, &output.stderr)
        ));
    }
    validate_version_probe_stdout(&output.stdout, expected_version, "managed daemon slot")
}

pub(crate) fn commit_managed_slot_pointer_with_health<F>(
    managed_root: &Path,
    prev_ptr: Option<&ManagedCurrentPointer>,
    node_version: &str,
    new_slot_version: &str,
    min_security_version: &str,
    manifest_timestamp: u64,
    published_at: &str,
    health_check: F,
) -> Result<ManagedCurrentPointer, String>
where
    F: FnOnce() -> Result<(), String>,
{
    health_check()?;
    with_managed_current_lock(managed_root, Duration::from_secs(10), || {
        let locked_prev = read_managed_current_pointer(managed_root)?.or_else(|| prev_ptr.cloned());
        let effective_min_sec = locked_prev
            .as_ref()
            .map(|p| max_semver_floor(&p.min_security_version, min_security_version))
            .unwrap_or_else(|| min_security_version.to_string());
        let effective_ts = locked_prev
            .as_ref()
            .map(|p| p.highest_manifest_timestamp.max(manifest_timestamp))
            .unwrap_or(manifest_timestamp);
        let previous_slot = locked_prev
            .as_ref()
            .and_then(|p| {
                if p.current_slot != new_slot_version {
                    Some(p.current_slot.clone())
                } else {
                    p.previous_slot.clone()
                }
            })
            .filter(|prev| {
                prev != new_slot_version && slot_meets_security_floor(prev, &effective_min_sec)
            });
        let new_pointer = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some(node_version.to_string()),
            current_slot: new_slot_version.to_string(),
            previous_slot,
            min_security_version: effective_min_sec,
            highest_manifest_timestamp: effective_ts,
            updated_at: published_at.to_string(),
        };
        write_managed_current_pointer(managed_root, &new_pointer)?;
        Ok(new_pointer)
    })
}

async fn provision_or_upgrade_managed_runtime(
    managed_root: &Path,
    coordinator: Option<&DaemonCoordinatorState>,
    force_replace: bool,
    background_upgrade_only: bool,
) -> Result<Option<ManagedLaunchPaths>, String> {
    if !background_upgrade_only {
        if let Some(c) = coordinator {
            c.set_phase("provisioning", None);
        }
    }

    let channel = resolve_release_channel();
    let (base_url, allow_local) = resolve_release_base_url();
    let manifest_file = channel.manifest_filename();
    let manifest_url = format!("{base_url}/daemon/{manifest_file}");
    let sig_url = format!("{manifest_url}.minisig");

    let client = build_no_redirect_http_client()?;
    let manifest_bytes =
        fetch_small_text(&client, &manifest_url, MANIFEST_MAX_BYTES, allow_local).await?;
    let sig_bytes = fetch_small_text(&client, &sig_url, MINISIG_MAX_BYTES, allow_local).await?;
    let sig_text = String::from_utf8(sig_bytes)
        .map_err(|_| "manifest signature is not valid UTF-8".to_string())?;

    let prev_ptr = read_managed_current_pointer(managed_root).ok().flatten();
    let min_ts = prev_ptr.as_ref().map(|p| p.highest_manifest_timestamp);
    let min_sec = prev_ptr
        .as_ref()
        .map(|p| p.min_security_version.as_str());

    let verified = verify_signed_daemon_manifest(
        &manifest_bytes,
        &sig_text,
        channel,
        DAEMON_MINISIGN_PUBLIC_KEYS,
        min_ts,
        min_sec,
        allow_local,
    )?;

    if background_upgrade_only {
        let Some(current) = prev_ptr.as_ref() else {
            return Ok(None);
        };
        if !should_apply_slot_upgrade(current, &verified.manifest) {
            if should_persist_manifest_metadata(
                current,
                &verified.manifest,
                verified.trusted.timestamp,
            ) {
                let _ = persist_manifest_security_floor(
                    managed_root,
                    &verified.manifest.daemon.min_security_version,
                    verified.trusted.timestamp,
                    &verified.manifest.published_at,
                )?;
            }
            return Ok(None);
        }
    }

    let node_rt = verified
        .manifest
        .node_runtime
        .as_ref()
        .ok_or_else(|| "signed manifest missing nodeRuntime metadata".to_string())?;
    let is_win_arm64 = detect_windows_arm64_host();
    let (_target_key, node_target) = select_node_runtime_target(
        node_rt,
        std::env::consts::OS,
        std::env::consts::ARCH,
        is_win_arm64,
    )?;

    let staging = managed_staging_dir(managed_root);
    ensure_private_dir(&staging)?;

    // 1. Ensure Node 22 runtime binary is present and healthy (repairing corrupted Node on force_replace).
    let node_version = node_rt.version.clone();
    let node_dir = managed_node_dir(managed_root, &node_version)?;
    let is_win_node_archive = cfg!(windows) || node_target.url.ends_with(".zip");
    let expected_node_bin = if is_win_node_archive {
        node_dir.join("node.exe")
    } else {
        node_dir.join("bin").join("node")
    };
    let node_healthy = is_regular_non_symlink_file(&expected_node_bin)
        && (!force_replace
            || verify_node_binary_health(&expected_node_bin, &node_version)
                .await
                .is_ok());
    let node_bin = if node_healthy {
        expected_node_bin
    } else {
        let node_archive = download_verified_file(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &node_target.url,
                fallback_url: node_target.fallback_url.as_deref(),
                dest_dir: &staging,
                max_bytes: NODE_MAX_COMPRESSED_BYTES,
                expected_sha256: &node_target.sha256,
                minisign: None,
                allow_localhost_http: allow_local,
            },
        )
        .await?;
        let staged_node_dir = if is_win_node_archive {
            extract_minimal_node_zip_to_staging(node_archive.path(), managed_root, &node_version)?
        } else {
            extract_minimal_node_targz_to_staging(node_archive.path(), managed_root, &node_version)?
        };
        let staged_node_bin = if is_win_node_archive {
            staged_node_dir.join("node.exe")
        } else {
            staged_node_dir.join("bin").join("node")
        };
        if let Err(err) = verify_node_binary_health(&staged_node_bin, &node_version).await {
            let _ = fs::remove_dir_all(&staged_node_dir);
            return Err(err);
        }
        publish_staged_managed_node(
            &staged_node_dir,
            managed_root,
            &node_version,
            is_win_node_archive,
            force_replace,
        )?
    };

    // 2. Stage and health-probe daemon slot inside private 0700 staging dir BEFORE replacing
    // any existing slot directory so a failing health probe leaves the existing slot untouched.
    let daemon = &verified.manifest.daemon;
    let slot_dir = managed_slot_dir(managed_root, &daemon.version)?;
    let cli_entry = slot_dir.join("dist").join("cli").join("index.js");
    if force_replace || !is_regular_non_symlink_file(&cli_entry) {
        let tarball_sig_bytes =
            match fetch_small_text(&client, &daemon.sig_url, MINISIG_MAX_BYTES, allow_local).await {
                Ok(bytes) => bytes,
                Err(primary_err) => {
                    if let Some(fb_sig) = daemon.fallback_sig_url.as_deref() {
                        fetch_small_text(&client, fb_sig, MINISIG_MAX_BYTES, allow_local).await?
                    } else {
                        return Err(primary_err);
                    }
                }
            };
        let tarball_sig_text = String::from_utf8(tarball_sig_bytes)
            .map_err(|_| "tarball signature is not valid UTF-8".to_string())?;
        let tarball_name = format!("alook-daemon-{}.tar.gz", daemon.version);
        let stream_verifier = PreparedStreamVerifier::new(
            &tarball_sig_text,
            DAEMON_MINISIGN_PUBLIC_KEYS,
            Some(&tarball_name),
            Some(&daemon.version),
        )?;
        let tarball_file = download_verified_file(
            &client,
            &VerifiedDownloadSpec {
                primary_url: &daemon.url,
                fallback_url: daemon.fallback_url.as_deref(),
                dest_dir: &staging,
                max_bytes: SLOT_MAX_COMPRESSED_BYTES,
                expected_sha256: &daemon.sha256,
                minisign: Some(&stream_verifier),
                allow_localhost_http: allow_local,
            },
        )
        .await?;
        let staged_slot_dir =
            extract_managed_slot_targz_to_staging(tarball_file.path(), managed_root, &daemon.version)?;
        let staged_cli_entry = staged_slot_dir.join("dist").join("cli").join("index.js");
        if let Err(err) =
            verify_staged_slot_health(&node_bin, &staged_cli_entry, &daemon.version).await
        {
            let _ = fs::remove_dir_all(&staged_slot_dir);
            return Err(err);
        }
        publish_staged_managed_slot(&staged_slot_dir, managed_root, &daemon.version, force_replace)?;
    } else {
        verify_staged_slot_health(&node_bin, &cli_entry, &daemon.version).await?;
    }

    // 3. Atomically commit current.json under current.lock (automatic slot GC stays disabled
    // until real lease writers exist).
    commit_managed_slot_pointer_with_health(
        managed_root,
        prev_ptr.as_ref(),
        &node_version,
        &daemon.version,
        &daemon.min_security_version,
        verified.trusted.timestamp,
        &verified.manifest.published_at,
        || Ok(()),
    )?;

    let alook_cli = ensure_cli_wrapper_path(managed_root).ok();
    if !background_upgrade_only {
        if let Some(c) = coordinator {
            c.set_phase("ready", None);
        }
    }
    Ok(Some(ManagedLaunchPaths {
        managed_root: managed_root.to_path_buf(),
        node_bin,
        node_version,
        slot_id: daemon.version.clone(),
        cli_entry,
        alook_cli,
        channel,
        from_cache: false,
    }))
}

fn spawn_background_slot_upgrade_check(
    managed_root: PathBuf,
    upgrade_lock: Arc<tokio::sync::Mutex<()>>,
) {
    tokio::spawn(async move {
        let Ok(_guard) = upgrade_lock.try_lock() else {
            return;
        };
        let _ = provision_or_upgrade_managed_runtime(&managed_root, None, false, true).await;
    });
}

pub(crate) async fn ensure_managed_runtime_ready_with_options(
    managed_root: &Path,
    coordinator: Option<&DaemonCoordinatorState>,
    bypass_cached_slot: bool,
) -> Result<ManagedLaunchPaths, String> {
    if let Some(existing) = resolve_existing_managed_launch_checked(managed_root, bypass_cached_slot)
    {
        let lock = coordinator
            .map(DaemonCoordinatorState::background_upgrade_lock)
            .unwrap_or_else(fallback_background_upgrade_lock);
        spawn_background_slot_upgrade_check(managed_root.to_path_buf(), lock);
        return Ok(existing);
    }

    let lock = coordinator
        .map(DaemonCoordinatorState::background_upgrade_lock)
        .unwrap_or_else(fallback_background_upgrade_lock);
    let _guard = lock.lock().await;
    if !bypass_cached_slot {
        if let Some(existing) = resolve_existing_managed_launch(managed_root) {
            return Ok(existing);
        }
    }

    provision_or_upgrade_managed_runtime(managed_root, coordinator, bypass_cached_slot, false)
        .await?
        .ok_or_else(|| "managed runtime provisioning produced no launchable slot".to_string())
}

pub(crate) async fn ensure_managed_runtime_ready(
    managed_root: &Path,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<ManagedLaunchPaths, String> {
    ensure_managed_runtime_ready_with_options(managed_root, coordinator, false).await
}

pub(crate) fn managed_runtime_capability_snapshot() -> DaemonRuntimeCapability {
    if let Some(managed_root) = resolve_default_managed_root() {
        if let Some(existing) = resolve_existing_managed_launch(&managed_root) {
            return DaemonRuntimeCapability {
                available: true,
                reason: None,
                node_version: Some(format!("v{}", existing.node_version)),
            };
        }
        // Managed runtime can be provisioned on demand without host Node/npm.
        return DaemonRuntimeCapability {
            available: true,
            reason: None,
            node_version: Some(DEFAULT_MANAGED_NODE_VERSION_LABEL.to_string()),
        };
    }
    DaemonRuntimeCapability {
        available: false,
        reason: Some("Alook managed runtime folder is unavailable.".to_string()),
        node_version: None,
    }
}

pub(crate) fn validate_startup_receipt_at<F>(
    receipt_path: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    pid_alive: F,
) -> Result<Option<DaemonStartupReceipt>, String>
where
    F: Fn(u32) -> bool,
{
    let meta = match fs::symlink_metadata(receipt_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("failed stat on startup receipt: {err}")),
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 32 * 1024 {
        return Err("invalid startup receipt file".to_string());
    }
    let raw = match fs::read_to_string(receipt_path) {
        Ok(raw) => raw,
        Err(_) => return Ok(None),
    };
    let receipt: DaemonStartupReceipt = match serde_json::from_str(&raw) {
        Ok(parsed) => parsed,
        Err(_) => return Ok(None),
    };
    if receipt.schema_version != 1 {
        return Err(format!(
            "unsupported startup receipt schemaVersion: {}",
            receipt.schema_version
        ));
    }
    if receipt.phase == "failed" {
        let msg = receipt
            .error
            .as_ref()
            .map(|e| e.error.as_str())
            .unwrap_or("daemon startup failed");
        return Err(msg.to_string());
    }
    if receipt.phase != "bridge_up" && receipt.phase != "cloud_online" {
        return Ok(None);
    }
    if let Some(expected) = expected_machine_id {
        if receipt.machine_id != expected {
            return Err(format!(
                "startup receipt machineId mismatch: expected {expected}, got {}",
                receipt.machine_id
            ));
        }
    }
    if let Some(owner) = expected_owner {
        if receipt.owner_user_id.as_deref() != Some(owner) {
            return Err("startup receipt ownerUserId mismatch".to_string());
        }
    }
    if receipt.pid <= 1 || !pid_alive(receipt.pid) {
        return Err("startup receipt process is no longer alive".to_string());
    }
    Ok(Some(receipt))
}

async fn wait_for_startup_receipt(
    receipt_path: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
) -> Result<DaemonStartupReceipt, String> {
    let deadline = Instant::now() + RECEIPT_POLL_TIMEOUT;
    loop {
        if let Some(receipt) = validate_startup_receipt_at(
            receipt_path,
            expected_machine_id,
            expected_owner,
            is_process_alive,
        )? {
            return Ok(receipt);
        }
        if Instant::now() >= deadline {
            return Err(
                "Timed out waiting for local daemon startup receipt (bridge_up).".to_string(),
            );
        }
        tokio::time::sleep(RECEIPT_POLL_INTERVAL).await;
    }
}

fn prepare_receipt_path(data_dir: &Path) -> Result<PathBuf, String> {
    ensure_private_daemon_data_dirs(data_dir)?;
    let run_dir = data_dir.join("run");
    ensure_private_dir(&run_dir)?;
    Ok(run_dir.join(format!("start-receipt-{}.json", random_hex(12))))
}

pub(crate) fn managed_daemon_command_args(
    extra_args: &[String],
    receipt_path: &Path,
) -> Vec<String> {
    let mut full_args = extra_args.to_vec();
    full_args.extend([
        "--install-source".to_string(),
        "managed-slot".to_string(),
        "--startup-receipt".to_string(),
        receipt_path.to_string_lossy().into_owned(),
    ]);
    full_args
}

fn looks_like_broken_slot_entrypoint(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("err_module_not_found")
        || lower.contains("cannot find module")
        || lower.contains("syntaxerror")
        || lower.contains("enoent")
}

fn should_retry_cached_slot_after_spawn_error(from_cache: bool, error: &str) -> bool {
    if !from_cache {
        return false;
    }
    let lower = error.to_ascii_lowercase();
    if lower.contains("active desktop account")
        || lower.contains("expected desktop account")
        || lower.contains("belongs to a different account")
        || lower.contains("already in progress")
        || lower.contains("busy")
        || lower.contains("cancelled")
    {
        return false;
    }
    true
}

async fn run_managed_daemon_command_once(
    launch: &ManagedLaunchPaths,
    extra_args: &[String],
    stdin_payload: Option<String>,
    data_dir: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    expected_auth_generation: Option<u64>,
) -> Result<DaemonStartupReceipt, (String, bool)> {
    if let (Some(owner), Some(gen)) = (expected_owner, expected_auth_generation) {
        ensure_active_account_unchanged(owner, gen).map_err(|err| (err, false))?;
    }

    let receipt_path = prepare_receipt_path(data_dir).map_err(|err| (err, false))?;
    let full_args = managed_daemon_command_args(extra_args, &receipt_path);
    let node_args: Vec<OsString> = managed_node_args_for_entry(&launch.cli_entry, &full_args);

    let raw_env = resolve_environment()
        .await
        .unwrap_or_else(|_| std::env::vars().collect());
    let mut env_entries = sanitize_managed_daemon_env(raw_env);
    env_entries.push(("ALOOK_INSTALL_SOURCE".to_string(), "managed-slot".to_string()));
    env_entries.push((
        ALOOK_MANAGED_ROOT_ENV.to_string(),
        launch.managed_root.to_string_lossy().into_owned(),
    ));
    env_entries.push((ALOOK_DAEMON_SLOT_ID_ENV.to_string(), launch.slot_id.clone()));
    env_entries.push((
        ALOOK_RELEASE_CHANNEL_ENV.to_string(),
        launch.channel.as_str().to_string(),
    ));
    if let Some(cli_path) = launch.alook_cli.as_ref() {
        env_entries.push((
            "ALOOK_CLI".to_string(),
            cli_path.to_string_lossy().into_owned(),
        ));
    }
    #[cfg(target_os = "macos")]
    let verified_helper = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(crate::daemon_commands::resolve_bundled_computer_helper);
    #[cfg(not(target_os = "macos"))]
    let verified_helper: Option<PathBuf> = None;
    apply_managed_computer_helper_env(
        &mut env_entries,
        cfg!(target_os = "macos"),
        verified_helper.as_deref(),
    );

    if let (Some(owner), Some(gen)) = (expected_owner, expected_auth_generation) {
        ensure_active_account_unchanged(owner, gen).map_err(|err| (err, false))?;
    }

    let node_bin = launch.node_bin.clone();
    let from_cache = launch.from_cache;
    let expected_owner_owned = expected_owner.map(str::to_string);
    let spawn_res = tauri::async_runtime::spawn_blocking(move || {
        if let (Some(owner), Some(gen)) = (expected_owner_owned.as_deref(), expected_auth_generation)
        {
            ensure_active_account_unchanged(owner, gen).map_err(|err| (err, false))?;
        }
        spawn_detached_managed_process(
            &node_bin,
            &node_args,
            &env_entries,
            stdin_payload,
            DAEMON_START_TIMEOUT,
            "Couldn't connect this computer within 60 seconds. Check your network and try again."
                .to_string(),
        )
        .map_err(|err| {
            let should_retry = should_retry_cached_slot_after_spawn_error(from_cache, &err);
            (err, should_retry)
        })
    })
    .await
    .map_err(|err| (err.to_string(), false))?;

    let output = match spawn_res {
        Ok(out) => out,
        Err((err, should_retry)) => {
            let _ = fs::remove_file(&receipt_path);
            return Err((err, should_retry));
        }
    };

    if !output.success {
        let has_receipt = receipt_path.is_file();
        let broken_cached =
            launch.from_cache && !has_receipt && looks_like_broken_slot_entrypoint(&output.stderr);
        let _ = fs::remove_file(&receipt_path);
        return Err((
            daemon_failure_message(&output.stdout, &output.stderr),
            broken_cached,
        ));
    }

    let receipt =
        wait_for_startup_receipt(&receipt_path, expected_machine_id, expected_owner).await;
    let _ = fs::remove_file(&receipt_path);
    receipt.map_err(|err| (err, false))
}

pub(crate) async fn run_managed_daemon_command(
    extra_args: &[String],
    stdin_payload: Option<String>,
    data_dir: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    expected_auth_generation: Option<u64>,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, String> {
    ensure_private_daemon_data_dirs(data_dir)?;
    let managed_root = resolve_default_managed_root()
        .ok_or_else(|| "Alook managed runtime folder is unavailable.".to_string())?;
    let launch = ensure_managed_runtime_ready(&managed_root, coordinator).await?;

    match run_managed_daemon_command_once(
        &launch,
        extra_args,
        stdin_payload.clone(),
        data_dir,
        expected_machine_id,
        expected_owner,
        expected_auth_generation,
    )
    .await
    {
        Ok(receipt) => Ok(receipt),
        Err((_, true)) => {
            // Cached slot entrypoint failed before receipt -> bypass cache and re-provision fresh.
            let fresh =
                ensure_managed_runtime_ready_with_options(&managed_root, coordinator, true).await?;
            run_managed_daemon_command_once(
                &fresh,
                extra_args,
                stdin_payload,
                data_dir,
                expected_machine_id,
                expected_owner,
                expected_auth_generation,
            )
            .await
            .map_err(|(err, _)| err)
        }
        Err((err, false)) => Err(err),
    }
}

#[tauri::command]
pub async fn desktop_set_active_account(
    window: WebviewWindow,
    app: AppHandle,
    user_id: Option<String>,
    coordinator: State<'_, DaemonCoordinatorState>,
) -> Result<u64, String> {
    crate::native_command_guard::guard(&window)?;
    let generation = set_active_account_user_id(user_id);
    if let Some(work_state) = app.try_state::<LocalBridgeWorkState>() {
        work_state.on_auth_session_changed();
    }
    coordinator.set_phase("idle", None);
    Ok(generation)
}

#[tauri::command]
pub async fn daemon_auto_pair_eligibility(
    window: WebviewWindow,
) -> Result<AutoPairEligibility, String> {
    crate::native_command_guard::guard(&window)?;
    let owner_user_id = active_account_user_id()
        .ok_or_else(|| "active desktop account is required for auto-pair".to_string())?;
    let data_dir = resolve_daemon_data_dir()
        .ok_or_else(|| "Alook local data folder is unavailable.".to_string())?;
    let (server_url, ws_url) = daemon_endpoints_for(tauri::is_dev());

    Ok(evaluate_auto_pair_eligibility_in(
        &data_dir,
        &owner_user_id,
        server_url,
        ws_url,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon_manifest::{DaemonManifestArtifact, NodeRuntimeManifest};
    use std::collections::{BTreeMap, HashSet};

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "alook-coord-{label}-{}-{}",
            std::process::id(),
            random_hex(6)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_fake_node_and_slot(managed_root: &Path, node_ver: &str, slot_ver: Option<&str>) {
        let node_dir = managed_node_dir(managed_root, node_ver).unwrap();
        let node_bin = if cfg!(windows) {
            node_dir.join("node.exe")
        } else {
            node_dir.join("bin").join("node")
        };
        if let Some(parent) = node_bin.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&node_bin, b"fake-node").unwrap();
        if let Some(ver) = slot_ver {
            let entry = managed_slot_dir(managed_root, ver)
                .unwrap()
                .join("dist")
                .join("cli")
                .join("index.js");
            fs::create_dir_all(entry.parent().unwrap()).unwrap();
            fs::write(&entry, b"export {};").unwrap();
        }
    }

    #[test]
    fn auto_pair_eligibility_enforces_pair_guard_and_ownership() {
        let dir = make_temp_dir("elig");
        let (server_url, ws_url) = daemon_endpoints_for(false);

        // Clean empty state is eligible.
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: true,
                pair_guard_blocked: false,
                pair_in_progress: false,
                has_owned_local_machine: false,
                manual_stop_suppressed: false,
            }
        );

        // While daemon_pair is in flight, eligibility reports pair_in_progress=true and eligible=false,
        // clearing immediately once the guard drops.
        {
            let _guard = crate::daemon_commands::DaemonPairGuard::acquire(
                &crate::daemon_commands::DAEMON_PAIR_IN_FLIGHT,
            )
            .expect("acquire pair guard");
            assert_eq!(
                evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
                AutoPairEligibility {
                    eligible: false,
                    pair_guard_blocked: false,
                    pair_in_progress: true,
                    has_owned_local_machine: false,
                    manual_stop_suppressed: false,
                }
            );
        }
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: true,
                pair_guard_blocked: false,
                pair_in_progress: false,
                has_owned_local_machine: false,
                manual_stop_suppressed: false,
            }
        );

        // Foreign-account local machine blocks via pair_guard.
        fs::create_dir_all(dir.join("daemons")).unwrap();
        fs::write(
            dir.join("daemons/cm_foreign1.credential.json"),
            r#"{"schemaVersion":1,"credential":"cmk_foreign_secret","machineId":"cm_foreign1","ownerUserId":"u_bob","serverUrl":"https://alook.ai","wsUrl":"wss://alook.ai/api/ws/community-daemon","daemonVersion":"0.1.115"}"#,
        )
        .unwrap();
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: false,
                manual_stop_suppressed: false,
            }
        );

        // Owned local machine marks has_owned_local_machine and pair_guard_blocked.
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_bob", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: true,
                manual_stop_suppressed: false,
            }
        );

        // Legacy machine.key fails closed via pair_guard.
        fs::remove_dir_all(dir.join("daemons")).unwrap();
        fs::write(dir.join("machine.key"), "cmk_legacy_secret").unwrap();
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: false,
                manual_stop_suppressed: false,
            }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn managed_computer_helper_env_strips_external_vars_and_fails_closed_on_macos() {
        let mut env_unverified = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "ALOOK_COMPUTER_MACOS_HELPER".to_string(),
                "/tmp/evil/helper".to_string(),
            ),
            (
                "ALOOK_COMPUTER_HELPER_DISABLED".to_string(),
                "0".to_string(),
            ),
            (
                "ALOOK_COMPUTER_HELPER_EXTRA".to_string(),
                "1".to_string(),
            ),
            (
                "ALOOK_COMPUTER_WINDOWS_HELPER".to_string(),
                "C:\\evil\\helper.exe".to_string(),
            ),
            (
                "ALOOK_COMPUTER_LINUX_HELPER".to_string(),
                "/tmp/evil/linux-helper".to_string(),
            ),
        ];

        // macOS with failed verification -> strips external vars and sets ALOOK_COMPUTER_HELPER_DISABLED=1.
        apply_managed_computer_helper_env(&mut env_unverified, true, None);
        assert_eq!(
            env_unverified,
            vec![
                ("PATH".to_string(), "/usr/bin".to_string()),
                ("ALOOK_COMPUTER_HELPER_DISABLED".to_string(), "1".to_string()),
            ]
        );

        // macOS with Team-ID-verified helper -> sets ALOOK_COMPUTER_MACOS_HELPER only.
        let mut env_verified = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "ALOOK_COMPUTER_MACOS_HELPER".to_string(),
                "/tmp/untrusted".to_string(),
            ),
            (
                "ALOOK_COMPUTER_HELPER_DISABLED".to_string(),
                "1".to_string(),
            ),
        ];
        apply_managed_computer_helper_env(
            &mut env_verified,
            true,
            Some(Path::new("/Applications/Alook.app/Contents/Helpers/Alook Computer Use.app/Contents/MacOS/Alook Computer Use")),
        );
        assert_eq!(
            env_verified,
            vec![
                ("PATH".to_string(), "/usr/bin".to_string()),
                (
                    "ALOOK_COMPUTER_MACOS_HELPER".to_string(),
                    "/Applications/Alook.app/Contents/Helpers/Alook Computer Use.app/Contents/MacOS/Alook Computer Use".to_string()
                ),
            ]
        );

        // Non-macOS strips external helper overrides cleanly without adding macOS disable flag.
        let mut env_non_macos = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "ALOOK_COMPUTER_LINUX_HELPER".to_string(),
                "/tmp/evil".to_string(),
            ),
        ];
        apply_managed_computer_helper_env(&mut env_non_macos, false, None);
        assert_eq!(env_non_macos, vec![("PATH".to_string(), "/usr/bin".to_string())]);
    }

    #[test]
    fn resolve_existing_managed_launch_enforces_min_security_version_and_bypass() {
        let managed = make_temp_dir("minsec");
        write_fake_node_and_slot(&managed, "22.24.0", Some("0.1.114"));

        // current_slot missing, previous_slot (0.1.114) < min_security_version (0.1.115) -> REJECTED.
        let insecure_prev_ptr = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".to_string()),
            current_slot: "0.1.120".to_string(),
            previous_slot: Some("0.1.114".to_string()),
            min_security_version: "0.1.115".to_string(),
            highest_manifest_timestamp: 1_798_000_100,
            updated_at: "2026-12-23T00:00:00Z".to_string(),
        };
        write_managed_current_pointer(&managed, &insecure_prev_ptr).unwrap();
        assert!(resolve_existing_managed_launch_checked(&managed, false).is_none());

        // previous_slot (0.1.116) >= min_security_version (0.1.115) -> ALLOWED fallback when current is missing.
        write_fake_node_and_slot(&managed, "22.24.0", Some("0.1.116"));
        let safe_prev_ptr = ManagedCurrentPointer {
            previous_slot: Some("0.1.116".to_string()),
            ..insecure_prev_ptr.clone()
        };
        write_managed_current_pointer(&managed, &safe_prev_ptr).unwrap();
        let fallback = resolve_existing_managed_launch_checked(&managed, false).unwrap();
        assert_eq!(fallback.slot_id, "0.1.116");
        assert!(fallback.from_cache);

        // Bypassing broken cached entrypoint returns None even when files exist on disk.
        write_fake_node_and_slot(&managed, "22.24.0", Some("0.1.120"));
        let active = resolve_existing_managed_launch_checked(&managed, false).unwrap();
        assert_eq!(active.slot_id, "0.1.120");
        assert!(resolve_existing_managed_launch_checked(&managed, true).is_none());

        let _ = fs::remove_dir_all(&managed);
    }

    #[test]
    fn slot_upgrade_decision_health_gate_and_min_security_previous_pruning() {
        let managed = make_temp_dir("upgrade");
        let base_ptr = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".to_string()),
            current_slot: "0.1.120".to_string(),
            previous_slot: None,
            min_security_version: "0.1.115".to_string(),
            highest_manifest_timestamp: 1_798_000_100,
            updated_at: "2026-12-23T00:00:00Z".to_string(),
        };
        write_managed_current_pointer(&managed, &base_ptr).unwrap();

        let make_manifest = |ver: &str, min_sec: &str, node_ver: &str| SignedDaemonManifest {
            schema_version: 1,
            channel: ManagedReleaseChannel::Stable,
            published_at: "2026-12-23T01:00:00Z".to_string(),
            daemon: DaemonManifestArtifact {
                version: ver.to_string(),
                min_security_version: min_sec.to_string(),
                tag: format!("daemon-v{ver}"),
                url: format!("https://releases.alook.ai/daemon/releases/daemon-v{ver}/alook-daemon-{ver}.tar.gz"),
                fallback_url: None,
                sig_url: format!("https://releases.alook.ai/daemon/releases/daemon-v{ver}/alook-daemon-{ver}.tar.gz.minisig"),
                fallback_sig_url: None,
                sha256: "a".repeat(64),
                size_bytes: 1024,
            },
            node_runtime: Some(NodeRuntimeManifest {
                version: node_ver.to_string(),
                targets: BTreeMap::new(),
            }),
        };

        assert!(!should_apply_slot_upgrade(
            &base_ptr,
            &make_manifest("0.1.120", "0.1.115", "22.24.0")
        ));
        assert!(should_apply_slot_upgrade(
            &base_ptr,
            &make_manifest("0.1.121", "0.1.115", "22.24.0")
        ));
        assert!(should_apply_slot_upgrade(
            &base_ptr,
            &make_manifest("0.1.120", "0.1.115", "22.25.0")
        ));
        assert!(should_apply_slot_upgrade(
            &base_ptr,
            &make_manifest("0.1.120", "0.1.121", "22.24.0")
        ));

        // Failed health check leaves current.json untouched.
        let err = commit_managed_slot_pointer_with_health(
            &managed,
            Some(&base_ptr),
            "22.24.0",
            "0.1.121",
            "0.1.115",
            1_798_000_200,
            "2026-12-23T01:00:00Z",
            || Err("health check failed".to_string()),
        )
        .unwrap_err();
        assert!(err.contains("health check failed"));
        assert_eq!(
            read_managed_current_pointer(&managed).unwrap().unwrap(),
            base_ptr
        );

        // Healthy upgrade preserves previous_slot when >= new min_security_version.
        let committed = commit_managed_slot_pointer_with_health(
            &managed,
            Some(&base_ptr),
            "22.24.0",
            "0.1.121",
            "0.1.120",
            1_798_000_200,
            "2026-12-23T01:00:00Z",
            || Ok(()),
        )
        .unwrap();
        assert_eq!(committed.current_slot, "0.1.121");
        assert_eq!(committed.previous_slot.as_deref(), Some("0.1.120"));

        // Healthy security-floor bump drops insecure previous_slot (< min_security_version).
        let security_bump = commit_managed_slot_pointer_with_health(
            &managed,
            Some(&committed),
            "22.24.0",
            "0.1.122",
            "0.1.122",
            1_798_000_300,
            "2026-12-23T02:00:00Z",
            || Ok(()),
        )
        .unwrap();
        assert_eq!(security_bump.current_slot, "0.1.122");
        assert_eq!(security_bump.previous_slot, None);

        // Even when currentSlot & nodeVersion already match, raising minSecurityVersion or
        // highestManifestTimestamp persists the stricter floor and prunes disqualified previousSlot.
        let with_prev = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".to_string()),
            current_slot: "0.1.122".to_string(),
            previous_slot: Some("0.1.120".to_string()),
            min_security_version: "0.1.119".to_string(),
            highest_manifest_timestamp: 1_798_000_300,
            updated_at: "2026-12-23T02:00:00Z".to_string(),
        };
        write_managed_current_pointer(&managed, &with_prev).unwrap();
        let same_ver_stricter_floor = make_manifest("0.1.122", "0.1.121", "22.24.0");
        assert!(!should_apply_slot_upgrade(&with_prev, &same_ver_stricter_floor));
        assert!(should_persist_manifest_metadata(
            &with_prev,
            &same_ver_stricter_floor,
            1_798_000_400
        ));
        let persisted = persist_manifest_security_floor(
            &managed,
            "0.1.121",
            1_798_000_400,
            "2026-12-23T03:00:00Z",
        )
        .unwrap()
        .unwrap();
        assert_eq!(persisted.current_slot, "0.1.122");
        assert_eq!(persisted.min_security_version, "0.1.121");
        assert_eq!(persisted.highest_manifest_timestamp, 1_798_000_400);
        assert_eq!(persisted.previous_slot, None);
        assert_eq!(
            read_managed_current_pointer(&managed).unwrap().unwrap(),
            persisted
        );

        let _ = fs::remove_dir_all(&managed);
    }

    #[test]
    fn version_probe_accepts_exact_version_and_rejects_json_envelopes_or_mismatches() {
        assert!(validate_version_probe_stdout("0.1.115\n", "0.1.115", "slot").is_ok());
        assert!(validate_version_probe_stdout("v0.1.115\r\n", "0.1.115", "slot").is_ok());
        assert!(validate_version_probe_stdout("v22.24.0\n", "22.24.0", "node").is_ok());
        assert!(validate_version_probe_stdout("", "0.1.115", "slot").is_err());
        assert!(
            validate_version_probe_stdout(r#"{"error":"unknown option --version"}"#, "0.1.115", "slot")
                .is_err()
        );
        assert!(validate_version_probe_stdout("0.1.114\n", "0.1.115", "slot").is_err());
        assert!(validate_version_probe_stdout("0.1.115\nextra\n", "0.1.115", "slot").is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn verify_node_binary_health_rejects_non_executable_or_corrupt_binary() {
        use std::os::unix::fs::PermissionsExt;

        let dir = make_temp_dir("node-health");
        let bin = dir.join("node");

        // Non-executable binary fails closed.
        fs::write(&bin, "#!/bin/sh\necho v22.24.0\n").unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(verify_node_binary_health(&bin, "22.24.0").await.is_err());

        // Executable returning wrong version / JSON error fails closed.
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(verify_node_binary_health(&bin, "22.24.0").await.is_ok());
        assert!(verify_node_binary_health(&bin, "22.25.0").await.is_err());

        fs::write(&bin, "#!/bin/sh\necho '{\"error\":\"corrupt\"}'\n").unwrap();
        assert!(verify_node_binary_health(&bin, "22.24.0").await.is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spawn_error_cache_bypass_skips_auth_owner_and_busy_failures() {
        for non_runtime_err in [
            "active desktop account changed",
            "active desktop account is required",
            "expected desktop account generation is required",
            "This machine belongs to a different account.",
            "A connection request is already in progress.",
            "resource busy",
            "Connection cancelled.",
        ] {
            assert!(
                !should_retry_cached_slot_after_spawn_error(true, non_runtime_err),
                "should not force_replace on `{non_runtime_err}`"
            );
        }

        for runtime_err in [
            "No such file or directory (os error 2)",
            "Permission denied (os error 13)",
            "failed executing managed Node binary",
        ] {
            assert!(
                should_retry_cached_slot_after_spawn_error(true, runtime_err),
                "should force_replace on genuine cached runtime error `{runtime_err}`"
            );
            assert!(
                !should_retry_cached_slot_after_spawn_error(false, runtime_err),
                "should not force_replace when launch was already freshly provisioned"
            );
        }
    }

    #[test]
    fn validates_startup_receipt_phases_owner_machine_and_liveness() {
        let dir = make_temp_dir("receipt");
        let path = dir.join("receipt.json");

        // Intermediate accepted phase returns Ok(None) (keep polling).
        fs::write(
            &path,
            r#"{"schemaVersion":1,"phase":"accepted","machineId":"cm_12345678","ownerUserId":"u_alice","pid":4242,"installSource":"managed-slot","daemonVersion":"0.1.115"}"#,
        )
        .unwrap();
        assert_eq!(
            validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_alice"), |_| true)
                .unwrap(),
            None
        );

        // bridge_up with matching machine/owner + alive PID succeeds.
        fs::write(
            &path,
            r#"{"schemaVersion":1,"phase":"bridge_up","machineId":"cm_12345678","ownerUserId":"u_alice","pid":4242,"installSource":"managed-slot","daemonVersion":"0.1.115"}"#,
        )
        .unwrap();
        let ok = validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_alice"), |pid| {
            pid == 4242
        })
        .unwrap()
        .unwrap();
        assert_eq!(ok.phase, "bridge_up");

        // Mismatched owner or dead PID fails closed.
        assert!(validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_bob"), |_| true)
            .is_err());
        assert!(
            validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_alice"), |_| false)
                .is_err()
        );

        // failed phase surfaces structured error.
        fs::write(
            &path,
            r#"{"schemaVersion":1,"phase":"failed","machineId":"cm_12345678","ownerUserId":"u_alice","pid":4242,"installSource":"managed-slot","daemonVersion":"0.1.115","error":{"errorClass":"AuthError","error":"pairing token expired"}}"#,
        )
        .unwrap();
        let err = validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_alice"), |_| true)
            .unwrap_err();
        assert!(err.contains("pairing token expired"));

        let _ = fs::remove_dir_all(&dir);
    }

    fn extract_commander_subcommand_flags(source: &str, subcommand: &str) -> HashSet<String> {
        let marker = format!(r#"silentCommand(daemon, "{subcommand}""#);
        let start = source
            .find(&marker)
            .unwrap_or_else(|| panic!("missing Commander subcommand {subcommand}"));
        let after = &source[start..];
        let end = after
            .find(".action(")
            .unwrap_or_else(|| panic!("missing .action( for subcommand {subcommand}"));
        let header = &after[..end];
        let mut flags = HashSet::new();
        for needle in [".option(\"", ".requiredOption(\""] {
            let mut rest = header;
            while let Some(idx) = rest.find(needle) {
                rest = &rest[idx + needle.len()..];
                let Some(quote_end) = rest.find('"') else {
                    break;
                };
                let spec = &rest[..quote_end];
                if let Some(flag) = spec.split_whitespace().next() {
                    if flag.starts_with("--") {
                        flags.insert(flag.to_string());
                    }
                }
                rest = &rest[quote_end + 1..];
            }
        }
        flags
    }

    fn collect_emitted_long_flags(args: &[String]) -> (String, Vec<String>) {
        assert!(
            args.len() >= 2 && args[0] == "daemon",
            "expected args starting with `daemon <subcommand>`, got {args:?}"
        );
        let subcommand = args[1].clone();
        let flags = args[2..]
            .iter()
            .filter_map(|arg| {
                if arg.starts_with("--") {
                    Some(arg.split('=').next().unwrap_or(arg).to_string())
                } else {
                    None
                }
            })
            .collect();
        (subcommand, flags)
    }

    #[test]
    fn rust_emitted_daemon_cli_flags_match_commander_declarations() {
        let cli_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../daemon/src/cli/cli-daemon-commands.ts");
        let source = fs::read_to_string(&cli_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", cli_path.display()));
        let start_flags = extract_commander_subcommand_flags(&source, "start");
        let reconnect_flags = extract_commander_subcommand_flags(&source, "reconnect");

        let receipt_path = Path::new("/tmp/alook-data/run/start-receipt-test.json");
        let key = "cmt_abcdefghijklmnopqrstuvwxyz012345";
        let machine_id = "cm_abcdefgh";

        let mut pair_start_managed =
            crate::daemon_commands::daemon_pair_stdin_args(key, None, false)
                .unwrap()
                .0;
        pair_start_managed.extend(["--base-dir".to_string(), "/tmp/alook-data".to_string()]);

        let mut pair_reconnect_managed =
            crate::daemon_commands::daemon_pair_stdin_args(key, Some(machine_id), false)
                .unwrap()
                .0;
        pair_reconnect_managed.extend(["--base-dir".to_string(), "/tmp/alook-data".to_string()]);

        let local_start_by_id = vec![
            "daemon".to_string(),
            "start".to_string(),
            "--id".to_string(),
            machine_id.to_string(),
            "--base-dir".to_string(),
            "/tmp/alook-data".to_string(),
        ];

        let all_invocations = vec![
            (
                "managed_pair_start",
                managed_daemon_command_args(&pair_start_managed, receipt_path),
            ),
            (
                "managed_pair_reconnect",
                managed_daemon_command_args(&pair_reconnect_managed, receipt_path),
            ),
            (
                "managed_local_start_by_id",
                managed_daemon_command_args(&local_start_by_id, receipt_path),
            ),
            (
                "dev_pair_start",
                crate::daemon_commands::daemon_pair_args(key, None, true).unwrap(),
            ),
            (
                "dev_pair_reconnect",
                crate::daemon_commands::daemon_pair_args(key, Some(machine_id), true).unwrap(),
            ),
        ];

        for (label, args) in all_invocations {
            let (subcommand, flags) = collect_emitted_long_flags(&args);
            let declared = match subcommand.as_str() {
                "start" => &start_flags,
                "reconnect" => &reconnect_flags,
                other => panic!("unexpected daemon subcommand {other} in {label}"),
            };
            assert!(
                !flags.is_empty(),
                "expected at least one flag in {label}: {args:?}"
            );
            for flag in flags {
                assert!(
                    declared.contains(&flag),
                    "Rust `{label}` emits undeclared flag `{flag}` for `daemon {subcommand}` (declared: {declared:?})"
                );
            }
        }
    }
}
