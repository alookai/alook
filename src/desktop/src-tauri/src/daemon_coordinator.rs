use crate::current_listener::CurrentListener;
use crate::daemon_commands::{
    daemon_failure_message, resolve_environment, resolve_environment_detailed,
    spawn_detached_managed_process, spawn_detached_managed_process_detailed,
    DaemonRuntimeCapability, ShellEnvResolution,
};
use crate::daemon_local_machines::{
    discover_local_daemons_in, is_process_alive, LocalDaemonDiscoveryOutcome,
};
use crate::daemon_manifest::{
    compare_managed_semver, managed_semver_gte, select_node_runtime_target,
    verify_signed_daemon_manifest, ManagedReleaseChannel, PreparedStreamVerifier,
    SignedDaemonManifest, DAEMON_MINISIGN_PUBLIC_KEYS, DEFAULT_RELEASE_BASE_URL,
    MANIFEST_MAX_BYTES, MINISIG_MAX_BYTES,
};
use crate::daemon_pair_guard::{
    evaluate_pair_confirmation, paired_discovery_from_outcome, PairConfirmationPolicy,
};
use crate::external_daemon::{
    resolve_external_daemon_outcome_in, DaemonRuntimeResolution, ExternalDaemonProbeOutcome,
    VerifiedExternalLaunch,
};
use crate::local_bridge::{
    active_account_user_id, ensure_active_account_unchanged, resolve_daemon_data_dir,
    set_active_account_user_id,
};
use crate::managed_runtime::{
    build_no_redirect_http_client, detect_windows_arm64_host,
    download_verified_file_with_progress, ensure_private_daemon_data_dirs, ensure_private_dir,
    extract_managed_slot_targz_to_staging, extract_minimal_node_targz_to_staging,
    extract_minimal_node_zip_to_staging, fetch_small_text, install_and_verify_cli_shim,
    managed_node_args_for_entry, managed_node_dir, managed_slot_dir, managed_staging_dir,
    publish_staged_managed_node, publish_staged_managed_slot, random_hex,
    read_managed_current_pointer, read_managed_current_pointer_classified,
    resolve_default_managed_root, resolve_short_path_if_available,
    rollback_managed_current_pointer_to_previous, sanitize_managed_daemon_env,
    with_managed_current_lock, write_managed_current_pointer, ManagedCurrentPointer,
    ManagedCurrentPointerRead, VerifiedDownloadSpec, ALOOK_DAEMON_SLOT_ID_ENV,
    ALOOK_MANAGED_ROOT_ENV, ALOOK_RELEASE_BASE_URL_ENV, ALOOK_RELEASE_CHANNEL_ENV,
    BUNDLED_CLI_SHIM_NAME, DEPLOYED_CLI_SHIM_NAME, NODE_MAX_COMPRESSED_BYTES,
    SLOT_MAX_COMPRESSED_BYTES,
};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, AppHandle, Manager, State, WebviewWindow};

const BOOT_PROGRESS_THROTTLE_INTERVAL: Duration = Duration::from_millis(60);
const BOOT_PROGRESS_THROTTLE_BYTES: u64 = 64 * 1024;
const BOOT_PROGRESS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);
const FORCE_STARTUP_PREWARM_ENV: &str = "ALOOK_FORCE_STARTUP_PREWARM";

const RECEIPT_POLL_TIMEOUT: Duration = Duration::from_secs(12);
const RECEIPT_POLL_INTERVAL: Duration = Duration::from_millis(100);
/// Shares `DAEMON_PAIR_TIMEOUT` (60s) as single source of truth, aligned below Web's 75s ceiling.
const DAEMON_START_TIMEOUT: Duration = crate::daemon_commands::DAEMON_PAIR_TIMEOUT;
#[cfg(target_os = "windows")]
const SLOT_HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(not(target_os = "windows"))]
const SLOT_HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(10);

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
    pub discovery_unknown: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DaemonStartupBootPathSource {
    Cache,
    Reg,
    Powershell,
    #[serde(other)]
    Skipped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DaemonStartupBootProbeId {
    Claude,
    CodexApp,
    CodexCli,
    Cursor,
    Devin,
    Grok,
    Opencode,
    Pi,
    Agy,
    Qoder,
    Copilot,
    CursorSdk,
    PiDurable,
    #[serde(other)]
    None,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonStartupBootTiming {
    pub path_refresh_ms: u64,
    pub path_source: DaemonStartupBootPathSource,
    pub discovery_total_ms: u64,
    pub healthy_count: u32,
    pub slowest_probe_id: DaemonStartupBootProbeId,
    pub slowest_probe_ms: u64,
}

fn deserialize_optional_boot_timing<'de, D>(
    deserializer: D,
) -> Result<Option<DaemonStartupBootTiming>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(raw.and_then(|value| serde_json::from_value::<DaemonStartupBootTiming>(value).ok()))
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
    #[serde(
        default,
        rename = "bootTiming",
        deserialize_with = "deserialize_optional_boot_timing"
    )]
    pub(crate) boot_timing: Option<DaemonStartupBootTiming>,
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

/// Native boot stream strictly owns managed runtime preparation (`checking`, `downloading`,
/// `verifying`, `ready`, `error`). Daemon start / auto-pair lifecycle is driven deterministically
/// by the Web shell so launch failures can never hang the native boot stream in a `starting` state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopRuntimeBootPhase {
    Checking,
    Downloading,
    Verifying,
    Ready,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopRuntimeBootAsset {
    Runtime,
    Connector,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeBootSnapshot {
    pub phase: DesktopRuntimeBootPhase,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub current_asset: Option<DesktopRuntimeBootAsset>,
    pub error_message: Option<String>,
    pub retryable: bool,
}

impl DesktopRuntimeBootSnapshot {
    fn ready() -> Self { Self { phase: DesktopRuntimeBootPhase::Ready, ..Self::default() } }
    fn error(message: impl Into<String>) -> Self { Self { phase: DesktopRuntimeBootPhase::Error, error_message: Some(message.into()), retryable: true, ..Self::default() } }
}

impl Default for DesktopRuntimeBootSnapshot {
    fn default() -> Self {
        Self {
            phase: DesktopRuntimeBootPhase::Checking,
            downloaded_bytes: 0,
            total_bytes: None,
            current_asset: None,
            error_message: None,
            retryable: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRuntimeBootListenResult {
    pub registration_id: u64,
    pub snapshot: DesktopRuntimeBootSnapshot,
}

struct BootStreamCore<T> {
    snapshot: DesktopRuntimeBootSnapshot,
    peak_downloaded_bytes: u64,
    listeners: CurrentListener<T>,
}

impl<T> Default for BootStreamCore<T> {
    fn default() -> Self {
        Self {
            snapshot: DesktopRuntimeBootSnapshot::default(),
            peak_downloaded_bytes: 0,
            listeners: CurrentListener::default(),
        }
    }
}

impl<T> BootStreamCore<T> {
    fn listen(&mut self, channel: T) -> DesktopRuntimeBootListenResult {
        let registration_id = self.listeners.install(channel);
        DesktopRuntimeBootListenResult {
            registration_id,
            snapshot: self.snapshot.clone(),
        }
    }

    fn unlisten(&mut self, registration_id: u64) {
        self.listeners.remove(registration_id);
    }

    fn retire(&mut self) {
        self.listeners.retire();
    }

    #[cfg(test)]
    fn prepare_publish(
        &mut self,
        next: DesktopRuntimeBootSnapshot,
    ) -> Option<(u64, T, DesktopRuntimeBootSnapshot)>
    where
        T: Clone,
    {
        self.prepare_publish_inner(next, false)
    }

    fn prepare_publish_inner(
        &mut self,
        mut next: DesktopRuntimeBootSnapshot,
        force_emit_same: bool,
    ) -> Option<(u64, T, DesktopRuntimeBootSnapshot)>
    where
        T: Clone,
    {
        match next.phase {
            DesktopRuntimeBootPhase::Checking | DesktopRuntimeBootPhase::Error => {
                // New boot attempt or error state resets the monotonic high-water mark cleanly.
                self.peak_downloaded_bytes = 0;
            }
            DesktopRuntimeBootPhase::Downloading => {
                if self.snapshot.phase == DesktopRuntimeBootPhase::Verifying {
                    next.phase = DesktopRuntimeBootPhase::Verifying;
                }
                let clamped = next.downloaded_bytes.max(self.peak_downloaded_bytes);
                next.downloaded_bytes = next.total_bytes.map_or(clamped, |t| clamped.min(t));
                self.peak_downloaded_bytes = next.downloaded_bytes;
            }
            DesktopRuntimeBootPhase::Verifying | DesktopRuntimeBootPhase::Ready => {
                let clamped = next.downloaded_bytes.max(self.peak_downloaded_bytes);
                next.downloaded_bytes = next.total_bytes.map_or(clamped, |t| clamped.min(t));
                self.peak_downloaded_bytes = next.downloaded_bytes;
            }
        }
        if self.snapshot == next && !force_emit_same {
            return None;
        }
        self.snapshot = next;
        self.listeners
            .current_clone()
            .map(|(reg_id, channel)| (reg_id, channel, self.snapshot.clone()))
    }

    #[cfg(test)]
    fn publish(
        &mut self,
        next: DesktopRuntimeBootSnapshot,
        send: impl FnOnce(&T, &DesktopRuntimeBootSnapshot) -> bool,
    ) where
        T: Clone,
    {
        if let Some((reg_id, channel, snapshot)) = self.prepare_publish_inner(next, false) {
            if !send(&channel, &snapshot) {
                self.unlisten(reg_id);
            }
        }
    }

    #[cfg(test)]
    fn publish_heartbeat(
        &mut self,
        next: DesktopRuntimeBootSnapshot,
        send: impl FnOnce(&T, &DesktopRuntimeBootSnapshot) -> bool,
    ) where
        T: Clone,
    {
        if let Some((reg_id, channel, snapshot)) = self.prepare_publish_inner(next, true) {
            if !send(&channel, &snapshot) {
                self.unlisten(reg_id);
            }
        }
    }
}

pub(crate) fn compute_combined_download_bytes(
    node_bytes: Option<u64>,
    slot_bytes: Option<u64>,
) -> Option<u64> {
    let mut total = 0u64;
    let mut any = false;
    for item in [node_bytes, slot_bytes].into_iter().flatten() {
        if item == 0 {
            return None;
        }
        total = total.checked_add(item)?;
        any = true;
    }
    any.then_some(total)
}

pub(crate) fn should_emit_boot_progress(
    last_emit_at: Option<Instant>,
    last_emit_bytes: u64,
    now: Instant,
    next_bytes: u64,
    total_bytes: Option<u64>,
) -> bool {
    let Some(prev_at) = last_emit_at else {
        return true;
    };
    if next_bytes < last_emit_bytes {
        return false;
    }
    if next_bytes == last_emit_bytes {
        return now.saturating_duration_since(prev_at) >= BOOT_PROGRESS_HEARTBEAT_INTERVAL;
    }
    if total_bytes.is_some_and(|total| total > 0 && next_bytes >= total) {
        return true;
    }
    now.saturating_duration_since(prev_at) >= BOOT_PROGRESS_THROTTLE_INTERVAL
        || next_bytes.saturating_sub(last_emit_bytes) >= BOOT_PROGRESS_THROTTLE_BYTES
}

pub(crate) fn sanitize_boot_error_message(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("dns")
        || lower.contains("connection refused")
        || lower.contains("timed out")
        || lower.contains("timeout")
        || lower.contains("network")
        || lower.contains("error sending request")
        || lower.contains("offline")
        || lower.contains("connect")
    {
        return "Check your connection and try again.".to_string();
    }
    "Couldn't finish setup. Check your connection and try again.".to_string()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NativeBootFailureStage {
    ManifestFetch,
    RuntimeDownload,
    ConnectorDownload,
    Verification,
    ArchiveExtract,
    DaemonStart,
    CurrentPointer,
    CacheResolve,
    ShellEnv,
    ExternalProbe,
    CliShim,
    StartupReceipt,
}

impl NativeBootFailureStage {
    pub(crate) fn as_code(self) -> &'static str {
        match self {
            Self::ManifestFetch => "manifest_fetch_failed",
            Self::RuntimeDownload => "runtime_download_failed",
            Self::ConnectorDownload => "connector_download_failed",
            Self::Verification => "artifact_verify_failed",
            Self::ArchiveExtract => "archive_extract_failed",
            Self::DaemonStart => "daemon_start_failed",
            Self::CurrentPointer => "current_pointer",
            Self::CacheResolve => "cache_resolve",
            Self::ShellEnv => "shell_env",
            Self::ExternalProbe => "external_probe",
            Self::CliShim => "cli_shim",
            Self::StartupReceipt => "startup_receipt",
        }
    }
}

pub(crate) struct BootProvisionFailure {
    stage: NativeBootFailureStage,
    host_url: Option<String>,
    versions: (Option<String>, Option<String>, Option<String>),
    dl_summary: Option<String>,
    raw_error: String,
}

impl BootProvisionFailure {
    fn new(
        stage: NativeBootFailureStage,
        host_url: Option<String>,
        raw_error: impl Into<String>,
    ) -> Self {
        Self {
            stage,
            host_url,
            versions: (None, None, None),
            dl_summary: None,
            raw_error: raw_error.into(),
        }
    }

    fn with_dl_summary(mut self, summary: String) -> Self {
        if !summary.is_empty() {
            self.dl_summary = Some(summary);
        }
        self
    }

    fn report(&self, coordinator: Option<&DaemonCoordinatorState>, op: &str, source: &str, fallback_ver: Option<&str>, started: Instant) {
        BootTelemetryContext::new(op, source, self.stage, started.elapsed().as_millis() as u64)
            .host(self.host_url.as_deref())
            .versions(self.versions.0.as_deref().or(fallback_ver), self.versions.1.as_deref(), self.versions.2.as_deref().or(fallback_ver))
            .dl_summary(self.dl_summary.as_deref())
            .report(coordinator, &self.raw_error);
    }
}

pub(crate) struct BootTelemetryContext<'a> {
    pub(crate) op: &'a str,
    pub(crate) source: &'a str,
    pub(crate) stage: NativeBootFailureStage,
    pub(crate) host_url: Option<&'a str>,
    pub(crate) from_version: Option<&'a str>,
    pub(crate) to_version: Option<&'a str>,
    pub(crate) running_version: Option<&'a str>,
    pub(crate) detail: Option<&'a str>,
    pub(crate) dl_summary: Option<&'a str>,
    pub(crate) elapsed_ms: u64,
}

impl<'a> BootTelemetryContext<'a> {
    pub(crate) fn new(op: &'a str, source: &'a str, stage: NativeBootFailureStage, elapsed_ms: u64) -> Self {
        Self { op, source, stage, host_url: None, from_version: None, to_version: None, running_version: None, detail: None, dl_summary: None, elapsed_ms }
    }
    pub(crate) fn host(mut self, host_url: Option<&'a str>) -> Self { self.host_url = host_url; self }
    pub(crate) fn versions(mut self, from: Option<&'a str>, to: Option<&'a str>, running: Option<&'a str>) -> Self {
        self.from_version = from; self.to_version = to; self.running_version = running; self
    }
    pub(crate) fn detail(mut self, detail: Option<&'a str>) -> Self {
        self.detail = detail;
        self
    }
    pub(crate) fn dl_summary(mut self, dl_summary: Option<&'a str>) -> Self {
        self.dl_summary = dl_summary;
        self
    }
    fn telemetry_payload(&self, raw_error: &str) -> (&'static str, &'static str, String, String) {
        let stage_code = self.stage.as_code();
        let reason = classify_boot_error_reason(raw_error);
        let code = format_boot_error_code(stage_code, reason);
        let dedup_suffix = format!("{stage_code}:{reason}");
        (stage_code, reason, code, dedup_suffix)
    }
    fn report(&self, coordinator: Option<&DaemonCoordinatorState>, raw_error: &str) {
        self.report_with_dedup(coordinator.map(|c| c.boot_telemetry.as_ref()), raw_error);
    }

    fn report_with_dedup(&self, dedup: Option<&BootTelemetryDedup>, raw_error: &str) {
        let (stage_code, reason, code, dedup_suffix) = self.telemetry_payload(raw_error);
        let attempt = match dedup {
            Some(gate) => match gate.claim(stage_code, reason) {
                Some(attempt) => Some(attempt),
                None => return,
            },
            None => None,
        };
        let message = format_boot_telemetry_message_enriched(self, raw_error);
        crate::native_telemetry::report_non_fatal_with_dedup_key(
            "native_boot_failed", "desktop_runtime_boot", "NativeBootError",
            (&code, &dedup_suffix), &message, Some(crate::app_origin::PRODUCTION_APP_TARGET), attempt,
        );
        crate::native_telemetry::report_analytics_event(
            "operation", "native.runtime_boot", stage_code, self.op,
            "error", Some(reason), Some(self.elapsed_ms),
        );
    }
}

pub(crate) fn format_boot_error_code(stage_code: &str, reason: &str) -> String {
    let stage = crate::native_telemetry::sanitize_analytics_slug(stage_code);
    let reason = crate::native_telemetry::sanitize_analytics_slug(reason);
    let combined = match (stage.is_empty(), reason.is_empty()) {
        (false, false) => format!("{stage}.{reason}"),
        (false, true) => stage,
        (true, false) => reason,
        (true, true) => String::new(),
    };
    let slug = crate::native_telemetry::sanitize_analytics_slug(&combined);
    let trimmed = slug.trim_end_matches(['_', '.', '-']);
    if trimmed.is_empty() || trimmed.bytes().all(|b| b.is_ascii_digit()) {
        "native_boot_failed".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn classify_boot_telemetry_host(url: Option<&str>) -> Option<&'static str> {
    let raw = url?.trim();
    let parsed = url::Url::parse(raw).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    match host.as_str() {
        "releases.alook.ai" => Some("primary:releases.alook.ai"),
        "github.com" | "release-assets.githubusercontent.com" | "objects.githubusercontent.com" => {
            Some("fallback:github")
        }
        "nodejs.org" => Some("fallback:nodejs.org"),
        _ => Some("unknown"),
    }
}

fn select_failed_download_host_url(
    raw_error: &str,
    primary_url: &str,
    fallback_url: Option<&str>,
) -> String {
    if let Some(fb) = fallback_url {
        if let Ok(parsed) = url::Url::parse(fb) {
            if let Some(host) = parsed.host_str() {
                if raw_error.contains(host) {
                    return fb.to_string();
                }
            }
        }
    }
    primary_url.to_string()
}

fn strip_urls_for_classification(raw: &str) -> String {
    raw.to_ascii_lowercase()
        .split_whitespace()
        .filter(|tok| {
            let trimmed = tok.trim_matches(|c| matches!(c, '\'' | '"' | '(' | ')' | '[' | ']' | '<' | '>'));
            !(trimmed.starts_with("http://") || trimmed.starts_with("https://"))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn classify_boot_error_reason(raw_error: &str) -> &'static str {
    let lower = strip_urls_for_classification(raw_error);
    for reason in [
        "corrupt_current_json", "symlink_rejected", "non_regular_file", "io_error",
        "below_security_floor", "missing_node", "missing_slot", "shim_install_failed",
        "receipt_invalid_json", "receipt_unreadable", "receipt_missing", "receipt_phase_pending",
        "shell_env_timeout", "shell_env_spawn_failed", "shell_env_exit_nonzero",
        "shell_env_parse_too_large", "shell_env_parse_marker_missing",
        "shell_env_parse_entry_invalid", "shell_env_parse_home_missing",
        "shell_env_parse_path_invalid", "shell_env_parse_failed",
        "shell_env_non_posix_shell", "shell_lookup_failed",
        "shell_path_missing",
        "ext_stat_failed", "ext_shim_unrecognized", "ext_node_not_found",
        "ext_node_too_old", "ext_node_probe_failed", "ext_daemon_ver_failed",
        "ext_daemon_caps_missing",
        "external_cli_probe_failed", "managed_root_unavailable",
        "publish_access_denied", "publish_sharing_lock", "publish_rename_failed",
        "disk_full", "dir_create_failed", "file_sync_failed",
        "runtime_probe_join_error",
        "header_timeout", "idle_timeout", "total_timeout",
        "stream_truncated", "stream_read_failed",
        "spawn_failed", "daemon_exit_nonzero", "cli_stdout_error",
        "broken_slot_entrypoint", "runtime_version_unsupported",
        "account_changed", "slot_changed_concurrently", "missing_current_json",
        "stdin_pipe_failed", "receipt_prepare_failed", "receipt_error",
        "daemon_spawn_join_error", "current_pointer_failed",
        "node_health_timeout", "slot_health_timeout",
    ] {
        if lower.contains(reason) { return reason; }
    }
    if lower.contains("corrupt current.json") { return "corrupt_current_json"; }
    if lower.contains("current.json is missing") { return "missing_current_json"; }
    if lower.contains("below minsecurityversion") { return "below_security_floor"; }
    if lower.contains("managed slot changed concurrently") { return "slot_changed_concurrently"; }
    if lower.contains("active desktop account") { return "account_changed"; }
    if lower.contains("failed piping stdin") { return "stdin_pipe_failed"; }
    if lower.contains("failed to capture process std") { return "spawn_failed"; }
    if lower.contains("alook-cli-shim") { return "shim_install_failed"; }
    if lower.contains("sha-256 mismatch") || lower.contains("sha256") {
        return "sha256_mismatch";
    }
    if lower.contains("minisign") || lower.contains("signature") {
        return "minisign_failed";
    }
    if lower.contains("managed node runtime health check timed out") {
        return "node_health_timeout";
    }
    if lower.contains("managed daemon slot health check timed out") {
        return "slot_health_timeout";
    }
    if lower.contains("timed out") || lower.contains("timeout") || lower.contains("within 60 seconds") {
        return "timeout";
    }
    if lower.contains("dns")
        || lower.contains("connection refused")
        || lower.contains("error sending request")
        || lower.contains("network")
        || lower.contains("offline")
    {
        return "dns_or_network";
    }
    if lower.contains("http 5") {
        return "http_5xx";
    }
    if lower.contains("http 4") {
        return "http_4xx";
    }
    if lower.contains("http ") {
        return "http_error";
    }
    if lower.contains("byte cap") || lower.contains("exceeded") {
        return "size_cap";
    }
    if lower.contains("manifest") {
        return "manifest_invalid";
    }
    if lower.contains("receipt") {
        return "receipt_failed";
    }
    if lower.contains("os error 112")
        || lower.contains("no space left on device")
        || lower.contains("not enough space")
        || lower.contains("disk full")
        || lower.contains("enospc")
    {
        return "disk_full";
    }
    let is_publish_rename = lower.contains("failed moving aside")
        || lower.contains("failed replacing slot")
        || lower.contains("failed replacing node runtime")
        || lower.contains("failed publishing staged slot")
        || lower.contains("failed publishing node runtime")
        || lower.contains("movefileexw")
        || lower.contains("failed renaming");
    if lower.contains("os error 5")
        || (is_publish_rename
            && (lower.contains("access is denied") || lower.contains("permission denied")))
    {
        return "publish_access_denied";
    }
    if lower.contains("os error 32")
        || lower.contains("sharing violation")
        || lower.contains("being used by another process")
    {
        return "publish_sharing_lock";
    }
    if is_publish_rename {
        return "publish_rename_failed";
    }
    if lower.contains("failed creating directory")
        || lower.contains("failed creating dir")
        || lower.contains("failed creating parent dir")
        || lower.contains("failed creating node dir")
        || lower.contains("failed setting 0700")
        || lower.contains("refusing symlink directory")
        || lower.contains("expected directory at")
    {
        return "dir_create_failed";
    }
    if lower.contains("failed syncing") || lower.contains("failed fsyncing") {
        return "file_sync_failed";
    }
    if lower.contains("extract")
        || lower.contains("archive")
        || lower.contains("zip")
        || lower.contains(".tar")
        || lower.contains("tar.gz")
        || lower.contains("tarball")
        || lower.contains("untar")
    {
        return "extract_failed";
    }
    "unknown"
}

fn push_semver_token(parts: &mut Vec<String>, key: &str, raw: Option<&str>) {
    if let Some(v) = raw.map(|s| s.trim().trim_start_matches('v')).filter(|v| crate::daemon_manifest::parse_managed_semver(v).is_some()) {
        parts.push(format!("{key}={v}"));
    }
}

fn join_telemetry_tokens(parts: Vec<String>) -> String {
    let joined = parts.join(" ");
    if joined.len() <= 256 { joined } else { joined.chars().take(256).collect() }
}

pub(crate) fn format_boot_telemetry_message_enriched(ctx: &BootTelemetryContext<'_>, raw_error: &str) -> String {
    let mut parts = vec![
        format!("op={}", ctx.op), format!("source={}", ctx.source),
        format!("stage={}", ctx.stage.as_code()), format!("reason={}", classify_boot_error_reason(raw_error)),
    ];
    if let Some(h) = classify_boot_telemetry_host(ctx.host_url) { parts.push(format!("host={h}")); }
    push_semver_token(&mut parts, "from", ctx.from_version);
    push_semver_token(&mut parts, "to", ctx.to_version);
    push_semver_token(&mut parts, "runningVersion", ctx.running_version);
    if let Some(d) = ctx.detail.map(str::trim).filter(|d| {
        (d.starts_with("exitCode=") || d.starts_with("smoke="))
            && d.len() <= 32
            && d.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'=' | b'-'))
    }) {
        parts.push(d.to_string());
    }
    parts.push(format!("elapsedMs={}", ctx.elapsed_ms));
    if let Some(dl) = ctx.dl_summary.map(str::trim).filter(|d| {
        !d.is_empty()
            && d.len() <= 112
            && d.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b',' | b':' | b'/' | b'-'))
    }) {
        parts.push(format!("dl={dl}"));
    }
    join_telemetry_tokens(parts)
}

pub(crate) fn format_daemon_lifecycle_event_message(
    event: &str, source: &str, from_version: Option<&str>, to_version: Option<&str>, elapsed_ms: Option<u64>,
) -> String {
    let mut parts = vec![format!("event={event}"), format!("source={source}")];
    push_semver_token(&mut parts, "from", from_version);
    push_semver_token(&mut parts, "to", to_version);
    if let Some(ms) = elapsed_ms { parts.push(format!("elapsedMs={ms}")); }
    join_telemetry_tokens(parts)
}

struct BootTelemetryDedup {
    attempt: AtomicU32,
    reported_keys: Mutex<(u32, HashSet<(String, String)>)>,
}

impl Default for BootTelemetryDedup {
    fn default() -> Self {
        Self {
            attempt: AtomicU32::new(1),
            reported_keys: Mutex::new((1, HashSet::new())),
        }
    }
}

impl BootTelemetryDedup {
    fn begin_next_attempt(&self) -> u32 {
        self.attempt
            .fetch_add(1, Ordering::SeqCst)
            .saturating_add(1)
    }

    fn claim(&self, stage: &str, reason: &str) -> Option<u32> {
        let current = self.attempt.load(Ordering::SeqCst);
        let mut guard = self
            .reported_keys
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if guard.0 != current {
            guard.0 = current;
            guard.1.clear();
        }
        guard.1.insert((stage.to_string(), reason.to_string())).then_some(current)
    }
}

pub struct DaemonCoordinatorState {
    boot: Mutex<BootStreamCore<Channel<DesktopRuntimeBootSnapshot>>>,
    provision_lock: Arc<tokio::sync::Mutex<()>>,
    boot_telemetry: Arc<BootTelemetryDedup>,
}

impl Default for DaemonCoordinatorState {
    fn default() -> Self {
        Self {
            boot: Mutex::new(BootStreamCore::default()),
            provision_lock: Arc::new(tokio::sync::Mutex::new(())),
            boot_telemetry: Arc::new(BootTelemetryDedup::default()),
        }
    }
}

impl DaemonCoordinatorState {
    pub(crate) fn begin_next_boot_attempt(&self) -> u32 {
        self.boot_telemetry.begin_next_attempt()
    }

    #[cfg(test)]
    pub(crate) fn claim_boot_telemetry_key(&self, stage: &str, reason: &str) -> Option<u32> {
        self.boot_telemetry.claim(stage, reason)
    }

    fn boot_telemetry(&self) -> Arc<BootTelemetryDedup> {
        self.boot_telemetry.clone()
    }

    pub(crate) fn provision_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        self.provision_lock.clone()
    }

    pub(crate) fn publish_boot(&self, next: DesktopRuntimeBootSnapshot) {
        self.publish_boot_inner(next, false);
    }

    pub(crate) fn publish_boot_heartbeat(&self, next: DesktopRuntimeBootSnapshot) {
        self.publish_boot_inner(next, true);
    }

    fn publish_boot_inner(&self, next: DesktopRuntimeBootSnapshot, force_emit_same: bool) {
        let delivery = self
            .boot
            .lock()
            .ok()
            .and_then(|mut g| g.prepare_publish_inner(next, force_emit_same));
        if let Some((reg_id, channel, snapshot)) = delivery {
            if channel.send(snapshot).is_err() {
                if let Ok(mut g) = self.boot.lock() { g.unlisten(reg_id); }
            }
        }
    }

    pub(crate) fn boot_snapshot(&self) -> DesktopRuntimeBootSnapshot {
        self.boot
            .lock()
            .map(|guard| guard.snapshot.clone())
            .unwrap_or_default()
    }

    pub(crate) fn listen_boot(
        &self,
        channel: Channel<DesktopRuntimeBootSnapshot>,
    ) -> Result<DesktopRuntimeBootListenResult, String> {
        let mut guard = self
            .boot
            .lock()
            .map_err(|_| "runtime boot state lock poisoned".to_string())?;
        Ok(guard.listen(channel))
    }

    pub(crate) fn unlisten_boot(&self, registration_id: u64) -> Result<(), String> {
        let mut guard = self
            .boot
            .lock()
            .map_err(|_| "runtime boot state lock poisoned".to_string())?;
        guard.unlisten(registration_id);
        Ok(())
    }

    pub(crate) fn retire_boot(&self) {
        if let Ok(mut guard) = self.boot.lock() {
            guard.retire();
        }
    }
}

fn fallback_provision_lock() -> Arc<tokio::sync::Mutex<()>> {
    static LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
    LOCK.get_or_init(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

pub fn retire_boot_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<DaemonCoordinatorState>() {
        state.retire_boot();
    }
}

async fn run_blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|err| err.to_string())?
}

async fn blocking_opt<T: Send + 'static>(f: impl FnOnce() -> Option<T> + Send + 'static) -> Option<T> {
    tauri::async_runtime::spawn_blocking(f).await.ok().flatten()
}

async fn resolve_runtime_for_prewarm(
    managed_root: Option<PathBuf>,
) -> (DaemonRuntimeResolution, Option<String>) {
    let data_dir = resolve_daemon_data_dir();
    let env_probe = resolve_environment_detailed().await;
    let degraded_reason = match &env_probe {
        ShellEnvResolution::Degraded { reason, .. } => Some(reason.clone()),
        _ => None,
    };
    let active_owner = active_account_user_id();
    let resolution = tauri::async_runtime::spawn_blocking(move || {
        resolve_daemon_runtime_in_with_env_probe(
            managed_root.as_deref(),
            &env_probe,
            protected_external_or_legacy_flags(data_dir.as_deref(), active_owner.as_deref()),
        )
    })
    .await
    .unwrap_or_else(|e| DaemonRuntimeResolution::Unavailable {
        reason: format!("runtime_probe_join_error: {e}"),
    });
    (resolution, degraded_reason)
}

fn startup_prewarm_unavailable_stage(reason: &str) -> NativeBootFailureStage {
    let lower = reason.to_ascii_lowercase();
    if lower.starts_with("corrupt_current_json:")
        || lower.contains("symlink_rejected")
        || lower.contains("non_regular_file")
    {
        NativeBootFailureStage::CurrentPointer
    } else if lower.contains("shell_env_")
        || lower.contains("shell_lookup_failed")
        || lower.contains("shell_path_missing")
        || lower.contains("shell path is unavailable")
        || lower.contains("could not resolve shell path")
    {
        NativeBootFailureStage::ShellEnv
    } else if lower.contains("external_cli_probe_failed") {
        NativeBootFailureStage::ExternalProbe
    } else {
        NativeBootFailureStage::CacheResolve
    }
}

fn should_report_prewarm_shell_env_fallback(resolution: &DaemonRuntimeResolution) -> bool {
    matches!(
        resolution,
        DaemonRuntimeResolution::VerifiedExternal(_)
            | DaemonRuntimeResolution::VerifiedManaged(_)
            | DaemonRuntimeResolution::RunningProtectedExternal
            | DaemonRuntimeResolution::NeedsInstall
    )
}

/// Immediately pre-warm the managed Node 22 + connector slot in the background on Desktop launch
/// so downloads start before the WebView even finishes hydrating.
pub fn spawn_startup_prewarm(app: AppHandle) {
    let force_in_dev = std::env::var(FORCE_STARTUP_PREWARM_ENV)
        .ok()
        .is_some_and(|raw| raw.trim() == "1");
    if crate::app_origin::is_dev_mode() && !force_in_dev {
        if let Some(state) = app.try_state::<DaemonCoordinatorState>() {
            state.publish_boot(DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Ready,
                downloaded_bytes: 0,
                total_bytes: None,
                current_asset: None,
                error_message: None,
                retryable: false,
            });
        }
        return;
    }

    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<DaemonCoordinatorState>() else { return };
        let started = Instant::now();
        let managed_root = resolve_default_managed_root();
        let (resolution, degraded_reason) = resolve_runtime_for_prewarm(managed_root.clone()).await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if let Some(reason) = degraded_reason.as_deref() {
            if should_report_prewarm_shell_env_fallback(&resolution) {
                crate::native_telemetry::report_analytics_event(
                    "operation",
                    "native.runtime_boot",
                    "shell_env_fallback",
                    "prewarm",
                    "ok",
                    Some(classify_boot_error_reason(reason)),
                    Some(elapsed_ms),
                );
            }
        }
        match resolution {
            DaemonRuntimeResolution::VerifiedExternal(_)
            | DaemonRuntimeResolution::RunningProtectedExternal => {
                state.publish_boot(DesktopRuntimeBootSnapshot::ready())
            }
            DaemonRuntimeResolution::VerifiedManaged(_) => {
                state.publish_boot(DesktopRuntimeBootSnapshot::ready());
                if let Some(root) = managed_root { spawn_background_slot_upgrade_check(root, state.provision_lock()); }
            }
            DaemonRuntimeResolution::NeedsInstall => {
                if let Some(root) = managed_root { let _ = ensure_managed_runtime_ready(&root, Some(&state)).await; }
            }
            DaemonRuntimeResolution::Unavailable { reason } => {
                BootTelemetryContext::new(
                    "startup_prewarm",
                    "foreground",
                    startup_prewarm_unavailable_stage(&reason),
                    elapsed_ms,
                )
                .report(Some(&state), &reason);
                state.publish_boot(DesktopRuntimeBootSnapshot::error("Couldn't finish setup. Check your connection and try again."));
            }
        }
    });
}

pub(crate) fn evaluate_auto_pair_eligibility_in(
    data_dir: &Path,
    owner_user_id: &str,
    server_url: &str,
    ws_url: &str,
) -> AutoPairEligibility {
    let pair_in_progress =
        crate::daemon_commands::DAEMON_PAIR_IN_FLIGHT.load(std::sync::atomic::Ordering::SeqCst);
    let outcome = discover_local_daemons_in(Some(data_dir), server_url, ws_url, pair_in_progress);
    let existing_discovery = paired_discovery_from_outcome(&outcome);
    let pair_guard_blocked = matches!(
        evaluate_pair_confirmation(&existing_discovery, None),
        PairConfirmationPolicy::RequireNativeConfirmation { .. }
    );
    let (discovery_unknown, has_owned_local_machine) = match &outcome {
        LocalDaemonDiscoveryOutcome::Known(discovery) => (
            false,
            discovery
                .machines
                .iter()
                .any(|m| m.owner_user_id.as_deref() == Some(owner_user_id)),
        ),
        LocalDaemonDiscoveryOutcome::Unknown { .. } => (true, false),
    };
    let eligible =
        !discovery_unknown && !pair_guard_blocked && !pair_in_progress && !has_owned_local_machine;

    AutoPairEligibility {
        eligible,
        pair_guard_blocked,
        pair_in_progress,
        has_owned_local_machine,
        discovery_unknown,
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

pub(crate) struct FetchedDaemonManifest {
    pub(crate) verified: crate::daemon_manifest::VerifiedDaemonManifest,
    pub(crate) client: reqwest::Client,
    pub(crate) channel: ManagedReleaseChannel,
    pub(crate) allow_local: bool,
    pub(crate) manifest_url: String,
}

pub(crate) async fn fetch_verified_daemon_manifest(
    min_ts: Option<u64>,
    min_sec: Option<&str>,
) -> Result<FetchedDaemonManifest, Box<BootProvisionFailure>> {
    let channel = resolve_release_channel();
    let (base_url, allow_local) = resolve_release_base_url();
    let manifest_url = format!("{base_url}/daemon/{}", channel.manifest_filename());
    let sig_url = format!("{manifest_url}.minisig");
    let client = build_no_redirect_http_client().map_err(|err| {
        Box::new(BootProvisionFailure::new(
            NativeBootFailureStage::ManifestFetch,
            None,
            err,
        ))
    })?;
    let manifest_bytes =
        fetch_small_text(&client, &manifest_url, MANIFEST_MAX_BYTES, allow_local)
            .await
            .map_err(|err| {
                Box::new(BootProvisionFailure::new(
                    NativeBootFailureStage::ManifestFetch,
                    Some(manifest_url.clone()),
                    err,
                ))
            })?;
    let sig_bytes = fetch_small_text(&client, &sig_url, MINISIG_MAX_BYTES, allow_local)
        .await
        .map_err(|err| {
            Box::new(BootProvisionFailure::new(
                NativeBootFailureStage::ManifestFetch,
                Some(sig_url.clone()),
                err,
            ))
        })?;
    let sig_text = String::from_utf8(sig_bytes).map_err(|_| {
        Box::new(BootProvisionFailure::new(
            NativeBootFailureStage::Verification,
            Some(sig_url),
            "manifest signature is not valid UTF-8",
        ))
    })?;
    let verified = verify_signed_daemon_manifest(
        &manifest_bytes,
        &sig_text,
        channel,
        DAEMON_MINISIGN_PUBLIC_KEYS,
        min_ts,
        min_sec,
        allow_local,
    )
    .map_err(|err| {
        Box::new(BootProvisionFailure::new(
            NativeBootFailureStage::Verification,
            Some(manifest_url.clone()),
            err,
        ))
    })?;
    Ok(FetchedDaemonManifest {
        verified,
        client,
        channel,
        allow_local,
        manifest_url,
    })
}

fn resolve_release_base_url() -> (String, bool) {
    if let Ok(raw) = std::env::var(ALOOK_RELEASE_BASE_URL_ENV) {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            let allow_local = crate::app_origin::is_localhost_http_url(trimmed);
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

const CLI_SHIM_SMOKE_TIMEOUT: Duration = Duration::from_secs(5);
const CLI_SHIM_SMOKE_TIMEOUT_MSG: &str = "cli shim smoke timed out";

pub(crate) fn format_cli_shim_exit_code(code: Option<i32>) -> String {
    match code {
        Some(c) if c < 0 => format!("exitCode=0x{:08X}", c as u32),
        Some(c) => format!("exitCode={c}"),
        None => "exitCode=signal".to_string(),
    }
}

pub(crate) fn minimal_cli_shim_smoke_env(managed_root: &Path) -> Vec<(String, String)> {
    let mut env_entries = vec![(
        ALOOK_MANAGED_ROOT_ENV.to_string(),
        managed_root.to_string_lossy().into_owned(),
    )];
    #[cfg(windows)]
    {
        for key in ["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] {
            if let Ok(val) = std::env::var(key) {
                if !val.trim().is_empty() {
                    env_entries.push((key.to_string(), val));
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let path = std::env::var("PATH")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "/usr/bin:/bin".to_string());
        env_entries.push(("PATH".to_string(), path));
    }
    env_entries
}

pub(crate) fn smoke_test_managed_cli_wrapper_with_timeout(
    cli_path: &Path,
    managed_root: &Path,
    timeout: Duration,
) -> Result<(), String> {
    let env_entries = minimal_cli_shim_smoke_env(managed_root);
    let args = [OsString::from("--version")];
    let out = spawn_detached_managed_process(
        cli_path,
        &args,
        &env_entries,
        None,
        timeout,
        CLI_SHIM_SMOKE_TIMEOUT_MSG.to_string(),
    )
    .map_err(|err| {
        if err == CLI_SHIM_SMOKE_TIMEOUT_MSG || err.to_ascii_lowercase().contains("timed out") {
            "smoke=timeout".to_string()
        } else {
            "smoke=spawn_error".to_string()
        }
    })?;
    if !out.success {
        return Err(format_cli_shim_exit_code(out.exit_code));
    }
    let version = out.stdout.trim().trim_start_matches('v');
    if crate::daemon_manifest::parse_managed_semver(version).is_none() {
        return Err("smoke=invalid_version".to_string());
    }
    Ok(())
}

pub(crate) fn smoke_test_managed_cli_wrapper_sync(
    cli_path: &Path,
    managed_root: &Path,
) -> Result<(), String> {
    smoke_test_managed_cli_wrapper_with_timeout(cli_path, managed_root, CLI_SHIM_SMOKE_TIMEOUT)
}

fn spawn_cli_shim_smoke_check(
    cli_path: PathBuf,
    managed_root: PathBuf,
    source: &'static str,
    versions: (Option<String>, Option<String>, Option<String>),
) {
    #[cfg(test)]
    {
        let _ = (cli_path, managed_root, source, versions);
    }
    #[cfg(not(test))]
    {
        let run = move || {
            let started = Instant::now();
            if let Err(detail) = smoke_test_managed_cli_wrapper_sync(&cli_path, &managed_root) {
                BootTelemetryContext::new(
                    "cli_shim",
                    source,
                    NativeBootFailureStage::CliShim,
                    started.elapsed().as_millis() as u64,
                )
                .versions(
                    versions.0.as_deref(),
                    versions.1.as_deref(),
                    versions.2.as_deref(),
                )
                .detail(Some(&detail))
                .report(None, "shim_install_failed");
            }
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let _ = handle.spawn_blocking(run);
        } else {
            let _ = std::thread::Builder::new()
                .name("alook-cli-shim-smoke".into())
                .spawn(run);
        }
    }
}

fn ensure_cli_wrapper_or_report(
    managed_root: &Path, coordinator: Option<&DaemonCoordinatorState>, source: &'static str,
    versions: (Option<&str>, Option<&str>, Option<&str>), elapsed_ms: u64,
) -> Option<PathBuf> {
    match ensure_cli_wrapper_path(managed_root) {
        Ok((path, changed)) => {
            if changed {
                spawn_cli_shim_smoke_check(
                    path.clone(),
                    managed_root.to_path_buf(),
                    source,
                    (
                        versions.0.map(str::to_string),
                        versions.1.map(str::to_string),
                        versions.2.map(str::to_string),
                    ),
                );
            }
            Some(path)
        }
        Err(err) => {
            BootTelemetryContext::new("cli_shim", source, NativeBootFailureStage::CliShim, elapsed_ms)
                .versions(versions.0, versions.1, versions.2)
                .report(coordinator, &format!("shim_install_failed: {err}"));
            None
        }
    }
}

pub(crate) fn resolve_existing_managed_launch_checked(
    managed_root: &Path,
    bypass_cached_slot: bool,
) -> Option<ManagedLaunchPaths> {
    resolve_existing_managed_launch_with_dedup(managed_root, bypass_cached_slot, None)
}

fn resolve_existing_managed_launch_with_dedup(
    managed_root: &Path,
    bypass_cached_slot: bool,
    dedup: Option<&BootTelemetryDedup>,
) -> Option<ManagedLaunchPaths> {
    if bypass_cached_slot {
        return None;
    }
    let started = Instant::now();
    let fail = |stage: NativeBootFailureStage, from: Option<&str>, err: &str| {
        BootTelemetryContext::new("cache_resolve", "foreground", stage, started.elapsed().as_millis() as u64)
            .versions(from, None, None)
            .report_with_dedup(dedup, err);
        None
    };
    let pointer = match read_managed_current_pointer_classified(managed_root) {
        Ok(ManagedCurrentPointerRead::Valid(ptr)) => ptr,
        Ok(ManagedCurrentPointerRead::Missing) => return None,
        Ok(ManagedCurrentPointerRead::Corrupt(_)) => return fail(NativeBootFailureStage::CurrentPointer, None, "corrupt_current_json"),
        Err(err) => return fail(NativeBootFailureStage::CurrentPointer, None, &err),
    };
    let Some(node_version) = pointer.node_version.as_deref().map(|v| v.trim().trim_start_matches('v').to_string()) else {
        return fail(NativeBootFailureStage::CacheResolve, Some(&pointer.current_slot), "missing_node");
    };
    let Ok(node_dir) = managed_node_dir(managed_root, &node_version) else {
        return fail(NativeBootFailureStage::CacheResolve, Some(&pointer.current_slot), "missing_node");
    };
    let node_bin = if cfg!(windows) {
        node_dir.join("node.exe")
    } else {
        node_dir.join("bin").join("node")
    };
    if !is_regular_non_symlink_file(&node_bin) {
        return fail(NativeBootFailureStage::CacheResolve, Some(&pointer.current_slot), "missing_node");
    }

    let resolve_slot = |slot: &str| {
        let floor_ok = slot_meets_security_floor(slot, &pointer.min_security_version);
        let entry = managed_slot_dir(managed_root, slot).ok().map(|d| d.join("dist").join("cli").join("index.js"));
        (floor_ok, entry.filter(|p| is_regular_non_symlink_file(p)))
    };
    let (primary_ok, primary_entry) = resolve_slot(&pointer.current_slot);
    let (slot_id, cli_entry) = match (primary_ok, primary_entry, pointer.previous_slot.as_deref()) {
        (true, Some(entry), _) => (pointer.current_slot, entry),
        (_, _, Some(prev)) => match resolve_slot(prev) {
            (true, Some(entry)) => (prev.to_string(), entry),
            (prev_ok, _) => return fail(NativeBootFailureStage::CacheResolve, Some(&pointer.current_slot), if !primary_ok && !prev_ok { "below_security_floor" } else { "missing_slot" }),
        },
        _ => return fail(NativeBootFailureStage::CacheResolve, Some(&pointer.current_slot), if !primary_ok { "below_security_floor" } else { "missing_slot" }),
    };

    let alook_cli = ensure_cli_wrapper_or_report(
        managed_root, None, "foreground", (None, None, Some(&slot_id)), started.elapsed().as_millis() as u64,
    );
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

static APP_RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();

pub(crate) fn register_resource_dir(app: &AppHandle) {
    if let Ok(dir) = app.path().resource_dir() {
        let _ = APP_RESOURCE_DIR.set(dir);
    }
}

pub(crate) fn resolve_bundled_cli_shim_from(
    exe_path: Option<&Path>,
    resource_dir: Option<&Path>,
) -> Option<PathBuf> {
    let mut candidates = Vec::<PathBuf>::new();
    if let Some(exe_dir) = exe_path.and_then(Path::parent) {
        candidates.push(exe_dir.join(BUNDLED_CLI_SHIM_NAME));
        if let Some(parent) = exe_dir.parent() {
            candidates.push(parent.join("Resources").join(BUNDLED_CLI_SHIM_NAME));
            candidates.push(parent.join("lib").join("Alook").join(BUNDLED_CLI_SHIM_NAME));
            candidates.push(
                parent
                    .join("share")
                    .join("alook-desktop")
                    .join(BUNDLED_CLI_SHIM_NAME),
            );
        }
    }
    if let Some(res_dir) = resource_dir {
        candidates.push(res_dir.join(BUNDLED_CLI_SHIM_NAME));
    }
    candidates
        .into_iter()
        .find(|cand| is_regular_non_symlink_file(cand))
}

pub(crate) fn resolve_bundled_cli_shim_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok();
    resolve_bundled_cli_shim_from(exe.as_deref(), APP_RESOURCE_DIR.get().map(PathBuf::as_path))
}

fn ensure_cli_wrapper_path(managed_root: &Path) -> Result<(PathBuf, bool), String> {
    if let Some(bundled) = resolve_bundled_cli_shim_path() {
        let (deployed, changed) = install_and_verify_cli_shim(&bundled, managed_root)?;
        return Ok((resolve_short_path_if_available(&deployed), changed));
    }
    let existing = managed_root.join("bin").join(DEPLOYED_CLI_SHIM_NAME);
    if is_regular_non_symlink_file(&existing) {
        return Ok((resolve_short_path_if_available(&existing), false));
    }
    Err(format!("{BUNDLED_CLI_SHIM_NAME} not bundled in current installation"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BackgroundManifestAction {
    UpgradeSlotForSecurityFloor,
    PersistMetadataOnly,
    NoOp,
}

pub(crate) fn background_manifest_action(
    current: Option<&ManagedCurrentPointer>,
    manifest: &SignedDaemonManifest,
    manifest_timestamp: u64,
) -> BackgroundManifestAction {
    let Some(current) = current else {
        return BackgroundManifestAction::NoOp;
    };
    if !slot_meets_security_floor(&current.current_slot, &manifest.daemon.min_security_version) {
        return BackgroundManifestAction::UpgradeSlotForSecurityFloor;
    }
    if should_persist_manifest_metadata(current, manifest, manifest_timestamp) {
        return BackgroundManifestAction::PersistMetadataOnly;
    }
    BackgroundManifestAction::NoOp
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

pub(crate) fn resolve_manifest_verification_floors(
    managed_root: &Path,
) -> Result<(Option<ManagedCurrentPointer>, Option<String>, Option<u64>), String> {
    resolve_manifest_verification_floors_with_dedup(managed_root, None)
}

fn resolve_manifest_verification_floors_with_dedup(
    managed_root: &Path,
    dedup: Option<&BootTelemetryDedup>,
) -> Result<(Option<ManagedCurrentPointer>, Option<String>, Option<u64>), String> {
    match read_managed_current_pointer_classified(managed_root)? {
        ManagedCurrentPointerRead::Valid(ptr) => {
            let (sec, ts) = (Some(ptr.min_security_version.clone()), Some(ptr.highest_manifest_timestamp));
            Ok((Some(ptr), sec, ts))
        }
        ManagedCurrentPointerRead::Missing => Ok((None, None, None)),
        ManagedCurrentPointerRead::Corrupt(reason) => {
            BootTelemetryContext::new("manifest_floors", "foreground", NativeBootFailureStage::CurrentPointer, 0)
                .report_with_dedup(dedup, &format!("corrupt_current_json:{reason}"));
            Err(format!("corrupt current.json ({reason}): refusing silent overwrite"))
        }
    }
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
        let (disk_ptr, disk_sec, disk_ts) = resolve_manifest_verification_floors(managed_root)?;
        let locked_prev = disk_ptr.or_else(|| prev_ptr.cloned());
        let effective_min_sec = disk_sec
            .as_deref()
            .or_else(|| locked_prev.as_ref().map(|p| p.min_security_version.as_str()))
            .map(|floor| max_semver_floor(floor, min_security_version))
            .unwrap_or_else(|| min_security_version.to_string());
        if !slot_meets_security_floor(new_slot_version, &effective_min_sec) {
            return Err(format!("candidate daemon slot {new_slot_version} is below minSecurityVersion {effective_min_sec}"));
        }
        let floor_ts = disk_ts.or_else(|| locked_prev.as_ref().map(|p| p.highest_manifest_timestamp));
        if floor_ts.is_some_and(|ts| manifest_timestamp < ts) {
            return Err(format!("manifest timestamp {manifest_timestamp} is older than recorded floor {}", floor_ts.unwrap()));
        }
        let effective_ts = floor_ts.map(|ts| ts.max(manifest_timestamp)).unwrap_or(manifest_timestamp);
        let previous_slot = locked_prev
            .as_ref()
            .and_then(|p| if p.current_slot != new_slot_version { Some(p.current_slot.clone()) } else { p.previous_slot.clone() })
            .filter(|prev| prev != new_slot_version && slot_meets_security_floor(prev, &effective_min_sec));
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
) -> Result<Option<ManagedLaunchPaths>, BootProvisionFailure> {
    if !background_upgrade_only {
        if let Some(c) = coordinator {
            c.publish_boot(DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Checking,
                downloaded_bytes: 0,
                total_bytes: None,
                current_asset: None,
                error_message: None,
                retryable: false,
            });
        }
    }

    // Fail fast on corrupt/symlink current.json BEFORE making any network requests.
    let root_c = managed_root.to_path_buf();
    let dedup_c = coordinator.map(DaemonCoordinatorState::boot_telemetry);
    let (prev_ptr, min_sec_owned, min_ts) = run_blocking(move || {
        resolve_manifest_verification_floors_with_dedup(&root_c, dedup_c.as_deref())
    })
    .await
    .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::CurrentPointer, None, err))?;
    let min_sec = min_sec_owned.as_deref();
    let FetchedDaemonManifest { verified, client, channel, allow_local, manifest_url } =
        fetch_verified_daemon_manifest(min_ts, min_sec).await.map_err(|e| *e)?;

    if background_upgrade_only {
        match background_manifest_action(
            prev_ptr.as_ref(),
            &verified.manifest,
            verified.trusted.timestamp,
        ) {
            BackgroundManifestAction::NoOp => return Ok(None),
            BackgroundManifestAction::PersistMetadataOnly => {
                let (root_c, min_sec_ver, ts, published_at) = (
                    managed_root.to_path_buf(),
                    verified.manifest.daemon.min_security_version.clone(),
                    verified.trusted.timestamp,
                    verified.manifest.published_at.clone(),
                );
                let _ = run_blocking(move || {
                    persist_manifest_security_floor(&root_c, &min_sec_ver, ts, &published_at)
                })
                .await
                .map_err(|err| {
                    BootProvisionFailure::new(NativeBootFailureStage::CurrentPointer, None, err)
                })?;
                return Ok(None);
            }
            BackgroundManifestAction::UpgradeSlotForSecurityFloor => {
                // Upgrade and verify the target slot BEFORE raising minSecurityVersion in
                // current.json so a failed download or health check never bricks existing CLI use.
            }
        }
    }

    let node_rt = verified.manifest.node_runtime.as_ref().ok_or_else(|| {
        BootProvisionFailure::new(
            NativeBootFailureStage::Verification,
            Some(manifest_url.clone()),
            "signed manifest missing nodeRuntime metadata",
        )
    })?;
    let is_win_arm64 = detect_windows_arm64_host();
    let (_target_key, node_target) = select_node_runtime_target(
        node_rt,
        std::env::consts::OS,
        std::env::consts::ARCH,
        is_win_arm64,
    )
    .map_err(|err| {
        BootProvisionFailure::new(
            NativeBootFailureStage::Verification,
            Some(manifest_url.clone()),
            err,
        )
    })?;

    let staging = managed_staging_dir(managed_root);
    let staging_c = staging.clone();
    run_blocking(move || ensure_private_dir(&staging_c))
        .await
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::ArchiveExtract, None, err))?;

    // 1. Ensure Node 22 runtime binary is present and healthy (repairing corrupted Node on force_replace).
    let node_version = node_rt.version.clone();
    let node_dir = managed_node_dir(managed_root, &node_version)
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::Verification, None, err))?;
    let is_win_node_archive = cfg!(windows) || node_target.url.ends_with(".zip");
    let expected_node_bin = if is_win_node_archive {
        node_dir.join("node.exe")
    } else {
        node_dir.join("bin").join("node")
    };
    let daemon = &verified.manifest.daemon;
    let slot_dir = managed_slot_dir(managed_root, &daemon.version)
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::Verification, None, err))?;
    let cli_entry = slot_dir.join("dist").join("cli").join("index.js");
    let (node_bin_c, cli_entry_c) = (expected_node_bin.clone(), cli_entry.clone());
    let (node_exists, slot_exists) = tauri::async_runtime::spawn_blocking(move || {
        (is_regular_non_symlink_file(&node_bin_c), is_regular_non_symlink_file(&cli_entry_c))
    })
    .await
    .unwrap_or((false, false));
    let node_healthy = node_exists
        && (!force_replace
            || verify_node_binary_health(&expected_node_bin, &node_version)
                .await
                .is_ok());
    let need_node = !node_healthy;
    let need_slot = force_replace || !slot_exists;

    let combined_total_bytes = compute_combined_download_bytes(
        need_node.then_some(node_target.size_bytes),
        need_slot.then_some(daemon.size_bytes),
    );
    let mut completed_bytes: u64 = 0;

    // 1. Ensure Node 22 runtime binary is present & verified (with live monotonic byte progress).
    let node_bin = if !need_node {
        expected_node_bin
    } else {
        let mut last_emit_at: Option<Instant> = None;
        let mut last_emit_bytes: u64 = 0;
        let mut active_total = combined_total_bytes;
        if let Some(c) = coordinator {
            c.publish_boot(DesktopRuntimeBootSnapshot { phase: DesktopRuntimeBootPhase::Downloading, total_bytes: active_total, current_asset: Some(DesktopRuntimeBootAsset::Runtime), ..Default::default() });
            last_emit_at = Some(Instant::now());
        }
        let mut on_node_progress = |written: u64, content_len: Option<u64>| {
            if active_total.is_none() {
                if let Some(len) = content_len {
                    let slot_part = need_slot.then_some(daemon.size_bytes).filter(|v| *v > 0);
                    active_total = match (need_slot, slot_part) {
                        (false, _) => Some(len),
                        (true, Some(s)) => len.checked_add(s),
                        (true, None) => None,
                    };
                }
            }
            let overall = completed_bytes.saturating_add(written);
            let monotonic = overall.max(last_emit_bytes);
            let clamped = active_total.map_or(monotonic, |t| monotonic.min(t));
            let now = Instant::now();
            if should_emit_boot_progress(
                last_emit_at,
                last_emit_bytes,
                now,
                clamped,
                active_total,
            ) {
                let is_heartbeat = clamped == last_emit_bytes;
                last_emit_at = Some(now);
                last_emit_bytes = clamped;
                if let Some(c) = coordinator {
                    let snap = DesktopRuntimeBootSnapshot {
                        phase: DesktopRuntimeBootPhase::Downloading,
                        downloaded_bytes: clamped,
                        total_bytes: active_total,
                        current_asset: Some(DesktopRuntimeBootAsset::Runtime),
                        error_message: None,
                        retryable: false,
                    };
                    if is_heartbeat {
                        c.publish_boot_heartbeat(snap);
                    } else {
                        c.publish_boot(snap);
                    }
                }
            }
        };
        let node_archive = download_verified_file_with_progress(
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
            &mut on_node_progress,
        )
        .await
        .map_err(|err| {
            let host = err.failed_url.clone().unwrap_or_else(|| {
                select_failed_download_host_url(
                    &err.message,
                    &node_target.url,
                    node_target.fallback_url.as_deref(),
                )
            });
            let stage = if err.is_verification_failure() {
                NativeBootFailureStage::Verification
            } else {
                NativeBootFailureStage::RuntimeDownload
            };
            let dl_summary = err.format_dl_summary();
            BootProvisionFailure::new(stage, Some(host), err.message).with_dl_summary(dl_summary)
        })?;
        let actual_node_size = fs::metadata(node_archive.path())
            .map(|m| m.len())
            .unwrap_or(node_target.size_bytes);
        completed_bytes = completed_bytes.saturating_add(actual_node_size);

        // Enter Verifying (90%) only on final verification; during dual Node+slot downloads stay
        // in Downloading so progress stays strictly monotonic into the slot download.
        if !need_slot {
            if let Some(c) = coordinator {
                c.publish_boot(DesktopRuntimeBootSnapshot { phase: DesktopRuntimeBootPhase::Verifying, downloaded_bytes: active_total.map_or(completed_bytes, |t| completed_bytes.min(t)), total_bytes: active_total, current_asset: Some(DesktopRuntimeBootAsset::Runtime), ..Default::default() });
            }
        }
        let (archive_path, root_c, node_ver_c) = (node_archive.path().to_path_buf(), managed_root.to_path_buf(), node_version.clone());
        let staged_node_dir = run_blocking(move || {
            if is_win_node_archive {
                extract_minimal_node_zip_to_staging(&archive_path, &root_c, &node_ver_c)
            } else {
                extract_minimal_node_targz_to_staging(&archive_path, &root_c, &node_ver_c)
            }
        })
        .await
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::ArchiveExtract, None, err))?;
        let staged_node_bin = if is_win_node_archive {
            staged_node_dir.join("node.exe")
        } else {
            staged_node_dir.join("bin").join("node")
        };
        if let Err(err) = verify_node_binary_health(&staged_node_bin, &node_version).await {
            let _ = tauri::async_runtime::spawn_blocking(move || fs::remove_dir_all(&staged_node_dir)).await;
            return Err(BootProvisionFailure::new(
                NativeBootFailureStage::Verification,
                None,
                err,
            ));
        }
        let (root_c, node_ver_c) = (managed_root.to_path_buf(), node_version.clone());
        run_blocking(move || {
            publish_staged_managed_node(&staged_node_dir, &root_c, &node_ver_c, is_win_node_archive, force_replace)
        })
        .await
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::ArchiveExtract, None, err))?
    };

    // 2. Stage and health-probe daemon slot inside private 0700 staging dir BEFORE replacing
    // any existing slot directory so a failing health probe leaves the existing slot untouched.
    if need_slot {
        let (tarball_sig_bytes, tarball_sig_url) =
            match fetch_small_text(&client, &daemon.sig_url, MINISIG_MAX_BYTES, allow_local).await {
                Ok(bytes) => (bytes, daemon.sig_url.clone()),
                Err(primary_err) => {
                    if let Some(fb_sig) = daemon.fallback_sig_url.as_deref() {
                        let bytes = fetch_small_text(&client, fb_sig, MINISIG_MAX_BYTES, allow_local)
                            .await
                            .map_err(|err| {
                                BootProvisionFailure::new(
                                    NativeBootFailureStage::ConnectorDownload,
                                    Some(fb_sig.to_string()),
                                    err,
                                )
                            })?;
                        (bytes, fb_sig.to_string())
                    } else {
                        return Err(BootProvisionFailure::new(
                            NativeBootFailureStage::ConnectorDownload,
                            Some(daemon.sig_url.clone()),
                            primary_err,
                        ));
                    }
                }
            };
        let tarball_sig_text = String::from_utf8(tarball_sig_bytes).map_err(|_| {
            BootProvisionFailure::new(
                NativeBootFailureStage::Verification,
                Some(tarball_sig_url.clone()),
                "tarball signature is not valid UTF-8",
            )
        })?;
        let tarball_name = format!("alook-daemon-{}.tar.gz", daemon.version);
        let stream_verifier = PreparedStreamVerifier::new(
            &tarball_sig_text,
            DAEMON_MINISIGN_PUBLIC_KEYS,
            Some(&tarball_name),
            Some(&daemon.version),
        )
        .map_err(|err| {
            BootProvisionFailure::new(
                NativeBootFailureStage::Verification,
                Some(tarball_sig_url),
                err,
            )
        })?;

        let mut last_emit_at: Option<Instant> = None;
        let mut last_emit_bytes: u64 = completed_bytes;
        let mut active_total = combined_total_bytes;
        if let Some(c) = coordinator {
            c.publish_boot(DesktopRuntimeBootSnapshot { phase: DesktopRuntimeBootPhase::Downloading, downloaded_bytes: active_total.map_or(completed_bytes, |t| completed_bytes.min(t)), total_bytes: active_total, current_asset: Some(DesktopRuntimeBootAsset::Connector), ..Default::default() });
            last_emit_at = Some(Instant::now());
        }
        let mut on_slot_progress = |written: u64, content_len: Option<u64>| {
            if active_total.is_none() {
                if let Some(len) = content_len {
                    active_total = completed_bytes.checked_add(len);
                }
            }
            let overall = completed_bytes.saturating_add(written);
            let monotonic = overall.max(last_emit_bytes);
            let clamped = active_total.map_or(monotonic, |t| monotonic.min(t));
            let now = Instant::now();
            if should_emit_boot_progress(
                last_emit_at,
                last_emit_bytes,
                now,
                clamped,
                active_total,
            ) {
                let is_heartbeat = clamped == last_emit_bytes;
                last_emit_at = Some(now);
                last_emit_bytes = clamped;
                if let Some(c) = coordinator {
                    let snap = DesktopRuntimeBootSnapshot {
                        phase: DesktopRuntimeBootPhase::Downloading,
                        downloaded_bytes: clamped,
                        total_bytes: active_total,
                        current_asset: Some(DesktopRuntimeBootAsset::Connector),
                        error_message: None,
                        retryable: false,
                    };
                    if is_heartbeat {
                        c.publish_boot_heartbeat(snap);
                    } else {
                        c.publish_boot(snap);
                    }
                }
            }
        };
        let tarball_file = download_verified_file_with_progress(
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
            &mut on_slot_progress,
        )
        .await
        .map_err(|err| {
            let host = err.failed_url.clone().unwrap_or_else(|| {
                select_failed_download_host_url(
                    &err.message,
                    &daemon.url,
                    daemon.fallback_url.as_deref(),
                )
            });
            let stage = if err.is_verification_failure() {
                NativeBootFailureStage::Verification
            } else {
                NativeBootFailureStage::ConnectorDownload
            };
            let dl_summary = err.format_dl_summary();
            BootProvisionFailure::new(stage, Some(host), err.message).with_dl_summary(dl_summary)
        })?;
        let actual_slot_size = fs::metadata(tarball_file.path())
            .map(|m| m.len())
            .unwrap_or(daemon.size_bytes);
        completed_bytes = completed_bytes.saturating_add(actual_slot_size);

        if let Some(c) = coordinator {
            c.publish_boot(DesktopRuntimeBootSnapshot { phase: DesktopRuntimeBootPhase::Verifying, downloaded_bytes: active_total.map_or(completed_bytes, |t| completed_bytes.min(t)), total_bytes: active_total, current_asset: Some(DesktopRuntimeBootAsset::Connector), ..Default::default() });
        }
        let (tarball_path, root_c, daemon_ver_c) = (tarball_file.path().to_path_buf(), managed_root.to_path_buf(), daemon.version.clone());
        let staged_slot_dir = run_blocking(move || {
            extract_managed_slot_targz_to_staging(&tarball_path, &root_c, &daemon_ver_c)
        })
        .await
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::ArchiveExtract, None, err))?;
        let staged_cli_entry = staged_slot_dir.join("dist").join("cli").join("index.js");
        if let Err(err) =
            verify_staged_slot_health(&node_bin, &staged_cli_entry, &daemon.version).await
        {
            let _ = tauri::async_runtime::spawn_blocking(move || fs::remove_dir_all(&staged_slot_dir)).await;
            return Err(BootProvisionFailure::new(
                NativeBootFailureStage::Verification,
                None,
                err,
            ));
        }
        let (root_c, daemon_ver_c) = (managed_root.to_path_buf(), daemon.version.clone());
        run_blocking(move || {
            publish_staged_managed_slot(&staged_slot_dir, &root_c, &daemon_ver_c, force_replace)
        })
        .await
        .map_err(|err| BootProvisionFailure::new(NativeBootFailureStage::ArchiveExtract, None, err))?;
    } else {
        verify_staged_slot_health(&node_bin, &cli_entry, &daemon.version)
            .await
            .map_err(|err| {
                BootProvisionFailure::new(NativeBootFailureStage::Verification, None, err)
            })?;
    }

    // 3. Atomically commit current.json under current.lock (automatic slot GC stays disabled
    // until real lease writers exist).
    let (root_c, prev_c, node_ver_c, daemon_ver_c, min_sec_c, ts_c, published_c) = (
        managed_root.to_path_buf(),
        prev_ptr.clone(),
        node_version.clone(),
        daemon.version.clone(),
        daemon.min_security_version.clone(),
        verified.trusted.timestamp,
        verified.manifest.published_at.clone(),
    );
    run_blocking(move || {
        commit_managed_slot_pointer_with_health(
            &root_c, prev_c.as_ref(), &node_ver_c, &daemon_ver_c, &min_sec_c, ts_c, &published_c, || Ok(()),
        )
    })
    .await
    .map_err(|err| BootProvisionFailure {
        stage: NativeBootFailureStage::CurrentPointer,
        host_url: None,
        versions: (prev_ptr.as_ref().map(|p| p.current_slot.clone()), Some(daemon.version.clone()), prev_ptr.as_ref().map(|p| p.current_slot.clone())),
        dl_summary: None,
        raw_error: err,
    })?;

    let cli_source = if background_upgrade_only { "background" } else { "foreground" };
    let root_c = managed_root.to_path_buf();
    let alook_cli = run_blocking(move || ensure_cli_wrapper_path(&root_c))
        .await
        .map(|(path, _)| path)
        .map_err(|err| {
            BootTelemetryContext::new("cli_shim", cli_source, NativeBootFailureStage::CliShim, 0)
                .versions(prev_ptr.as_ref().map(|p| p.current_slot.as_str()), Some(&daemon.version), Some(&daemon.version))
                .report(coordinator, &format!("shim_install_failed: {err}"));
        })
        .ok();
    if let Some(c) = coordinator {
        c.publish_boot(DesktopRuntimeBootSnapshot { phase: DesktopRuntimeBootPhase::Ready, downloaded_bytes: combined_total_bytes.map_or(completed_bytes, |t| completed_bytes.min(t)), total_bytes: combined_total_bytes, ..Default::default() });
    }
    if let Some(cli_path) = alook_cli.clone() {
        spawn_cli_shim_smoke_check(
            cli_path,
            managed_root.to_path_buf(),
            cli_source,
            (
                prev_ptr.as_ref().map(|p| p.current_slot.clone()),
                Some(daemon.version.clone()),
                Some(daemon.version.clone()),
            ),
        );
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
        let started = Instant::now();
        let root_c = managed_root.clone();
        let running_ver = blocking_opt(move || read_managed_current_pointer(&root_c).ok().flatten().map(|p| p.current_slot)).await;
        if let Err(failure) = provision_or_upgrade_managed_runtime(&managed_root, None, false, true).await {
            failure.report(None, "bg_update", "background", running_ver.as_deref(), started);
        }
    });
}

pub(crate) async fn ensure_managed_runtime_ready_with_options(
    managed_root: &Path,
    coordinator: Option<&DaemonCoordinatorState>,
    bypass_cached_slot: bool,
) -> Result<ManagedLaunchPaths, String> {
    let root_c = managed_root.to_path_buf();
    let dedup_c = coordinator.map(DaemonCoordinatorState::boot_telemetry);
    if let Some(existing) = blocking_opt(move || {
        resolve_existing_managed_launch_with_dedup(&root_c, bypass_cached_slot, dedup_c.as_deref())
    })
    .await
    {
        if let Some(c) = coordinator {
            c.publish_boot(DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Ready,
                downloaded_bytes: 0,
                total_bytes: None,
                current_asset: None,
                error_message: None,
                retryable: false,
            });
        }
        let lock = coordinator
            .map(DaemonCoordinatorState::provision_lock)
            .unwrap_or_else(fallback_provision_lock);
        spawn_background_slot_upgrade_check(managed_root.to_path_buf(), lock);
        return Ok(existing);
    }

    let lock = coordinator
        .map(DaemonCoordinatorState::provision_lock)
        .unwrap_or_else(fallback_provision_lock);
    let _guard = lock.lock().await;

    if !bypass_cached_slot {
        let root_c = managed_root.to_path_buf();
        let dedup_c = coordinator.map(DaemonCoordinatorState::boot_telemetry);
        if let Some(existing) = blocking_opt(move || {
            resolve_existing_managed_launch_with_dedup(&root_c, false, dedup_c.as_deref())
        })
        .await
        {
            if let Some(c) = coordinator {
                c.publish_boot(DesktopRuntimeBootSnapshot {
                    phase: DesktopRuntimeBootPhase::Ready,
                    downloaded_bytes: 0,
                    total_bytes: None,
                    current_asset: None,
                    error_message: None,
                    retryable: false,
                });
            }
            return Ok(existing);
        }
    }

    let started = Instant::now();
    let root_c = managed_root.to_path_buf();
    let prior_version = blocking_opt(move || read_managed_current_pointer(&root_c).ok().flatten().map(|p| p.current_slot)).await;
    match provision_or_upgrade_managed_runtime(managed_root, coordinator, bypass_cached_slot, false)
        .await
    {
        Ok(Some(paths)) => Ok(paths),
        Ok(None) => Err("managed runtime provisioning produced no launchable slot".to_string()),
        Err(failure) => {
            failure.report(coordinator, "provision", "foreground", prior_version.as_deref(), started);
            if let Some(c) = coordinator {
                let prev = c.boot_snapshot();
                c.publish_boot(DesktopRuntimeBootSnapshot {
                    phase: DesktopRuntimeBootPhase::Error,
                    downloaded_bytes: prev.downloaded_bytes,
                    total_bytes: prev.total_bytes,
                    current_asset: prev.current_asset,
                    error_message: Some(sanitize_boot_error_message(&failure.raw_error)),
                    retryable: true,
                });
            }
            Err(failure.raw_error)
        }
    }
}

pub(crate) async fn ensure_managed_runtime_ready(
    managed_root: &Path,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<ManagedLaunchPaths, String> {
    ensure_managed_runtime_ready_with_options(managed_root, coordinator, false).await
}

fn protected_external_or_legacy_flags(
    data_dir: Option<&Path>, active_owner: Option<&str>,
) -> (bool, bool) {
    let Some(dir) = data_dir else { return (false, false); };
    let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
    let LocalDaemonDiscoveryOutcome::Known(d) = discover_local_daemons_in(Some(dir), server_url, ws_url, false) else {
        return (false, false);
    };
    d.machines.iter().fold((false, false), |(any, running), m| {
        let matches = match active_owner {
            Some(owner) => {
                m.owner_user_id.as_deref() == Some(owner)
                    && !matches!(m.install_source.as_deref(), Some("managed" | "managed-slot"))
            }
            None => m.install_source.as_deref() == Some("external") || (m.install_source.is_none() && m.running),
        };
        (any || matches, running || (matches && m.running))
    })
}

pub(crate) fn resolve_daemon_runtime_in_with_env_probe(
    managed_root: Option<&Path>,
    env_probe: &ShellEnvResolution,
    protected: (bool, bool),
) -> DaemonRuntimeResolution {
    let (external_outcome, degraded_reason) = match env_probe {
        ShellEnvResolution::Full(entries) => {
            (resolve_external_daemon_outcome_in(managed_root, entries), None)
        }
        ShellEnvResolution::Degraded { env, reason } => (
            resolve_external_daemon_outcome_in(managed_root, env),
            Some(reason.as_str()),
        ),
        ShellEnvResolution::Unavailable { reason } => (
            ExternalDaemonProbeOutcome::Unavailable {
                reason: format!("Could not resolve shell PATH for external CLI: {reason}"),
            },
            None,
        ),
    };
    resolve_daemon_runtime_from_external_outcome(
        managed_root,
        external_outcome,
        degraded_reason,
        protected,
    )
}

fn resolve_daemon_runtime_from_external_outcome(
    managed_root: Option<&Path>,
    external_outcome: ExternalDaemonProbeOutcome,
    degraded_reason: Option<&str>,
    (has_any_protected, has_running_protected): (bool, bool),
) -> DaemonRuntimeResolution {
    if let ExternalDaemonProbeOutcome::Verified(ext) = external_outcome {
        return DaemonRuntimeResolution::VerifiedExternal(ext);
    }
    if has_running_protected {
        return DaemonRuntimeResolution::RunningProtectedExternal;
    }
    if let ExternalDaemonProbeOutcome::Unavailable { ref reason } = external_outcome {
        if degraded_reason.is_some() || has_any_protected {
            return DaemonRuntimeResolution::Unavailable {
                reason: reason.clone(),
            };
        }
    }
    if degraded_reason.is_some() && has_any_protected {
        return DaemonRuntimeResolution::Unavailable {
            reason: format!(
                "Could not resolve shell PATH for external CLI: {}",
                degraded_reason.unwrap_or("shell_env_unknown")
            ),
        };
    }
    let Some(root) = managed_root else {
        return DaemonRuntimeResolution::Unavailable {
            reason: "managed_root_unavailable: Alook managed runtime folder is unavailable.".into(),
        };
    };
    match read_managed_current_pointer_classified(root) {
        Ok(ManagedCurrentPointerRead::Valid(_)) => {
            if let Some(managed) = resolve_existing_managed_launch(root) {
                return DaemonRuntimeResolution::VerifiedManaged(managed);
            }
        }
        Ok(ManagedCurrentPointerRead::Missing) => {}
        Ok(ManagedCurrentPointerRead::Corrupt(r)) => {
            return DaemonRuntimeResolution::Unavailable {
                reason: format!("corrupt_current_json: {r}"),
            };
        }
        Err(reason) => return DaemonRuntimeResolution::Unavailable { reason },
    }
    match external_outcome {
        ExternalDaemonProbeOutcome::Unavailable { reason } => {
            DaemonRuntimeResolution::Unavailable { reason }
        }
        ExternalDaemonProbeOutcome::Absent => DaemonRuntimeResolution::NeedsInstall,
        ExternalDaemonProbeOutcome::Verified(ext) => DaemonRuntimeResolution::VerifiedExternal(ext),
    }
}

#[cfg(test)]
pub(crate) fn resolve_daemon_runtime_in_with_context(
    managed_root: Option<&Path>,
    env: Result<&[(String, String)], &str>,
    protected: (bool, bool),
) -> DaemonRuntimeResolution {
    let probe = match env {
        Ok(entries) => ShellEnvResolution::Full(entries.to_vec()),
        Err(reason) => ShellEnvResolution::Unavailable {
            reason: reason.to_string(),
        },
    };
    resolve_daemon_runtime_in_with_env_probe(managed_root, &probe, protected)
}

#[cfg(test)]
pub(crate) fn resolve_daemon_runtime_in(
    managed_root: Option<&Path>, env: &[(String, String)],
) -> DaemonRuntimeResolution {
    resolve_daemon_runtime_in_with_context(managed_root, Ok(env), (false, false))
}

pub(crate) async fn resolve_daemon_runtime_capability() -> DaemonRuntimeCapability {
    let (managed_root, env_probe) = (
        resolve_default_managed_root(),
        resolve_environment_detailed().await,
    );
    tauri::async_runtime::spawn_blocking(move || {
        resolve_daemon_runtime_in_with_env_probe(managed_root.as_deref(), &env_probe, (false, false))
            .to_capability()
    })
    .await
    .unwrap_or(DaemonRuntimeCapability {
        available: false,
        reason: Some("Could not check Alook local runtime.".into()),
        node_version: None,
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum StartupReceiptProbe { Ready(DaemonStartupReceipt), Pending(&'static str) }

pub(crate) fn inspect_startup_receipt_at<F>(
    receipt_path: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    pid_alive: F,
) -> Result<StartupReceiptProbe, String>
where
    F: Fn(u32) -> bool,
{
    let meta = match fs::symlink_metadata(receipt_path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(StartupReceiptProbe::Pending("receipt_missing"))
        }
        Err(err) => return Err(format!("receipt_unreadable: failed stat on startup receipt: {err}")),
    };
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 32 * 1024 {
        return Err("receipt_unreadable: invalid startup receipt file".to_string());
    }
    let raw = match fs::read_to_string(receipt_path) {
        Ok(raw) => raw,
        Err(_) => return Ok(StartupReceiptProbe::Pending("receipt_unreadable")),
    };
    let receipt: DaemonStartupReceipt = match serde_json::from_str(&raw) {
        Ok(parsed) => parsed,
        Err(_) => return Ok(StartupReceiptProbe::Pending("receipt_invalid_json")),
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
        return Ok(StartupReceiptProbe::Pending("receipt_phase_pending"));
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
    Ok(StartupReceiptProbe::Ready(receipt))
}

async fn wait_for_startup_receipt(
    receipt_path: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    running_version: &str,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, String> {
    let started = Instant::now();
    let deadline = started + RECEIPT_POLL_TIMEOUT;
    let mut last_pending_reason: &'static str;
    loop {
        match inspect_startup_receipt_at(receipt_path, expected_machine_id, expected_owner, is_process_alive) {
            Ok(StartupReceiptProbe::Ready(receipt)) => return Ok(receipt),
            Ok(StartupReceiptProbe::Pending(pending_reason)) => last_pending_reason = pending_reason,
            Err(err) => {
                BootTelemetryContext::new("startup_receipt", "foreground", NativeBootFailureStage::StartupReceipt, started.elapsed().as_millis() as u64)
                    .versions(None, None, Some(running_version))
                    .report(coordinator, &err);
                return Err(err);
            }
        }
        if Instant::now() >= deadline {
            BootTelemetryContext::new("startup_receipt", "foreground", NativeBootFailureStage::StartupReceipt, started.elapsed().as_millis() as u64)
                .versions(None, None, Some(running_version))
                .report(coordinator, last_pending_reason);
            return Err(format!("Timed out waiting for local daemon startup receipt ({last_pending_reason})."));
        }
        tokio::time::sleep(RECEIPT_POLL_INTERVAL).await;
    }
}

fn prepare_receipt_path(data_dir: &Path) -> Result<PathBuf, String> {
    ensure_private_daemon_data_dirs(data_dir)?;
    let run_dir = data_dir.join("run");
    ensure_private_dir(&run_dir)?;
    let token = random_hex(12)?;
    Ok(run_dir.join(format!("start-receipt-{token}.json")))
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DaemonLaunchFailureStage {
    Provision, PreLaunchSlot, PreLaunchExternal, RuntimeLaunch, StartupReceipt, AccountChanged,
}
impl DaemonLaunchFailureStage {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Provision => "provision", Self::PreLaunchSlot => "pre_launch_slot",
            Self::PreLaunchExternal => "pre_launch_external", Self::RuntimeLaunch => "runtime_launch",
            Self::StartupReceipt => "startup_receipt", Self::AccountChanged => "account_changed",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DaemonLaunchFailure {
    pub(crate) message: String,
    pub(crate) stage: DaemonLaunchFailureStage,
    pub(crate) credential_delivered: bool,
    pub(crate) telemetry_reason: Option<&'static str>,
    pub(crate) telemetry_detail: Option<String>,
}
impl DaemonLaunchFailure {
    fn new(stage: DaemonLaunchFailureStage, credential_delivered: bool, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            stage,
            credential_delivered,
            telemetry_reason: None,
            telemetry_detail: None,
        }
    }
    fn with_telemetry(mut self, reason: Option<&'static str>, detail: Option<String>) -> Self {
        self.telemetry_reason = reason;
        self.telemetry_detail = detail;
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ManagedLaunchAttemptError {
    message: String,
    kind: ManagedLaunchFailureKind,
    credential_delivered: bool,
    telemetry_reason: Option<&'static str>,
    telemetry_detail: Option<String>,
}
impl ManagedLaunchAttemptError {
    fn new(
        message: String,
        kind: ManagedLaunchFailureKind,
        credential_delivered: bool,
        telemetry_reason: Option<&'static str>,
        telemetry_detail: Option<String>,
    ) -> Self {
        Self { message, kind, credential_delivered, telemetry_reason, telemetry_detail }
    }
}

fn fallback_telemetry_reason(raw_error: &str, fallback: &'static str) -> &'static str {
    match classify_boot_error_reason(raw_error) {
        "unknown" => fallback,
        known => known,
    }
}

pub(crate) fn classify_nonzero_daemon_exit_reason(stderr: &str, user_msg: &str) -> &'static str {
    if looks_like_broken_slot_entrypoint(stderr) {
        "broken_slot_entrypoint"
    } else if user_msg.contains("Node.js 22.12 or newer is required") {
        "runtime_version_unsupported"
    } else {
        "daemon_exit_nonzero"
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ManagedLaunchFailureKind { NonRetryable, PreLaunchBrokenSlot, PostLaunchRuntime }

pub(crate) fn should_mutate_slot_pointer_and_retry(
    from_cache: bool, kind: ManagedLaunchFailureKind, one_time_token: bool, credential_delivered: bool,
) -> bool {
    from_cache && kind == ManagedLaunchFailureKind::PreLaunchBrokenSlot && !credential_delivered && can_retry_managed_launch(kind, one_time_token)
}

pub(crate) fn is_one_time_token_command(extra_args: &[String], stdin_payload: Option<&str>) -> bool {
    stdin_payload.is_some()
        || extra_args.iter().any(|arg| {
            matches!(arg.as_str(), "reconnect" | "pair" | "--credential-stdin" | "--machine-key")
                || arg.starts_with("--machine-key=")
        })
}

pub(crate) fn may_have_consumed_one_time_token(kind: ManagedLaunchFailureKind) -> bool {
    kind != ManagedLaunchFailureKind::PreLaunchBrokenSlot
}

pub(crate) fn can_retry_managed_launch(kind: ManagedLaunchFailureKind, one_time_token: bool) -> bool {
    kind != ManagedLaunchFailureKind::NonRetryable && !(one_time_token && may_have_consumed_one_time_token(kind))
}

pub(crate) fn looks_like_broken_slot_entrypoint(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("err_module_not_found")
        || lower.contains("cannot find module")
        || lower.contains("syntaxerror")
        || lower.contains("cannot find package")
        || lower.contains("err_invalid_module_specifier")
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

pub(crate) fn extract_cli_stdout_error(stdout: &str) -> Option<String> {
    stdout.lines().rev().find_map(|line| {
        let trimmed = line.trim();
        let obj = trimmed.starts_with('{').then(|| serde_json::from_str::<serde_json::Value>(trimmed).ok()).flatten()?;
        if obj.get("success").is_some() { return None; }
        match obj.get("error")? {
            serde_json::Value::String(s) => (!s.trim().is_empty()).then(|| s.trim().to_string()),
            serde_json::Value::Null | serde_json::Value::Bool(false) => None,
            other => Some(other.to_string()),
        }
    })
}

pub(crate) fn classify_spawn_failure_kind(from_cache: bool, has_stdin_payload: bool, error: &str) -> ManagedLaunchFailureKind {
    if !should_retry_cached_slot_after_spawn_error(from_cache, error) {
        return ManagedLaunchFailureKind::NonRetryable;
    }
    let lower = error.to_ascii_lowercase();
    if has_stdin_payload || lower.contains("within 60 seconds") || lower.contains("timed out") || lower.contains("timeout") || lower.contains("piping stdin") {
        ManagedLaunchFailureKind::PostLaunchRuntime
    } else {
        ManagedLaunchFailureKind::PreLaunchBrokenSlot
    }
}

pub(crate) fn classify_exit_failure_kind(
    from_cache: bool, has_stdin_payload: bool, has_receipt: bool, stdout: &str, stderr: &str,
) -> ManagedLaunchFailureKind {
    if !from_cache || extract_cli_stdout_error(stdout).is_some() {
        ManagedLaunchFailureKind::NonRetryable
    } else if !has_stdin_payload && !has_receipt && looks_like_broken_slot_entrypoint(stderr) {
        ManagedLaunchFailureKind::PreLaunchBrokenSlot
    } else if should_retry_cached_slot_after_spawn_error(true, &format!("{stdout} {stderr}")) {
        ManagedLaunchFailureKind::PostLaunchRuntime
    } else {
        ManagedLaunchFailureKind::NonRetryable
    }
}

fn verify_managed_launch_pointer_current(managed_root: &Path, expected_slot_id: &str) -> Result<(), String> {
    let ptr = match read_managed_current_pointer_classified(managed_root)? {
        ManagedCurrentPointerRead::Valid(ptr) => ptr,
        ManagedCurrentPointerRead::Missing => return Err("managed runtime current.json is missing".into()),
        ManagedCurrentPointerRead::Corrupt(reason) => return Err(format!("corrupt_current_json:{reason}")),
    };
    if !slot_meets_security_floor(expected_slot_id, &ptr.min_security_version) {
        return Err(format!("managed slot {expected_slot_id} is below minSecurityVersion {}", ptr.min_security_version));
    }
    let primary_missing = ptr.current_slot != expected_slot_id
        && !managed_slot_dir(managed_root, &ptr.current_slot)
            .is_ok_and(|d| is_regular_non_symlink_file(&d.join("dist").join("cli").join("index.js")));
    if ptr.current_slot == expected_slot_id || (primary_missing && ptr.previous_slot.as_deref() == Some(expected_slot_id)) {
        return Ok(());
    }
    Err(format!("managed slot changed concurrently (expected {expected_slot_id}, current {})", ptr.current_slot))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DaemonLaunchTargetMode {
    FirstPair,
    ExistingMachine { install_source: Option<String> },
}

async fn run_managed_daemon_command_once(
    launch: &ManagedLaunchPaths,
    extra_args: &[String],
    stdin_payload: Option<zeroize::Zeroizing<String>>,
    data_dir: &Path,
    expected_machine_id: Option<&str>,
    expected_owner: Option<&str>,
    expected_auth_generation: Option<u64>,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, ManagedLaunchAttemptError> {
    if let (Some(owner), Some(gen)) = (expected_owner, expected_auth_generation) {
        ensure_active_account_unchanged(owner, gen)
            .map_err(|err| ManagedLaunchAttemptError::new(err, ManagedLaunchFailureKind::NonRetryable, false, Some("account_changed"), None))?;
    }

    let data_dir_c = data_dir.to_path_buf();
    let receipt_path = run_blocking(move || prepare_receipt_path(&data_dir_c))
        .await
        .map_err(|err| {
            let reason = fallback_telemetry_reason(&err, "receipt_prepare_failed");
            ManagedLaunchAttemptError::new(err, ManagedLaunchFailureKind::NonRetryable, false, Some(reason), None)
        })?;
    let full_args = managed_daemon_command_args(extra_args, &receipt_path);
    let node_args: Vec<OsString> = managed_node_args_for_entry(&launch.cli_entry, &full_args);

    let raw_env = resolve_environment()
        .await
        .unwrap_or_else(|_| std::env::vars().collect());
    let mut env_entries = sanitize_managed_daemon_env(raw_env);
    env_entries.push(("ALOOK_INSTALL_SOURCE".to_string(), "managed-slot".to_string()));
    env_entries.push((
        "ALOOK_DESKTOP_NATIVE_REBIND_SECRET".to_string(),
        crate::owner_auth::native_rebind_secret().to_string(),
    ));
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
    let verified_helper = blocking_opt(crate::computer_permissions::resolve_computer_helper).await;
    #[cfg(not(target_os = "macos"))]
    let verified_helper: Option<PathBuf> = None;
    apply_managed_computer_helper_env(
        &mut env_entries,
        cfg!(target_os = "macos"),
        verified_helper.as_deref(),
    );

    if let (Some(owner), Some(gen)) = (expected_owner, expected_auth_generation) {
        ensure_active_account_unchanged(owner, gen)
            .map_err(|err| ManagedLaunchAttemptError::new(err, ManagedLaunchFailureKind::NonRetryable, false, Some("account_changed"), None))?;
    }

    let (managed_root_c, slot_id_c, node_bin) = (launch.managed_root.clone(), launch.slot_id.clone(), launch.node_bin.clone());
    let from_cache = launch.from_cache;
    let has_stdin_payload = stdin_payload.is_some();
    let expected_owner_owned = expected_owner.map(str::to_string);
    let spawn_res = tauri::async_runtime::spawn_blocking(move || {
        if let (Some(owner), Some(gen)) = (expected_owner_owned.as_deref(), expected_auth_generation)
        {
            ensure_active_account_unchanged(owner, gen)
                .map_err(|err| ManagedLaunchAttemptError::new(err, ManagedLaunchFailureKind::NonRetryable, false, Some("account_changed"), None))?;
        }
        verify_managed_launch_pointer_current(&managed_root_c, &slot_id_c)
            .map_err(|err| {
                let reason = fallback_telemetry_reason(&err, "current_pointer_failed");
                ManagedLaunchAttemptError::new(err, ManagedLaunchFailureKind::NonRetryable, false, Some(reason), None)
            })?;
        spawn_detached_managed_process_detailed(
            &node_bin,
            &node_args,
            &env_entries,
            stdin_payload,
            DAEMON_START_TIMEOUT,
            "Couldn't connect this computer within 60 seconds. Check your network and try again."
                .to_string(),
        )
        .map_err(|err| {
            let kind = if !err.spawned && !err.credential_delivered {
                if should_retry_cached_slot_after_spawn_error(from_cache, &err.message) {
                    ManagedLaunchFailureKind::PreLaunchBrokenSlot
                } else {
                    ManagedLaunchFailureKind::NonRetryable
                }
            } else {
                classify_spawn_failure_kind(from_cache, has_stdin_payload, &err.message)
            };
            let reason = if !err.spawned {
                "spawn_failed"
            } else {
                fallback_telemetry_reason(&err.message, "spawn_failed")
            };
            ManagedLaunchAttemptError::new(err.message, kind, err.credential_delivered, Some(reason), None)
        })
    })
    .await
    .map_err(|err| ManagedLaunchAttemptError::new(err.to_string(), ManagedLaunchFailureKind::NonRetryable, has_stdin_payload, Some("daemon_spawn_join_error"), None))?;

    let output = match spawn_res {
        Ok(out) => out,
        Err(err) => {
            let _ = fs::remove_file(&receipt_path);
            return Err(err);
        }
    };

    if !output.success {
        let kind = classify_exit_failure_kind(
            launch.from_cache, has_stdin_payload, receipt_path.is_file(), &output.stdout, &output.stderr,
        );
        let _ = fs::remove_file(&receipt_path);
        let user_msg = daemon_failure_message(&output.stdout, &output.stderr);
        let reason = classify_nonzero_daemon_exit_reason(&output.stderr, &user_msg);
        let detail = format_cli_shim_exit_code(output.exit_code);
        return Err(ManagedLaunchAttemptError::new(user_msg, kind, has_stdin_payload, Some(reason), Some(detail)));
    }

    if let Some(cli_error) = extract_cli_stdout_error(&output.stdout) {
        let _ = fs::remove_file(&receipt_path);
        return Err(ManagedLaunchAttemptError::new(
            daemon_failure_message(&cli_error, ""),
            ManagedLaunchFailureKind::NonRetryable,
            has_stdin_payload,
            Some("cli_stdout_error"),
            None,
        ));
    }

    let receipt = wait_for_startup_receipt(&receipt_path, expected_machine_id, expected_owner, &launch.slot_id, coordinator).await;
    let _ = fs::remove_file(&receipt_path);
    receipt.map_err(|err| {
        let kind = if launch.from_cache && should_retry_cached_slot_after_spawn_error(true, &err) {
            ManagedLaunchFailureKind::PostLaunchRuntime
        } else {
            ManagedLaunchFailureKind::NonRetryable
        };
        let reason = fallback_telemetry_reason(&err, "receipt_error");
        ManagedLaunchAttemptError::new(err, kind, has_stdin_payload, Some(reason), None)
    })
}

async fn run_external_daemon_command_once(
    ext: &VerifiedExternalLaunch, raw_env: &[(String, String)], extra_args: &[String],
    stdin_payload: Option<zeroize::Zeroizing<String>>, data_dir: &Path, expected_machine_id: Option<&str>,
    expected_owner: Option<&str>, expected_auth_generation: Option<u64>, coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, DaemonLaunchFailure> {
    use DaemonLaunchFailureStage as Stage;
    if let (Some(o), Some(g)) = (expected_owner, expected_auth_generation) {
        ensure_active_account_unchanged(o, g).map_err(|e| DaemonLaunchFailure::new(Stage::AccountChanged, false, e))?;
    }
    let data_dir_c = data_dir.to_path_buf();
    let receipt_path = run_blocking(move || prepare_receipt_path(&data_dir_c))
        .await
        .map_err(|e| DaemonLaunchFailure::new(Stage::PreLaunchExternal, false, e))?;
    let mut node_args = vec![ext.cli_entry.as_os_str().to_os_string()];
    node_args.extend(extra_args.iter().map(OsString::from));
    node_args.extend(["--install-source".into(), "npm".into(), "--startup-receipt".into(), receipt_path.as_os_str().to_os_string()]);
    let mut env_entries = sanitize_managed_daemon_env(raw_env.iter().cloned());
    env_entries.retain(|(k, _)| !matches!(k.to_ascii_uppercase().as_str(), ALOOK_MANAGED_ROOT_ENV | ALOOK_DAEMON_SLOT_ID_ENV));
    env_entries.push(("ALOOK_INSTALL_SOURCE".into(), "npm".into()));
    env_entries.push((
        "ALOOK_DESKTOP_NATIVE_REBIND_SECRET".into(),
        crate::owner_auth::native_rebind_secret().into(),
    ));
    let has_stdin = stdin_payload.is_some();
    let (node_bin, owner_owned) = (ext.node_bin.clone(), expected_owner.map(str::to_string));
    let output = tauri::async_runtime::spawn_blocking(move || {
        if let (Some(o), Some(g)) = (owner_owned.as_deref(), expected_auth_generation) {
            ensure_active_account_unchanged(o, g).map_err(|e| DaemonLaunchFailure::new(Stage::AccountChanged, false, e))?;
        }
        spawn_detached_managed_process_detailed(
            &node_bin, &node_args, &env_entries, stdin_payload, DAEMON_START_TIMEOUT,
            "Couldn't connect this computer within 60 seconds. Check your network and try again.".into(),
        ).map_err(|err| DaemonLaunchFailure::new(if err.spawned { Stage::RuntimeLaunch } else { Stage::PreLaunchExternal }, err.credential_delivered, err.message))
    }).await.map_err(|e| DaemonLaunchFailure::new(Stage::RuntimeLaunch, has_stdin, e.to_string())).and_then(|r| r);
    let output = match output {
        Ok(out) => out,
        Err(f) => { let _ = fs::remove_file(&receipt_path); return Err(f); }
    };
    if !output.success {
        let _ = fs::remove_file(&receipt_path);
        return Err(DaemonLaunchFailure::new(Stage::RuntimeLaunch, has_stdin, daemon_failure_message(&output.stdout, &output.stderr)));
    }
    if let Some(cli_err) = extract_cli_stdout_error(&output.stdout) {
        let _ = fs::remove_file(&receipt_path);
        return Err(DaemonLaunchFailure::new(Stage::RuntimeLaunch, has_stdin, daemon_failure_message(&cli_err, "")));
    }
    let receipt = wait_for_startup_receipt(&receipt_path, expected_machine_id, expected_owner, &ext.daemon_version, coordinator).await;
    let _ = fs::remove_file(&receipt_path);
    receipt.map_err(|e| DaemonLaunchFailure::new(Stage::StartupReceipt, has_stdin, e))
}

pub(crate) async fn run_daemon_command_external_first(
    extra_args: &[String], stdin_payload: Option<zeroize::Zeroizing<String>>, data_dir: &Path,
    expected_machine_id: Option<&str>, expected_owner: Option<&str>, expected_auth_generation: Option<u64>,
    target_mode: DaemonLaunchTargetMode, coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, DaemonLaunchFailure> {
    let is_explicit_managed = matches!(target_mode, DaemonLaunchTargetMode::ExistingMachine { install_source: Some(ref s) } if s == "managed");
    let is_existing_non_managed = matches!(target_mode, DaemonLaunchTargetMode::ExistingMachine { ref install_source } if install_source.as_deref() != Some("managed"));
    if !is_explicit_managed {
        let managed_root = resolve_default_managed_root();
        let (raw_env, degraded_reason) = match resolve_environment_detailed().await {
            ShellEnvResolution::Full(env) => (env, None),
            ShellEnvResolution::Degraded { env, reason } => (env, Some(reason)),
            ShellEnvResolution::Unavailable { reason } => {
                return Err(DaemonLaunchFailure::new(
                    DaemonLaunchFailureStage::PreLaunchExternal,
                    false,
                    format!("Could not resolve shell PATH for external CLI: {reason}"),
                ));
            }
        };
        let (root_c, env_c) = (managed_root.clone(), raw_env.clone());
        match tauri::async_runtime::spawn_blocking(move || resolve_external_daemon_outcome_in(root_c.as_deref(), &env_c)).await
            .unwrap_or_else(|e| ExternalDaemonProbeOutcome::Unavailable { reason: format!("runtime_probe_join_error: {e}") })
        {
            ExternalDaemonProbeOutcome::Verified(ext) => {
                match run_external_daemon_command_once(&ext, &raw_env, extra_args, stdin_payload.clone(), data_dir, expected_machine_id, expected_owner, expected_auth_generation, coordinator).await {
                    Ok(receipt) => return Ok(receipt),
                    Err(f) if is_existing_non_managed || f.credential_delivered || f.stage != DaemonLaunchFailureStage::PreLaunchExternal => return Err(f),
                    Err(_) => {}
                }
            }
            ExternalDaemonProbeOutcome::Unavailable { reason } => {
                return Err(DaemonLaunchFailure::new(DaemonLaunchFailureStage::PreLaunchExternal, false, reason));
            }
            ExternalDaemonProbeOutcome::Absent => {
                if let Some(reason) = degraded_reason {
                    let data_dir_c = data_dir.to_path_buf();
                    let expected_owner_c = expected_owner.map(ToString::to_string);
                    let has_protected = is_existing_non_managed
                        || tauri::async_runtime::spawn_blocking(move || {
                            protected_external_or_legacy_flags(
                                Some(&data_dir_c),
                                expected_owner_c.as_deref(),
                            )
                            .0
                        })
                        .await
                        .unwrap_or(true);
                    if has_protected {
                        return Err(DaemonLaunchFailure::new(
                            DaemonLaunchFailureStage::PreLaunchExternal,
                            false,
                            format!("Could not resolve shell PATH for external CLI: {reason}"),
                        ));
                    }
                }
            }
        }
    }
    run_managed_daemon_command(extra_args, stdin_payload, data_dir, expected_machine_id, expected_owner, expected_auth_generation, coordinator).await
}

pub(crate) async fn run_managed_daemon_command(
    extra_args: &[String], stdin_payload: Option<zeroize::Zeroizing<String>>, data_dir: &Path,
    expected_machine_id: Option<&str>, expected_owner: Option<&str>, expected_auth_generation: Option<u64>,
    coordinator: Option<&DaemonCoordinatorState>,
) -> Result<DaemonStartupReceipt, DaemonLaunchFailure> {
    use DaemonLaunchFailureStage as Stage;
    let started = Instant::now();
    let data_dir_c = data_dir.to_path_buf();
    run_blocking(move || ensure_private_daemon_data_dirs(&data_dir_c))
        .await
        .map_err(|e| DaemonLaunchFailure::new(Stage::Provision, false, e))?;
    let managed_root = resolve_default_managed_root().ok_or_else(|| DaemonLaunchFailure::new(Stage::Provision, false, "Alook managed runtime folder is unavailable."))?;
    let launch = ensure_managed_runtime_ready(&managed_root, coordinator).await.map_err(|e| DaemonLaunchFailure::new(Stage::Provision, false, e))?;
    let one_time = is_one_time_token_command(extra_args, stdin_payload.as_deref().map(String::as_str));
    let mut active_slot_id = launch.slot_id.clone();
    let result = match run_managed_daemon_command_once(&launch, extra_args, stdin_payload.clone(), data_dir, expected_machine_id, expected_owner, expected_auth_generation, coordinator).await {
        Ok(receipt) => Ok(receipt),
        Err(first) if !should_mutate_slot_pointer_and_retry(launch.from_cache, first.kind, one_time, first.credential_delivered || (one_time && may_have_consumed_one_time_token(first.kind))) => {
            let delivered = first.credential_delivered || (one_time && may_have_consumed_one_time_token(first.kind));
            let stage = if first.kind == ManagedLaunchFailureKind::PreLaunchBrokenSlot { Stage::PreLaunchSlot }
                else if first.message.to_ascii_lowercase().contains("active desktop account") { Stage::AccountChanged }
                else { Stage::RuntimeLaunch };
            Err(DaemonLaunchFailure::new(stage, delivered, first.message).with_telemetry(first.telemetry_reason, first.telemetry_detail))
        }
        Err(_) => {
            let (root_c, slot_id_c) = (managed_root.clone(), launch.slot_id.clone());
            let rolled_back = match run_blocking(move || rollback_managed_current_pointer_to_previous(&root_c, &slot_id_c)).await {
                Ok(Some(rolled)) => {
                    let msg = format_daemon_lifecycle_event_message("slot_rolled_back", "managed", Some(&launch.slot_id), Some(&rolled.current_slot), Some(started.elapsed().as_millis() as u64));
                    crate::native_telemetry::report_daemon_lifecycle_event("slot_rolled_back", &msg);
                    true
                }
                Ok(None) => false,
                Err(rollback_err) => {
                    BootTelemetryContext::new("slot_rollback", "foreground", NativeBootFailureStage::CurrentPointer, started.elapsed().as_millis() as u64)
                        .versions(Some(&launch.slot_id), None, Some(&launch.slot_id)).report(coordinator, &rollback_err);
                    false
                }
            };
            let mut token_may_be_consumed = false;
            let mut settled: Option<Result<DaemonStartupReceipt, DaemonLaunchFailure>> = None;
            if rolled_back {
                let root_c = managed_root.clone();
                if let Some(rolled_launch) = blocking_opt(move || resolve_existing_managed_launch(&root_c)).await {
                    active_slot_id = rolled_launch.slot_id.clone();
                    match run_managed_daemon_command_once(&rolled_launch, extra_args, stdin_payload.clone(), data_dir, expected_machine_id, expected_owner, expected_auth_generation, coordinator).await {
                        Ok(receipt) => settled = Some(Ok(receipt)),
                        Err(second) => {
                            token_may_be_consumed |= second.credential_delivered || (one_time && may_have_consumed_one_time_token(second.kind));
                            if !should_mutate_slot_pointer_and_retry(true, second.kind, one_time, token_may_be_consumed) {
                                settled = Some(Err(
                                    DaemonLaunchFailure::new(Stage::RuntimeLaunch, token_may_be_consumed, second.message)
                                        .with_telemetry(second.telemetry_reason, second.telemetry_detail),
                                ));
                            }
                        }
                    }
                }
            }
            match settled {
                Some(res) => res,
                None => {
                    let fresh = ensure_managed_runtime_ready_with_options(&managed_root, coordinator, true).await.map_err(|e| DaemonLaunchFailure::new(Stage::Provision, token_may_be_consumed, e))?;
                    active_slot_id = fresh.slot_id.clone();
                    run_managed_daemon_command_once(&fresh, extra_args, stdin_payload, data_dir, expected_machine_id, expected_owner, expected_auth_generation, coordinator).await.map_err(|err| {
                        let stage = if err.kind == ManagedLaunchFailureKind::PreLaunchBrokenSlot { Stage::PreLaunchSlot } else { Stage::RuntimeLaunch };
                        let final_delivered = token_may_be_consumed || err.credential_delivered || (one_time && may_have_consumed_one_time_token(err.kind));
                        DaemonLaunchFailure::new(stage, final_delivered, err.message)
                            .with_telemetry(err.telemetry_reason, err.telemetry_detail)
                    })
                }
            }
        }
    };
    if let Err(failure) = &result {
        BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, started.elapsed().as_millis() as u64)
            .versions(None, None, Some(&active_slot_id))
            .detail(failure.telemetry_detail.as_deref())
            .report(coordinator, failure.telemetry_reason.unwrap_or(&failure.message));
    }
    result
}

#[tauri::command]
pub async fn desktop_set_active_account(
    window: WebviewWindow,
    user_id: Option<String>,
) -> Result<u64, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    crate::local_preview_proxy::close_all(window.app_handle());
    crate::ssh_remote_pair::retire(window.app_handle());
    #[cfg(target_os = "macos")]
    if crate::autostart::is_silent_boot_active() {
        crate::autostart::schedule_macos_silent_boot_activity_release();
    }
    crate::owner_auth::clear_identity_cache_for_account_switch();
    Ok(set_active_account_user_id(user_id))
}

#[tauri::command]
pub fn desktop_runtime_boot_listen(
    window: WebviewWindow,
    channel: Channel<DesktopRuntimeBootSnapshot>,
    coordinator: State<'_, DaemonCoordinatorState>,
) -> Result<DesktopRuntimeBootListenResult, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    coordinator
        .listen_boot(channel)
        .map_err(|msg| crate::ipc_error::TauriCommandError::new("boot_state_unavailable", msg))
}

#[tauri::command]
pub fn desktop_runtime_boot_unlisten(
    window: WebviewWindow,
    registration_id: u64,
    coordinator: State<'_, DaemonCoordinatorState>,
) -> Result<(), crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    coordinator
        .unlisten_boot(registration_id)
        .map_err(|msg| crate::ipc_error::TauriCommandError::new("boot_state_unavailable", msg))
}

#[tauri::command]
pub fn desktop_runtime_boot_status(
    window: WebviewWindow,
    coordinator: State<'_, DaemonCoordinatorState>,
) -> Result<DesktopRuntimeBootSnapshot, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    Ok(coordinator.boot_snapshot())
}

#[tauri::command]
pub async fn desktop_runtime_boot_retry(
    window: WebviewWindow,
    app: AppHandle,
    coordinator: State<'_, DaemonCoordinatorState>,
) -> Result<DesktopRuntimeBootSnapshot, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    let force_in_dev = std::env::var(FORCE_STARTUP_PREWARM_ENV).ok().is_some_and(|raw| raw.trim() == "1");
    if crate::app_origin::is_dev_mode() && !force_in_dev {
        let ready = DesktopRuntimeBootSnapshot::ready();
        coordinator.publish_boot(ready.clone());
        return Ok(ready);
    }
    // Guard against duplicate in-flight downloads before probing the filesystem or shell PATH.
    let current = coordinator.boot_snapshot();
    if matches!(current.phase, DesktopRuntimeBootPhase::Downloading | DesktopRuntimeBootPhase::Verifying) {
        return Ok(current);
    }
    let started = Instant::now();
    let managed_root = resolve_default_managed_root();
    let (resolution, _degraded_reason) = resolve_runtime_for_prewarm(managed_root.clone()).await;
    match resolution {
        DaemonRuntimeResolution::VerifiedExternal(_)
        | DaemonRuntimeResolution::VerifiedManaged(_)
        | DaemonRuntimeResolution::RunningProtectedExternal => {
            let ready = DesktopRuntimeBootSnapshot::ready();
            coordinator.publish_boot(ready.clone());
            return Ok(ready);
        }
        DaemonRuntimeResolution::Unavailable { reason } => {
            let _attempt = coordinator.begin_next_boot_attempt();
            BootTelemetryContext::new(
                "boot_retry",
                "foreground",
                startup_prewarm_unavailable_stage(&reason),
                started.elapsed().as_millis() as u64,
            )
            .report(Some(&coordinator), &reason);
            let failed = DesktopRuntimeBootSnapshot::error("Couldn't finish setup. Check your connection and try again.");
            coordinator.publish_boot(failed.clone());
            return Ok(failed);
        }
        DaemonRuntimeResolution::NeedsInstall => {}
    }
    let Some(managed_root) = managed_root else {
        return Err(crate::ipc_error::TauriCommandError::new(
            "managed_runtime_unavailable",
            "Alook managed runtime folder is unavailable.",
        ));
    };
    let current = coordinator.boot_snapshot();
    if matches!(current.phase, DesktopRuntimeBootPhase::Downloading | DesktopRuntimeBootPhase::Verifying) {
        return Ok(current);
    }
    let _attempt = coordinator.begin_next_boot_attempt();
    let checking = DesktopRuntimeBootSnapshot::default();
    coordinator.publish_boot(checking.clone());
    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app_clone.try_state::<DaemonCoordinatorState>() {
            let _ = ensure_managed_runtime_ready_with_options(&managed_root, Some(&state), false).await;
        }
    });
    Ok(checking)
}

#[tauri::command]
pub async fn daemon_auto_pair_eligibility(
    window: WebviewWindow,
) -> Result<AutoPairEligibility, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    let owner_user_id = active_account_user_id().ok_or_else(|| {
        crate::ipc_error::TauriCommandError::new(
            "active_account_required",
            "active desktop account is required for auto-pair",
        )
    })?;
    let data_dir = resolve_daemon_data_dir().ok_or_else(|| {
        crate::ipc_error::TauriCommandError::new(
            "data_dir_unavailable",
            "Alook local data folder is unavailable.",
        )
    })?;
    let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());

    tauri::async_runtime::spawn_blocking(move || {
        evaluate_auto_pair_eligibility_in(&data_dir, &owner_user_id, server_url, ws_url)
    })
    .await
    .map_err(|err| {
        crate::ipc_error::TauriCommandError::new(
            "auto_pair_check_failed",
            format!("auto-pair eligibility check failed: {err}"),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon_manifest::{DaemonManifestArtifact, NodeRuntimeManifest};
    use std::collections::{BTreeMap, HashSet};

    fn validate_startup_receipt_at<F: Fn(u32) -> bool>(
        receipt_path: &Path,
        expected_machine_id: Option<&str>,
        expected_owner: Option<&str>,
        pid_alive: F,
    ) -> Result<Option<DaemonStartupReceipt>, String> {
        match inspect_startup_receipt_at(receipt_path, expected_machine_id, expected_owner, pid_alive)? {
            StartupReceiptProbe::Ready(receipt) => Ok(Some(receipt)),
            StartupReceiptProbe::Pending(_) => Ok(None),
        }
    }

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "alook-coord-{label}-{}-{}",
            std::process::id(),
            random_hex(6).unwrap()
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
        let (server_url, ws_url) = crate::app_origin::daemon_endpoints(false);

        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: true,
                pair_guard_blocked: false,
                pair_in_progress: false,
                has_owned_local_machine: false,
                discovery_unknown: false,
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
                    discovery_unknown: false,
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
                discovery_unknown: false,
            }
        );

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
                discovery_unknown: false,
            }
        );

        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_bob", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: true,
                discovery_unknown: false,
            }
        );

        fs::remove_dir_all(dir.join("daemons")).unwrap();
        fs::write(dir.join("machine.key"), "cmk_legacy_secret").unwrap();
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: false,
                discovery_unknown: false,
            }
        );

        // Non-directory daemons path -> discovery_unknown=true, eligible=false (never silent Known([])!).
        fs::remove_file(dir.join("machine.key")).unwrap();
        fs::write(dir.join("daemons"), b"not-a-dir").unwrap();
        assert_eq!(
            evaluate_auto_pair_eligibility_in(&dir, "u_alice", server_url, ws_url),
            AutoPairEligibility {
                eligible: false,
                pair_guard_blocked: true,
                pair_in_progress: false,
                has_owned_local_machine: false,
                discovery_unknown: true,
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

        apply_managed_computer_helper_env(&mut env_unverified, true, None);
        assert_eq!(
            env_unverified,
            vec![
                ("PATH".to_string(), "/usr/bin".to_string()),
                ("ALOOK_COMPUTER_HELPER_DISABLED".to_string(), "1".to_string()),
            ]
        );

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
            Some(Path::new(
                "/Applications/Alook.app/Contents/Helpers/Alook Computer Use.app/Contents/MacOS/Alook Computer Use",
            )),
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

        let mut env_non_macos = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "ALOOK_COMPUTER_LINUX_HELPER".to_string(),
                "/tmp/evil".to_string(),
            ),
        ];
        apply_managed_computer_helper_env(&mut env_non_macos, false, None);
        assert_eq!(
            env_non_macos,
            vec![("PATH".to_string(), "/usr/bin".to_string())]
        );
    }

    #[test]
    fn resolve_existing_managed_launch_enforces_min_security_version_and_bypass() {
        let managed = make_temp_dir("minsec");
        write_fake_node_and_slot(&managed, "22.24.0", Some("0.1.114"));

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

        write_fake_node_and_slot(&managed, "22.24.0", Some("0.1.116"));
        let safe_prev_ptr = ManagedCurrentPointer {
            previous_slot: Some("0.1.116".to_string()),
            ..insecure_prev_ptr.clone()
        };
        write_managed_current_pointer(&managed, &safe_prev_ptr).unwrap();
        let fallback = resolve_existing_managed_launch_checked(&managed, false).unwrap();
        assert_eq!(fallback.slot_id, "0.1.116");
        assert!(fallback.from_cache);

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

        // Background pre-warm NEVER auto-switches currentSlot for regular daemon/Node updates;
        // it only persists stricter minSecurityVersion / timestamp metadata.
        assert!(!should_persist_manifest_metadata(
            &base_ptr,
            &make_manifest("0.1.121", "0.1.115", "22.25.0"),
            1_798_000_100
        ));
        assert!(should_persist_manifest_metadata(
            &base_ptr,
            &make_manifest("0.1.120", "0.1.121", "22.24.0"),
            1_798_000_100
        ));

        // Runtime resolver invariants: 4-state resolution + proven-slot-only retry without premature mutation.
        let empty_managed = make_temp_dir("resolver-empty");
        let empty_path_dir = make_temp_dir("resolver-empty-path");
        let clean_empty_env = vec![("PATH".to_string(), empty_path_dir.to_string_lossy().into_owned())];
        assert!(matches!(
            resolve_daemon_runtime_in(Some(&empty_managed), &clean_empty_env),
            DaemonRuntimeResolution::NeedsInstall
        ));
        assert!(matches!(
            resolve_daemon_runtime_in(Some(&empty_managed), &[]),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&empty_managed), Err("shell timeout"), (false, false)),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&empty_managed), Ok(&clean_empty_env), (true, true)),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));
        // Stopped external/legacy machine with genuinely Absent external CLI recovers cleanly via NeedsInstall.
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&empty_managed), Ok(&clean_empty_env), (true, false)),
            DaemonRuntimeResolution::NeedsInstall
        ));
        assert!(matches!(
            resolve_daemon_runtime_in(None, &clean_empty_env),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        // Corrupt current.json must surface as Unavailable rather than NeedsInstall.
        fs::write(empty_managed.join("current.json"), "{corrupt").unwrap();
        assert!(matches!(
            resolve_daemon_runtime_in(Some(&empty_managed), &clean_empty_env),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        let _ = fs::remove_dir_all(&empty_managed);
        let _ = fs::remove_dir_all(&empty_path_dir);

        assert!(should_mutate_slot_pointer_and_retry(
            true,
            ManagedLaunchFailureKind::PreLaunchBrokenSlot,
            false,
            false
        ));
        assert!(!should_mutate_slot_pointer_and_retry(
            true,
            ManagedLaunchFailureKind::PostLaunchRuntime,
            false,
            false
        ));
        assert!(!should_mutate_slot_pointer_and_retry(
            true,
            ManagedLaunchFailureKind::PreLaunchBrokenSlot,
            true,
            true
        ));
        assert!(!should_mutate_slot_pointer_and_retry(
            false,
            ManagedLaunchFailureKind::PreLaunchBrokenSlot,
            false,
            false
        ));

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

        // Attempting to persist a security floor above currentSlot MUST fail closed without
        // mutating current.json, so existing CLI/slot remains runnable until an upgraded slot is
        // verified and committed atomically.
        let node_dir = managed_node_dir(&managed, "22.24.0").unwrap();
        let node_bin = if cfg!(windows) { node_dir.join("node.exe") } else { node_dir.join("bin").join("node") };
        let slot_entry = managed_slot_dir(&managed, "0.1.122").unwrap().join("dist").join("cli").join("index.js");
        fs::create_dir_all(node_bin.parent().unwrap()).unwrap();
        fs::create_dir_all(slot_entry.parent().unwrap()).unwrap();
        fs::write(&node_bin, "fake-node").unwrap();
        fs::write(&slot_entry, "// slot").unwrap();
        assert!(resolve_existing_managed_launch_checked(&managed, false).is_some());

        let floor_err = persist_manifest_security_floor(
            &managed,
            "0.1.125",
            1_798_000_500,
            "2026-12-23T04:00:00Z",
        )
        .unwrap_err();
        assert!(floor_err.contains("below minSecurityVersion"), "unexpected err: {floor_err}");
        assert_eq!(read_managed_current_pointer(&managed).unwrap().unwrap(), persisted);
        assert!(resolve_existing_managed_launch_checked(&managed, false).is_some());

        // Background manifest policy:
        // 1) Security floor above currentSlot -> UpgradeSlotForSecurityFloor.
        let sec_upgrade_manifest = make_manifest("0.1.126", "0.1.125", "22.24.0");
        assert_eq!(
            background_manifest_action(Some(&persisted), &sec_upgrade_manifest, 1_798_000_500),
            BackgroundManifestAction::UpgradeSlotForSecurityFloor
        );
        // 2) Ordinary non-security update (newer daemon, floor <= currentSlot, same timestamp) -> NoOp.
        let ordinary_manifest = make_manifest("0.1.123", "0.1.121", "22.24.0");
        assert_eq!(
            background_manifest_action(Some(&persisted), &ordinary_manifest, 1_798_000_400),
            BackgroundManifestAction::NoOp
        );
        // 3) Metadata bump with floor <= currentSlot -> PersistMetadataOnly.
        assert_eq!(
            background_manifest_action(Some(&persisted), &ordinary_manifest, 1_798_000_450),
            BackgroundManifestAction::PersistMetadataOnly
        );
        // 4) No installed slot -> NoOp in background mode.
        assert_eq!(
            background_manifest_action(None, &sec_upgrade_manifest, 1_798_000_500),
            BackgroundManifestAction::NoOp
        );
        // 5) Failed health check during security-floor upgrade leaves current.json untouched.
        let health_fail = commit_managed_slot_pointer_with_health(
            &managed,
            Some(&persisted),
            "22.24.0",
            "0.1.126",
            "0.1.125",
            1_798_000_500,
            "2026-12-23T04:00:00Z",
            || Err("health check failed".to_string()),
        );
        assert!(health_fail.is_err());
        assert_eq!(read_managed_current_pointer(&managed).unwrap().unwrap(), persisted);

        // 6) Successful security-floor upgrade commits currentSlot + raised floor atomically and prunes old slot.
        let upgraded = commit_managed_slot_pointer_with_health(
            &managed,
            Some(&persisted),
            "22.24.0",
            "0.1.126",
            "0.1.125",
            1_798_000_500,
            "2026-12-23T04:00:00Z",
            || Ok(()),
        )
        .unwrap();
        assert_eq!(upgraded.current_slot, "0.1.126");
        assert_eq!(upgraded.min_security_version, "0.1.125");
        assert_eq!(upgraded.previous_slot, None);

        // Bundled CLI shim lookup prefers executable directory, then Linux/macOS resource directories.
        let bundle_dir = make_temp_dir("shim-lookup");
        let exe_path = bundle_dir.join("Contents/MacOS/alook-desktop");
        let res_dir = bundle_dir.join("custom-resources");
        fs::create_dir_all(exe_path.parent().unwrap()).unwrap();
        fs::create_dir_all(&res_dir).unwrap();
        let res_shim = res_dir.join(BUNDLED_CLI_SHIM_NAME);
        fs::write(&res_shim, b"res-shim").unwrap();
        assert_eq!(
            resolve_bundled_cli_shim_from(Some(&exe_path), Some(&res_dir)),
            Some(res_shim.clone())
        );
        let exe_shim = exe_path.parent().unwrap().join(BUNDLED_CLI_SHIM_NAME);
        fs::write(&exe_shim, b"exe-shim").unwrap();
        assert_eq!(
            resolve_bundled_cli_shim_from(Some(&exe_path), Some(&res_dir)),
            Some(exe_shim)
        );
        let _ = fs::remove_dir_all(&bundle_dir);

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
        assert_eq!(ok.boot_timing, None);

        fs::write(
            &path,
            r#"{"schemaVersion":1,"phase":"bridge_up","machineId":"cm_12345678","ownerUserId":"u_alice","pid":4242,"installSource":"managed-slot","daemonVersion":"0.1.115","bootTiming":{"pathRefreshMs":38,"pathSource":"reg","discoveryTotalMs":520,"healthyCount":2,"slowestProbeId":"codex-cli","slowestProbeMs":490}}"#,
        )
        .unwrap();
        let with_timing = validate_startup_receipt_at(
            &path,
            Some("cm_12345678"),
            Some("u_alice"),
            |pid| pid == 4242,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            with_timing.boot_timing,
            Some(DaemonStartupBootTiming {
                path_refresh_ms: 38,
                path_source: DaemonStartupBootPathSource::Reg,
                discovery_total_ms: 520,
                healthy_count: 2,
                slowest_probe_id: DaemonStartupBootProbeId::CodexCli,
                slowest_probe_ms: 490,
            })
        );

        // Malformed bootTiming must never fail receipt validation or block startup.
        fs::write(
            &path,
            r#"{"schemaVersion":1,"phase":"bridge_up","machineId":"cm_12345678","ownerUserId":"u_alice","pid":4242,"installSource":"managed-slot","daemonVersion":"0.1.115","bootTiming":{"pathRefreshMs":-1}}"#,
        )
        .unwrap();
        let malformed_timing = validate_startup_receipt_at(
            &path,
            Some("cm_12345678"),
            Some("u_alice"),
            |pid| pid == 4242,
        )
        .unwrap()
        .unwrap();
        assert_eq!(malformed_timing.boot_timing, None);

        assert!(validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_bob"), |_| true)
            .is_err());
        assert!(
            validate_startup_receipt_at(&path, Some("cm_12345678"), Some("u_alice"), |_| false)
                .is_err()
        );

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

    #[test]
    fn combined_download_bytes_and_throttle_handle_monotonic_and_fallback_resets() {
        assert_eq!(
            compute_combined_download_bytes(Some(45_000_000), Some(7_800_000)),
            Some(52_800_000)
        );
        assert_eq!(compute_combined_download_bytes(None, Some(7_800_000)), Some(7_800_000));
        assert_eq!(compute_combined_download_bytes(Some(0), Some(7_800_000)), None);
        assert_eq!(compute_combined_download_bytes(None, None), None);

        let t0 = Instant::now();
        assert!(should_emit_boot_progress(None, 0, t0, 1024, Some(1_000_000)));
        assert!(!should_emit_boot_progress(
            Some(t0),
            1024,
            t0 + Duration::from_millis(10),
            2048,
            Some(1_000_000)
        ));
        assert!(should_emit_boot_progress(
            Some(t0),
            1024,
            t0 + Duration::from_millis(65),
            2048,
            Some(1_000_000)
        ));
        assert!(should_emit_boot_progress(
            Some(t0),
            1024,
            t0 + Duration::from_millis(5),
            1024 + BOOT_PROGRESS_THROTTLE_BYTES,
            Some(1_000_000)
        ));
        // Fallback drop below last emitted bytes must NOT trigger a regressing emission.
        assert!(!should_emit_boot_progress(
            Some(t0),
            50_000,
            t0 + Duration::from_millis(5),
            0,
            Some(1_000_000)
        ));
        assert!(should_emit_boot_progress(
            Some(t0),
            999_000,
            t0 + Duration::from_millis(5),
            1_000_000,
            Some(1_000_000)
        ));
    }

    #[test]
    fn boot_stream_core_enforces_monotonic_progress_across_fallback_and_dual_downloads() {
        let mut core = BootStreamCore::<usize>::default();
        let mut emitted: Vec<DesktopRuntimeBootSnapshot> = Vec::new();
        let _ = core.listen(1);

        fn push_snap(
            core: &mut BootStreamCore<usize>,
            emitted: &mut Vec<DesktopRuntimeBootSnapshot>,
            snap: DesktopRuntimeBootSnapshot,
        ) {
            core.publish(snap, |_, s| {
                emitted.push(s.clone());
                true
            });
        }

        // Node download reaches 30_000 / 50_000.
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Downloading,
                downloaded_bytes: 30_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Runtime),
                error_message: None,
                retryable: false,
            },
        );
        // Mirror fallback restarts written counter at 5_000 -> clamped monotonically to 30_000 (no drop!).
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Downloading,
                downloaded_bytes: 5_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Runtime),
                error_message: None,
                retryable: false,
            },
        );
        // Dual download transitions to connector slot at 42_000 / 50_000, then final Verifying.
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Downloading,
                downloaded_bytes: 42_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Connector),
                error_message: None,
                retryable: false,
            },
        );
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Verifying,
                downloaded_bytes: 50_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Connector),
                error_message: None,
                retryable: false,
            },
        );
        // Stray Downloading after Verifying cannot regress phase back to Downloading.
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Downloading,
                downloaded_bytes: 10_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Connector),
                error_message: None,
                retryable: false,
            },
        );
        assert_eq!(emitted.len(), 3);
        assert_eq!(emitted[0].downloaded_bytes, 30_000);
        assert_eq!(emitted[1].downloaded_bytes, 42_000);
        assert_eq!(emitted[2].phase, DesktopRuntimeBootPhase::Verifying);
        assert_eq!(emitted[2].downloaded_bytes, 50_000);

        // Explicit Retry (Checking) resets the monotonic high-water mark cleanly to 0.
        push_snap(&mut core, &mut emitted, DesktopRuntimeBootSnapshot::default());
        push_snap(
            &mut core,
            &mut emitted,
            DesktopRuntimeBootSnapshot {
                phase: DesktopRuntimeBootPhase::Downloading,
                downloaded_bytes: 4_000,
                total_bytes: Some(50_000),
                current_asset: Some(DesktopRuntimeBootAsset::Runtime),
                error_message: None,
                retryable: false,
            },
        );
        assert_eq!(emitted.last().unwrap().downloaded_bytes, 4_000);
    }

    #[test]
    fn boot_stream_core_delivers_late_mount_snapshot_retires_cleanly_and_sanitizes_errors() {
        let mut core = BootStreamCore::<usize>::default();
        let mut received: Vec<(usize, DesktopRuntimeBootSnapshot)> = Vec::new();

        let err_snapshot = DesktopRuntimeBootSnapshot {
            phase: DesktopRuntimeBootPhase::Error,
            downloaded_bytes: 12_345,
            total_bytes: Some(50_000),
            current_asset: Some(DesktopRuntimeBootAsset::Runtime),
            error_message: Some(sanitize_boot_error_message("DNS lookup timed out")),
            retryable: true,
        };
        core.publish(err_snapshot.clone(), |id, snap| {
            received.push((*id, snap.clone()));
            true
        });
        assert!(received.is_empty());

        let first = core.listen(1);
        assert_eq!(first.snapshot, err_snapshot);
        assert_eq!(
            first.snapshot.error_message.as_deref(),
            Some("Check your connection and try again.")
        );

        let dl = DesktopRuntimeBootSnapshot {
            phase: DesktopRuntimeBootPhase::Downloading,
            downloaded_bytes: 25_000,
            total_bytes: Some(50_000),
            current_asset: Some(DesktopRuntimeBootAsset::Connector),
            error_message: None,
            retryable: false,
        };
        core.publish(dl.clone(), |id, snap| {
            received.push((*id, snap.clone()));
            true
        });
        assert_eq!(received.len(), 1);
        assert_eq!(received[0], (1, dl));

        core.retire();
        let ready = DesktopRuntimeBootSnapshot {
            phase: DesktopRuntimeBootPhase::Ready,
            downloaded_bytes: 50_000,
            total_bytes: Some(50_000),
            current_asset: None,
            error_message: None,
            retryable: false,
        };
        core.publish(ready, |id, snap| {
            received.push((*id, snap.clone()));
            true
        });
        assert_eq!(received.len(), 1);

        let sanitized = sanitize_boot_error_message(
            "failed extracting daemon node tarball for machine cm_123: bad gzip",
        );
        assert!(!sanitized.to_ascii_lowercase().contains("daemon"));
        assert!(!sanitized.to_ascii_lowercase().contains("machine"));
        assert!(!sanitized.to_ascii_lowercase().contains("node"));
    }

    #[test]
    fn boot_telemetry_sanitizes_pii_classifies_hosts_and_dedupes_per_attempt() {
        assert_eq!(
            classify_boot_telemetry_host(Some("https://releases.alook.ai/daemon/manifest.json")),
            Some("primary:releases.alook.ai")
        );
        assert_eq!(
            classify_boot_telemetry_host(Some(
                "https://github.com/alookai/alook/releases/download/daemon-v0.1.115/alook.tar.gz"
            )),
            Some("fallback:github")
        );
        assert_eq!(
            classify_boot_telemetry_host(Some(
                "https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz"
            )),
            Some("fallback:nodejs.org")
        );
        assert_eq!(
            classify_boot_telemetry_host(Some("https://192.168.1.5/evil?x=1")),
            Some("unknown")
        );
        assert_eq!(classify_boot_telemetry_host(None), None);

        let noisy_raw = "download failed for https://nodejs.org/dist/v22.24.0/node.tar.gz?sig=cmk_secret123456: HTTP 503 writing /Users/alice/private C:\\Users\\bob\\AppData email=alice@example.com cmt_token999999 10.0.0.4";
        let formatted = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("provision", "foreground", NativeBootFailureStage::RuntimeDownload, 0)
                .host(Some("https://nodejs.org/dist/v22.24.0/node.tar.gz?sig=cmk_secret123456")),
            noisy_raw,
        );
        assert!(
            formatted.contains("stage=runtime_download_failed host=fallback:nodejs.org reason=http_5xx")
                || (formatted.contains("stage=runtime_download_failed")
                    && formatted.contains("host=fallback:nodejs.org")
                    && formatted.contains("reason=http_5xx")),
            "unexpected formatted message: {formatted}"
        );
        for leaked in [
            "/Users/",
            "alice",
            "C:\\Users",
            "bob",
            "cmk_",
            "cmt_",
            "example.com",
            "10.0.0.4",
            "sig=",
        ] {
            assert!(!formatted.contains(leaked), "leaked `{leaked}` in `{formatted}`");
        }

        let receipt_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, 0),
            "Timed out waiting for startup receipt at /Users/alice/.alook/run/start-receipt.json",
        );
        assert!(receipt_msg.contains("stage=daemon_start_failed reason=timeout"));
        assert!(!receipt_msg.contains("/Users/"));

        let state = DaemonCoordinatorState::default();
        assert_eq!(state.claim_boot_telemetry_key("s", "r"), Some(1));
        assert_eq!(state.claim_boot_telemetry_key("s", "r"), None);
        assert_eq!(state.claim_boot_telemetry_key("s", "r2"), Some(1));
        assert_eq!(state.begin_next_boot_attempt(), 2);
        assert_eq!(state.claim_boot_telemetry_key("s", "r"), Some(2));
        assert_eq!(state.claim_boot_telemetry_key("s", "r"), None);
    }

    #[test]
    fn corrupt_pointer_fails_closed_and_commit_rejects_floor_or_timestamp_downgrade() {
        let root = make_temp_dir("corrupt-and-downgrade");
        let current_path = root.join("current.json");
        fs::write(&current_path, "{corrupt").unwrap();

        let err = resolve_manifest_verification_floors(&root).unwrap_err();
        assert!(err.contains("corrupt current.json"));

        // Even with prev_ptr = Some(...), corrupt current.json on disk must refuse silent overwrite.
        let prev = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".into()),
            current_slot: "0.2.0".into(),
            previous_slot: None,
            min_security_version: "0.1.5".into(),
            highest_manifest_timestamp: 1_000,
            updated_at: "2026-01-01T00:00:00Z".into(),
        };
        let commit_err = commit_managed_slot_pointer_with_health(
            &root, Some(&prev), "22.24.0", "0.2.1", "0.1.5", 1_100, "2026-01-02T00:00:00Z", || Ok(()),
        )
        .unwrap_err();
        assert!(commit_err.contains("corrupt current.json"));
        assert_eq!(fs::read_to_string(&current_path).unwrap(), "{corrupt");

        // Valid pointer on disk must reject both minSecurityVersion and timestamp downgrades.
        write_managed_current_pointer(&root, &prev).unwrap();
        let sec_err = commit_managed_slot_pointer_with_health(
            &root, None, "22.24.0", "0.1.4", "0.1.0", 1_100, "2026-01-02T00:00:00Z", || Ok(()),
        )
        .unwrap_err();
        assert!(sec_err.contains("below minSecurityVersion"));

        let ts_err = commit_managed_slot_pointer_with_health(
            &root, None, "22.24.0", "0.2.1", "0.1.5", 999, "2026-01-02T00:00:00Z", || Ok(()),
        )
        .unwrap_err();
        assert!(ts_err.contains("older than recorded floor"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn startup_receipt_probe_one_time_token_safety_and_enriched_telemetry_contracts() {
        let dir = make_temp_dir("probe-and-token");
        let receipt = dir.join("receipt.json");
        assert_eq!(
            inspect_startup_receipt_at(&receipt, None, None, |_| true).unwrap(),
            StartupReceiptProbe::Pending("receipt_missing")
        );
        fs::write(&receipt, "{partial").unwrap();
        assert_eq!(
            inspect_startup_receipt_at(&receipt, None, None, |_| true).unwrap(),
            StartupReceiptProbe::Pending("receipt_invalid_json")
        );
        fs::write(
            &receipt,
            r#"{"schemaVersion":1,"phase":"starting","machineId":"cm_1","ownerUserId":"u1","pid":42,"installSource":"managed-slot","daemonVersion":"0.2.0"}"#,
        )
        .unwrap();
        assert_eq!(
            inspect_startup_receipt_at(&receipt, Some("cm_1"), Some("u1"), |_| true).unwrap(),
            StartupReceiptProbe::Pending("receipt_phase_pending")
        );

        // One-time token replay safety across initial failure and multi-step rollback->timeout.
        assert!(is_one_time_token_command(&["pair".into()], None));
        assert!(is_one_time_token_command(&["reconnect".into()], None));
        assert!(is_one_time_token_command(&["start".into()], Some("cmt_secret")));
        assert!(!is_one_time_token_command(&["start".into()], None));

        assert!(can_retry_managed_launch(ManagedLaunchFailureKind::PreLaunchBrokenSlot, true));
        assert!(!can_retry_managed_launch(ManagedLaunchFailureKind::PostLaunchRuntime, true));
        assert!(can_retry_managed_launch(ManagedLaunchFailureKind::PostLaunchRuntime, false));
        assert!(!can_retry_managed_launch(ManagedLaunchFailureKind::NonRetryable, false));
        assert!(!should_mutate_slot_pointer_and_retry(true, ManagedLaunchFailureKind::PostLaunchRuntime, true, false));
        assert!(!should_mutate_slot_pointer_and_retry(true, ManagedLaunchFailureKind::PreLaunchBrokenSlot, true, true));
        assert!(should_mutate_slot_pointer_and_retry(true, ManagedLaunchFailureKind::PreLaunchBrokenSlot, true, false));

        // Strict broken-slot detection: bare ENOENT is NOT treated as pre-launch broken slot!
        assert!(looks_like_broken_slot_entrypoint("Error [ERR_MODULE_NOT_FOUND]: Cannot find module"));
        assert!(!looks_like_broken_slot_entrypoint("Error: ENOENT: no such file or directory, open '/tmp/foo'"));

        // Reason classification must NOT bucket "start" into extract_failed.
        assert_eq!(classify_boot_error_reason("daemon start failed cleanly"), "unknown");
        assert_eq!(classify_boot_error_reason("failed to unpack node.tar.gz"), "extract_failed");
        assert_eq!(classify_boot_error_reason("corrupt_current_json:invalid_json"), "corrupt_current_json");
        assert_eq!(classify_boot_error_reason("alook-cli-shim permission denied"), "shim_install_failed");

        let enriched = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("bg_update", "background", NativeBootFailureStage::CacheResolve, 42)
                .versions(Some("v0.1.9"), Some("0.2.0"), Some("/Users/alice/secret")),
            "below_security_floor",
        );
        assert_eq!(
            enriched,
            "op=bg_update source=background stage=cache_resolve reason=below_security_floor from=0.1.9 to=0.2.0 elapsedMs=42"
        );
        let lifecycle = format_daemon_lifecycle_event_message(
            "slot_rolled_back", "managed", Some("0.2.0"), Some("0.1.9"), Some(88),
        );
        assert_eq!(lifecycle, "event=slot_rolled_back source=managed from=0.2.0 to=0.1.9 elapsedMs=88");

        // Fix 2: stdin_payload (cmt_) NEVER classifies as PreLaunchBrokenSlot -> never replays cmt_.
        assert_eq!(
            classify_spawn_failure_kind(true, true, "failed piping stdin credentials: broken pipe"),
            ManagedLaunchFailureKind::PostLaunchRuntime
        );
        assert_eq!(
            classify_spawn_failure_kind(true, true, "spawn failed"),
            ManagedLaunchFailureKind::PostLaunchRuntime
        );
        assert_eq!(
            classify_spawn_failure_kind(true, false, "spawn failed"),
            ManagedLaunchFailureKind::PreLaunchBrokenSlot
        );
        assert_eq!(
            classify_exit_failure_kind(true, true, false, "", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module"),
            ManagedLaunchFailureKind::PostLaunchRuntime
        );
        assert_eq!(
            classify_exit_failure_kind(true, false, false, "", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module"),
            ManagedLaunchFailureKind::PreLaunchBrokenSlot
        );
        assert!(!can_retry_managed_launch(ManagedLaunchFailureKind::PostLaunchRuntime, true));

        // Fix 3: stdout JSON {"error":...} extracts cleanly and maps to NonRetryable.
        assert_eq!(extract_cli_stdout_error(r#"{"error":"token expired"}"#), Some("token expired".to_string()));
        assert_eq!(
            extract_cli_stdout_error("boot log\n{\"error\":\"already running\",\"hint\":\"ok\"}\n"),
            Some("already running".to_string())
        );
        assert_eq!(extract_cli_stdout_error(r#"{"success":{"machineId":"cm_1"}}"#), None);
        assert_eq!(extract_cli_stdout_error(r#"{"error":""}"#), None);
        assert_eq!(
            classify_exit_failure_kind(true, false, false, r#"{"error":"token expired"}"#, ""),
            ManagedLaunchFailureKind::NonRetryable
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exit_zero_stdout_json_error_returns_non_retryable_immediately_without_receipt_wait() {
        use std::os::unix::fs::PermissionsExt;
        let root = make_temp_dir("exit0-json-err");
        let fake_node = root.join("fake-node.sh");
        let fake_entry = root.join("index.js");
        fs::write(&fake_node, "#!/bin/sh\nprintf '{\"error\":\"token expired\"}\\n'\nexit 0\n").unwrap();
        fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(&fake_entry, "// stub\n").unwrap();
        write_managed_current_pointer(
            &root,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".into()),
                current_slot: "0.2.0".into(),
                previous_slot: None,
                min_security_version: "0.1.0".into(),
                highest_manifest_timestamp: 1_000,
                updated_at: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        let launch = ManagedLaunchPaths {
            managed_root: root.clone(),
            node_bin: fake_node,
            node_version: "22.24.0".into(),
            slot_id: "0.2.0".into(),
            cli_entry: fake_entry,
            alook_cli: None,
            channel: ManagedReleaseChannel::Stable,
            from_cache: true,
        };
        let started = Instant::now();
        let attempt_err = run_managed_daemon_command_once(
            &launch, &["pair".into()], Some(zeroize::Zeroizing::new(r#"{"machineKey":"cmt_test"}"#.into())),
            &root, None, None, None, None,
        )
        .await
        .unwrap_err();
        assert_eq!(attempt_err.kind, ManagedLaunchFailureKind::NonRetryable);
        assert!(attempt_err.credential_delivered);
        assert_eq!(attempt_err.telemetry_reason, Some("cli_stdout_error"));
        assert_eq!(attempt_err.telemetry_detail, None);
        assert!(started.elapsed() < Duration::from_secs(5), "must not wait 12s for receipt");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn boot_stream_prepare_publish_releases_lock_before_send_and_unregisters_on_failure() {
        let boot = Arc::new(Mutex::new(BootStreamCore::<usize>::default()));
        let reg_id = boot.lock().unwrap().listen(7).registration_id;
        let delivery = boot
            .lock()
            .unwrap()
            .prepare_publish(DesktopRuntimeBootSnapshot::ready())
            .expect("should produce delivery");
        assert_eq!(delivery.0, reg_id);
        assert_eq!(delivery.1, 7);
        assert_eq!(delivery.2.phase, DesktopRuntimeBootPhase::Ready);
        // Simulate re-entrant lock acquisition during channel send (must not deadlock).
        let snap_during_send = boot.lock().unwrap().snapshot.clone();
        assert_eq!(snap_during_send.phase, DesktopRuntimeBootPhase::Ready);
        // Simulate send failure -> unlisten removes listener cleanly.
        boot.lock().unwrap().unlisten(delivery.0);
        assert!(boot
            .lock()
            .unwrap()
            .prepare_publish(DesktopRuntimeBootSnapshot::error("net"))
            .is_none());
    }

    #[tokio::test]
    async fn corrupt_current_json_fails_provision_before_network_fetch() {
        let managed = make_temp_dir("corrupt-fast-fail");
        fs::write(managed.join("current.json"), "{corrupt").unwrap();
        let failure = match provision_or_upgrade_managed_runtime(&managed, None, false, false).await {
            Err(f) => f,
            Ok(_) => panic!("expected fast failure on corrupt current.json"),
        };
        assert_eq!(failure.stage, NativeBootFailureStage::CurrentPointer);
        assert!(failure.raw_error.contains("corrupt current.json"));
        let _ = fs::remove_dir_all(&managed);
    }

    #[tokio::test]
    async fn pre_spawn_missing_cached_node_reports_undelivered_and_allows_repair_with_stdin() {
        let root = make_temp_dir("prespawn-undelivered");
        write_managed_current_pointer(
            &root,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".into()),
                current_slot: "0.2.0".into(),
                previous_slot: None,
                min_security_version: "0.1.0".into(),
                highest_manifest_timestamp: 1_000,
                updated_at: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        let launch = ManagedLaunchPaths {
            managed_root: root.clone(),
            node_bin: root.join("nonexistent-node-binary"),
            node_version: "22.24.0".into(),
            slot_id: "0.2.0".into(),
            cli_entry: root.join("index.js"),
            alook_cli: None,
            channel: ManagedReleaseChannel::Stable,
            from_cache: true,
        };
        let attempt_err = run_managed_daemon_command_once(
            &launch,
            &["daemon".into(), "start".into()],
            Some(zeroize::Zeroizing::new(r#"{"machineKey":"cmt_test"}"#.into())),
            &root,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(attempt_err.kind, ManagedLaunchFailureKind::PreLaunchBrokenSlot);
        assert!(!attempt_err.credential_delivered);
        assert_eq!(attempt_err.telemetry_reason, Some("spawn_failed"));
        assert_eq!(attempt_err.telemetry_detail, None);
        assert!(should_mutate_slot_pointer_and_retry(true, attempt_err.kind, true, attempt_err.credential_delivered));
        // Attempt 1 & 3 non-replay guard: PostLaunchRuntime on one-time token marks delivered=true,
        // while PreLaunchBrokenSlot leaves delivered=false.
        assert!(!may_have_consumed_one_time_token(ManagedLaunchFailureKind::PreLaunchBrokenSlot));
        assert!(may_have_consumed_one_time_token(ManagedLaunchFailureKind::PostLaunchRuntime));
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn pre_spawn_pointer_recheck_blocks_concurrent_slot_change_and_floor_bump() {
        let root = make_temp_dir("prespawn-recheck");
        write_fake_node_and_slot(&root, "22.24.0", Some("0.2.0"));
        write_fake_node_and_slot(&root, "22.24.0", Some("0.2.1"));
        let ptr_v1 = ManagedCurrentPointer {
            schema_version: 1,
            node_version: Some("22.24.0".into()),
            current_slot: "0.2.1".into(),
            previous_slot: Some("0.2.0".into()),
            min_security_version: "0.1.0".into(),
            highest_manifest_timestamp: 1_000,
            updated_at: "2026-01-01T00:00:00.000Z".into(),
        };
        write_managed_current_pointer(&root, &ptr_v1).unwrap();
        let launch_stale = ManagedLaunchPaths {
            managed_root: root.clone(),
            node_bin: root.join("never-spawned"),
            node_version: "22.24.0".into(),
            slot_id: "0.2.0".into(),
            cli_entry: managed_slot_dir(&root, "0.2.0").unwrap().join("dist/cli/index.js"),
            alook_cli: None,
            channel: ManagedReleaseChannel::Stable,
            from_cache: true,
        };
        let attempt_err = run_managed_daemon_command_once(
            &launch_stale, &["daemon".into(), "start".into()],
            Some(zeroize::Zeroizing::new(r#"{"machineKey":"cmt_test"}"#.into())),
            &root, None, None, None, None,
        )
        .await
        .unwrap_err();
        assert!(attempt_err.message.contains("changed concurrently"), "unexpected err: {}", attempt_err.message);
        assert_eq!(attempt_err.kind, ManagedLaunchFailureKind::NonRetryable);
        assert!(!attempt_err.credential_delivered);
        assert_eq!(attempt_err.telemetry_reason, Some("slot_changed_concurrently"));
        assert_eq!(attempt_err.telemetry_detail, None);

        // Externally modified current.json with security floor above current_slot also blocks before spawn().
        let ptr_revoked = ManagedCurrentPointer {
            current_slot: "0.2.0".into(),
            previous_slot: None,
            min_security_version: "0.2.5".into(),
            ..ptr_v1
        };
        fs::write(
            root.join("current.json"),
            serde_json::to_vec(&ptr_revoked).unwrap(),
        )
        .unwrap();
        let attempt_err2 = run_managed_daemon_command_once(
            &launch_stale, &["daemon".into(), "start".into()], None, &root, None, None, None, None,
        )
        .await
        .unwrap_err();
        assert!(attempt_err2.message.contains("below minSecurityVersion"), "unexpected err: {}", attempt_err2.message);
        assert_eq!(attempt_err2.kind, ManagedLaunchFailureKind::NonRetryable);
        assert!(!attempt_err2.credential_delivered);
        assert_eq!(attempt_err2.telemetry_reason, Some("below_security_floor"));
        assert_eq!(attempt_err2.telemetry_detail, None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn external_and_legacy_machine_guard_is_account_scoped_and_protects_stopped_legacy() {
        let dir = make_temp_dir("acct-guard");
        let (server_url, ws_url) = crate::app_origin::daemon_endpoints(crate::app_origin::is_dev_mode());
        let daemons_dir = dir.join("daemons");
        fs::create_dir_all(&daemons_dir).unwrap();
        // Stopped v0.1.114 (no installSource) machine owned by u_alice.
        fs::write(
            daemons_dir.join("cm_aliceold.credential.json"),
            format!(r#"{{"schemaVersion":1,"credential":"cmk_a","machineId":"cm_aliceold","ownerUserId":"u_alice","serverUrl":"{server_url}","wsUrl":"{ws_url}","daemonVersion":"0.1.114"}}"#),
        )
        .unwrap();

        // Active account u_alice: stopped v0.1.114 machine reports (any=true, running=false).
        assert_eq!(protected_external_or_legacy_flags(Some(&dir), Some("u_alice")), (true, false));
        // Active account u_bob: u_alice's machine does NOT block u_bob (no cross-account block!).
        assert_eq!(protected_external_or_legacy_flags(Some(&dir), Some("u_bob")), (false, false));

        // Cached managed slot + empty PATH dir (Absent external CLI):
        let managed = make_temp_dir("acct-guard-managed");
        write_fake_node_and_slot(&managed, "22.24.0", Some("0.2.0"));
        write_managed_current_pointer(
            &managed,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".into()),
                current_slot: "0.2.0".into(),
                previous_slot: None,
                min_security_version: "0.1.0".into(),
                highest_manifest_timestamp: 1_000,
                updated_at: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        let empty_managed = make_temp_dir("acct-guard-empty-managed");
        let empty_path_dir = make_temp_dir("acct-guard-empty-path");
        let clean_env = vec![("PATH".to_string(), empty_path_dir.to_string_lossy().into_owned())];
        // 1. Absent + stopped external/legacy: recovers via NeedsInstall when uncached, or VerifiedManaged when cached.
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&empty_managed), Ok(&clean_env), (true, false)),
            DaemonRuntimeResolution::NeedsInstall
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&managed), Ok(&clean_env), (true, false)),
            DaemonRuntimeResolution::VerifiedManaged(_)
        ));
        // 2. Absent + running external/legacy: resolves to RunningProtectedExternal (Ready without downloading).
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&empty_managed), Ok(&clean_env), (true, true)),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));
        // 3. Unavailable / env timeout + stopped external/legacy: blocks silent managed hijack even when cached!
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&managed), Err("shell timeout"), (true, false)),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&managed), Ok(&[]), (true, false)),
            DaemonRuntimeResolution::Unavailable { .. }
        ));
        // Without protected machine, cached managed slot still resolves even on env timeout.
        assert!(matches!(
            resolve_daemon_runtime_in_with_context(Some(&managed), Err("shell timeout"), (false, false)),
            DaemonRuntimeResolution::VerifiedManaged(_)
        ));

        // Managed-slot records must NOT be treated as external/legacy machines.
        let managed_only_dir = make_temp_dir("acct-guard-managed-slot");
        let managed_only_daemons = managed_only_dir.join("daemons");
        fs::create_dir_all(&managed_only_daemons).unwrap();
        fs::write(
            managed_only_daemons.join("cm_mslot01.credential.json"),
            format!(r#"{{"schemaVersion":1,"credential":"cmk_m","machineId":"cm_mslot01","ownerUserId":"u_alice","serverUrl":"{server_url}","wsUrl":"{ws_url}","installSource":"managed-slot"}}"#),
        )
        .unwrap();
        assert_eq!(protected_external_or_legacy_flags(Some(&managed_only_dir), Some("u_alice")), (false, false));

        // startup_prewarm_unavailable_stage never misclassifies local/pointer failures as ManifestFetch.
        assert_eq!(
            startup_prewarm_unavailable_stage("corrupt_current_json: invalid json"),
            NativeBootFailureStage::CurrentPointer
        );
        assert_eq!(
            startup_prewarm_unavailable_stage("symlink_rejected: /tmp/current.json"),
            NativeBootFailureStage::CurrentPointer
        );
        assert_eq!(
            startup_prewarm_unavailable_stage("Shell PATH is unavailable for external Alook CLI lookup."),
            NativeBootFailureStage::ShellEnv
        );
        assert_ne!(
            startup_prewarm_unavailable_stage("managed_root_unavailable"),
            NativeBootFailureStage::ManifestFetch
        );
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&managed);
        let _ = fs::remove_dir_all(&empty_managed);
        let _ = fs::remove_dir_all(&empty_path_dir);
        let _ = fs::remove_dir_all(&managed_only_dir);
    }

    #[test]
    fn cli_shim_exit_code_and_enriched_telemetry_detail_sanitization() {
        assert_eq!(format_cli_shim_exit_code(Some(-1073741515)), "exitCode=0xC0000135");
        assert_eq!(format_cli_shim_exit_code(Some(126)), "exitCode=126");
        assert_eq!(format_cli_shim_exit_code(Some(0)), "exitCode=0");
        assert_eq!(format_cli_shim_exit_code(None), "exitCode=signal");

        let ok_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("cli_shim", "foreground", NativeBootFailureStage::CliShim, 17)
                .versions(Some("0.1.115"), Some("0.1.116"), Some("0.1.116"))
                .detail(Some("exitCode=0xC0000135")),
            "shim_install_failed",
        );
        assert!(ok_msg.contains("stage=cli_shim"), "got: {ok_msg}");
        assert!(ok_msg.contains("reason=shim_install_failed"), "got: {ok_msg}");
        assert!(ok_msg.contains("exitCode=0xC0000135"), "got: {ok_msg}");
        assert!(ok_msg.contains("elapsedMs=17"), "got: {ok_msg}");

        let smoke_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("cli_shim", "foreground", NativeBootFailureStage::CliShim, 5)
                .detail(Some("smoke=invalid_version")),
            "shim_install_failed",
        );
        assert!(smoke_msg.contains("smoke=invalid_version"), "got: {smoke_msg}");

        for unsafe_detail in [
            "exitCode=0xC0000135 extra=bad",
            "smoke=/Users/alice/secret",
            "path=C:\\Users\\alice\\alook.exe",
            "exitCode=this_token_is_far_longer_than_32_characters",
            "token=cmt_secret",
        ] {
            let formatted = format_boot_telemetry_message_enriched(
                &BootTelemetryContext::new("cli_shim", "foreground", NativeBootFailureStage::CliShim, 1)
                    .detail(Some(unsafe_detail)),
                "shim_install_failed",
            );
            assert!(
                !formatted.contains(unsafe_detail)
                    && !formatted.contains("alice")
                    && !formatted.contains("cmt_secret"),
                "unsafe detail leaked into telemetry: {formatted}"
            );
        }

        let managed = make_temp_dir("cli-shim-smoke-env");
        let smoke_env = minimal_cli_shim_smoke_env(&managed);
        assert!(smoke_env.iter().any(|(k, v)| k == ALOOK_MANAGED_ROOT_ENV && v == &managed.to_string_lossy()));
        let missing = managed.join("nonexistent-cli-shim");
        assert_eq!(
            smoke_test_managed_cli_wrapper_sync(&missing, &managed),
            Err("smoke=spawn_error".to_string())
        );
        let _ = fs::remove_dir_all(&managed);
    }

    #[cfg(unix)]
    #[test]
    fn cli_shim_smoke_test_classifies_valid_exit_invalid_spawn_and_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let dir = make_temp_dir("cli-shim-smoke-unix");
        let write_script = |name: &str, body: &str| {
            let path = dir.join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        };

        let ok_script = write_script("ok.sh", "#!/bin/sh\necho v0.1.116\n");
        assert_eq!(
            smoke_test_managed_cli_wrapper_with_timeout(&ok_script, &dir, Duration::from_secs(2)),
            Ok(())
        );

        let exit42 = write_script("exit42.sh", "#!/bin/sh\nexit 42\n");
        assert_eq!(
            smoke_test_managed_cli_wrapper_with_timeout(&exit42, &dir, Duration::from_secs(2)),
            Err("exitCode=42".to_string())
        );

        let bad_stdout = write_script("bad_stdout.sh", "#!/bin/sh\necho not-a-version\n");
        assert_eq!(
            smoke_test_managed_cli_wrapper_with_timeout(&bad_stdout, &dir, Duration::from_secs(2)),
            Err("smoke=invalid_version".to_string())
        );

        let missing = dir.join("missing.sh");
        assert_eq!(
            smoke_test_managed_cli_wrapper_with_timeout(&missing, &dir, Duration::from_secs(2)),
            Err("smoke=spawn_error".to_string())
        );

        let slow = write_script("slow.sh", "#!/bin/sh\nsleep 2\necho 0.1.116\n");
        assert_eq!(
            smoke_test_managed_cli_wrapper_with_timeout(&slow, &dir, Duration::from_millis(120)),
            Err("smoke=timeout".to_string())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn degraded_shell_env_matrix_allows_fresh_managed_install_while_protecting_external_machines() {
        let managed_empty = make_temp_dir("degraded-managed-empty");
        let managed_corrupt = make_temp_dir("degraded-managed-corrupt");
        fs::write(managed_corrupt.join("current.json"), "{not-valid-json").unwrap();
        let empty_path_dir = make_temp_dir("degraded-empty-path");
        let fallback_env = vec![
            ("HOME".to_string(), managed_empty.to_string_lossy().into_owned()),
            ("PATH".to_string(), empty_path_dir.to_string_lossy().into_owned()),
        ];

        let degraded = ShellEnvResolution::Degraded {
            env: fallback_env.clone(),
            reason: "shell_env_timeout".to_string(),
        };

        // 1. Fresh user (no protected external/legacy, no current.json) under Degraded -> NeedsInstall!
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded, (false, false)),
            DaemonRuntimeResolution::NeedsInstall
        ));

        // 2. Corrupt current.json under Degraded -> Unavailable(corrupt_current_json).
        match resolve_daemon_runtime_in_with_env_probe(Some(&managed_corrupt), &degraded, (false, false)) {
            DaemonRuntimeResolution::Unavailable { reason } => {
                assert!(reason.starts_with("corrupt_current_json:"), "got: {reason}");
            }
            other => panic!("expected Unavailable for corrupt current.json, got: {other:?}"),
        }

        // 3. Protected stopped external machine under Degraded + Absent -> Unavailable (never hijacks!).
        match resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded, (true, false)) {
            DaemonRuntimeResolution::Unavailable { reason } => {
                assert!(reason.contains("shell_env_timeout"), "got: {reason}");
                assert_eq!(startup_prewarm_unavailable_stage(&reason), NativeBootFailureStage::ShellEnv);
                assert_eq!(classify_boot_error_reason(&reason), "shell_env_timeout");
            }
            other => panic!("expected Unavailable protecting stopped external under Degraded, got: {other:?}"),
        }

        // 3b. Running protected external machine preempts Degraded (Absent or Unavailable) and Unavailable shell env.
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded, (true, true)),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));

        // 4. Degraded with missing PATH -> Unavailable(shell_path_missing), never silently installs.
        let degraded_no_path = ShellEnvResolution::Degraded {
            env: vec![("HOME".to_string(), managed_empty.to_string_lossy().into_owned())],
            reason: "shell_env_exit_nonzero".to_string(),
        };
        match resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded_no_path, (false, false)) {
            DaemonRuntimeResolution::Unavailable { reason } => {
                assert!(reason.starts_with("shell_path_missing:"), "got: {reason}");
                assert_eq!(startup_prewarm_unavailable_stage(&reason), NativeBootFailureStage::ShellEnv);
                assert_eq!(classify_boot_error_reason(&reason), "shell_path_missing");
            }
            other => panic!("expected Unavailable for missing PATH, got: {other:?}"),
        }
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded_no_path, (true, true)),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &degraded_no_path, (true, false)),
            DaemonRuntimeResolution::Unavailable { .. }
        ));

        // 5. Missing managed_root under Degraded -> managed_root_unavailable.
        match resolve_daemon_runtime_in_with_env_probe(None, &degraded, (false, false)) {
            DaemonRuntimeResolution::Unavailable { reason } => {
                assert!(reason.starts_with("managed_root_unavailable:"), "got: {reason}");
                assert_eq!(startup_prewarm_unavailable_stage(&reason), NativeBootFailureStage::CacheResolve);
                assert_eq!(classify_boot_error_reason(&reason), "managed_root_unavailable");
            }
            other => panic!("expected Unavailable for missing managed_root, got: {other:?}"),
        }

        // 6. Unavailable env with no cached managed runtime stays Unavailable (and fail-closed for stopped external),
        // while a live running external daemon resolves to RunningProtectedExternal.
        let unavailable_env = ShellEnvResolution::Unavailable {
            reason: "shell_env_spawn_failed".to_string(),
        };
        match resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &unavailable_env, (false, false)) {
            DaemonRuntimeResolution::Unavailable { reason } => {
                assert!(reason.contains("shell_env_spawn_failed"), "got: {reason}");
                assert_eq!(startup_prewarm_unavailable_stage(&reason), NativeBootFailureStage::ShellEnv);
                assert_eq!(classify_boot_error_reason(&reason), "shell_env_spawn_failed");
            }
            other => panic!("expected Unavailable when env is Unavailable, got: {other:?}"),
        }
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &unavailable_env, (true, true)),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));
        assert!(matches!(
            resolve_daemon_runtime_in_with_env_probe(Some(&managed_empty), &unavailable_env, (true, false)),
            DaemonRuntimeResolution::Unavailable { .. }
        ));

        // 7. VerifiedExternal still takes precedence over RunningProtectedExternal when verified.
        let verified_ext = crate::external_daemon::VerifiedExternalLaunch {
            node_bin: PathBuf::from("/usr/local/bin/node"),
            node_version: "22.14.0".into(),
            cli_entry: PathBuf::from("/usr/local/lib/node_modules/@alook/daemon/dist/cli/index.js"),
            daemon_version: "0.1.118".into(),
        };
        assert!(matches!(
            resolve_daemon_runtime_from_external_outcome(
                Some(&managed_empty),
                ExternalDaemonProbeOutcome::Verified(verified_ext.clone()),
                Some("shell_env_parse_path_invalid"),
                (true, true),
            ),
            DaemonRuntimeResolution::VerifiedExternal(_)
        ));
        assert!(matches!(
            resolve_daemon_runtime_from_external_outcome(
                Some(&managed_empty),
                ExternalDaemonProbeOutcome::Unavailable {
                    reason: "external_cli_probe_failed: broken".into(),
                },
                Some("shell_env_parse_path_invalid"),
                (true, true),
            ),
            DaemonRuntimeResolution::RunningProtectedExternal
        ));
        assert!(matches!(
            resolve_daemon_runtime_from_external_outcome(
                Some(&managed_empty),
                ExternalDaemonProbeOutcome::Unavailable {
                    reason: "external_cli_probe_failed: broken".into(),
                },
                Some("shell_env_parse_path_invalid"),
                (true, false),
            ),
            DaemonRuntimeResolution::Unavailable { .. }
        ));

        // 8. Prewarm shell_env_fallback eligibility includes RunningProtectedExternal and excludes Unavailable.
        let verified_managed = ManagedLaunchPaths {
            managed_root: managed_empty.clone(),
            node_bin: managed_empty.join("node/22.24.0/bin/node"),
            node_version: "22.24.0".into(),
            slot_id: "0.1.118".into(),
            cli_entry: managed_empty.join("slots/0.1.118/dist/cli/index.js"),
            alook_cli: None,
            channel: ManagedReleaseChannel::Stable,
            from_cache: true,
        };
        assert!(should_report_prewarm_shell_env_fallback(&DaemonRuntimeResolution::VerifiedExternal(verified_ext)));
        assert!(should_report_prewarm_shell_env_fallback(&DaemonRuntimeResolution::VerifiedManaged(verified_managed)));
        assert!(should_report_prewarm_shell_env_fallback(&DaemonRuntimeResolution::RunningProtectedExternal));
        assert!(should_report_prewarm_shell_env_fallback(&DaemonRuntimeResolution::NeedsInstall));
        assert!(!should_report_prewarm_shell_env_fallback(&DaemonRuntimeResolution::Unavailable {
            reason: "shell_env_timeout".into(),
        }));

        let _ = fs::remove_dir_all(&managed_empty);
        let _ = fs::remove_dir_all(&managed_corrupt);
        let _ = fs::remove_dir_all(&empty_path_dir);
    }

    #[test]
    fn boot_failure_stage_reason_classification_and_retry_attempt_dedup() {
        let cases = [
            ("corrupt_current_json: invalid json", NativeBootFailureStage::CurrentPointer, "corrupt_current_json"),
            ("symlink_rejected: /tmp/current.json", NativeBootFailureStage::CurrentPointer, "symlink_rejected"),
            ("non_regular_file: /tmp/current.json", NativeBootFailureStage::CurrentPointer, "non_regular_file"),
            ("Could not resolve shell PATH for external CLI: shell_env_timeout", NativeBootFailureStage::ShellEnv, "shell_env_timeout"),
            ("Could not resolve shell PATH for external CLI: shell_env_spawn_failed", NativeBootFailureStage::ShellEnv, "shell_env_spawn_failed"),
            ("Could not resolve shell PATH for external CLI: shell_env_exit_nonzero", NativeBootFailureStage::ShellEnv, "shell_env_exit_nonzero"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_too_large", NativeBootFailureStage::ShellEnv, "shell_env_parse_too_large"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_marker_missing", NativeBootFailureStage::ShellEnv, "shell_env_parse_marker_missing"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_entry_invalid", NativeBootFailureStage::ShellEnv, "shell_env_parse_entry_invalid"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_home_missing", NativeBootFailureStage::ShellEnv, "shell_env_parse_home_missing"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_path_invalid", NativeBootFailureStage::ShellEnv, "shell_env_parse_path_invalid"),
            ("Could not resolve shell PATH for external CLI: shell_env_parse_failed", NativeBootFailureStage::ShellEnv, "shell_env_parse_failed"),
            ("Could not resolve shell PATH for external CLI: shell_env_non_posix_shell", NativeBootFailureStage::ShellEnv, "shell_env_non_posix_shell"),
            ("shell_lookup_failed: no login shell", NativeBootFailureStage::ShellEnv, "shell_lookup_failed"),
            ("shell_path_missing: Shell PATH is unavailable for external Alook CLI lookup.", NativeBootFailureStage::ShellEnv, "shell_path_missing"),
            ("external_cli_probe_failed: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "external_cli_probe_failed"),
            ("external_cli_probe_failed: ext_stat_failed: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_stat_failed"),
            ("external_cli_probe_failed: ext_shim_unrecognized: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_shim_unrecognized"),
            ("external_cli_probe_failed: ext_node_not_found: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_node_not_found"),
            ("external_cli_probe_failed: ext_node_too_old: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_node_too_old"),
            ("external_cli_probe_failed: ext_node_probe_failed: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_node_probe_failed"),
            ("external_cli_probe_failed: ext_daemon_ver_failed: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_daemon_ver_failed"),
            ("external_cli_probe_failed: ext_daemon_caps_missing: Installed external Alook CLI could not be verified.", NativeBootFailureStage::ExternalProbe, "ext_daemon_caps_missing"),
            ("managed_root_unavailable: Alook managed runtime folder is unavailable.", NativeBootFailureStage::CacheResolve, "managed_root_unavailable"),
            ("runtime_probe_join_error: task panicked", NativeBootFailureStage::CacheResolve, "runtime_probe_join_error"),
            ("io_error: permission denied", NativeBootFailureStage::CacheResolve, "io_error"),
        ];
        for (raw, expected_stage, expected_reason) in cases {
            assert_eq!(startup_prewarm_unavailable_stage(raw), expected_stage, "stage mismatch for {raw}");
            assert_eq!(classify_boot_error_reason(raw), expected_reason, "reason mismatch for {raw}");
            assert!(expected_reason.len() <= 32, "reason too long: {expected_reason}");
            assert_eq!(
                crate::native_telemetry::sanitize_analytics_slug(expected_reason),
                expected_reason,
                "analytics slug mismatch for {expected_reason}"
            );
        }
        // Windows publish / rename / extraction OS error classification (<= 24ch, never .unknown).
        for (raw, expected_reason) in [
            ("publish_access_denied: failed publishing staged slot to C:\\runtime\\slots\\0.1.124: Access is denied. (os error 5)", "publish_access_denied"),
            ("failed moving aside broken slot C:\\runtime\\slots\\0.1.124: Access is denied. (os error 5)", "publish_access_denied"),
            ("failed replacing Node runtime C:\\runtime\\node\\v22.24.0: The process cannot access the file because it is being used by another process. (os error 32)", "publish_sharing_lock"),
            ("failed writing extracted file: There is not enough space on the disk. (os error 112)", "disk_full"),
            ("failed creating dir dist/cli: No space left on device", "disk_full"),
            ("failed publishing staged slot to /tmp/slots/0.1.124: cross-device link", "publish_rename_failed"),
            ("failed creating directory /tmp/staging: permission denied", "dir_create_failed"),
            ("failed syncing dist/cli/index.js: input/output error", "file_sync_failed"),
        ] {
            let reason = classify_boot_error_reason(raw);
            assert_eq!(reason, expected_reason, "mismatch for {raw}");
            assert!(reason.len() <= 24, "slug exceeded 24ch: {reason}");
            assert_eq!(crate::native_telemetry::sanitize_analytics_slug(reason), reason);
        }
        assert_eq!(NativeBootFailureStage::ShellEnv.as_code(), "shell_env");
        assert_eq!(NativeBootFailureStage::ExternalProbe.as_code(), "external_probe");

        // Retry path must bump attempt so repeated Unavailable telemetry is never dedup-suppressed.
        let coordinator = DaemonCoordinatorState::default();
        assert_eq!(coordinator.claim_boot_telemetry_key("shell_env", "shell_env_timeout"), Some(1));
        assert_eq!(coordinator.claim_boot_telemetry_key("shell_env", "shell_env_timeout"), None);
        assert_eq!(coordinator.begin_next_boot_attempt(), 2);
        assert_eq!(coordinator.claim_boot_telemetry_key("shell_env", "shell_env_timeout"), Some(2));
    }

    #[test]
    fn download_error_reason_telemetry_dl_summary_and_failover_heartbeat_contracts() {
        // Download errors with .tar.gz / .zip URLs must NEVER misclassify as extract_failed.
        assert_eq!(
            classify_boot_error_reason(
                "download idle_timeout for https://releases.alook.ai/node/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz"
            ),
            "idle_timeout"
        );
        assert_eq!(
            classify_boot_error_reason(
                "download header_timeout for https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip"
            ),
            "header_timeout"
        );
        assert_eq!(
            classify_boot_error_reason(
                "download total_timeout for https://releases.alook.ai/daemon/alook-daemon-0.2.0.tar.gz"
            ),
            "total_timeout"
        );
        assert_eq!(
            classify_boot_error_reason(
                "download stream_truncated for https://releases.alook.ai/node.tar.gz: wrote 100 of 200 bytes"
            ),
            "stream_truncated"
        );
        assert_eq!(
            classify_boot_error_reason(
                "download stream_read_failed for https://releases.alook.ai/node.tar.gz: connection reset"
            ),
            "stream_read_failed"
        );
        assert_eq!(
            classify_boot_error_reason(
                "download failed for HTTPS://NODEJS.ORG/dist/v22.24.0/node-v22.24.0-win-x64.zip: unexpected EOF"
            ),
            "unknown"
        );
        assert_eq!(classify_boot_error_reason("failed to unpack node.tar.gz"), "extract_failed");

        // Enriched telemetry places elapsedMs= BEFORE dl= and rejects non-allowlisted dl strings.
        let summary = "p:http_503/120ms/0B/r0,f:idle_timeout/30100ms/1048576B/r3";
        let formatted = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("provision", "foreground", NativeBootFailureStage::RuntimeDownload, 30220)
                .host(Some("https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz"))
                .versions(Some("0.1.9"), Some("0.2.0"), Some("0.1.9"))
                .dl_summary(Some(summary)),
            "download idle_timeout for https://nodejs.org/dist/v22.24.0/node-v22.24.0-darwin-arm64.tar.gz",
        );
        assert!(formatted.len() <= 256, "exceeded 256 cap: {}", formatted.len());
        let elapsed_pos = formatted.find("elapsedMs=30220").expect("missing elapsedMs");
        let dl_pos = formatted.find(&format!("dl={summary}")).expect("missing dl summary");
        assert!(elapsed_pos < dl_pos, "elapsedMs must precede dl=: {formatted}");
        assert!(formatted.contains("reason=idle_timeout"));

        let rejected = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("provision", "foreground", NativeBootFailureStage::RuntimeDownload, 100)
                .dl_summary(Some("bad /Users/alice secret")),
            "download idle_timeout for https://releases.alook.ai/node.tar.gz",
        );
        assert!(!rejected.contains("dl="));
        assert!(!rejected.contains("alice"));

        // Failover catch-up heartbeat: clamped equal bytes emit at 5s (not 60ms), including when pinned at 100%,
        // while the first transition reaching 100% still emits immediately, and publish_heartbeat bypasses dedup.
        let t0 = Instant::now();
        assert!(!should_emit_boot_progress(Some(t0), 500, t0 + Duration::from_secs(4), 500, Some(1000)));
        assert!(should_emit_boot_progress(Some(t0), 500, t0 + Duration::from_secs(5), 500, Some(1000)));
        assert!(should_emit_boot_progress(Some(t0), 999, t0 + Duration::from_millis(1), 1000, Some(1000)));
        assert!(!should_emit_boot_progress(Some(t0), 1000, t0 + Duration::from_secs(1), 1000, Some(1000)));
        assert!(should_emit_boot_progress(Some(t0), 1000, t0 + Duration::from_secs(5), 1000, Some(1000)));
        let mut core = BootStreamCore::<u32>::default();
        let _ = core.listen(1);
        let snap = DesktopRuntimeBootSnapshot {
            phase: DesktopRuntimeBootPhase::Downloading,
            downloaded_bytes: 500,
            total_bytes: Some(1000),
            current_asset: Some(DesktopRuntimeBootAsset::Runtime),
            error_message: None,
            retryable: false,
        };
        let mut emitted = 0usize;
        core.publish(snap.clone(), |_, _| { emitted += 1; true });
        core.publish(snap.clone(), |_, _| { emitted += 1; true });
        assert_eq!(emitted, 1);
        core.publish_heartbeat(snap, |_, _| { emitted += 1; true });
        assert_eq!(emitted, 2);
    }

    #[test]
    fn daemon_start_telemetry_classifies_reasons_and_attaches_allowlisted_exit_code_without_pii() {
        for (raw, expected) in [
            ("Couldn't connect this computer within 60 seconds. Check your network and try again.", "timeout"),
            ("active desktop account changed", "account_changed"),
            ("managed runtime current.json is missing", "missing_current_json"),
            ("managed slot 0.2.0 is below minSecurityVersion 0.2.5", "below_security_floor"),
            ("managed slot changed concurrently (expected 0.2.0, current 0.2.1)", "slot_changed_concurrently"),
            ("failed piping stdin credentials: broken pipe", "stdin_pipe_failed"),
            ("failed to capture process stdout", "spawn_failed"),
            ("failed to capture process stderr", "spawn_failed"),
            ("spawn_failed", "spawn_failed"),
            ("daemon_exit_nonzero", "daemon_exit_nonzero"),
            ("cli_stdout_error", "cli_stdout_error"),
            ("broken_slot_entrypoint", "broken_slot_entrypoint"),
            ("runtime_version_unsupported", "runtime_version_unsupported"),
            ("receipt_prepare_failed", "receipt_prepare_failed"),
            ("receipt_error", "receipt_error"),
            ("daemon_spawn_join_error", "daemon_spawn_join_error"),
            ("current_pointer_failed", "current_pointer_failed"),
            ("daemon start failed cleanly", "unknown"),
        ] {
            assert_eq!(classify_boot_error_reason(raw), expected, "raw={raw}");
        }

        assert_eq!(
            classify_nonzero_daemon_exit_reason(
                "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/Users/alice/slot/index.js'",
                "Couldn't connect this computer. Check your connection and try again.",
            ),
            "broken_slot_entrypoint"
        );
        assert_eq!(
            classify_nonzero_daemon_exit_reason(
                "EBADENGINE unsupported engine",
                "Couldn't connect this computer: Node.js 22.12 or newer is required. Update Node.js and try again.",
            ),
            "runtime_version_unsupported"
        );
        assert_eq!(
            classify_nonzero_daemon_exit_reason(
                "Error: EACCES permission denied /Users/alice/.alook",
                "Couldn't connect this computer. Check your connection and try again.",
            ),
            "daemon_exit_nonzero"
        );

        let posix_detail = format_cli_shim_exit_code(Some(42));
        let posix_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, 315)
                .versions(None, None, Some("0.2.0"))
                .detail(Some(&posix_detail)),
            "daemon_exit_nonzero",
        );
        assert_eq!(
            posix_msg,
            "op=daemon_start source=foreground stage=daemon_start_failed reason=daemon_exit_nonzero runningVersion=0.2.0 exitCode=42 elapsedMs=315"
        );

        let ntstatus_detail = format_cli_shim_exit_code(Some(-1073741515_i32));
        let ntstatus_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, 90)
                .versions(None, None, Some("0.2.0"))
                .detail(Some(&ntstatus_detail)),
            "daemon_exit_nonzero",
        );
        assert!(ntstatus_msg.contains("reason=daemon_exit_nonzero runningVersion=0.2.0 exitCode=0xC0000135 elapsedMs=90"), "msg={ntstatus_msg}");

        let signal_detail = format_cli_shim_exit_code(None);
        let signal_msg = format_boot_telemetry_message_enriched(
            &BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, 50)
                .versions(None, None, Some("0.2.0"))
                .detail(Some(&signal_detail)),
            "daemon_exit_nonzero",
        );
        assert!(signal_msg.contains("exitCode=signal elapsedMs=50"), "msg={signal_msg}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn nonzero_daemon_exit_preserves_user_copy_and_captures_exit_code_and_reason() {
        use std::os::unix::fs::PermissionsExt;
        let root = make_temp_dir("nonzero-exit-telemetry");
        write_managed_current_pointer(
            &root,
            &ManagedCurrentPointer {
                schema_version: 1,
                node_version: Some("22.24.0".into()),
                current_slot: "0.2.0".into(),
                previous_slot: None,
                min_security_version: "0.1.0".into(),
                highest_manifest_timestamp: 1_000,
                updated_at: "2026-01-01T00:00:00.000Z".into(),
            },
        )
        .unwrap();
        let fake_entry = root.join("index.js");
        fs::write(&fake_entry, "// stub\n").unwrap();

        for (name, script, expected_reason, expected_detail, expected_kind) in [
            (
                "generic-exit-42.sh",
                "#!/bin/sh\necho 'fatal error at /Users/alice/secret cmt_leak123' >&2\nexit 42\n",
                "daemon_exit_nonzero",
                "exitCode=42",
                ManagedLaunchFailureKind::PostLaunchRuntime,
            ),
            (
                "broken-slot-exit-1.sh",
                "#!/bin/sh\necho 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module' >&2\nexit 1\n",
                "broken_slot_entrypoint",
                "exitCode=1",
                ManagedLaunchFailureKind::PreLaunchBrokenSlot,
            ),
            (
                "engine-exit-2.sh",
                "#!/bin/sh\necho 'EBADENGINE unsupported engine' >&2\nexit 2\n",
                "runtime_version_unsupported",
                "exitCode=2",
                ManagedLaunchFailureKind::PostLaunchRuntime,
            ),
        ] {
            let fake_node = root.join(name);
            fs::write(&fake_node, script).unwrap();
            fs::set_permissions(&fake_node, fs::Permissions::from_mode(0o755)).unwrap();
            let launch = ManagedLaunchPaths {
                managed_root: root.clone(),
                node_bin: fake_node,
                node_version: "22.24.0".into(),
                slot_id: "0.2.0".into(),
                cli_entry: fake_entry.clone(),
                alook_cli: None,
                channel: ManagedReleaseChannel::Stable,
                from_cache: true,
            };
            let err = run_managed_daemon_command_once(
                &launch, &["daemon".into(), "start".into()], None, &root, None, None, None, None,
            )
            .await
            .unwrap_err();
            assert_eq!(err.kind, expected_kind, "case={name}");
            assert_eq!(err.telemetry_reason, Some(expected_reason), "case={name}");
            assert_eq!(err.telemetry_detail.as_deref(), Some(expected_detail), "case={name}");
            assert!(!err.message.contains("/Users/alice"), "leaked path in user copy: {}", err.message);
            assert!(!err.message.contains("cmt_leak123"), "leaked token in user copy: {}", err.message);
            let telemetry_msg = format_boot_telemetry_message_enriched(
                &BootTelemetryContext::new("daemon_start", "foreground", NativeBootFailureStage::DaemonStart, 12)
                    .versions(None, None, Some(&launch.slot_id))
                    .detail(err.telemetry_detail.as_deref()),
                err.telemetry_reason.unwrap_or(&err.message),
            );
            assert!(telemetry_msg.contains(&format!("reason={expected_reason}")), "msg={telemetry_msg}");
            assert!(telemetry_msg.contains(expected_detail), "msg={telemetry_msg}");
            assert!(!telemetry_msg.contains("alice") && !telemetry_msg.contains("cmt_leak"), "PII leaked: {telemetry_msg}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn boot_telemetry_code_format_truncation_and_dual_analytics_mapping() {
        // Every stage + realistic reason stays <= 48 chars and passes analytics & client-error slug rules.
        for (stage, raw, expected_code, expected_reason) in [
            (
                NativeBootFailureStage::CacheResolve,
                "corrupt_current_json: invalid json",
                "cache_resolve.corrupt_current_json",
                "corrupt_current_json",
            ),
            (
                NativeBootFailureStage::ShellEnv,
                "Could not resolve shell PATH for external CLI: shell_env_timeout",
                "shell_env.shell_env_timeout",
                "shell_env_timeout",
            ),
            (
                NativeBootFailureStage::CurrentPointer,
                "symlink_rejected: /tmp/alook-test/current.json",
                "current_pointer.symlink_rejected",
                "symlink_rejected",
            ),
            (
                NativeBootFailureStage::DaemonStart,
                "runtime_version_unsupported: node 18",
                "daemon_start_failed.runtime_version_unsupported",
                "runtime_version_unsupported",
            ),
            (
                NativeBootFailureStage::Verification,
                "Managed Node runtime health check timed out.",
                "artifact_verify_failed.node_health_timeout",
                "node_health_timeout",
            ),
            (
                NativeBootFailureStage::Verification,
                "Managed daemon slot health check timed out.",
                "artifact_verify_failed.slot_health_timeout",
                "slot_health_timeout",
            ),
        ] {
            let ctx = BootTelemetryContext::new("startup_prewarm", "foreground", stage, 420);
            let (stage_code, reason, code, dedup_suffix) = ctx.telemetry_payload(raw);
            assert_eq!(stage_code, stage.as_code());
            assert_eq!(reason, expected_reason);
            assert_eq!(code, expected_code);
            assert_ne!(code, "native_boot_failed");
            assert_eq!(dedup_suffix, format!("{stage_code}:{expected_reason}"));
            assert!(code.len() <= 48);
            assert_eq!(crate::native_telemetry::sanitize_analytics_slug(&code), code);
            if matches!(stage, NativeBootFailureStage::Verification) {
                let user_copy = sanitize_boot_error_message(raw);
                assert_eq!(user_copy, "Check your connection and try again.");
                assert!(!raw.contains(expected_reason));
                assert!(!user_copy.contains(expected_reason));
            }

            let analytics = crate::native_telemetry::build_analytics_event(
                "operation",
                "native.runtime_boot",
                stage_code,
                ctx.op,
                "error",
                Some(reason),
                Some(ctx.elapsed_ms),
            )
            .expect("boot failure analytics event must build");
            assert_eq!(analytics.kind, "operation");
            assert_eq!(analytics.name, "native.runtime_boot");
            assert_eq!(analytics.surface, stage_code);
            assert_eq!(analytics.target, "startup_prewarm");
            assert_eq!(analytics.outcome, "error");
            assert_eq!(analytics.error_code, expected_reason);
            assert_eq!(analytics.duration_ms, Some(420));
        }

        // Truncation & charset boundaries: >48 chars, separator at cut boundary, and invalid/empty inputs.
        let truncated = format_boot_error_code(
            "connector_download_failed",
            "shell_env_parse_marker_missing",
        );
        assert!(truncated.len() <= 48, "len={}", truncated.len());
        assert!(
            truncated.starts_with("connector_download_failed.shell_env_parse_marker"),
            "truncated={truncated}"
        );
        assert!(!truncated.ends_with(['_', '.', '-']));
        assert_eq!(
            crate::native_telemetry::sanitize_analytics_slug(&truncated),
            truncated
        );

        let boundary_stage = "a".repeat(47);
        assert_eq!(
            format_boot_error_code(&boundary_stage, "reason"),
            boundary_stage
        );
        assert_eq!(format_boot_error_code("", ""), "native_boot_failed");
        assert_eq!(
            format_boot_error_code("192.168.1.1", "404"),
            "native_boot_failed"
        );
        assert_eq!(
            format_boot_error_code("192.168", "1.1"),
            "native_boot_failed"
        );
        assert_eq!(
            format_boot_error_code("Cache/Resolve", "Err:Msg"),
            "cache_resolve.err_msg"
        );

        // Corrupt current.json flowing through cache_resolve -> manifest_floors -> provision
        // must claim the shared coordinator dedup key once per boot attempt (no 3x amplification).
        let root = make_temp_dir("corrupt-boot-dedup");
        fs::write(root.join("current.json"), "{not-valid-json").unwrap();
        let coordinator = DaemonCoordinatorState::default();
        let dedup = coordinator.boot_telemetry();
        assert!(resolve_existing_managed_launch_with_dedup(&root, false, Some(&dedup)).is_none());
        assert!(resolve_manifest_verification_floors_with_dedup(&root, Some(&dedup)).is_err());
        assert_eq!(
            coordinator.claim_boot_telemetry_key("current_pointer", "corrupt_current_json"),
            None
        );
        assert_eq!(coordinator.begin_next_boot_attempt(), 2);
        assert_eq!(
            coordinator.claim_boot_telemetry_key("current_pointer", "corrupt_current_json"),
            Some(2)
        );
        let _ = fs::remove_dir_all(&root);

        #[cfg(target_os = "windows")]
        {
            assert!(SLOT_HEALTH_CHECK_TIMEOUT >= Duration::from_secs(25));
            assert!(SLOT_HEALTH_CHECK_TIMEOUT <= Duration::from_secs(45));
        }
        #[cfg(not(target_os = "windows"))]
        assert_eq!(SLOT_HEALTH_CHECK_TIMEOUT, Duration::from_secs(10));
    }
}
