use crate::daemon_commands::{
    build_machine_key_stdin_payload, run_process_with_stdin, valid_machine_id, valid_machine_key, LineCallback,
};
use crate::daemon_coordinator::{
    extract_cli_stdout_error, fetch_verified_daemon_manifest, resolve_manifest_verification_floors,
};
use crate::daemon_manifest::{
    is_valid_sha256_hex, parse_managed_semver, ManagedReleaseChannel, VerifiedDaemonManifest,
};
use crate::managed_runtime::resolve_default_managed_root;
use crate::native_command_guard::has_control_char;
use crate::ssh_config::{
    apply_ssh_login_path, find_ssh_binary, is_valid_ssh_host_token, push_ssh_target_args,
    resolve_ssh_target_internal, validate_ssh_user, ParsedSshTarget, SshResolvedHost,
};
use serde::Serialize;
use std::collections::HashMap;
use std::process::Command;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, Manager};
use zeroize::Zeroizing;

const MAX_CONFIRMED_RUNS: usize = 32;
const CONFIRMED_RUN_TTL: Duration = Duration::from_secs(5 * 60);
const STAGE1_TIMEOUT: Duration = Duration::from_secs(180);
const STAGE2_TIMEOUT: Duration = Duration::from_secs(60);
const STAGE1_CONNECTED_MARKER: &str = "ALOOK_SSH_STAGE1_CONNECTED";
const STAGE1_OK_MARKER: &str = "ALOOK_SSH_STAGE1_OK";
const STAGE1_REUSED_MARKER: &str = "ALOOK_SSH_STAGE1_REUSED=1";
const STAGE1_SCRIPT_TEMPLATE: &str = include_str!("../scripts/ssh-stage1.sh");
const COMMIT_CURRENT_JSON_JS: &str = include_str!("../scripts/ssh-commit-current.js");
pub(crate) const HARDENED_SSH_OPTIONS: &str = "BatchMode=yes ForwardAgent=no ClearAllForwardings=yes \
    ForwardX11=no PermitLocalCommand=no ControlMaster=no ControlPath=none ConnectTimeout=10 \
    ServerAliveInterval=15 ServerAliveCountMax=3 RequestTTY=no";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SshPairErrorCode {
    Busy,
    Cancelled,
    SshUnavailable,
    InvalidTarget,
    UntrustedServerUrl,
    UnknownHostKey,
    HostKeyChanged,
    AuthRequired,
    ConnectionFailed,
    UnsupportedPlatform,
    DownloadFailed,
    InstallFailed,
    ManifestFailed,
    RunNotFound,
    ActivationFailed,
}

impl SshPairErrorCode {
    fn fail(self, msg: &'static str) -> Box<SshPairFailure> {
        Box::new(SshPairFailure { code: self, message: msg.into(), recovery_command: None, stage: "error" })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPairProgressEvent {
    pub run_id: String,
    pub stage: &'static str,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<SshPairErrorCode>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemotePairResult {
    pub ok: bool,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<SshPairErrorCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_command: Option<String>,
}

struct SshPairFailure {
    code: SshPairErrorCode,
    message: String,
    recovery_command: Option<String>,
    stage: &'static str,
}

type PairResult<T> = Result<T, Box<SshPairFailure>>;

#[derive(Clone, Debug)]
pub(crate) struct ConfirmedSshRun {
    pub(crate) parsed: ParsedSshTarget,
    pub(crate) resolved_hostname: String,
    pub(crate) resolved_port: u16,
    pub(crate) machine_id: Option<String>,
    pub(crate) channel: ManagedReleaseChannel,
    pub(crate) node_version: String,
    pub(crate) daemon_version: String,
    pub(crate) expires_at: Instant,
}

#[derive(Default)]
struct PairStore {
    preparing: bool,
    generation: u64,
    runs: HashMap<String, ConfirmedSshRun>,
}

#[derive(Default)]
pub struct SshRemotePairState {
    store: Mutex<PairStore>,
}

struct PrepareGuard<'a>(&'a Mutex<PairStore>);
impl Drop for PrepareGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut s) = self.0.lock() {
            s.preparing = false;
        }
    }
}

impl SshRemotePairState {
    fn begin_prepare(&self, run_id: &str) -> Option<(PrepareGuard<'_>, u64)> {
        let mut s = self.store.lock().ok()?;
        if s.preparing {
            return None;
        }
        s.preparing = true;
        s.runs.remove(run_id);
        let generation = s.generation;
        Some((PrepareGuard(&self.store), generation))
    }

    fn current_generation(&self) -> u64 {
        self.store.lock().map_or(0, |s| s.generation)
    }

    fn insert_if_gen(&self, expected_gen: u64, run_id: String, run: ConfirmedSshRun, now: Instant) -> bool {
        let Ok(mut s) = self.store.lock() else {
            return false;
        };
        if s.generation != expected_gen {
            return false;
        }
        s.runs.retain(|_, e| e.expires_at > now);
        if s.runs.len() >= MAX_CONFIRMED_RUNS && !s.runs.contains_key(&run_id) {
            if let Some(oldest) = s.runs.iter().min_by_key(|(_, e)| e.expires_at).map(|(k, _)| k.clone()) {
                s.runs.remove(&oldest);
            }
        }
        s.runs.insert(run_id, run);
        true
    }

    pub(crate) fn clear_all(&self) {
        if let Ok(mut s) = self.store.lock() {
            s.generation = s.generation.wrapping_add(1);
            s.runs.clear();
        }
    }

    fn take_at(&self, run_id: &str, now: Instant) -> Option<ConfirmedSshRun> {
        let Ok(mut s) = self.store.lock() else {
            return None;
        };
        s.runs.retain(|_, e| e.expires_at > now);
        s.runs.remove(run_id).filter(|r| r.expires_at > now)
    }
}

pub(crate) fn retire(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SshRemotePairState>() {
        state.clear_all();
    }
}

fn emit(
    ch: &Channel<SshPairProgressEvent>,
    run_id: &str,
    stage: &'static str,
    status: &'static str,
    error_code: Option<SshPairErrorCode>,
) {
    let _ = ch.send(SshPairProgressEvent { run_id: run_id.into(), stage, status, error_code });
}

fn report_ssh_telemetry(action: &str, result: &SshRemotePairResult, started: Instant) {
    if result.error_code == Some(SshPairErrorCode::Busy) {
        return;
    }
    let code_str =
        result.error_code.and_then(|c| serde_json::to_string(&c).ok()).map(|s| s.trim_matches('"').to_string());
    let outcome = match (result.ok, result.error_code) {
        (true, _) => "ok",
        (false, Some(SshPairErrorCode::Cancelled)) => "cancelled",
        (false, _) => "error",
    };
    crate::native_telemetry::report_analytics_event(
        "operation",
        "native.ssh_enroll",
        action,
        action,
        outcome,
        code_str.as_deref(),
        Some(started.elapsed().as_millis() as u64),
    );
}

pub(crate) fn is_valid_run_id(run_id: &str) -> bool {
    !run_id.is_empty()
        && run_id.len() <= 128
        && run_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

pub(crate) fn is_valid_cmt_machine_key(machine_key: &str) -> bool {
    machine_key.starts_with("cmt_") && valid_machine_key(machine_key)
}

pub(crate) fn resolve_trusted_activation_endpoints(
    requested_server_url: Option<&str>,
    is_dev: bool,
) -> Result<(&'static str, &'static str), SshPairErrorCode> {
    let endpoints = crate::app_origin::daemon_endpoints(is_dev);
    if let Some(raw) = requested_server_url {
        let t = raw.trim();
        let bad = t.is_empty() || has_control_char(t) || t.contains(['\'', '"']);
        let parsed = (!bad).then(|| url::Url::parse(t).ok()).flatten();
        let ok = parsed.is_some_and(|u| {
            crate::app_origin::is_trusted_app_origin(&u, is_dev)
                && matches!(u.path(), "" | "/")
                && u.query().is_none()
                && u.fragment().is_none()
        });
        if !ok {
            return Err(SshPairErrorCode::UntrustedServerUrl);
        }
    }
    Ok(endpoints)
}

fn is_safe_shell_literal(v: &str) -> bool {
    !v.is_empty() && !has_control_char(v) && !v.contains(['\'', '"', '$', '`', '\\'])
}

pub(crate) fn normalize_lf(raw: &str) -> Result<String, String> {
    let normalized = raw.replace("\r\n", "\n");
    if normalized.contains('\r') {
        return Err("bare CR in script template".into());
    }
    Ok(normalized)
}

pub(crate) fn build_ssh_args(parsed: &ParsedSshTarget, remote_command: &str) -> Vec<String> {
    let mut args: Vec<String> =
        HARDENED_SSH_OPTIONS.split_whitespace().flat_map(|opt| ["-o".to_string(), opt.to_string()]).collect();
    push_ssh_target_args(&mut args, parsed);
    args.push(remote_command.to_string());
    args
}

pub(crate) fn format_recovery_ssh_command(parsed: &ParsedSshTarget) -> Option<String> {
    if !is_valid_ssh_host_token(&parsed.host) {
        return None;
    }
    let user = parsed.user.as_deref().map(validate_ssh_user).transpose().ok()?;
    let mut parts = vec!["ssh".to_string()];
    if let Some(p) = parsed.port.filter(|&p| p != 22 && p > 0) {
        parts.extend(["-p".into(), p.to_string()]);
    }
    if let Some(u) = user {
        parts.extend(["-l".into(), u]);
    }
    parts.extend(["--".into(), parsed.host.clone()]);
    Some(parts.join(" "))
}

pub(crate) fn format_recovery_keygen_command(hostname: &str, port: u16) -> Option<String> {
    (is_valid_ssh_host_token(hostname) && port > 0).then(|| {
        if port != 22 {
            format!("ssh-keygen -R \"[{hostname}]:{port}\"")
        } else {
            format!("ssh-keygen -R {hostname}")
        }
    })
}

pub(crate) fn classify_ssh_stderr(
    stderr: &str,
    fallback: SshPairErrorCode,
    parsed: &ParsedSshTarget,
    resolved_hostname: &str,
    resolved_port: u16,
) -> (SshPairErrorCode, String, Option<String>) {
    use SshPairErrorCode as E;
    for (marker, code, msg) in [
        (
            "ALOOK_SSH_ERR:unsupported_platform",
            E::UnsupportedPlatform,
            "Remote server OS or CPU architecture is unsupported for automatic install. Use Manual.",
        ),
        (
            "ALOOK_SSH_ERR:download_failed",
            E::DownloadFailed,
            "Remote server could not download the Alook runtime. Check outbound internet or use Manual.",
        ),
        ("ALOOK_SSH_ERR:install_failed", E::InstallFailed, "Failed to verify or install Alook runtime."),
    ] {
        if stderr.contains(marker) {
            return (code, msg.into(), None);
        }
    }
    let l = stderr.to_ascii_lowercase();
    let any = |xs: &str| xs.split('|').any(|n| l.contains(n));
    let (code, msg, rec) = if any("remote host identification has changed|someone is doing something nasty")
        || (l.contains("offending") && l.contains("key in"))
        || (l.contains("host key for") && l.contains("has changed"))
    {
        (
            E::HostKeyChanged,
            "Remote SSH host key changed. Verify fingerprint and update known_hosts before retrying.",
            format_recovery_keygen_command(resolved_hostname, resolved_port),
        )
    } else if any("host key verification failed|are you sure you want to continue connecting")
        || (l.contains("no ") && l.contains(" host key is known"))
    {
        (
            E::UnknownHostKey,
            "Server SSH host key is not trusted yet. Connect once in terminal to verify it, then retry.",
            format_recovery_ssh_command(parsed),
        )
    } else if any("permission denied|authentication failed|too many authentication failures|\
         no more authentication methods|enter passphrase")
    {
        (
            E::AuthRequired,
            "SSH authentication requires interactive login (password, passphrase, or 2FA). Connect in terminal.",
            format_recovery_ssh_command(parsed),
        )
    } else if any(
        "connection refused|connection timed out|operation timed out|timed out|could not resolve hostname|\
         name or service not known|temporary failure in name resolution|network is unreachable|\
         no route to host|connection reset|connection closed|kex_exchange_identification",
    ) {
        (E::ConnectionFailed, "Could not reach remote server over SSH. Check host, port, VPN, and network.", None)
    } else if fallback == E::ActivationFailed {
        (fallback, "Failed to start Alook Daemon on remote server. Check connectivity and try again.", None)
    } else {
        (fallback, "Remote runtime installation failed. Check SSH access and try again.", None)
    };
    (code, msg.into(), rec)
}

pub(crate) fn build_stage1_install_script(
    verified: &VerifiedDaemonManifest,
) -> Result<(String, String, String), String> {
    let daemon = &verified.manifest.daemon;
    let node_rt = verified.manifest.node_runtime.as_ref().ok_or("missing nodeRuntime")?;
    let (daemon_ver, node_ver) = (daemon.version.trim(), node_rt.version.trim().trim_start_matches('v'));
    let (min_sec, published_at) = (daemon.min_security_version.trim(), verified.manifest.published_at.trim());
    let daemon_fb = daemon.fallback_url.as_deref().unwrap_or("");
    if parse_managed_semver(daemon_ver).is_none()
        || parse_managed_semver(node_ver).is_none()
        || !node_ver.starts_with("22.")
        || parse_managed_semver(min_sec).is_none()
        || !is_valid_sha256_hex(&daemon.sha256)
        || !is_safe_shell_literal(&daemon.url)
        || !is_safe_shell_literal(published_at)
        || (!daemon_fb.is_empty() && !is_safe_shell_literal(daemon_fb))
    {
        return Err("invalid or unsafe manifest field".into());
    }
    let mut target_cases = String::new();
    for key in ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] {
        let Some(art) = node_rt.targets.get(key) else {
            continue;
        };
        let fb = art.fallback_url.as_deref().unwrap_or("");
        if !is_valid_sha256_hex(&art.sha256)
            || !is_safe_shell_literal(&art.url)
            || (!fb.is_empty() && !is_safe_shell_literal(fb))
        {
            return Err(format!("unsafe node artifact for {key}"));
        }
        target_cases.push_str(&format!(
            "  '{key}') NODE_URL='{}'; NODE_FB='{}'; NODE_SHA='{}' ;;\n",
            art.url, fb, art.sha256,
        ));
    }
    if target_cases.is_empty() {
        return Err("manifest has no POSIX Node targets".into());
    }
    let template = normalize_lf(STAGE1_SCRIPT_TEMPLATE)?;
    let commit_js = normalize_lf(COMMIT_CURRENT_JSON_JS)?;
    let ts_str = verified.trusted.timestamp.to_string();
    let pairs = [
        ("__CONNECTED_MARKER__", STAGE1_CONNECTED_MARKER),
        ("__TARGET_CASES__", &target_cases),
        ("__DAEMON_VER__", daemon_ver),
        ("__NODE_VER__", node_ver),
        ("__MIN_SEC_VER__", min_sec),
        ("__MANIFEST_TS__", &ts_str),
        ("__PUBLISHED_AT__", published_at),
        ("__DAEMON_URL__", &daemon.url),
        ("__DAEMON_FB__", daemon_fb),
        ("__DAEMON_SHA__", &daemon.sha256),
        ("__COMMIT_CURRENT_JSON_JS__", commit_js.trim_end()),
        ("__REUSED_MARKER__", STAGE1_REUSED_MARKER),
        ("__OK_MARKER__", STAGE1_OK_MARKER),
    ];
    let script = pairs.into_iter().fold(template, |s, (k, v)| s.replace(k, v));
    if script.contains('\r') {
        return Err("stage1 script contains CR".into());
    }
    Ok((script, node_ver.to_string(), daemon_ver.to_string()))
}

pub(crate) fn parse_stage1_marker(stdout: &str) -> Option<bool> {
    stdout
        .lines()
        .any(|l| l.trim() == STAGE1_OK_MARKER)
        .then(|| stdout.lines().any(|l| l.trim() == STAGE1_REUSED_MARKER))
}

pub(crate) fn check_stage2_stdout_for_cli_error(stdout: &str) -> Result<(), SshPairErrorCode> {
    extract_cli_stdout_error(stdout).map_or(Ok(()), |_| Err(SshPairErrorCode::ActivationFailed))
}

pub(crate) fn build_stage2_remote_command(
    node_version: &str,
    daemon_version: &str,
    channel: ManagedReleaseChannel,
    machine_id: Option<&str>,
    server_url: &str,
    ws_url: &str,
) -> Result<String, SshPairErrorCode> {
    if parse_managed_semver(node_version).is_none()
        || !node_version.starts_with("22.")
        || parse_managed_semver(daemon_version).is_none()
    {
        return Err(SshPairErrorCode::InstallFailed);
    }
    if !is_safe_shell_literal(server_url) || !is_safe_shell_literal(ws_url) {
        return Err(SshPairErrorCode::UntrustedServerUrl);
    }
    let subcmd = match machine_id {
        Some(id) if valid_machine_id(id) => format!("reconnect --id \"{id}\""),
        Some(_) => return Err(SshPairErrorCode::InvalidTarget),
        None => "start".to_string(),
    };
    let node_dir = format!("$HOME/.alook/runtime/node/v{node_version}");
    let slot_js = format!("$HOME/.alook/runtime/slots/{daemon_version}/dist/cli/index.js");
    Ok(format!(
        "exec sh -c 'unset NODE_OPTIONS NODE_PATH NODE_INSPECT NODE_INSPECT_RESUME_ON_START; \
         export PATH=\"{node_dir}/bin:$PATH\" ALOOK_MANAGED_ROOT=\"$HOME/.alook/runtime\" \
         ALOOK_DAEMON_SLOT_ID=\"{daemon_version}\" ALOOK_RELEASE_CHANNEL=\"{}\"; \
         exec \"{node_dir}/bin/node\" --use-system-ca \"{slot_js}\" \
         daemon {subcmd} --credential-stdin --install-source managed-slot \
         --server-url \"{server_url}\" --ws-url \"{ws_url}\"'",
        channel.as_str(),
    ))
}

async fn confirm_ssh_remote_pair(window: &tauri::WebviewWindow, r: &SshResolvedHost, is_reconnect: bool) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let ep = r
        .user
        .as_deref()
        .map_or_else(|| format!("{}:{}", r.hostname, r.port), |u| format!("{u}@{}:{}", r.hostname, r.port));
    let target = r
        .alias
        .as_deref()
        .filter(|a| !a.eq_ignore_ascii_case(&r.hostname))
        .map_or(ep.clone(), |a| format!("{a} ({ep})"));
    let proxy = if r.has_proxy { "\nConnection will use your configured SSH proxy." } else { "" };
    let (title, action, ok) = if is_reconnect {
        (
            "Reconnect Remote Machine via SSH?",
            "Reconnect existing Alook machine on this remote server?",
            "Reconnect",
        )
    } else {
        (
            "Connect Remote Server via SSH?",
            "Install and start Alook Daemon on this remote server?",
            "Install & Connect",
        )
    };
    let msg = format!("Target: {target}{proxy}\n\n{action}\n\nOnly continue if you trust this server.");
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .app_handle()
        .dialog()
        .message(msg)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(ok.into(), "Cancel".into()))
        .parent(window)
        .show(move |confirmed| {
            let _ = tx.send(confirmed);
        });
    rx.await.unwrap_or(false)
}

async fn run_ssh_stage(
    is_install: bool,
    parsed: &ParsedSshTarget,
    resolved: (&str, u16),
    remote_cmd: &str,
    stdin: Zeroizing<String>,
    on_line: Option<LineCallback>,
) -> PairResult<String> {
    use SshPairErrorCode as E;
    let ssh_bin = find_ssh_binary()
        .ok_or_else(|| E::SshUnavailable.fail("OpenSSH client (`ssh`) was not found on this computer."))?;
    let (timeout, to_code, to_msg, fb_code) = if is_install {
        (STAGE1_TIMEOUT, E::ConnectionFailed, "SSH runtime installation timed out.", E::InstallFailed)
    } else {
        (STAGE2_TIMEOUT, E::ActivationFailed, "Starting Alook Daemon timed out.", E::ActivationFailed)
    };
    let mut cmd = Command::new(&ssh_bin);
    apply_ssh_login_path(&mut cmd).await;
    cmd.args(build_ssh_args(parsed, remote_cmd));
    let out = run_process_with_stdin(cmd, Some(stdin), timeout, to_msg.into(), on_line)
        .await
        .map_err(|_| to_code.fail(to_msg))?;
    if !out.success {
        let (code, message, recovery_command) =
            classify_ssh_stderr(&out.stderr, fb_code, parsed, resolved.0, resolved.1);
        return Err(Box::new(SshPairFailure { code, message, recovery_command, stage: "error" }));
    }
    Ok(out.stdout)
}

async fn run_prepare_inner(
    window: &tauri::WebviewWindow,
    raw_target: (&str, Option<&str>, Option<u16>),
    machine_id: Option<String>,
    run_id: &str,
    on_progress: &Channel<SshPairProgressEvent>,
    state: &SshRemotePairState,
) -> PairResult<()> {
    use SshPairErrorCode as E;
    if !is_valid_run_id(run_id) || machine_id.as_deref().is_some_and(|id| !valid_machine_id(id)) {
        return Err(E::InvalidTarget.fail("Invalid SSH onboarding parameters."));
    }
    let (_in_flight, start_gen) = state
        .begin_prepare(run_id)
        .ok_or_else(|| E::Busy.fail("Another SSH remote connection is already in progress."))?;

    let (parsed, resolved) =
        resolve_ssh_target_internal(raw_target.0, raw_target.1, raw_target.2).await.map_err(|(c, m)| c.fail(m))?;

    emit(on_progress, run_id, "confirm", "running", None);
    let confirmed = confirm_ssh_remote_pair(window, &resolved, machine_id.is_some()).await;
    if !confirmed || state.current_generation() != start_gen {
        let mut f = E::Cancelled.fail("Remote connection cancelled.");
        f.stage = "confirm";
        return Err(f);
    }
    emit(on_progress, run_id, "confirm", "ok", None);
    emit(on_progress, run_id, "connect", "running", None);

    let (min_sec, min_ts) = tauri::async_runtime::spawn_blocking(|| {
        resolve_default_managed_root()
            .and_then(|r| resolve_manifest_verification_floors(&r).ok())
            .map_or((None, None), |(_, sec, ts)| (sec, ts))
    })
    .await
    .unwrap_or((None, None));
    let fetched = fetch_verified_daemon_manifest(min_ts, min_sec.as_deref())
        .await
        .map_err(|_| E::ManifestFailed.fail("Could not fetch or verify the signed Alook release manifest."))?;
    let (script, node_ver, daemon_ver) = build_stage1_install_script(&fetched.verified)
        .map_err(|_| E::ManifestFailed.fail("Signed Alook release manifest is incomplete for POSIX install."))?;

    let connected = Arc::new(AtomicBool::new(false));
    let (ch, rid, seen) = (on_progress.clone(), run_id.to_string(), Arc::clone(&connected));
    let on_line: LineCallback = Box::new(move |line: &str| {
        if line.trim() == STAGE1_CONNECTED_MARKER && !seen.swap(true, Ordering::SeqCst) {
            emit(&ch, &rid, "connect", "ok", None);
            emit(&ch, &rid, "install", "running", None);
        }
    });
    let stdout = run_ssh_stage(
        true,
        &parsed,
        (&resolved.hostname, resolved.port),
        "exec sh -s",
        Zeroizing::new(script),
        Some(on_line),
    )
    .await?;
    if parse_stage1_marker(&stdout).is_none() {
        return Err(
            E::InstallFailed.fail("Remote installation did not complete cleanly. Try again or use Manual.")
        );
    }
    if !connected.load(Ordering::SeqCst) {
        emit(on_progress, run_id, "connect", "ok", None);
    }
    emit(on_progress, run_id, "install", "ok", None);

    let now = Instant::now();
    let run = ConfirmedSshRun {
        parsed,
        resolved_hostname: resolved.hostname,
        resolved_port: resolved.port,
        machine_id,
        channel: fetched.channel,
        node_version: node_ver,
        daemon_version: daemon_ver,
        expires_at: now + CONFIRMED_RUN_TTL,
    };
    state
        .insert_if_gen(start_gen, run_id.to_string(), run, now)
        .then_some(())
        .ok_or_else(|| E::Cancelled.fail("Remote connection cancelled."))
}

async fn run_activate_inner(
    run_id: &str,
    machine_key: &str,
    machine_id: Option<&str>,
    server_url: Option<&str>,
    on_progress: &Channel<SshPairProgressEvent>,
    state: &SshRemotePairState,
) -> PairResult<()> {
    use SshPairErrorCode as E;
    if !is_valid_run_id(run_id) {
        return Err(E::RunNotFound.fail("SSH onboarding session was not found or expired."));
    }
    if !is_valid_cmt_machine_key(machine_key) {
        return Err(E::ActivationFailed.fail("Invalid pairing token format."));
    }
    let stdin = build_machine_key_stdin_payload(machine_key)
        .map_err(|_| E::ActivationFailed.fail("Invalid pairing token format."))?;
    if machine_id.is_some_and(|id| !valid_machine_id(id)) {
        return Err(E::InvalidTarget.fail("Invalid machine identifier."));
    }
    let (server, ws) = resolve_trusted_activation_endpoints(server_url, crate::app_origin::is_dev_mode())
        .map_err(|c| c.fail("Refused untrusted Alook server endpoint."))?;
    let confirmed = state
        .take_at(run_id, Instant::now())
        .ok_or_else(|| E::RunNotFound.fail("SSH session confirmation expired. Start the connection again."))?;
    if confirmed.machine_id.as_deref() != machine_id {
        return Err(E::InvalidTarget.fail("Confirmed SSH machine identity mismatch."));
    }
    let cmd = build_stage2_remote_command(
        &confirmed.node_version,
        &confirmed.daemon_version,
        confirmed.channel,
        machine_id,
        server,
        ws,
    )
    .map_err(|c| c.fail("Verified remote runtime parameters failed validation."))?;

    emit(on_progress, run_id, "activate", "running", None);
    let stdout = run_ssh_stage(
        false,
        &confirmed.parsed,
        (&confirmed.resolved_hostname, confirmed.resolved_port),
        &cmd,
        stdin,
        None,
    )
    .await?;
    check_stage2_stdout_for_cli_error(&stdout)
        .map_err(|c| c.fail("Alook Daemon could not complete remote activation. Check token and retry."))?;
    emit(on_progress, run_id, "activate", "ok", None);
    emit(on_progress, run_id, "done", "ok", None);
    Ok(())
}

fn finish_ssh_command(
    action: &str,
    run_id: String,
    on_progress: &Channel<SshPairProgressEvent>,
    started: Instant,
    outcome: PairResult<()>,
) -> SshRemotePairResult {
    let result = match outcome {
        Ok(()) => {
            SshRemotePairResult { ok: true, run_id, error_code: None, message: None, recovery_command: None }
        }
        Err(f) => {
            emit(on_progress, &run_id, f.stage, "error", Some(f.code));
            SshRemotePairResult {
                ok: false,
                run_id,
                error_code: Some(f.code),
                message: Some(f.message),
                recovery_command: f.recovery_command,
            }
        }
    };
    report_ssh_telemetry(action, &result, started);
    result
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ssh_remote_pair_prepare(
    window: tauri::WebviewWindow,
    target: String,
    user: Option<String>,
    port: Option<u16>,
    machine_id: Option<String>,
    run_id: String,
    on_progress: Channel<SshPairProgressEvent>,
    state: tauri::State<'_, SshRemotePairState>,
) -> Result<SshRemotePairResult, String> {
    crate::native_command_guard::guard(&window)?;
    let started = Instant::now();
    let res =
        run_prepare_inner(&window, (&target, user.as_deref(), port), machine_id, &run_id, &on_progress, &state)
            .await;
    Ok(finish_ssh_command("prepare", run_id, &on_progress, started, res))
}

#[tauri::command]
pub async fn ssh_remote_pair_activate(
    window: tauri::WebviewWindow,
    run_id: String,
    machine_key: String,
    machine_id: Option<String>,
    server_url: Option<String>,
    on_progress: Channel<SshPairProgressEvent>,
    state: tauri::State<'_, SshRemotePairState>,
) -> Result<SshRemotePairResult, String> {
    let machine_key = Zeroizing::new(machine_key);
    crate::native_command_guard::guard(&window)?;
    let started = Instant::now();
    let res = run_activate_inner(
        &run_id,
        &machine_key,
        machine_id.as_deref(),
        server_url.as_deref(),
        &on_progress,
        &state,
    )
    .await;
    Ok(finish_ssh_command("activate", run_id, &on_progress, started, res))
}

#[cfg(test)]
#[path = "ssh_remote_pair_tests.rs"]
mod tests;
