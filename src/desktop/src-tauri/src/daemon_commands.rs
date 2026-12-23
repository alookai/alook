#[cfg(desktop)]
use serde::Serialize;
#[cfg(desktop)]
use std::path::PathBuf;
#[cfg(desktop)]
use std::{
    io::Read,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};
#[cfg(desktop)]
use command_group::CommandGroup;

#[cfg(desktop)]
const PATH_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(8);

#[cfg(desktop)]
const RUNTIME_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Single source of truth for native daemon start/pair timeout (aligned below Web's 75s ceiling).
#[cfg(desktop)]
pub(crate) const DAEMON_PAIR_TIMEOUT: Duration = Duration::from_secs(60);

#[cfg(desktop)]
const MAX_FAILURE_MESSAGE_CHARS: usize = 512;

#[cfg(desktop)]
const MIN_NODE_VERSION: (u64, u64, u64) = (22, 12, 0);

#[cfg(desktop)]
const MIN_NPM_VERSION: (u64, u64, u64) = (10, 0, 0);

#[cfg(desktop)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Semver {
    major: u64,
    minor: u64,
    patch: u64,
    is_prerelease: bool,
}

#[cfg(desktop)]
pub(crate) fn parse_semver(raw: &str) -> Option<Semver> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.lines().count() != 1 {
        return None;
    }
    let rest = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = rest.split_once('+').map_or(rest, |(lhs, _)| lhs);
    let (core, is_prerelease) = match without_build.split_once('-') {
        Some((_, prerelease)) if prerelease.is_empty() => return None,
        Some((lhs, _)) => (lhs, true),
        None => (without_build, false),
    };
    let mut parts = core.split('.');
    let parse_part = |part: Option<&str>| -> Option<u64> {
        let part = part?;
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let major = parse_part(parts.next())?;
    let minor = parse_part(parts.next())?;
    let patch = parse_part(parts.next())?;
    if parts.next().is_some() {
        return None;
    }
    Some(Semver {
        major,
        minor,
        patch,
        is_prerelease,
    })
}

#[cfg(desktop)]
impl Semver {
    pub(crate) fn meets_floor(self, floor: (u64, u64, u64)) -> bool {
        version_meets_floor(self, floor)
    }
}

#[cfg(desktop)]
fn version_meets_floor(version: Semver, floor: (u64, u64, u64)) -> bool {
    let tuple = (version.major, version.minor, version.patch);
    tuple > floor || (tuple == floor && !version.is_prerelease)
}

#[cfg(desktop)]
pub(crate) static DAEMON_PAIR_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[cfg(desktop)]
pub(crate) struct DaemonPairGuard<'a> {
    flag: &'a AtomicBool,
}

#[cfg(desktop)]
impl<'a> DaemonPairGuard<'a> {
    pub(crate) fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self { flag })
    }
}

#[cfg(desktop)]
impl Drop for DaemonPairGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize)]
#[cfg(desktop)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub status: String,
    pub success: bool,
    pub busy: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_stage: Option<String>,
    #[serde(default)]
    pub credential_delivered: bool,
}

#[cfg(desktop)]
impl CommandResult {
    fn new(status: &str, success: bool, busy: bool, message: impl Into<String>, machine_id: Option<String>, boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>, failure_stage: Option<String>, credential_delivered: bool) -> Self {
        Self { status: status.into(), success, busy, message: message.into(), machine_id, boot_timing, failure_stage, credential_delivered }
    }
    fn started(msg: impl Into<String>, id: Option<String>, bt: Option<crate::daemon_coordinator::DaemonStartupBootTiming>) -> Self { Self::new("started", true, false, msg, id, bt, None, false) }
    fn busy(msg: impl Into<String>) -> Self { Self::new("busy", false, true, msg, None, None, Some("busy".into()), false) }
    fn cancelled(msg: impl Into<String>) -> Self { Self::new("cancelled", false, false, msg, None, None, Some("cancelled".into()), false) }
    fn failed(msg: impl Into<String>, stage: Option<String>, delivered: bool) -> Self { Self::new("failed", false, false, msg, None, None, stage, delivered) }
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[cfg(desktop)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRuntimeCapability {
    pub available: bool,
    pub reason: Option<String>,
    pub node_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg(desktop)]
struct DaemonConfig {
    command: &'static str,
    base_args: &'static [&'static str],
    cwd: Option<PathBuf>,
}

#[cfg(desktop)]
fn daemon_config() -> DaemonConfig {
    daemon_config_for(crate::app_origin::is_dev_mode())
}

#[cfg(desktop)]
fn daemon_config_for(is_debug: bool) -> DaemonConfig {
    if is_debug {
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let monorepo_root = manifest_dir
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf());
        DaemonConfig {
            command: "pnpm",
            base_args: &[],
            cwd: monorepo_root,
        }
    } else {
        DaemonConfig {
            command: "npm",
            base_args: &[
                "exec",
                "--yes",
                "--package=@alook/daemon@latest",
                "--",
                "alook-daemon",
            ],
            cwd: None,
        }
    }
}

#[cfg(desktop)]
fn executable_for_platform(command: &str, is_windows: bool) -> String {
    if is_windows && matches!(command, "npm" | "pnpm") {
        format!("{command}.cmd")
    } else {
        command.to_string()
    }
}

#[cfg(desktop)]
fn executable(command: &str) -> String {
    executable_for_platform(command, cfg!(windows))
}

#[cfg(desktop)]
pub(crate) fn daemon_endpoints_for(is_debug: bool) -> (&'static str, &'static str) {
    crate::app_origin::daemon_endpoints(is_debug)
}

#[cfg(desktop)]
#[derive(Debug)]
pub(crate) struct DaemonOutput {
    pub(crate) success: bool,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

#[cfg(desktop)]
fn read_process_pipe<R: Read + Send + 'static>(pipe: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.take(1024 * 1024 + 1).read_to_end(&mut bytes);
        bytes
    })
}

#[cfg(desktop)]
#[allow(clippy::disallowed_methods)]
fn run_process_with_timeout(
    mut command: Command,
    timeout: Duration,
    timeout_message: String,
) -> Result<DaemonOutput, String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::os::unix::process::CommandExt;
        // Background process groups with an inherited controlling TTY receive
        // SIGTTIN/SIGTTOU when interactive login shells (such as zsh -ic)
        // attempt job-control terminal setup. Ignore both in the child so
        // shell environment discovery never stalls when launched from a TTY.
        extern "C" {
            fn signal(sig: i32, handler: usize) -> usize;
        }
        const SIGTTIN: i32 = 21;
        const SIGTTOU: i32 = 22;
        const SIG_IGN: usize = 1;
        unsafe {
            command.pre_exec(|| {
                signal(SIGTTIN, SIG_IGN);
                signal(SIGTTOU, SIG_IGN);
                Ok(())
            });
        }
    }
    let mut group = command.group();
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        group.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = group.spawn().map_err(|error| error.to_string())?;
    let stdout = child
        .inner()
        .stdout
        .take()
        .map(read_process_pipe)
        .ok_or("failed to capture process stdout")?;
    let stderr = child
        .inner()
        .stderr
        .take()
        .map(read_process_pipe)
        .ok_or("failed to capture process stderr")?;
    let deadline = Instant::now() + timeout;

    let mut status = None;
    loop {
        if status.is_none() {
            status = child.try_wait().map_err(|error| error.to_string())?;
        }
        if status.is_some() && stdout.is_finished() && stderr.is_finished() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout.join();
            let _ = stderr.join();
            return Err(timeout_message);
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let stdout = stdout.join().map_err(|_| "stdout reader failed")?;
    let stderr = stderr.join().map_err(|_| "stderr reader failed")?;
    Ok(DaemonOutput {
        success: status.is_some_and(|status| status.success()),
        stdout: String::from_utf8_lossy(&stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&stderr).trim().to_string(),
    })
}

#[cfg(desktop)]
async fn run_process(
    command: Command,
    timeout: Duration,
    timeout_message: String,
) -> Result<DaemonOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_process_with_timeout(command, timeout, timeout_message)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(desktop)]
fn parse_shell_path(stdout: &str) -> Option<String> {
    let value = stdout.trim();
    if value.is_empty() || value.lines().count() != 1 {
        return None;
    }
    let paths: Vec<PathBuf> = std::env::split_paths(value).collect();
    if paths.is_empty() || paths.iter().any(|path| !path.is_absolute()) {
        return None;
    }
    Some(value.to_string())
}

#[cfg(desktop)]
const ENV_MARKER: &str = "__ALOOK_ENV_V1__";

#[cfg(desktop)]
fn parse_shell_environment(
    stdout: &str,
    is_windows: bool,
) -> Result<Vec<(String, String)>, String> {
    let invalid =
        || "Couldn't read your shell environment. Check your setup and try again.".to_string();
    if stdout.len() > 1024 * 1024 {
        return Err(invalid());
    }
    let marker = if is_windows {
        ENV_MARKER.to_string()
    } else {
        format!("{ENV_MARKER}\0")
    };
    let (_, data) = stdout.rsplit_once(&marker).ok_or_else(invalid)?;
    let entries: Vec<(String, String)> = if is_windows {
        let values: std::collections::BTreeMap<String, String> =
            serde_json::from_str(data).map_err(|_| invalid())?;
        values
            .into_iter()
            .map(|(key, value)| (key.to_uppercase(), value))
            .collect()
    } else {
        data.split('\0')
            .filter(|item| !item.is_empty())
            .map(|item| {
                item.split_once('=')
                    .map(|(key, value)| (key.to_string(), value.to_string()))
                    .ok_or_else(invalid)
            })
            .collect::<Result<Vec<_>, _>>()?
    };
    if entries
        .iter()
        .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
    {
        return Err(invalid());
    }
    let path = entries
        .iter()
        .find(|(key, _)| key == "PATH")
        .map(|(_, value)| value.as_str());
    let home_key = if is_windows { "USERPROFILE" } else { "HOME" };
    if !entries
        .iter()
        .any(|(key, value)| key == home_key && !value.is_empty())
        || path.and_then(parse_shell_path).is_none()
    {
        return Err(invalid());
    }
    Ok(entries)
}

#[cfg(desktop)]
fn valid_shell_path(value: &str) -> bool {
    !value.is_empty() && value.lines().count() == 1 && PathBuf::from(value).is_absolute()
}

#[cfg(desktop)]
fn shell_environment_command_for(environment: Vec<(String, String)>, is_windows: bool) -> Command {
    let allowed = [
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TZ",
        "TERM",
        "ZDOTDIR",
        "XDG_CONFIG_HOME",
        "XDG_RUNTIME_DIR",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
        "DBUS_SESSION_BUS_ADDRESS",
        "SSH_AUTH_SOCK",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "USERPROFILE",
        "USERNAME",
        "USERDOMAIN",
        "ALLUSERSPROFILE",
        "PUBLIC",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMDATA",
    ];
    let baseline: Vec<_> = environment
        .iter()
        .cloned()
        .filter(|(key, _)| allowed.contains(&key.to_uppercase().as_str()))
        .collect();
    let mut command;
    if is_windows {
        let root = environment
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case("SystemRoot"))
            .map(|(_, value)| value.clone())
            .unwrap_or_else(|| r"C:\Windows".to_string());
        command = Command::new(
            PathBuf::from(&root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
        );
        command
            .env_clear()
            .envs(baseline)
            .env("Path", PathBuf::from(root).join("System32"));
        let lines: Vec<String> = serde_json::from_str(include_str!(
            "../../../daemon/src/cli/windows-shell-environment.json"
        ))
        .expect("invalid bundled Windows shell script");
        let script = lines.join("; ");
        command.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            script.as_str(),
        ]);
    } else {
        let shell = environment
            .iter()
            .find(|(key, value)| key == "SHELL" && valid_shell_path(value))
            .map(|(_, value)| value.clone())
            .unwrap_or_else(|| "/bin/sh".to_string());
        command = Command::new(shell);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            let name = PathBuf::from(command.get_program())
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            command.arg0(format!("-{name}"));
        }
        command
            .env_clear()
            .envs(baseline)
            .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
        command.args([
            "-ic",
            "printf '__ALOOK_ENV_V1__\\000'; exec /usr/bin/env -0",
        ]);
    }
    command
}

#[cfg(desktop)]
fn parse_configured_shell(stdout: &str, is_macos: bool) -> Option<String> {
    let output = stdout.trim();
    let shell = if is_macos {
        output.strip_prefix("UserShell:")?.trim()
    } else {
        output.split(':').nth(6)?.trim()
    };
    (shell.lines().count() == 1 && PathBuf::from(shell).is_absolute()).then(|| shell.to_string())
}

#[cfg(desktop)]
async fn configured_login_shell(environment: &[(String, String)]) -> Result<String, String> {
    let failure = "Could not find this account's login shell.".to_string();
    let user = environment
        .iter()
        .find(|(key, _)| key == "USER" || key == "LOGNAME")
        .map(|(_, value)| value)
        .ok_or_else(|| failure.clone())?;
    let mut command = if cfg!(target_os = "macos") {
        let mut command = Command::new("/usr/bin/dscl");
        command.args([".", "-read", &format!("/Users/{user}"), "UserShell"]);
        command
    } else {
        let mut command = Command::new("/usr/bin/getent");
        command.args(["passwd", user]);
        command
    };
    command.env_clear().envs(environment.iter().cloned());
    let output = run_process(command, PATH_DISCOVERY_TIMEOUT, failure.clone())
        .await
        .map_err(|_| failure.clone())?;
    if !output.success {
        return Err(failure);
    }
    parse_configured_shell(&output.stdout, cfg!(target_os = "macos")).ok_or(failure)
}

#[cfg(desktop)]
pub(crate) async fn resolve_environment() -> Result<Vec<(String, String)>, String> {
    let failure =
        "Couldn't read your shell environment. Check your setup and try again.".to_string();
    let mut environment: Vec<_> = std::env::vars().collect();
    if !cfg!(windows)
        && !environment
            .iter()
            .any(|(key, value)| key == "SHELL" && valid_shell_path(value))
    {
        let shell = configured_login_shell(&environment)
            .await
            .map_err(|_| failure.clone())?;
        environment.retain(|(key, _)| key != "SHELL");
        environment.push(("SHELL".to_string(), shell));
    }
    let output = run_process(
        shell_environment_command_for(environment, cfg!(windows)),
        PATH_DISCOVERY_TIMEOUT,
        failure.clone(),
    )
    .await
    .map_err(|_| failure.clone())?;
    if !output.success {
        return Err(failure);
    }
    parse_shell_environment(&output.stdout, cfg!(windows))
}

#[cfg(all(desktop, target_os = "macos"))]
fn verify_no_symlink_segments(
    base: &std::path::Path,
    segments: &[&str],
    require_exec: bool,
) -> Option<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    extern "C" {
        fn geteuid() -> u32;
    }
    let euid = unsafe { geteuid() };
    let base_meta = std::fs::symlink_metadata(base).ok()?;
    let base_uid = base_meta.uid();
    if base_meta.file_type().is_symlink()
        || !base_meta.file_type().is_dir()
        || (base_uid != 0 && base_uid != euid)
    {
        return None;
    }
    let mut cur = base.to_path_buf();
    for (idx, seg) in segments.iter().enumerate() {
        cur.push(seg);
        let meta = std::fs::symlink_metadata(&cur).ok()?;
        let uid = meta.uid();
        if meta.file_type().is_symlink() || (uid != 0 && uid != euid) {
            return None;
        }
        if idx + 1 < segments.len() {
            if !meta.file_type().is_dir() {
                return None;
            }
        } else {
            if !meta.file_type().is_file() {
                return None;
            }
            if require_exec && (meta.permissions().mode() & 0o111) == 0 {
                return None;
            }
        }
    }
    Some(cur)
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn verify_codesign_identity_output(
    codesign_dvvv_output: &str,
    expected_identifier: &str,
    expected_team_id: &str,
) -> bool {
    let mut saw_id = false;
    let mut saw_team = false;
    for raw_line in codesign_dvvv_output.lines() {
        let line = raw_line.trim();
        if line == format!("Identifier={expected_identifier}") {
            saw_id = true;
        } else if line == format!("TeamIdentifier={expected_team_id}") {
            saw_team = true;
        }
    }
    saw_id && saw_team
}

#[cfg(all(desktop, target_os = "macos"))]
fn verify_macos_helper_codesign(helper_app: &std::path::Path, expected_team_id: &str) -> bool {
    let mut verify_cmd = Command::new("/usr/bin/codesign");
    verify_cmd.args(["--verify", "--deep", "--strict"]);
    verify_cmd.arg(helper_app);
    let Ok(verify_out) = run_process_with_timeout(
        verify_cmd,
        Duration::from_secs(5),
        "codesign verify timed out".to_string(),
    ) else {
        return false;
    };
    if !verify_out.success {
        return false;
    }
    let mut info_cmd = Command::new("/usr/bin/codesign");
    info_cmd.arg("-dvvv");
    info_cmd.arg(helper_app);
    let Ok(info_out) = run_process_with_timeout(
        info_cmd,
        Duration::from_secs(5),
        "codesign inspect timed out".to_string(),
    ) else {
        return false;
    };
    if !info_out.success {
        return false;
    }
    // `codesign -dvvv` writes metadata to stderr.
    let combined = format!("{}\n{}", info_out.stdout, info_out.stderr);
    verify_codesign_identity_output(&combined, "ai.alook.computer-use", expected_team_id)
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn resolve_bundled_computer_helper(current_exe: &std::path::Path) -> Option<PathBuf> {
    let contents_dir = current_exe.parent()?.parent()?;
    verify_no_symlink_segments(
        contents_dir,
        &["Helpers", "Alook Computer Use.app", "Contents", "Info.plist"],
        false,
    )?;
    let helper_bin = verify_no_symlink_segments(
        contents_dir,
        &[
            "Helpers",
            "Alook Computer Use.app",
            "Contents",
            "MacOS",
            "Alook Computer Use",
        ],
        true,
    )?;
    let expected_team_id = option_env!("ALOOK_APPLE_TEAM_ID").unwrap_or("").trim();
    if !expected_team_id.is_empty() && !crate::app_origin::is_dev_mode() {
        let helper_app = contents_dir.join("Helpers").join("Alook Computer Use.app");
        if !verify_macos_helper_codesign(&helper_app, expected_team_id) {
            return None;
        }
    }
    Some(helper_bin)
}

/// Spawn a detached managed daemon launcher without wrapping it in a `KILL_ON_JOB_CLOSE`
/// Windows Job Object (so background daemons survive Desktop exit), while enforcing
/// `CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB` (falling back
/// if an outer enterprise Job denies breakaway), optional `--credential-stdin` piping, and
/// immediate secret buffer zeroization.
#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ManagedProcessSpawnError {
    pub(crate) message: String,
    pub(crate) spawned: bool,
    pub(crate) credential_delivered: bool,
}

#[cfg(desktop)]
#[allow(dead_code, clippy::disallowed_methods)]
pub(crate) fn spawn_detached_managed_process_detailed(
    program: &std::path::Path,
    args: &[std::ffi::OsString],
    env_entries: &[(String, String)],
    stdin_payload: Option<String>,
    timeout: Duration,
    timeout_message: String,
) -> Result<DaemonOutput, ManagedProcessSpawnError> {
    use std::io::Write;
    use zeroize::Zeroize;

    let mut payload = stdin_payload;

    let build_base_cmd = |#[cfg_attr(not(windows), allow(unused_variables))] breakaway: bool| {
        let mut command = Command::new(program);
        command.env_clear().envs(env_entries.iter().cloned());
        command.args(args);
        command.stdout(Stdio::piped()).stderr(Stdio::piped());
        if payload.is_some() {
            command.stdin(Stdio::piped());
        } else {
            command.stdin(Stdio::null());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
            let flags = if breakaway {
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB
            } else {
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            };
            command.creation_flags(flags);
        }
        command
    };

    let spawn_result = {
        let mut cmd = build_base_cmd(true);
        match cmd.spawn() {
            Ok(child) => Ok(child),
            #[cfg(windows)]
            Err(err) if err.raw_os_error() == Some(5) => {
                // ERROR_ACCESS_DENIED when an outer Job Object disallows breakaway.
                let mut fallback = build_base_cmd(false);
                fallback.spawn()
            }
            Err(err) => Err(err),
        }
    };

    let mut child = match spawn_result {
        Ok(child) => child,
        Err(err) => {
            if let Some(ref mut secret) = payload {
                secret.zeroize();
            }
            return Err(ManagedProcessSpawnError { message: err.to_string(), spawned: false, credential_delivered: false });
        }
    };

    let credential_delivered = payload.is_some();
    let post_err = |msg: String| ManagedProcessSpawnError { message: msg, spawned: true, credential_delivered };

    if let Some(mut secret) = payload {
        let write_res = if let Some(mut stdin) = child.stdin.take() {
            let res = stdin
                .write_all(secret.as_bytes())
                .and_then(|_| stdin.flush());
            drop(stdin);
            res
        } else {
            Err(std::io::Error::other("child stdin pipe unavailable"))
        };
        secret.zeroize();
        if let Err(err) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            return Err(post_err(format!("failed piping stdin credentials: {err}")));
        }
    }

    let stdout = child
        .stdout
        .take()
        .map(read_process_pipe)
        .ok_or_else(|| post_err("failed to capture process stdout".into()))?;
    let stderr = child
        .stderr
        .take()
        .map(read_process_pipe)
        .ok_or_else(|| post_err("failed to capture process stderr".into()))?;
    let deadline = Instant::now() + timeout;

    let mut status = None;
    loop {
        if status.is_none() {
            status = child.try_wait().map_err(|error| post_err(error.to_string()))?;
        }
        if status.is_some() && stdout.is_finished() && stderr.is_finished() {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout.join();
            let _ = stderr.join();
            return Err(post_err(timeout_message));
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let stdout = stdout.join().map_err(|_| post_err("stdout reader failed".into()))?;
    let stderr = stderr.join().map_err(|_| post_err("stderr reader failed".into()))?;
    Ok(DaemonOutput {
        success: status.is_some_and(|s| s.success()),
        stdout: String::from_utf8_lossy(&stdout).trim().to_string(),
        stderr: String::from_utf8_lossy(&stderr).trim().to_string(),
    })
}

#[cfg(desktop)]
#[allow(dead_code)]
pub(crate) fn spawn_detached_managed_process(
    program: &std::path::Path, args: &[std::ffi::OsString], env_entries: &[(String, String)],
    stdin_payload: Option<String>, timeout: Duration, timeout_message: String,
) -> Result<DaemonOutput, String> {
    spawn_detached_managed_process_detailed(program, args, env_entries, stdin_payload, timeout, timeout_message).map_err(|err| err.message)
}

#[cfg(desktop)]
pub(crate) async fn run_daemon(extra_args: &[String]) -> Result<DaemonOutput, String> {
    let cfg = daemon_config();
    let args = daemon_argv(&cfg, extra_args);
    let env_entries = resolve_environment().await?;

    let mut command = Command::new(executable(cfg.command));
    command.env_clear().envs(env_entries.iter().cloned());
    #[cfg(target_os = "macos")]
    if !env_entries
        .iter()
        .any(|(key, value)| key == "ALOOK_COMPUTER_MACOS_HELPER" && !value.trim().is_empty())
    {
        if let Some(helper) = std::env::current_exe()
            .ok()
            .as_deref()
            .and_then(resolve_bundled_computer_helper)
        {
            command.env("ALOOK_COMPUTER_MACOS_HELPER", helper);
        }
    }
    if let Some(cwd) = &cfg.cwd {
        command.current_dir(cwd);
    }
    command.args(&args);
    run_process(
        command,
        DAEMON_PAIR_TIMEOUT,
        "Couldn't connect this computer within 60 seconds. Check your network and try again."
            .to_string(),
    )
    .await
}

#[cfg(desktop)]
fn daemon_argv(cfg: &DaemonConfig, extra_args: &[String]) -> Vec<String> {
    cfg.base_args
        .iter()
        .map(|arg| (*arg).to_string())
        .chain(extra_args.iter().cloned())
        .collect()
}

#[cfg(desktop)]
fn valid_machine_key(machine_key: &str) -> bool {
    let value = machine_key
        .strip_prefix("cmt_")
        .or_else(|| machine_key.strip_prefix("cmk_"));
    let Some(value) = value else {
        return false;
    };
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

#[cfg(desktop)]
pub(crate) fn valid_machine_id(machine_id: &str) -> bool {
    let Some(value) = machine_id.strip_prefix("cm_") else {
        return false;
    };
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

#[cfg(desktop)]
pub(crate) fn daemon_pair_args(
    machine_key: &str,
    machine_id: Option<&str>,
    is_debug: bool,
) -> Result<Vec<String>, String> {
    if !valid_machine_key(machine_key) {
        return Err("invalid Community machine key".to_string());
    }
    if let Some(machine_id) = machine_id {
        if !machine_key.starts_with("cmt_") || !valid_machine_id(machine_id) {
            return Err("invalid Community reconnect identity".to_string());
        }
    }
    let (server_url, ws_url) = daemon_endpoints_for(is_debug);
    let mut args = vec![
        "daemon".to_string(),
        if machine_id.is_some() {
            "reconnect".to_string()
        } else {
            "start".to_string()
        },
    ];
    if let Some(machine_id) = machine_id {
        args.extend(["--id".to_string(), machine_id.to_string()]);
    }
    args.extend([
        "--machine-key".to_string(),
        machine_key.to_string(),
        "--server-url".to_string(),
        server_url.to_string(),
        "--ws-url".to_string(),
        ws_url.to_string(),
    ]);
    Ok(args)
}

#[cfg(desktop)]
fn evaluate_runtime_capability_for(
    node: Result<String, String>,
    package_manager: Result<String, String>,
    package_manager_name: &str,
) -> DaemonRuntimeCapability {
    let node_output = match node {
        Ok(output) => output.trim().to_string(),
        Err(reason) => {
            return DaemonRuntimeCapability {
                available: false,
                reason: Some(format!(
                    "Node.js 22.12 or newer is required: {reason}. Install Node.js 22.12+ (which includes a compatible npm) and try again."
                )),
                node_version: None,
            };
        }
    };
    let node_version = (!node_output.is_empty()).then_some(node_output.clone());
    let Some(parsed_node) = parse_semver(&node_output) else {
        let detail = if node_output.is_empty() {
            "empty output".to_string()
        } else {
            format!("got \"{node_output}\"")
        };
        return DaemonRuntimeCapability {
            available: false,
            reason: Some(format!(
                "Could not verify the Node.js version ({detail}). Node.js 22.12 or newer is required; upgrade Node.js or switch your default shell version (e.g. nvm, fnm, or volta) and try again."
            )),
            node_version,
        };
    };
    if !version_meets_floor(parsed_node, MIN_NODE_VERSION) {
        return DaemonRuntimeCapability {
            available: false,
            reason: Some(format!(
                "Node.js {node_output} is too old. Node.js 22.12 or newer is required; upgrade Node.js (which includes a compatible npm) or switch your default shell version (e.g. nvm, fnm, or volta) and try again."
            )),
            node_version,
        };
    }
    let pm_output = match package_manager {
        Ok(output) => output.trim().to_string(),
        Err(reason) => {
            return DaemonRuntimeCapability {
                available: false,
                reason: Some(format!(
                    "Node.js {node_output} is available, but {reason}. Install {package_manager_name} with Node.js and try again."
                )),
                node_version,
            };
        }
    };
    if package_manager_name == "npm" {
        let Some(parsed_npm) = parse_semver(&pm_output) else {
            let detail = if pm_output.is_empty() {
                "empty output".to_string()
            } else {
                format!("got \"{pm_output}\"")
            };
            return DaemonRuntimeCapability {
                available: false,
                reason: Some(format!(
                    "Could not verify the npm version ({detail}). npm 10.0.0 or newer is required; upgrade Node.js/npm or update your default shell PATH and try again."
                )),
                node_version,
            };
        };
        if !version_meets_floor(parsed_npm, MIN_NPM_VERSION) {
            return DaemonRuntimeCapability {
                available: false,
                reason: Some(format!(
                    "npm {pm_output} is too old. npm 10.0.0 or newer is required (Node.js {node_output} detected); upgrade Node.js/npm or remove the older system npm from your default shell PATH and try again."
                )),
                node_version,
            };
        }
    }
    DaemonRuntimeCapability {
        available: true,
        reason: None,
        node_version,
    }
}

#[cfg(desktop)]
#[cfg(test)]
fn evaluate_runtime_capability(
    node: Result<String, String>,
    npm: Result<String, String>,
) -> DaemonRuntimeCapability {
    evaluate_runtime_capability_for(node, npm, "npm")
}

#[cfg(desktop)]
fn strip_ansi_sequences(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        output.push(ch);
    }
    output
}

#[cfg(desktop)]
fn is_token_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b'.'
}

#[cfg(desktop)]
fn redact_sensitive_text(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut output = String::with_capacity(input.len());
    let mut index = 0;
    while index < bytes.len() {
        let rest = &input[index..];
        let lower_prefix_bearer = rest
            .get(..7)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("bearer "));
        if lower_prefix_bearer {
            output.push_str(&rest[..7]);
            index += 7;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                output.push(bytes[index] as char);
                index += 1;
            }
            let start = index;
            while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index > start {
                output.push_str("[REDACTED]");
            }
            continue;
        }
        if rest.starts_with("--machine-key=") {
            output.push_str("--machine-key=");
            index += "--machine-key=".len();
            let start = index;
            while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index > start {
                output.push_str("[REDACTED]");
            }
            continue;
        }
        if rest.starts_with("--machine-key ") {
            output.push_str("--machine-key ");
            index += "--machine-key ".len();
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                output.push(bytes[index] as char);
                index += 1;
            }
            let start = index;
            while index < bytes.len() && !bytes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index > start {
                output.push_str("[REDACTED]");
            }
            continue;
        }
        if let Some(prefix_len) = ["cmt_", "cmk_", "crk_"]
            .iter()
            .find(|prefix| rest.starts_with(*prefix))
            .map(|prefix| prefix.len())
        {
            index += prefix_len;
            while index < bytes.len() && is_token_char(bytes[index]) {
                index += 1;
            }
            output.push_str("[REDACTED]");
            continue;
        }
        let ch = rest.chars().next().unwrap();
        output.push(ch);
        index += ch.len_utf8();
    }
    output
}

#[cfg(desktop)]
fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let truncated: String = input.chars().take(keep).collect();
    format!("{truncated}…")
}

#[cfg(desktop)]
fn runtime_version_failure_detail(detail: &str) -> Option<String> {
    let lower = detail.to_ascii_lowercase();
    let is_engine_mismatch = detail.contains("@alook/daemon requires Node.js")
        || detail.contains("EBADENGINE")
        || lower.contains("unsupported engine")
        || (detail.contains("ERR_UNKNOWN_BUILTIN_MODULE") && detail.contains("node:sqlite"));
    if is_engine_mismatch {
        return Some(
            "Node.js 22.12 or newer is required. Update Node.js and try again.".to_string(),
        );
    }
    None
}

#[cfg(desktop)]
pub(crate) fn daemon_failure_message(stdout: &str, stderr: &str) -> String {
    let raw = if !stderr.trim().is_empty() {
        stderr.trim()
    } else if !stdout.trim().is_empty() {
        stdout.trim()
    } else {
        ""
    };
    let sanitized = redact_sensitive_text(&strip_ansi_sequences(raw));
    let trimmed = sanitized.trim();
    if trimmed.is_empty() {
        return "This computer's connection stopped unexpectedly. Try again.".to_string();
    }
    if let Some(version_detail) = runtime_version_failure_detail(trimmed) {
        return truncate_chars(
            &format!("Couldn't connect this computer: {version_detail}"),
            MAX_FAILURE_MESSAGE_CHARS,
        );
    }
    eprintln!(
        "[alook-desktop] local connection failed: {}",
        truncate_chars(trimmed, MAX_FAILURE_MESSAGE_CHARS)
    );
    "Couldn't connect this computer. Check your connection and try again.".to_string()
}

#[cfg(desktop)]
async fn probe_runtime_command(
    command: &'static str,
    environment: Vec<(String, String)>,
) -> Result<String, String> {
    let mut process = Command::new(executable(command));
    process.env_clear().envs(environment).arg("--version");
    let output = run_process(
        process,
        RUNTIME_PROBE_TIMEOUT,
        format!("{command} did not respond within 5 seconds"),
    )
    .await
    .map_err(|error| {
        if error.contains("did not respond") {
            error
        } else {
            format!("{command} was not found")
        }
    })?;
    if !output.success {
        return Err(format!("{command} could not run"));
    }
    Ok(output.stdout)
}

#[cfg(desktop)]
pub(crate) fn daemon_pair_stdin_args(
    machine_key: &str,
    machine_id: Option<&str>,
    is_debug: bool,
) -> Result<(Vec<String>, String), String> {
    if !valid_machine_key(machine_key) {
        return Err("invalid Community machine key".to_string());
    }
    if let Some(machine_id) = machine_id {
        if !machine_key.starts_with("cmt_") || !valid_machine_id(machine_id) {
            return Err("invalid Community reconnect identity".to_string());
        }
    }
    let (server_url, ws_url) = daemon_endpoints_for(is_debug);
    let mut args = vec![
        "daemon".to_string(),
        if machine_id.is_some() {
            "reconnect".to_string()
        } else {
            "start".to_string()
        },
    ];
    if let Some(machine_id) = machine_id {
        args.extend(["--id".to_string(), machine_id.to_string()]);
    }
    args.extend([
        "--credential-stdin".to_string(),
        "--server-url".to_string(),
        server_url.to_string(),
        "--ws-url".to_string(),
        ws_url.to_string(),
    ]);
    let stdin_json = serde_json::json!({
        "type": "machine-key",
        "machineKey": machine_key,
    })
    .to_string();
    Ok((args, stdin_json))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn daemon_runtime_capability(
    window: tauri::WebviewWindow,
) -> Result<DaemonRuntimeCapability, String> {
    crate::native_command_guard::guard(&window)?;
    if !crate::app_origin::is_dev_mode() {
        return Ok(crate::daemon_coordinator::resolve_daemon_runtime_capability().await);
    }
    let environment = match resolve_environment().await {
        Ok(environment) => environment,
        Err(reason) => {
            return Ok(DaemonRuntimeCapability {
                available: false,
                reason: Some(reason),
                node_version: None,
            })
        }
    };
    let package_manager = daemon_config().command;
    let (node, manager) = tokio::join!(
        probe_runtime_command("node", environment.clone()),
        probe_runtime_command(package_manager, environment),
    );
    Ok(evaluate_runtime_capability_for(
        node,
        manager,
        package_manager,
    ))
}

#[cfg(desktop)]
#[tauri::command]
pub async fn daemon_pair(
    window: tauri::WebviewWindow,
    machine_key: String,
    machine_id: Option<String>,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
    coordinator: tauri::State<'_, crate::daemon_coordinator::DaemonCoordinatorState>,
) -> Result<CommandResult, String> {
    use zeroize::{Zeroize, Zeroizing};

    crate::native_command_guard::guard(&window)?;
    let (owner, auth_gen) = crate::local_bridge::require_matching_active_account_snapshot(
        expected_owner_user_id.as_deref(),
        auth_generation,
    )?;
    let Some(_pair_guard) = DaemonPairGuard::acquire(&DAEMON_PAIR_IN_FLIGHT) else {
        return Ok(CommandResult::busy(
            "A connection request is already in progress.",
        ));
    };
    let machine_key = Zeroizing::new(machine_key);
    let (stdin_args, stdin_json) = daemon_pair_stdin_args(
        &machine_key,
        machine_id.as_deref(),
        crate::app_origin::is_dev_mode(),
    )?;
    let stdin_json = Zeroizing::new(stdin_json);

    let data_dir = crate::local_bridge::resolve_daemon_data_dir();
    let mut preferred_install_source: Option<String> = None;
    if let Some(target_id) = machine_id.as_deref() {
        let Some(dir) = data_dir.as_deref() else {
            drop(machine_key);
            drop(stdin_json);
            return Err("Alook local data folder is unavailable.".to_string());
        };
        let (server_url, ws_url) = daemon_endpoints_for(crate::app_origin::is_dev_mode());
        preferred_install_source = crate::daemon_local_machines::inspect_reconnect_local_ownership(
            dir, target_id, server_url, ws_url, &owner,
        )?;
    }

    let existing = crate::daemon_pair_guard::resolve_existing_paired_daemons(data_dir.as_deref());
    if let crate::daemon_pair_guard::PairConfirmationPolicy::RequireNativeConfirmation {
        existing_count,
    } = crate::daemon_pair_guard::evaluate_pair_confirmation(&existing, machine_id.as_deref())
    {
        if !crate::daemon_pair_guard::confirm_additional_daemon_pairing(&window, existing_count)
            .await
        {
            return Ok(CommandResult::cancelled("Connection cancelled."));
        }
    }

    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;

    if let Some(dir) = data_dir.as_deref() {
        crate::managed_runtime::ensure_private_daemon_data_dirs(dir)?;
    }

    if !crate::app_origin::is_dev_mode() {
        drop(machine_key);
        let Some(dir) = data_dir.as_deref() else {
            drop(stdin_json);
            return Ok(CommandResult::failed(
                "Alook local data folder is unavailable.",
                Some("data_dir_unavailable".to_string()),
                false,
            ));
        };
        let mut full_args = stdin_args;
        full_args.extend(["--base-dir".to_string(), dir.to_string_lossy().into_owned()]);
        let res = crate::daemon_coordinator::run_daemon_command_external_first(
            &full_args,
            Some(stdin_json.to_string()),
            dir,
            machine_id.as_deref(),
            Some(&owner),
            Some(auth_gen),
            preferred_install_source.as_deref(),
            Some(&coordinator),
        )
        .await;
        drop(stdin_json);
        return match res {
            Ok(receipt) => {
                crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
                Ok(CommandResult::started(
                    "This computer is connected.",
                    Some(receipt.machine_id),
                    receipt.boot_timing,
                ))
            }
            Err(failure) => Ok(CommandResult::failed(
                failure.message,
                Some(failure.stage.as_str().to_string()),
                failure.credential_delivered,
            )),
        };
    }

    drop(stdin_json);
    let mut dev_args = daemon_pair_args(&machine_key, machine_id.as_deref(), true)?;
    drop(machine_key);
    let output_result = run_daemon(&dev_args).await;
    for arg in &mut dev_args {
        arg.zeroize();
    }
    let output = output_result?;
    crate::local_bridge::ensure_active_account_unchanged(&owner, auth_gen)?;
    if output.success {
        Ok(CommandResult::started(
            "This computer is connected.",
            machine_id,
            None,
        ))
    } else {
        Ok(CommandResult::failed(
            daemon_failure_message(&output.stdout, &output.stderr),
            Some("runtime_launch".to_string()),
            true,
        ))
    }
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn runtime_capability_enforces_minimum_node_and_npm_versions() {
        let ok_npm = || Ok("10.9.3".to_string());

        for old_node in ["v16.0.0", "v20.19.0", "v22.11.9", "v22.12.0-rc.1"] {
            let result = evaluate_runtime_capability(Ok(old_node.to_string()), ok_npm());
            assert!(!result.available, "expected {old_node} to be rejected");
            assert_eq!(result.node_version.as_deref(), Some(old_node));
            let reason = result.reason.unwrap();
            assert!(reason.contains(old_node));
            assert!(reason.contains("22.12"));
        }

        for invalid_node in ["not-a-version", "", "v22.12", "v22.12.0\nextra"] {
            let result = evaluate_runtime_capability(Ok(invalid_node.to_string()), ok_npm());
            assert!(!result.available, "expected {invalid_node:?} to be rejected");
            let reason = result.reason.unwrap();
            assert!(reason.contains("Could not verify the Node.js version"));
            assert!(reason.contains("22.12"));
        }

        for valid_node in ["v22.12.0", "v22.12.1", "v22.13.0-rc.1", "v24.14.1"] {
            for valid_npm in ["10.0.0", "10.9.3", "11.11.0"] {
                let result = evaluate_runtime_capability(
                    Ok(valid_node.to_string()),
                    Ok(valid_npm.to_string()),
                );
                assert!(
                    result.available,
                    "expected {valid_node} + npm {valid_npm} to be accepted"
                );
                assert!(result.reason.is_none());
                assert_eq!(result.node_version.as_deref(), Some(valid_node));
            }
        }

        for old_npm in ["8.5.1", "9.9.0", "10.0.0-alpha.1"] {
            let result = evaluate_runtime_capability(
                Ok("v22.12.0".to_string()),
                Ok(old_npm.to_string()),
            );
            assert!(!result.available, "expected npm {old_npm} to be rejected");
            assert_eq!(result.node_version.as_deref(), Some("v22.12.0"));
            let reason = result.reason.unwrap();
            assert!(reason.contains(old_npm));
            assert!(reason.contains("10.0.0"));
        }

        for invalid_npm in ["not-a-version", "", "10.9"] {
            let result = evaluate_runtime_capability(
                Ok("v22.12.0".to_string()),
                Ok(invalid_npm.to_string()),
            );
            assert!(!result.available, "expected npm {invalid_npm:?} to be rejected");
            let reason = result.reason.unwrap();
            assert!(reason.contains("Could not verify the npm version"));
            assert!(reason.contains("10.0.0"));
        }

        let missing_node = evaluate_runtime_capability(Err("node was not found".to_string()), ok_npm());
        assert!(!missing_node.available);
        assert!(missing_node.reason.unwrap().contains("22.12"));

        let missing_npm = evaluate_runtime_capability(
            Ok("v22.12.0".to_string()),
            Err("npm was not found".to_string()),
        );
        assert!(!missing_npm.available);
        assert!(missing_npm.reason.unwrap().contains("npm was not found"));

        let ok_pnpm = evaluate_runtime_capability_for(
            Ok("v22.12.0".to_string()),
            Ok("9.15.0".to_string()),
            "pnpm",
        );
        assert!(ok_pnpm.available);
        assert!(ok_pnpm.reason.is_none());

        let missing_pnpm = evaluate_runtime_capability_for(
            Ok("v22.12.0".to_string()),
            Err("pnpm was not found".to_string()),
            "pnpm",
        );
        assert!(!missing_pnpm.available);
        assert!(missing_pnpm.reason.unwrap().contains("Install pnpm"));
    }

    #[test]
    fn daemon_failure_surfaces_actionable_version_guidance() {
        let expected =
            "Couldn't connect this computer: Node.js 22.12 or newer is required. Update Node.js and try again.";
        let noisy_ebadengine = format!(
            "{}\nnpm ERR! code EBADENGINE\nnpm ERR! engine Unsupported engine\nnpm ERR! engine Not compatible with your version of node/npm",
            "x".repeat(600)
        );
        let ebadengine_message = daemon_failure_message("", &noisy_ebadengine);
        assert_eq!(ebadengine_message, expected);
        assert!(!ebadengine_message.contains("EBADENGINE"));
        assert!(ebadengine_message.chars().count() <= MAX_FAILURE_MESSAGE_CHARS);

        let wrapped_cli_guard = "npm warn exec The following package was not found\nError: @alook/daemon requires Node.js >= 22.12 (detected v18.19.0). Upgrade Node.js to 22.12 or newer (or switch your active version with nvm/fnm/volta) and try again.\nnpm error A complete log of this run can be found in /tmp/npm.log";
        let cli_guard_message = daemon_failure_message("", wrapped_cli_guard);
        assert_eq!(cli_guard_message, expected);
        assert!(!cli_guard_message.contains("@alook/daemon"));

        let missing_sqlite = "Error [ERR_UNKNOWN_BUILTIN_MODULE]: No such built-in module: node:sqlite";
        assert_eq!(daemon_failure_message("", missing_sqlite), expected);
    }

    #[test]
    fn daemon_failure_hides_raw_stderr_and_handles_empty_output() {
        assert_eq!(
            daemon_failure_message("less useful stdout", "Node.js 20.9 or newer is required"),
            "Couldn't connect this computer. Check your connection and try again."
        );
        assert_eq!(
            daemon_failure_message("npm failed", ""),
            "Couldn't connect this computer. Check your connection and try again."
        );
        assert_eq!(
            daemon_failure_message("", ""),
            "This computer's connection stopped unexpectedly. Try again."
        );
    }

    #[test]
    fn daemon_failure_strips_ansi_redacts_tokens_and_truncates() {
        let noisy = "\x1b[31mError:\x1b[0m failed with --machine-key cmt_abcdefghijklmnopqrstuvwxyz012345 and Bearer secret.token.123 and cmk_1234567890abcdef1234567890abcdef and crk_abcdef123456";
        let sanitized_log = redact_sensitive_text(&strip_ansi_sequences(noisy));
        assert!(!sanitized_log.contains('\x1b'));
        assert!(!sanitized_log.contains("cmt_"));
        assert!(!sanitized_log.contains("cmk_"));
        assert!(!sanitized_log.contains("crk_"));
        assert!(!sanitized_log.contains("secret.token.123"));
        assert!(sanitized_log.contains("[REDACTED]"));

        let message = daemon_failure_message("", noisy);
        assert_eq!(
            message,
            "Couldn't connect this computer. Check your connection and try again."
        );

        let long = "x".repeat(900);
        let truncated_log = truncate_chars(&long, MAX_FAILURE_MESSAGE_CHARS);
        assert!(truncated_log.chars().count() <= MAX_FAILURE_MESSAGE_CHARS);
        assert!(truncated_log.ends_with('…'));
    }

    #[test]
    fn single_flight_pair_guard_prevents_overlapping_spawns() {
        let flag = AtomicBool::new(false);
        let guard = DaemonPairGuard::acquire(&flag).unwrap();
        assert!(DaemonPairGuard::acquire(&flag).is_none());
        drop(guard);
        assert!(DaemonPairGuard::acquire(&flag).is_some());
    }

    #[test]
    fn path_discovery_timeout_and_shell_validation_are_hardened() {
        assert_eq!(PATH_DISCOVERY_TIMEOUT, Duration::from_secs(8));
        assert!(valid_shell_path("/bin/zsh"));
        assert!(!valid_shell_path(""));
        assert!(!valid_shell_path("zsh"));
        assert!(!valid_shell_path("relative/sh"));
        assert!(!valid_shell_path("/bin/zsh\n/bin/sh"));

        let command = shell_environment_command_for(
            vec![("SHELL".to_string(), "relative-shell".to_string())],
            false,
        );
        assert_eq!(command.get_program(), "/bin/sh");
    }

    #[test]
    fn daemon_config_selects_repository_and_published_commands() {
        let debug = daemon_config_for(true);
        assert_eq!(debug.command, "pnpm");
        assert!(debug.base_args.is_empty());
        assert!(debug.cwd.is_some());

        let release = daemon_config_for(false);
        assert_eq!(release.command, "npm");
        assert_eq!(
            release.base_args,
            &[
                "exec",
                "--yes",
                "--package=@alook/daemon@latest",
                "--",
                "alook-daemon",
            ]
        );
        assert!(release.cwd.is_none());
    }

    #[test]
    fn release_pairing_uses_the_exact_published_bin_argv() {
        let key = "cmt_abcdefghijklmnopqrstuvwxyz012345";
        let extra = daemon_pair_args(key, Some("cm_abcdefgh"), false).unwrap();
        let cfg = daemon_config_for(false);
        assert_eq!(
            daemon_argv(&cfg, &extra),
            vec![
                "exec",
                "--yes",
                "--package=@alook/daemon@latest",
                "--",
                "alook-daemon",
                "daemon",
                "reconnect",
                "--id",
                "cm_abcdefgh",
                "--machine-key",
                key,
                "--server-url",
                "https://alook.ai",
                "--ws-url",
                "wss://alook.ai/api/ws/community-daemon",
            ]
        );
    }

    #[test]
    fn windows_uses_command_shims_for_node_package_tools() {
        assert_eq!(executable_for_platform("node", true), "node");
        assert_eq!(executable_for_platform("npm", true), "npm.cmd");
        assert_eq!(executable_for_platform("pnpm", true), "pnpm.cmd");
        assert_eq!(executable_for_platform("npm", false), "npm");
    }

    #[test]
    fn daemon_endpoints_are_fixed_at_the_native_boundary() {
        assert_eq!(
            daemon_endpoints_for(true),
            (
                "http://localhost:3000",
                "ws://localhost:8789/api/ws/community-daemon"
            )
        );
        assert_eq!(
            daemon_endpoints_for(false),
            ("https://alook.ai", "wss://alook.ai/api/ws/community-daemon")
        );
    }

    #[test]
    fn pairing_accepts_only_machine_keys_and_builds_fixed_arguments() {
        for key in [
            "cmt_abcdefghijklmnopqrstuvwxyz012345",
            "cmk_abcDEF0123456789_-abcdefghijklmn",
        ] {
            let args = daemon_pair_args(key, None, false).unwrap();
            assert_eq!(
                args,
                vec![
                    "daemon",
                    "start",
                    "--machine-key",
                    key,
                    "--server-url",
                    "https://alook.ai",
                    "--ws-url",
                    "wss://alook.ai/api/ws/community-daemon",
                ]
            );
            assert!(!args.iter().any(|arg| arg == "--base-dir"));
        }

        for invalid in [
            "cmt_too_short",
            "cmk_has spaces",
            "cm_machine_1234",
            "--server-url=https://example.com",
        ] {
            assert!(daemon_pair_args(invalid, None, false).is_err());
        }
    }

    #[test]
    fn reconnect_builds_exact_machine_arguments_and_rejects_invalid_ids() {
        let key = "cmt_abcdefghijklmnopqrstuvwxyz012345";
        let args = daemon_pair_args(key, Some("cm_abcdefgh"), false).unwrap();
        assert_eq!(
            &args[..6],
            [
                "daemon",
                "reconnect",
                "--id",
                "cm_abcdefgh",
                "--machine-key",
                key,
            ]
        );
        assert!(daemon_pair_args(key, Some("bad"), false).is_err());
        assert!(daemon_pair_args(
            "cmk_abcDEF0123456789_-abcdefghijklmn",
            Some("cm_abcdefgh"),
            false,
        )
        .is_err());
    }

    #[test]
    fn development_pairing_uses_only_fixed_local_endpoints() {
        let args = daemon_pair_args("cmt_abcdefghijklmnopqrstuvwxyz012345", None, true).unwrap();
        assert_eq!(args[5], "http://localhost:3000");
        assert_eq!(args[7], "ws://localhost:8789/api/ws/community-daemon");
        assert_eq!(args.len(), 8);
    }

    #[test]
    fn login_shell_path_accepts_only_one_line_of_absolute_entries() {
        let root = std::env::current_dir().unwrap();
        let first = root.join("runtime-path-one");
        let second = root.join("runtime-path-two");
        let valid = std::env::join_paths([first, second])
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert_eq!(parse_shell_path(&valid).as_deref(), Some(valid.as_str()));
        assert!(parse_shell_path("").is_none());
        assert!(parse_shell_path("banner\n/usr/bin").is_none());
        assert!(parse_shell_path("relative/bin").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn shell_environment_retains_non_path_multiline_exports_without_inherited_noise() {
        let parsed = parse_shell_environment("banner\n__ALOOK_ENV_V1__\0PATH=/usr/bin:/bin\0HOME=/tmp/test\0SYNTHETIC=line1\n€€=$literal\0", false).unwrap();
        assert!(parsed.contains(&("SYNTHETIC".to_string(), "line1\n€€=$literal".to_string())));
        assert!(parse_shell_environment("PATH=/usr/bin", false).is_err());
        assert!(parse_shell_environment("__ALOOK_ENV_V1__\0PATH=/bin\0BAD\0", false).is_err());
    }

    #[test]
    fn configured_login_shell_uses_directory_service_or_passwd_output() {
        assert_eq!(
            parse_configured_shell("UserShell: /bin/zsh\n", true).as_deref(),
            Some("/bin/zsh")
        );
        assert_eq!(
            parse_configured_shell("test:x:1000:1000:Test:/home/test:/bin/bash\n", false)
                .as_deref(),
            Some("/bin/bash")
        );
        assert!(parse_configured_shell("UserShell: relative", true).is_none());
        assert!(parse_configured_shell("unexpected", false).is_none());
    }

    #[test]
    fn windows_environment_capture_uses_utf8_after_loading_profiles() {
        let command = shell_environment_command_for(
            vec![
                ("SystemRoot".into(), r"C:\Windows".into()),
                ("PRIVATE_OLD".into(), "stale".into()),
            ],
            true,
        );
        let script = command.get_args().last().unwrap().to_str().unwrap();
        assert!(
            script.find("Test-Path -LiteralPath").unwrap()
                < script
                    .find("[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)")
                    .unwrap()
        );
        assert!(script.find("$machine.Keys").unwrap() < script.find("$login.Keys").unwrap());
        assert!(
            script.find("$login.Keys").unwrap() < script.find("Test-Path -LiteralPath").unwrap()
        );
        assert!(!command.get_envs().any(|(key, _)| key == "PRIVATE_OLD"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn native_login_shells_load_their_own_startup_configuration() {
        for name in ["bash", "zsh", "csh", "tcsh"] {
            let shell = PathBuf::from(format!("/bin/{name}"));
            if !shell.exists() {
                continue;
            }
            let root =
                std::env::temp_dir().join(format!("alook-login-env-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&root).unwrap();
            let files: Vec<(&str, &str)> = match name {
                "bash" => vec![
                    (
                        ".bash_profile",
                        "export ALOOK_LOGIN_PROFILE=loaded\n. \"$HOME/.bashrc\"\n",
                    ),
                    (".bashrc", "export ALOOK_INTERACTIVE_RC=loaded\n"),
                ],
                "zsh" => vec![
                    (".zprofile", "export ALOOK_LOGIN_PROFILE=loaded\n"),
                    (".zshrc", "export ALOOK_INTERACTIVE_RC=loaded\n"),
                ],
                _ => vec![
                    (".login", "setenv ALOOK_LOGIN_PROFILE loaded\n"),
                    (".cshrc", "setenv ALOOK_INTERACTIVE_RC loaded\n"),
                    (".tcshrc", "setenv ALOOK_INTERACTIVE_RC loaded\n"),
                ],
            };
            for (file, text) in files {
                std::fs::write(root.join(file), text).unwrap();
            }
            let command = shell_environment_command_for(
                vec![
                    ("SHELL".into(), shell.to_string_lossy().into_owned()),
                    ("HOME".into(), root.to_string_lossy().into_owned()),
                    ("ZDOTDIR".into(), root.to_string_lossy().into_owned()),
                    ("STALE_ONLY".into(), "old".into()),
                ],
                false,
            );
            let output =
                run_process_with_timeout(command, Duration::from_secs(2), "timeout".into())
                    .unwrap();
            assert!(output.success, "{name}");
            let environment = parse_shell_environment(&output.stdout, false).unwrap();
            assert!(
                environment.contains(&("ALOOK_LOGIN_PROFILE".into(), "loaded".into())),
                "{name}"
            );
            assert!(
                environment.contains(&("ALOOK_INTERACTIVE_RC".into(), "loaded".into())),
                "{name}"
            );
            assert!(!environment.iter().any(|(key, _)| key == "STALE_ONLY"));
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn native_environment_capture_reaches_a_child_and_removes_stale_exports() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("alook-native-env-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let shell = root.join("shell");
        std::fs::write(&shell, "#!/bin/sh\nexport SYNTHETIC_FRESH='new value'\nprintf '__ALOOK_ENV_V1__\\000'\nexec /usr/bin/env -0\n").unwrap();
        std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o700)).unwrap();
        let command = shell_environment_command_for(
            vec![
                ("SHELL".to_string(), shell.to_string_lossy().to_string()),
                ("HOME".to_string(), root.to_string_lossy().to_string()),
                ("STALE_ONLY".to_string(), "old value".to_string()),
            ],
            false,
        );
        let output =
            run_process_with_timeout(command, Duration::from_secs(2), "timeout".to_string())
                .unwrap();
        assert!(output.success);
        let environment = parse_shell_environment(&output.stdout, false).unwrap();
        assert!(!environment.iter().any(|(key, _)| key == "STALE_ONLY"));
        let mut child = Command::new("/bin/sh");
        child.env_clear().envs(environment).args([
            "-c",
            "test \"$SYNTHETIC_FRESH\" = 'new value' && test -z \"$STALE_ONLY\"",
        ]);
        assert!(
            run_process_with_timeout(child, Duration::from_secs(2), "timeout".to_string())
                .unwrap()
                .success
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bounded_process_kills_a_stalled_process_group_holding_output_pipes() {
        let mut command = Command::new("sh");
        command.args(["-c", "(sh -c 'sleep 5') &"]);
        let started = Instant::now();
        let error = run_process_with_timeout(
            command,
            Duration::from_millis(50),
            "process timed out".to_string(),
        )
        .unwrap_err();

        assert_eq!(error, "process timed out");
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn resolves_bundled_macos_computer_helper_and_rejects_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = std::env::temp_dir().join(format!(
            "alook-helper-resolve-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let exe = root.join("Alook.app/Contents/MacOS/Alook");
        let helper_app = root.join("Alook.app/Contents/Helpers/Alook Computer Use.app");
        let plist = helper_app.join("Contents/Info.plist");
        let helper = helper_app.join("Contents/MacOS/Alook Computer Use");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, b"").unwrap();
        assert!(resolve_bundled_computer_helper(&exe).is_none());

        std::fs::create_dir_all(helper.parent().unwrap()).unwrap();
        std::fs::write(&helper, b"#!/bin/sh\n").unwrap();
        // Missing Info.plist or non-executable binary must be rejected.
        assert!(resolve_bundled_computer_helper(&exe).is_none());
        std::fs::write(&plist, b"<plist/>").unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(resolve_bundled_computer_helper(&exe).is_none());
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(resolve_bundled_computer_helper(&exe).as_deref(), Some(helper.as_path()));

        // Leaf symlink helper must be rejected.
        let real_bin = root.join("outside-helper");
        std::fs::write(&real_bin, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&real_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_file(&helper).unwrap();
        symlink(&real_bin, &helper).unwrap();
        assert!(resolve_bundled_computer_helper(&exe).is_none());

        // Intermediate Helpers directory symlink must be rejected.
        let real_helpers = root.join("RealHelpers");
        let real_helper = real_helpers.join("Alook Computer Use.app/Contents/MacOS/Alook Computer Use");
        std::fs::create_dir_all(real_helper.parent().unwrap()).unwrap();
        std::fs::write(real_helpers.join("Alook Computer Use.app/Contents/Info.plist"), b"<plist/>").unwrap();
        std::fs::write(&real_helper, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&real_helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let helpers_dir = root.join("Alook.app/Contents/Helpers");
        std::fs::remove_dir_all(&helpers_dir).unwrap();
        symlink(&real_helpers, &helpers_dir).unwrap();
        assert!(resolve_bundled_computer_helper(&exe).is_none());

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn verifies_macos_helper_codesign_identifier_and_team_id() {
        let valid = "Executable=/Applications/Alook.app/Contents/Helpers/Alook Computer Use.app/Contents/MacOS/Alook Computer Use\nIdentifier=ai.alook.computer-use\nTeamIdentifier=5RF24VHDQB\n";
        assert!(verify_codesign_identity_output(
            valid,
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));
        assert!(!verify_codesign_identity_output(
            valid,
            "ai.alook.computer-use",
            "WRONGTEAM1"
        ));
        assert!(!verify_codesign_identity_output(
            "Identifier=ai.alook.other\nTeamIdentifier=5RF24VHDQB\n",
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));
    }

    #[cfg(unix)]
    #[test]
    fn spawn_detached_managed_process_pipes_stdin_and_captures_output() {
        let output = spawn_detached_managed_process(
            std::path::Path::new("/bin/cat"),
            &[],
            &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
            Some(r#"{"type":"machine-key","machineKey":"cmt_test"}"#.to_string()),
            Duration::from_secs(2),
            "timeout".to_string(),
        )
        .unwrap();
        assert!(output.success);
        assert_eq!(
            output.stdout,
            r#"{"type":"machine-key","machineKey":"cmt_test"}"#
        );
    }

    #[test]
    fn daemon_pair_stdin_args_never_places_machine_key_in_argv() {
        let key = "cmt_abcdefghijklmnopqrstuvwxyz012345";
        let (args, stdin_json) = daemon_pair_stdin_args(key, Some("cm_abcdefgh"), false).unwrap();
        assert!(args.contains(&"--credential-stdin".to_string()));
        assert!(!args.iter().any(|arg| arg == "--machine-key" || arg.contains(key)));
        let parsed: serde_json::Value = serde_json::from_str(&stdin_json).unwrap();
        assert_eq!(parsed["type"], "machine-key");
        assert_eq!(parsed["machineKey"], key);
    }

    #[test]
    fn command_result_serializes_receipt_machine_id_and_reconnect_validates_owner() {
        let with_id = serde_json::to_value(CommandResult::started(
            "This computer is connected.",
            Some("cm_receipt01".to_string()),
            Some(crate::daemon_coordinator::DaemonStartupBootTiming {
                path_refresh_ms: 38,
                path_source: crate::daemon_coordinator::DaemonStartupBootPathSource::Reg,
                discovery_total_ms: 520,
                healthy_count: 2,
                slowest_probe_id: crate::daemon_coordinator::DaemonStartupBootProbeId::Claude,
                slowest_probe_ms: 490,
            }),
        ))
        .unwrap();
        assert_eq!(
            with_id,
            serde_json::json!({
                "status": "started",
                "success": true,
                "busy": false,
                "message": "This computer is connected.",
                "machineId": "cm_receipt01",
                "credentialDelivered": false,
                "bootTiming": {
                    "pathRefreshMs": 38,
                    "pathSource": "reg",
                    "discoveryTotalMs": 520,
                    "healthyCount": 2,
                    "slowestProbeId": "claude",
                    "slowestProbeMs": 490,
                },
            })
        );

        let busy = serde_json::to_value(CommandResult::busy(
            "A connection request is already in progress.",
        ))
        .unwrap();
        assert_eq!(busy["status"], "busy");
        assert_eq!(busy["busy"], true);
        assert_eq!(busy["success"], false);

        let failed = serde_json::to_value(CommandResult::failed(
            "failed",
            Some("runtime_launch".to_string()),
            true,
        ))
        .unwrap();
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["failureStage"], "runtime_launch");
        assert_eq!(failed["credentialDelivered"], true);

        // Strict no-replay invariant: spawn failure has spawned=false & credential_delivered=false,
        // while post-spawn timeout/failure has spawned=true & credential_delivered=true when stdin payload existed.
        let missing_err = spawn_detached_managed_process_detailed(
            std::path::Path::new("/nonexistent/alook-test-binary-missing"),
            &[],
            &[],
            Some("{\"machineKey\":\"cmt_test\"}".to_string()),
            Duration::from_millis(200),
            "timed out".to_string(),
        )
        .unwrap_err();
        assert!(!missing_err.spawned);
        assert!(!missing_err.credential_delivered);

        #[cfg(unix)]
        {
            let timeout_err = spawn_detached_managed_process_detailed(
                std::path::Path::new("/bin/sh"),
                &["-c".into(), "sleep 5".into()],
                &[],
                Some("{\"machineKey\":\"cmt_test\"}".to_string()),
                Duration::from_millis(80),
                "timed out".to_string(),
            )
            .unwrap_err();
            assert!(timeout_err.spawned);
            assert!(timeout_err.credential_delivered);
        }
        assert!(failed.get("machineId").is_none());
        assert!(failed.get("bootTiming").is_none());
        assert_eq!(failed["failureStage"], "runtime_launch");
        assert_eq!(failed["credentialDelivered"], true);
    }
}
