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
    build_ssh_command, is_valid_ssh_host_token, push_ssh_target_args, resolve_ssh_target_internal,
    validate_ssh_user, ParsedSshTarget, SshResolvedHost,
};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, Manager};
use zeroize::Zeroizing;

const MAX_CONFIRMED_RUNS: usize = 32;
const CONFIRMED_RUN_TTL: Duration = Duration::from_secs(300);
const STAGE1_CONNECTED_MARKER: &str = "ALOOK_SSH_STAGE1_CONNECTED";
const STAGE1_OK_MARKER: &str = "ALOOK_SSH_STAGE1_OK";
#[cfg(all(test, unix))]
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
use SshPairErrorCode as E;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPairProgressEvent {
    pub run_id: String,
    pub stage: &'static str,
    pub status: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SshRemotePairResult {
    pub ok: bool,
    pub run_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<E>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recovery_command: Option<String>,
}

struct SshPairFailure(E, Option<String>);
impl From<E> for SshPairFailure {
    fn from(code: E) -> Self {
        Self(code, None)
    }
}
type PairResult<T> = Result<T, SshPairFailure>;

#[derive(Clone, Debug)]
pub(crate) struct ConfirmedSshRun {
    pub(crate) parsed: ParsedSshTarget,
    pub(crate) resolved: (String, u16),
    pub(crate) machine_id: Option<String>,
    pub(crate) channel: ManagedReleaseChannel,
    pub(crate) node_version: String,
    pub(crate) daemon_version: String,
    pub(crate) expires_at: Instant,
}

#[derive(Default)]
struct PairStore {
    busy: bool,
    generation: u64,
    runs: HashMap<String, ConfirmedSshRun>,
}

#[derive(Default)]
pub struct SshRemotePairState(Mutex<PairStore>);
struct InFlightGuard<'a>(&'a Mutex<PairStore>);
impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut s) = self.0.lock() {
            s.busy = false;
        }
    }
}

impl SshRemotePairState {
    fn begin_busy(&self, clear_id: Option<&str>) -> Option<(InFlightGuard<'_>, u64)> {
        let mut s = self.0.lock().ok()?;
        (!s.busy).then(|| {
            s.busy = true;
            if let Some(id) = clear_id {
                s.runs.remove(id);
            }
            (InFlightGuard(&self.0), s.generation)
        })
    }

    fn insert_if_gen(&self, expected_gen: u64, run_id: String, run: ConfirmedSshRun, now: Instant) -> bool {
        let Ok(mut s) = self.0.lock() else { return false };
        if s.generation != expected_gen {
            return false;
        }
        s.runs.retain(|_, e| e.expires_at > now);
        if s.runs.len() >= MAX_CONFIRMED_RUNS && !s.runs.contains_key(&run_id) {
            if let Some(k) = s.runs.iter().min_by_key(|(_, e)| e.expires_at).map(|(k, _)| k.clone()) {
                s.runs.remove(&k);
            }
        }
        s.runs.insert(run_id, run);
        true
    }

    pub(crate) fn clear_all(&self) {
        if let Ok(mut s) = self.0.lock() {
            s.generation = s.generation.wrapping_add(1);
            s.runs.clear();
        }
    }

    fn take_verified(&self, run_id: &str, mid: Option<&str>, now: Instant) -> Result<ConfirmedSshRun, E> {
        let mut s = self.0.lock().map_err(|_| E::RunNotFound)?;
        s.runs.retain(|_, e| e.expires_at > now);
        let run = s.runs.remove(run_id).filter(|r| r.expires_at > now).ok_or(E::RunNotFound)?;
        (run.machine_id.as_deref() == mid).then_some(run).ok_or(E::RunNotFound)
    }
}

pub(crate) fn retire(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<SshRemotePairState>() {
        state.clear_all();
    }
}

fn emit(ch: &Channel<SshPairProgressEvent>, run_id: &str, stage: &'static str, status: &'static str) {
    let _ = ch.send(SshPairProgressEvent { run_id: run_id.into(), stage, status });
}

fn is_valid_run_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn is_safe_shell_literal(v: &str) -> bool {
    !v.is_empty() && !has_control_char(v) && !v.contains(['\'', '"', '$', '`', '\\'])
}

pub(crate) fn normalize_lf(raw: &str) -> Result<String, E> {
    let n = raw.replace("\r\n", "\n");
    (!n.contains('\r')).then_some(n).ok_or(E::ManifestFailed)
}

pub(crate) fn resolve_trusted_activation_endpoints(
    server_url: Option<&str>,
    is_dev: bool,
) -> Result<(&'static str, &'static str), E> {
    let endpoints = crate::app_origin::daemon_endpoints(is_dev);
    if let Some(raw) = server_url {
        let t = raw.trim();
        let bad = t.is_empty() || has_control_char(t) || t.contains(['\'', '"']);
        let ok = (!bad).then(|| url::Url::parse(t).ok()).flatten().is_some_and(|u| {
            crate::app_origin::is_trusted_app_origin(&u, is_dev)
                && matches!(u.path(), "" | "/")
                && u.query().is_none()
                && u.fragment().is_none()
        });
        if !ok {
            return Err(E::UntrustedServerUrl);
        }
    }
    Ok(endpoints)
}

pub(crate) fn build_ssh_args(parsed: &ParsedSshTarget, remote_cmd: &str) -> Vec<String> {
    let mut args: Vec<String> =
        HARDENED_SSH_OPTIONS.split_whitespace().flat_map(|opt| ["-o".into(), opt.into()]).collect();
    push_ssh_target_args(&mut args, parsed);
    args.push(remote_cmd.to_string());
    args
}

pub(crate) fn format_recovery_ssh_command(parsed: &ParsedSshTarget) -> Option<String> {
    if !is_valid_ssh_host_token(&parsed.host) {
        return None;
    }
    let clean = ParsedSshTarget {
        host: parsed.host.clone(),
        user: parsed.user.as_deref().map(|u| validate_ssh_user(u, true)).transpose().ok()?,
        port: parsed.port.filter(|&p| p != 22 && p > 0),
    };
    let mut parts = vec!["ssh".to_string()];
    push_ssh_target_args(&mut parts, &clean);
    Some(parts.join(" "))
}

pub(crate) fn format_recovery_keygen_command(host: &str, port: u16) -> Option<String> {
    (is_valid_ssh_host_token(host) && port > 0).then(|| {
        if port != 22 {
            format!("ssh-keygen -R \"[{host}]:{port}\"")
        } else {
            format!("ssh-keygen -R {host}")
        }
    })
}

pub(crate) fn classify_ssh_stderr(
    stderr: &str,
    fb: E,
    parsed: &ParsedSshTarget,
    r_host: &str,
    r_port: u16,
) -> (E, Option<String>) {
    for (m, c) in [
        ("ALOOK_SSH_ERR:unsupported_platform", E::UnsupportedPlatform),
        ("ALOOK_SSH_ERR:download_failed", E::DownloadFailed),
        ("ALOOK_SSH_ERR:install_failed", E::InstallFailed),
    ] {
        if stderr.contains(m) {
            return (c, None);
        }
    }
    let l = stderr.to_ascii_lowercase();
    let any = |xs: &str| xs.split('|').any(|n| l.contains(n));
    if any("remote host identification has changed|someone is doing something nasty")
        || (l.contains("offending") && l.contains("key in"))
        || (l.contains("host key for") && l.contains("has changed"))
    {
        return (E::HostKeyChanged, format_recovery_keygen_command(r_host, r_port));
    }
    if any("host key verification failed|are you sure you want to continue connecting")
        || (l.contains("no ") && l.contains(" host key is known"))
    {
        return (E::UnknownHostKey, format_recovery_ssh_command(parsed));
    }
    if any("permission denied|authentication failed|too many authentication failures|\
        no more authentication methods|enter passphrase")
    {
        return (E::AuthRequired, format_recovery_ssh_command(parsed));
    }
    if any("connection refused|connection timed out|operation timed out|timed out|could not resolve hostname|\
        name or service not known|temporary failure in name resolution|network is unreachable|\
        no route to host|connection reset|connection closed|kex_exchange_identification")
    {
        return (E::ConnectionFailed, None);
    }
    (fb, None)
}

pub(crate) fn build_stage1_install_script(
    verified: &VerifiedDaemonManifest,
) -> Result<(String, String, String), E> {
    let valid_art = |u: &str, fb: &str, sha: &str| {
        is_valid_sha256_hex(sha) && is_safe_shell_literal(u) && (fb.is_empty() || is_safe_shell_literal(fb))
    };
    let (d, nr) = (&verified.manifest.daemon, verified.manifest.node_runtime.as_ref().ok_or(E::ManifestFailed)?);
    let (dv, nv) = (d.version.trim(), nr.version.trim().trim_start_matches('v'));
    let (ms, pub_at, d_fb) = (
        d.min_security_version.trim(),
        verified.manifest.published_at.trim(),
        d.fallback_url.as_deref().unwrap_or(""),
    );
    if ![dv, nv, ms].into_iter().all(|v| parse_managed_semver(v).is_some())
        || !nv.starts_with("22.")
        || !valid_art(&d.url, d_fb, &d.sha256)
        || !is_safe_shell_literal(pub_at)
    {
        return Err(E::ManifestFailed);
    }
    let mut cases = String::new();
    for key in ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"] {
        let Some(a) = nr.targets.get(key) else { continue };
        let fb = a.fallback_url.as_deref().unwrap_or("");
        if !valid_art(&a.url, fb, &a.sha256) {
            return Err(E::ManifestFailed);
        }
        cases
            .push_str(&format!("  '{key}') NODE_URL='{}'; NODE_FB='{}'; NODE_SHA='{}' ;;\n", a.url, fb, a.sha256));
    }
    if cases.is_empty() {
        return Err(E::ManifestFailed);
    }
    let (cjs, ts) = (normalize_lf(COMMIT_CURRENT_JSON_JS)?, verified.trusted.timestamp.to_string());
    let script = [
        ("__TARGET_CASES__", cases.as_str()),
        ("__DAEMON_VER__", dv),
        ("__NODE_VER__", nv),
        ("__MIN_SEC_VER__", ms),
        ("__MANIFEST_TS__", ts.as_str()),
        ("__PUBLISHED_AT__", pub_at),
        ("__DAEMON_URL__", d.url.as_str()),
        ("__DAEMON_FB__", d_fb),
        ("__DAEMON_SHA__", d.sha256.as_str()),
        ("__COMMIT_CURRENT_JSON_JS__", cjs.trim_end()),
    ]
    .into_iter()
    .fold(normalize_lf(STAGE1_SCRIPT_TEMPLATE)?, |s, (k, v)| s.replace(k, v));
    (!script.contains('\r')).then_some((script, nv.to_string(), dv.to_string())).ok_or(E::ManifestFailed)
}

pub(crate) fn build_stage2_remote_command(
    nv: &str,
    dv: &str,
    ch: ManagedReleaseChannel,
    mid: Option<&str>,
    server: &str,
    ws: &str,
) -> Result<String, E> {
    if parse_managed_semver(nv).is_none() || !nv.starts_with("22.") || parse_managed_semver(dv).is_none() {
        return Err(E::InstallFailed);
    }
    if !is_safe_shell_literal(server) || !is_safe_shell_literal(ws) {
        return Err(E::UntrustedServerUrl);
    }
    let sub = match mid {
        Some(id) if valid_machine_id(id) => format!("reconnect --id \"{id}\""),
        Some(_) => return Err(E::InvalidTarget),
        None => "start".to_string(),
    };
    let (nd, js) =
        (format!("$HOME/.alook/runtime/node/v{nv}"), format!("$HOME/.alook/runtime/slots/{dv}/dist/cli/index.js"));
    Ok(format!(
        "exec sh -c 'unset NODE_OPTIONS NODE_PATH NODE_INSPECT NODE_INSPECT_RESUME_ON_START; \
         export PATH=\"{nd}/bin:$PATH\" ALOOK_MANAGED_ROOT=\"$HOME/.alook/runtime\" \
         ALOOK_DAEMON_SLOT_ID=\"{dv}\" ALOOK_RELEASE_CHANNEL=\"{}\"; \
         exec \"{nd}/bin/node\" --use-system-ca \"{js}\" daemon {sub} --credential-stdin \
         --install-source managed-slot --server-url \"{server}\" --ws-url \"{ws}\"'",
        ch.as_str(),
    ))
}

async fn confirm_ssh_remote_pair(window: &tauri::WebviewWindow, r: &SshResolvedHost, is_reconnect: bool) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let ep = r
        .user
        .as_deref()
        .map_or_else(|| format!("{}:{}", r.hostname, r.port), |u| format!("{u}@{}:{}", r.hostname, r.port));
    let target = r.alias.as_deref().map_or(ep.clone(), |a| format!("{a} ({ep})"));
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
    parsed: &ParsedSshTarget,
    res: (&str, u16),
    stage2_cmd: Option<&str>,
    stdin: Zeroizing<String>,
    on_line: Option<LineCallback>,
) -> PairResult<String> {
    let (cmd_s, timeout, to_code, fb) = match stage2_cmd {
        None => ("exec sh -s", Duration::from_secs(180), E::ConnectionFailed, E::InstallFailed),
        Some(c) => (c, Duration::from_secs(60), E::ActivationFailed, E::ActivationFailed),
    };
    let cmd = build_ssh_command(build_ssh_args(parsed, cmd_s)).await?;
    let out = run_process_with_stdin(cmd, Some(stdin), timeout, "ssh stage timeout".into(), on_line)
        .await
        .map_err(|_| to_code)?;
    if !out.success {
        let (code, rec) = classify_ssh_stderr(&out.stderr, fb, parsed, res.0, res.1);
        return Err(SshPairFailure(code, rec));
    }
    Ok(out.stdout)
}

fn finish_ssh_command(
    action: &str,
    run_id: String,
    started: Instant,
    outcome: PairResult<()>,
) -> SshRemotePairResult {
    let (ok, error_code, recovery_command) = match outcome {
        Ok(()) => (true, None, None),
        Err(SshPairFailure(code, rec)) => (false, Some(code), rec),
    };
    if error_code != Some(E::Busy) {
        let code = error_code.and_then(|c| serde_json::to_string(&c).ok());
        let st = if ok {
            "ok"
        } else if error_code == Some(E::Cancelled) {
            "cancelled"
        } else {
            "error"
        };
        crate::native_telemetry::report_analytics_event(
            "operation",
            "native.ssh_enroll",
            "ssh_remote_pair",
            action,
            st,
            code.as_deref().map(|s| s.trim_matches('"')),
            Some(started.elapsed().as_millis() as u64),
        );
    }
    SshRemotePairResult { ok, run_id, error_code, recovery_command }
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
    let res: PairResult<()> = async {
        if !is_valid_run_id(&run_id) || machine_id.as_deref().is_some_and(|id| !valid_machine_id(id)) {
            return Err(E::InvalidTarget.into());
        }
        let (_busy, start_gen) = state.begin_busy(Some(&run_id)).ok_or(E::Busy)?;
        let (parsed, r) = resolve_ssh_target_internal(&target, user.as_deref(), port).await?;
        emit(&on_progress, &run_id, "confirm", "running");
        if !confirm_ssh_remote_pair(&window, &r, machine_id.is_some()).await
            || !state.0.lock().is_ok_and(|s| s.generation == start_gen)
        {
            return Err(E::Cancelled.into());
        }
        emit(&on_progress, &run_id, "confirm", "ok");
        emit(&on_progress, &run_id, "connect", "running");
        let (min_sec, min_ts) = tauri::async_runtime::spawn_blocking(|| {
            resolve_default_managed_root()
                .and_then(|root| resolve_manifest_verification_floors(&root).ok())
                .map_or((None, None), |(_, sec, ts)| (sec, ts))
        })
        .await
        .unwrap_or((None, None));
        let fetched =
            fetch_verified_daemon_manifest(min_ts, min_sec.as_deref()).await.map_err(|_| E::ManifestFailed)?;
        let (script, node_version, daemon_version) = build_stage1_install_script(&fetched.verified)?;
        let connected = Arc::new(AtomicBool::new(false));
        let (ch, rid, seen) = (on_progress.clone(), run_id.clone(), Arc::clone(&connected));
        let on_line: LineCallback = Box::new(move |line: &str| {
            if line.trim() == STAGE1_CONNECTED_MARKER && !seen.swap(true, Ordering::SeqCst) {
                emit(&ch, &rid, "connect", "ok");
                emit(&ch, &rid, "install", "running");
            }
        });
        let out =
            run_ssh_stage(&parsed, (&r.hostname, r.port), None, Zeroizing::new(script), Some(on_line)).await?;
        if !out.lines().any(|l| l.trim() == STAGE1_OK_MARKER) {
            return Err(E::InstallFailed.into());
        }
        if !connected.load(Ordering::SeqCst) {
            emit(&on_progress, &run_id, "connect", "ok");
        }
        emit(&on_progress, &run_id, "install", "ok");
        let now = Instant::now();
        let run = ConfirmedSshRun {
            parsed,
            resolved: (r.hostname, r.port),
            machine_id,
            channel: fetched.channel,
            node_version,
            daemon_version,
            expires_at: now + CONFIRMED_RUN_TTL,
        };
        state.insert_if_gen(start_gen, run_id.clone(), run, now).then_some(()).ok_or_else(|| E::Cancelled.into())
    }
    .await;
    Ok(finish_ssh_command("prepare", run_id, started, res))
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
    let key = Zeroizing::new(machine_key);
    crate::native_command_guard::guard(&window)?;
    let started = Instant::now();
    let res: PairResult<()> = async {
        let (_busy, _) = state.begin_busy(None).ok_or(E::Busy)?;
        if !is_valid_run_id(&run_id) {
            return Err(E::RunNotFound.into());
        }
        if !key.starts_with("cmt_") || !valid_machine_key(&key) {
            return Err(E::ActivationFailed.into());
        }
        let stdin = build_machine_key_stdin_payload(&key).map_err(|_| E::ActivationFailed)?;
        if machine_id.as_deref().is_some_and(|id| !valid_machine_id(id)) {
            return Err(E::InvalidTarget.into());
        }
        let (srv, ws) =
            resolve_trusted_activation_endpoints(server_url.as_deref(), crate::app_origin::is_dev_mode())?;
        let c = state.take_verified(&run_id, machine_id.as_deref(), Instant::now())?;
        let cmd = build_stage2_remote_command(
            &c.node_version,
            &c.daemon_version,
            c.channel,
            machine_id.as_deref(),
            srv,
            ws,
        )?;
        emit(&on_progress, &run_id, "activate", "running");
        let out = run_ssh_stage(&c.parsed, (&c.resolved.0, c.resolved.1), Some(&cmd), stdin, None).await?;
        if extract_cli_stdout_error(&out).is_some() {
            return Err(E::ActivationFailed.into());
        }
        emit(&on_progress, &run_id, "activate", "ok");
        emit(&on_progress, &run_id, "done", "ok");
        Ok(())
    }
    .await;
    Ok(finish_ssh_command("activate", run_id, started, res))
}

#[cfg(test)]
#[path = "ssh_remote_pair_tests.rs"]
mod tests;
