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
const STAGE2_PATH_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(4);

#[cfg(desktop)]
const WINDOWS_REG_DISCOVERY_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(desktop)]
const MAX_WINDOWS_PATH_ENTRIES: usize = 256;

#[cfg(all(desktop, windows))]
const WINDOWS_REG_MAX_VALUES: u32 = 512;

#[cfg(all(desktop, windows))]
const WINDOWS_REG_MAX_NAME_CHARS: usize = 4096;

#[cfg(all(desktop, windows))]
const WINDOWS_REG_MAX_DATA_BYTES: usize = 64 * 1024;

#[cfg(desktop)]
const PIPE_DRAIN_AFTER_EXIT_TIMEOUT: Duration = Duration::from_millis(500);

#[cfg(desktop)]
const MAX_CAPTURED_PIPE_BYTES: usize = 1024 * 1024 + 1;

#[cfg(desktop)]
const MAX_ETC_PATHS_FILE_BYTES: u64 = 16 * 1024;

#[cfg(desktop)]
const MAX_ETC_PATHS_D_FILES: usize = 64;

#[cfg(desktop)]
const MAX_FALLBACK_PATH_ENTRIES: usize = 128;

#[cfg(desktop)]
const SHELL_ENV_TIMEOUT_SENTINEL: &str = "__alook_shell_env_timeout__";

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
    pub error_code: Option<String>,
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
fn error_code_for_pair_stage(stage: Option<&str>) -> &'static str {
    match stage {
        Some("data_dir_unavailable") => "data_dir_unavailable",
        Some("account_changed") => "account_switched",
        Some(s) if s.contains("timeout") => "pair_timeout",
        _ => "daemon_pair_failed",
    }
}

#[cfg(desktop)]
impl CommandResult {
    #[allow(clippy::too_many_arguments)]
    fn new(
        status: &str,
        success: bool,
        busy: bool,
        message: impl Into<String>,
        error_code: Option<String>,
        machine_id: Option<String>,
        boot_timing: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
        failure_stage: Option<String>,
        credential_delivered: bool,
    ) -> Self {
        Self {
            status: status.into(),
            success,
            busy,
            message: message.into(),
            error_code,
            machine_id,
            boot_timing,
            failure_stage,
            credential_delivered,
        }
    }
    fn started(
        msg: impl Into<String>,
        id: Option<String>,
        bt: Option<crate::daemon_coordinator::DaemonStartupBootTiming>,
    ) -> Self {
        Self::new("started", true, false, msg, None, id, bt, None, false)
    }
    fn busy(msg: impl Into<String>) -> Self {
        Self::new(
            "busy",
            false,
            true,
            msg,
            Some("daemon_busy".into()),
            None,
            None,
            Some("busy".into()),
            false,
        )
    }
    fn cancelled(msg: impl Into<String>) -> Self {
        Self::new(
            "cancelled",
            false,
            false,
            msg,
            Some("cancelled".into()),
            None,
            None,
            Some("cancelled".into()),
            false,
        )
    }
    fn failed(msg: impl Into<String>, stage: Option<String>, delivered: bool) -> Self {
        let code = error_code_for_pair_stage(stage.as_deref()).to_string();
        Self::new("failed", false, false, msg, Some(code), None, None, stage, delivered)
    }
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
}

#[cfg(desktop)]
fn executable_for_platform(command: &str, is_windows: bool) -> String {
    if is_windows && command == "pnpm" {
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
    pub(crate) exit_code: Option<i32>,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}

#[cfg(desktop)]
const PIPE_JOIN_AFTER_KILL_TIMEOUT: Duration = Duration::from_millis(300);

#[cfg(desktop)]
struct CapturedPipe {
    buf: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    handle: std::thread::JoinHandle<()>,
}

#[cfg(desktop)]
fn join_pipe_bounded(handle: std::thread::JoinHandle<()>, budget: Duration) {
    let deadline = Instant::now() + budget;
    while !handle.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    if handle.is_finished() {
        let _ = handle.join();
    }
}

#[cfg(desktop)]
fn snapshot_pipe_bytes(buf: &std::sync::Arc<std::sync::Mutex<Vec<u8>>>) -> Vec<u8> {
    buf.lock().map(|guard| guard.clone()).unwrap_or_default()
}

#[cfg(desktop)]
pub(crate) type LineCallback = Box<dyn FnMut(&str) + Send>;

#[cfg(desktop)]
fn read_process_pipe<R: Read + Send + 'static>(pipe: R) -> CapturedPipe {
    read_process_pipe_with_lines(pipe, None)
}

#[cfg(desktop)]
fn read_process_pipe_with_lines<R: Read + Send + 'static>(
    mut pipe: R,
    mut on_line: Option<LineCallback>,
) -> CapturedPipe {
    let buf = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let buf_clone = std::sync::Arc::clone(&buf);
    let handle = std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        let mut total = 0usize;
        let mut line_buf = Vec::<u8>::new();
        while total < MAX_CAPTURED_PIPE_BYTES {
            let max_read = (MAX_CAPTURED_PIPE_BYTES - total).min(chunk.len());
            match pipe.read(&mut chunk[..max_read]) {
                Ok(0) => break,
                Ok(n) => {
                    let slice = &chunk[..n];
                    if let Ok(mut guard) = buf_clone.lock() {
                        guard.extend_from_slice(slice);
                    }
                    if let Some(cb) = on_line.as_mut() {
                        for &b in slice {
                            if b == b'\n' {
                                let line = String::from_utf8_lossy(&line_buf);
                                cb(line.trim_end_matches('\r'));
                                line_buf.clear();
                            } else if line_buf.len() < 4096 {
                                line_buf.push(b);
                            }
                        }
                    }
                    total += n;
                }
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        if !line_buf.is_empty() {
            if let Some(cb) = on_line.as_mut() {
                let line = String::from_utf8_lossy(&line_buf);
                cb(line.trim_end_matches('\r'));
            }
        }
    });
    CapturedPipe { buf, handle }
}

#[cfg(desktop)]
#[allow(clippy::disallowed_methods)]
pub(crate) fn run_process_with_stdin_timeout(
    mut command: Command,
    stdin_payload: Option<zeroize::Zeroizing<String>>,
    timeout: Duration,
    timeout_message: String,
    on_stdout_line: Option<LineCallback>,
) -> Result<DaemonOutput, String> {
    use std::io::Write;

    command
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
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
        .map(|pipe| read_process_pipe_with_lines(pipe, on_stdout_line))
        .ok_or("failed to capture process stdout")?;
    let stderr = child
        .inner()
        .stderr
        .take()
        .map(read_process_pipe)
        .ok_or("failed to capture process stderr")?;
    let stdin_writer = stdin_payload.and_then(|secret| {
        child.inner().stdin.take().map(|mut stdin| {
            std::thread::spawn(move || {
                let _ = stdin.write_all(secret.as_bytes());
                let _ = stdin.flush();
            })
        })
    });
    let deadline = Instant::now() + timeout;

    let mut status = None;
    let mut exit_drain_deadline: Option<Instant> = None;
    loop {
        if status.is_none() {
            status = child.try_wait().map_err(|error| error.to_string())?;
            if status.is_some() {
                exit_drain_deadline = Some(Instant::now() + PIPE_DRAIN_AFTER_EXIT_TIMEOUT);
            }
        }
        if status.is_some() && stdout.handle.is_finished() && stderr.handle.is_finished() {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(writer) = stdin_writer {
                join_pipe_bounded(writer, PIPE_JOIN_AFTER_KILL_TIMEOUT);
            }
            join_pipe_bounded(stdout.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
            join_pipe_bounded(stderr.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
            return Err(timeout_message);
        }
        if let Some(drain_deadline) = exit_drain_deadline {
            if now >= drain_deadline {
                // Child exited cleanly, but a leaked or setsid grandchild still holds stdout/stderr open.
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let stdout_buf = stdout.buf;
    let stderr_buf = stderr.buf;
    if let Some(writer) = stdin_writer {
        join_pipe_bounded(writer, PIPE_JOIN_AFTER_KILL_TIMEOUT);
    }
    join_pipe_bounded(stdout.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
    join_pipe_bounded(stderr.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
    let stdout_bytes = snapshot_pipe_bytes(&stdout_buf);
    let stderr_bytes = snapshot_pipe_bytes(&stderr_buf);
    Ok(DaemonOutput {
        success: status.is_some_and(|status| status.success()),
        exit_code: status.and_then(|status| status.code()),
        stdout: String::from_utf8_lossy(&stdout_bytes).trim().to_string(),
        stderr: String::from_utf8_lossy(&stderr_bytes).trim().to_string(),
    })
}

#[cfg(desktop)]
fn run_process_with_timeout(
    command: Command,
    timeout: Duration,
    timeout_message: String,
) -> Result<DaemonOutput, String> {
    run_process_with_stdin_timeout(command, None, timeout, timeout_message, None)
}

#[cfg(desktop)]
pub(crate) async fn run_process_with_stdin(
    command: Command,
    stdin_payload: Option<zeroize::Zeroizing<String>>,
    timeout: Duration,
    timeout_message: String,
    on_stdout_line: Option<LineCallback>,
) -> Result<DaemonOutput, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_process_with_stdin_timeout(
            command,
            stdin_payload,
            timeout,
            timeout_message,
            on_stdout_line,
        )
    })
    .await
    .map_err(|error| error.to_string())?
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
    if value.is_empty() || value.contains(['\r', '\n', '\0']) {
        return None;
    }
    let paths: Vec<PathBuf> = std::env::split_paths(value)
        .filter(|path| path.is_absolute())
        .collect();
    if paths.is_empty() {
        return None;
    }
    std::env::join_paths(&paths).ok()?.into_string().ok()
}

#[cfg(desktop)]
const ENV_MARKER: &str = "__ALOOK_ENV_V1__";

#[cfg(desktop)]
fn parse_shell_environment(
    stdout: &str,
    is_windows: bool,
) -> Result<Vec<(String, String)>, &'static str> {
    if stdout.len() > 1024 * 1024 {
        return Err("shell_env_parse_too_large");
    }
    let marker = if is_windows {
        ENV_MARKER.to_string()
    } else {
        format!("{ENV_MARKER}\0")
    };
    let (_, data) = stdout
        .rsplit_once(&marker)
        .ok_or("shell_env_parse_marker_missing")?;
    let mut entries: Vec<(String, String)> = if is_windows {
        let values: std::collections::BTreeMap<String, String> =
            serde_json::from_str(data).map_err(|_| "shell_env_parse_entry_invalid")?;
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
                    .ok_or("shell_env_parse_entry_invalid")
            })
            .collect::<Result<Vec<_>, _>>()?
    };
    if entries
        .iter()
        .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
    {
        return Err("shell_env_parse_entry_invalid");
    }
    let home_key = if is_windows { "USERPROFILE" } else { "HOME" };
    if !entries
        .iter()
        .any(|(key, value)| key == home_key && !value.is_empty())
    {
        return Err("shell_env_parse_home_missing");
    }
    let Some(path_entry) = entries.iter_mut().find(|(key, _)| key == "PATH") else {
        return Err("shell_env_parse_path_invalid");
    };
    let Some(sanitized_path) = parse_shell_path(&path_entry.1) else {
        return Err("shell_env_parse_path_invalid");
    };
    path_entry.1 = sanitized_path;
    Ok(entries)
}

#[cfg(desktop)]
fn valid_shell_path(value: &str) -> bool {
    !value.is_empty() && value.lines().count() == 1 && PathBuf::from(value).is_absolute()
}

#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ShellEnvResolution {
    Full(Vec<(String, String)>),
    Degraded {
        env: Vec<(String, String)>,
        reason: String,
    },
    Unavailable {
        reason: String,
    },
}

#[cfg(desktop)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UnixShellFamily {
    Posix,
    Fish,
    Other,
}

#[cfg(desktop)]
fn classify_unix_shell(shell_path: &str) -> UnixShellFamily {
    let basename = PathBuf::from(shell_path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match basename.as_str() {
        "sh" | "bash" | "zsh" | "dash" | "ksh" | "mksh" | "ash" => UnixShellFamily::Posix,
        "fish" => UnixShellFamily::Fish,
        _ => UnixShellFamily::Other,
    }
}

#[cfg(desktop)]
fn default_unix_shell() -> &'static str {
    if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    }
}

#[cfg(all(desktop, test))]
fn shell_environment_command_for(environment: Vec<(String, String)>) -> Command {
    shell_environment_command_for_mode(environment, true)
}

#[cfg(desktop)]
fn shell_environment_command_for_mode(
    environment: Vec<(String, String)>,
    interactive: bool,
) -> Command {
    let allowed = [
        "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG",
        "LC_ALL", "LC_CTYPE", "TZ", "TERM", "ZDOTDIR", "XDG_CONFIG_HOME",
        "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
        "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK",
    ];
    let baseline: Vec<_> = environment
        .iter()
        .cloned()
        .filter(|(key, _)| allowed.contains(&key.to_uppercase().as_str()))
        .collect();
    let shell = environment
        .iter()
        .find(|(key, value)| key == "SHELL" && valid_shell_path(value))
        .map(|(_, value)| value.clone())
        .unwrap_or_else(|| "/bin/sh".to_string());
    let family = classify_unix_shell(&shell);
    let mut command = Command::new(&shell);
    command
        .env_clear()
        .envs(baseline)
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
    if family == UnixShellFamily::Fish {
        let script = "/usr/bin/printf '__ALOOK_ENV_V1__\\000'; exec /usr/bin/env -0";
        if interactive {
            command.args(["-l", "-i", "-c", script]);
        } else {
            command.args(["-l", "-c", script]);
        }
    } else {
        #[cfg(unix)]
        if interactive {
            use std::os::unix::process::CommandExt;
            let name = PathBuf::from(command.get_program())
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            command.arg0(format!("-{name}"));
        }
        command.args([
            if interactive { "-ic" } else { "-lc" },
            "command -p printf '__ALOOK_ENV_V1__\\000'; exec /usr/bin/env -0",
        ]);
    }
    command
}

#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
struct WindowsRegEnvValue {
    name: String,
    value: String,
    expandable: bool,
}

#[cfg(desktop)]
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct WindowsRegistryEnvSnapshot {
    machine: Vec<WindowsRegEnvValue>,
    user: Vec<WindowsRegEnvValue>,
}

#[cfg(desktop)]
const WINDOWS_PINNED_LOGIN_KEYS: &[&str] = &[
    "USERNAME", "USERDOMAIN", "USERPROFILE", "HOMEDRIVE",
    "HOMEPATH", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT",
];

#[cfg(desktop)]
fn is_safe_windows_drive_path(raw: &str) -> bool {
    if raw.is_empty() || raw.contains(['\0', '\r', '\n']) {
        return false;
    }
    if raw.starts_with(r"\\") || raw.starts_with("//") {
        return false;
    }
    let bytes = raw.as_bytes();
    bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/')
}

#[cfg(desktop)]
fn normalize_windows_path_dedup_key(entry: &str) -> String {
    let mut normalized = entry.replace('/', "\\").to_ascii_lowercase();
    while normalized.len() > 3 && normalized.ends_with('\\') {
        normalized.pop();
    }
    normalized
}

#[cfg(desktop)]
fn expand_windows_env_vars(raw: &str, env: &std::collections::BTreeMap<String, String>) -> String {
    let mut current = raw.to_string();
    for _ in 0..4 {
        let mut next = String::with_capacity(current.len());
        let mut changed = false;
        let mut rest = current.as_str();
        while let Some(start) = rest.find('%') {
            next.push_str(&rest[..start]);
            let after_start = &rest[start + 1..];
            if let Some(end) = after_start.find('%') {
                let var_name = &after_start[..end];
                if !var_name.is_empty()
                    && var_name.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'(' | b')' | b'-' | b'.' | b' ')
                    })
                {
                    if let Some(val) = env.get(&var_name.to_ascii_uppercase()) {
                        next.push_str(val);
                        changed = true;
                        rest = &after_start[end + 1..];
                        continue;
                    }
                }
                next.push('%');
                next.push_str(var_name);
                next.push('%');
                rest = &after_start[end + 1..];
            } else {
                next.push('%');
                next.push_str(after_start);
                rest = "";
            }
        }
        next.push_str(rest);
        current = next;
        if !changed || current.len() > 64 * 1024 {
            break;
        }
    }
    current
}

#[cfg(desktop)]
fn sanitize_windows_path_segments<'a>(segments: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let mut seen = std::collections::HashSet::<String>::new();
    let mut out = Vec::<String>::new();
    for segment in segments {
        for raw_entry in segment.split(';') {
            if out.len() >= MAX_WINDOWS_PATH_ENTRIES {
                break;
            }
            let trimmed = raw_entry.trim();
            let unquoted = trimmed
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .map(str::trim)
                .unwrap_or(trimmed);
            if !is_safe_windows_drive_path(unquoted) {
                continue;
            }
            let dedup_key = normalize_windows_path_dedup_key(unquoted);
            if seen.insert(dedup_key) {
                out.push(unquoted.to_string());
            }
        }
    }
    (!out.is_empty()).then(|| out.join(";"))
}

#[cfg(desktop)]
fn merge_windows_registry_environment(
    base_env: &[(String, String)],
    snapshot: &WindowsRegistryEnvSnapshot,
) -> Result<Vec<(String, String)>, &'static str> {
    let mut env = std::collections::BTreeMap::<String, String>::new();
    let mut pinned = std::collections::BTreeMap::<String, String>::new();
    let mut inherited_path = String::new();

    for (key, value) in base_env {
        if key.is_empty() || key.contains(['=', '\0']) || value.contains('\0') {
            continue;
        }
        let upper = key.to_ascii_uppercase();
        if upper == "PATH" {
            inherited_path = value.clone();
            continue;
        }
        if WINDOWS_PINNED_LOGIN_KEYS.contains(&upper.as_str()) && !value.trim().is_empty() {
            pinned.insert(upper.clone(), value.clone());
        }
        env.insert(upper, value.clone());
    }

    let mut machine_path_raw: Option<String> = None;
    let mut user_path_raw: Option<String> = None;
    let mut expandable_keys = std::collections::BTreeSet::<String>::new();

    for (is_user, entries) in [(false, &snapshot.machine), (true, &snapshot.user)] {
        for item in entries {
            if item.name.is_empty() || item.name.contains(['=', '\0']) || item.value.contains('\0') {
                continue;
            }
            let upper = item.name.to_ascii_uppercase();
            if upper == "PATH" {
                if is_user {
                    user_path_raw = Some(item.value.clone());
                } else {
                    machine_path_raw = Some(item.value.clone());
                }
                continue;
            }
            env.insert(upper.clone(), item.value.clone());
            if item.expandable {
                expandable_keys.insert(upper);
            } else {
                expandable_keys.remove(&upper);
            }
        }
    }

    for (key, value) in pinned {
        expandable_keys.remove(&key);
        env.insert(key, value);
    }

    let snapshot_for_expand = env.clone();
    for key in expandable_keys {
        if let Some(raw) = snapshot_for_expand.get(&key) {
            let expanded = expand_windows_env_vars(raw, &snapshot_for_expand);
            env.insert(key, expanded);
        }
    }

    if !env
        .get("USERPROFILE")
        .is_some_and(|v| !v.trim().is_empty())
    {
        return Err("shell_env_parse_home_missing");
    }

    let expanded_machine = machine_path_raw
        .as_deref()
        .map(|raw| expand_windows_env_vars(raw, &env))
        .unwrap_or_default();
    let expanded_user = user_path_raw
        .as_deref()
        .map(|raw| expand_windows_env_vars(raw, &env))
        .unwrap_or_default();

    // Registry hives must yield at least one valid drive-letter PATH entry; otherwise degrade cleanly.
    if sanitize_windows_path_segments([expanded_machine.as_str(), expanded_user.as_str()]).is_none()
    {
        return Err("shell_env_parse_path_invalid");
    }

    let expanded_inherited = expand_windows_env_vars(&inherited_path, &env);
    let sanitized_path = sanitize_windows_path_segments([
        expanded_machine.as_str(),
        expanded_user.as_str(),
        expanded_inherited.as_str(),
    ])
    .ok_or("shell_env_parse_path_invalid")?;

    env.insert("PATH".to_string(), sanitized_path);
    Ok(env.into_iter().collect())
}

#[cfg(desktop)]
fn synthesize_windows_fallback_environment(
    base_env: &[(String, String)],
) -> Option<Vec<(String, String)>> {
    let mut env = std::collections::BTreeMap::<String, String>::new();
    let mut inherited_path = String::new();
    for (key, value) in base_env {
        if key.is_empty() || key.contains(['=', '\0']) || value.contains('\0') {
            continue;
        }
        let upper = key.to_ascii_uppercase();
        if upper == "PATH" {
            inherited_path = value.clone();
            continue;
        }
        env.insert(upper, value.clone());
    }

    let user_profile = env
        .get("USERPROFILE")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())?;
    let system_root = env
        .get("SYSTEMROOT")
        .or_else(|| env.get("WINDIR"))
        .map(|v| v.trim().trim_end_matches(['\\', '/']).to_string())
        .filter(|v| is_safe_windows_drive_path(v))
        .unwrap_or_else(|| r"C:\Windows".to_string());
    let program_files = env
        .get("PROGRAMFILES")
        .map(|v| v.trim().trim_end_matches(['\\', '/']).to_string())
        .filter(|v| is_safe_windows_drive_path(v))
        .unwrap_or_else(|| r"C:\Program Files".to_string());

    let mut standard_dirs = vec![
        format!(r"{system_root}\System32"),
        system_root,
        format!(r"{program_files}\nodejs"),
    ];
    if let Some(appdata) = env
        .get("APPDATA")
        .map(|v| v.trim().trim_end_matches(['\\', '/']))
        .filter(|v| is_safe_windows_drive_path(v))
    {
        standard_dirs.push(format!(r"{appdata}\npm"));
    }
    let trimmed_profile = user_profile.trim_end_matches(['\\', '/']);
    if is_safe_windows_drive_path(trimmed_profile) {
        standard_dirs.push(format!(r"{trimmed_profile}\.local\bin"));
        standard_dirs.push(format!(r"{trimmed_profile}\.volta\bin"));
    }
    if let Some(local_appdata) = env
        .get("LOCALAPPDATA")
        .map(|v| v.trim().trim_end_matches(['\\', '/']))
        .filter(|v| is_safe_windows_drive_path(v))
    {
        standard_dirs.push(format!(r"{local_appdata}\Volta\bin"));
    }

    let expanded_inherited = expand_windows_env_vars(&inherited_path, &env);
    let mut segments = Vec::with_capacity(1 + standard_dirs.len());
    segments.push(expanded_inherited.as_str());
    for dir in &standard_dirs {
        segments.push(dir.as_str());
    }
    let valid_path = sanitize_windows_path_segments(segments)?;
    env.insert("PATH".to_string(), valid_path);
    Some(env.into_iter().collect())
}

#[cfg(desktop)]
fn resolve_windows_environment_detailed_with(
    base_env: Vec<(String, String)>,
    reg_result: Result<WindowsRegistryEnvSnapshot, &'static str>,
) -> ShellEnvResolution {
    match reg_result.and_then(|snap| merge_windows_registry_environment(&base_env, &snap)) {
        Ok(env) => ShellEnvResolution::Full(env),
        Err(reason) => match synthesize_windows_fallback_environment(&base_env) {
            Some(env) => ShellEnvResolution::Degraded {
                env,
                reason: reason.to_string(),
            },
            None => ShellEnvResolution::Unavailable {
                reason: reason.to_string(),
            },
        },
    }
}

#[cfg(all(desktop, windows))]
fn read_windows_registry_hive(
    root: windows::Win32::System::Registry::HKEY,
    subkey: &str,
    missing_ok: bool,
) -> Result<Vec<WindowsRegEnvValue>, &'static str> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS,
    };
    use windows::Win32::System::Registry::{
        RegCloseKey, RegEnumValueW, RegOpenKeyExW, HKEY, KEY_READ, REG_EXPAND_SZ, REG_SZ,
    };

    struct RegKeyGuard(HKEY);
    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    let wide_subkey: Vec<u16> = subkey.encode_utf16().chain(std::iter::once(0)).collect();
    let mut hkey = HKEY::default();
    let open_err = unsafe {
        RegOpenKeyExW(root, PCWSTR(wide_subkey.as_ptr()), Some(0), KEY_READ, &mut hkey)
    };
    if open_err == ERROR_FILE_NOT_FOUND && missing_ok {
        return Ok(Vec::new());
    }
    if open_err != ERROR_SUCCESS {
        return Err("shell_env_parse_failed");
    }
    let guard = RegKeyGuard(hkey);

    let mut out = Vec::new();
    let mut name_buf = vec![0u16; 512];
    let mut data_buf = vec![0u8; 8192];

    for idx in 0..WINDOWS_REG_MAX_VALUES {
        let mut attempts = 0u8;
        let (name_len, val_type, data_len) = loop {
            let mut nlen = name_buf.len() as u32;
            let mut vtype = 0u32;
            let mut dlen = data_buf.len() as u32;
            let status = unsafe {
                RegEnumValueW(
                    guard.0, idx, Some(PWSTR(name_buf.as_mut_ptr())), &mut nlen,
                    None, Some(&mut vtype), Some(data_buf.as_mut_ptr()), Some(&mut dlen),
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                return Ok(out);
            }
            if status == ERROR_MORE_DATA && attempts == 0 {
                attempts += 1;
                if dlen as usize > WINDOWS_REG_MAX_DATA_BYTES
                    || nlen as usize >= WINDOWS_REG_MAX_NAME_CHARS
                {
                    break (0, 0, 0);
                }
                if dlen as usize > data_buf.len() {
                    data_buf.resize(dlen as usize, 0);
                }
                if nlen as usize + 1 > name_buf.len() {
                    name_buf.resize((nlen as usize + 1).min(WINDOWS_REG_MAX_NAME_CHARS), 0);
                }
                continue;
            }
            if status != ERROR_SUCCESS {
                break (0, 0, 0);
            }
            break (nlen as usize, vtype, dlen as usize);
        };

        if name_len == 0 || (val_type != REG_SZ.0 && val_type != REG_EXPAND_SZ.0) {
            continue;
        }
        let name = String::from_utf16_lossy(&name_buf[..name_len.min(name_buf.len())]);
        if name.is_empty() || name.contains(['=', '\0']) {
            continue;
        }
        let byte_len = data_len.min(data_buf.len());
        let mut units: Vec<u16> = data_buf[..byte_len]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        while units.last() == Some(&0) {
            units.pop();
        }
        let value = String::from_utf16_lossy(&units);
        if value.contains('\0') {
            continue;
        }
        out.push(WindowsRegEnvValue {
            name,
            value,
            expandable: val_type == REG_EXPAND_SZ.0,
        });
    }

    Ok(out)
}

#[cfg(all(desktop, windows))]
fn read_windows_registry_hives_blocking() -> Result<WindowsRegistryEnvSnapshot, &'static str> {
    use windows::Win32::System::Registry::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
    let machine = read_windows_registry_hive(
        HKEY_LOCAL_MACHINE,
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        false,
    )?;
    let user = read_windows_registry_hive(HKEY_CURRENT_USER, "Environment", true)?;
    Ok(WindowsRegistryEnvSnapshot { machine, user })
}

#[cfg(all(desktop, not(windows)))]
fn read_windows_registry_hives_blocking() -> Result<WindowsRegistryEnvSnapshot, &'static str> {
    Err("shell_env_parse_failed")
}

#[cfg(desktop)]
async fn resolve_windows_environment_detailed(
    base_env: Vec<(String, String)>,
) -> ShellEnvResolution {
    let reg_result = match tokio::time::timeout(
        WINDOWS_REG_DISCOVERY_TIMEOUT,
        tauri::async_runtime::spawn_blocking(read_windows_registry_hives_blocking),
    )
    .await
    {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("shell_env_parse_failed"),
        Err(_) => Err("shell_env_timeout"),
    };
    resolve_windows_environment_detailed_with(base_env, reg_result)
}

#[cfg(desktop)]
fn read_bounded_paths_file(path: &std::path::Path) -> Vec<String> {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return Vec::new();
    };
    if meta.file_type().is_symlink() || !meta.file_type().is_file() || meta.len() > MAX_ETC_PATHS_FILE_BYTES {
        return Vec::new();
    }
    let Ok(file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let mut raw = Vec::new();
    if file.take(MAX_ETC_PATHS_FILE_BYTES + 1).read_to_end(&mut raw).is_err()
        || raw.len() as u64 > MAX_ETC_PATHS_FILE_BYTES
    {
        return Vec::new();
    }
    let Ok(text) = String::from_utf8(raw) else {
        return Vec::new();
    };
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter(|line| {
            !line.contains(['\0', '\r', '\n']) && std::path::Path::new(line).is_absolute()
        })
        .map(ToString::to_string)
        .collect()
}

#[cfg(desktop)]
fn synthesize_unix_fallback_environment_with_paths(
    base_env: &[(String, String)],
    etc_paths_file: Option<&std::path::Path>,
    etc_paths_dir: Option<&std::path::Path>,
) -> Option<Vec<(String, String)>> {
    let home = base_env
        .iter()
        .find(|(key, value)| key == "HOME" && !value.trim().is_empty())
        .map(|(_, value)| value.trim().to_string())?;
    let mut entries: Vec<PathBuf> = Vec::new();
    let mut push_path = |candidate: PathBuf| {
        if entries.len() >= MAX_FALLBACK_PATH_ENTRIES {
            return;
        }
        let Some(raw) = candidate.to_str() else {
            return;
        };
        if raw.is_empty()
            || raw.contains(['\0', '\r', '\n', ':'])
            || !candidate.is_absolute()
            || entries.iter().any(|existing| existing == &candidate)
        {
            return;
        }
        entries.push(candidate);
    };

    if let Some(existing_path) = base_env
        .iter()
        .find(|(key, _)| key == "PATH")
        .map(|(_, value)| value.as_str())
    {
        for dir in std::env::split_paths(existing_path) {
            push_path(dir);
        }
    }

    if let Some(paths_file) = etc_paths_file {
        for line in read_bounded_paths_file(paths_file) {
            push_path(PathBuf::from(line));
        }
    }

    if let Some(paths_dir) = etc_paths_dir {
        if let Ok(dir_meta) = std::fs::symlink_metadata(paths_dir) {
            if !dir_meta.file_type().is_symlink() && dir_meta.file_type().is_dir() {
                if let Ok(read_dir) = std::fs::read_dir(paths_dir) {
                    let mut files: Vec<PathBuf> = read_dir
                        .filter_map(|entry| entry.ok().map(|e| e.path()))
                        .collect();
                    files.sort();
                    for file_path in files.into_iter().take(MAX_ETC_PATHS_D_FILES) {
                        for line in read_bounded_paths_file(&file_path) {
                            push_path(PathBuf::from(line));
                        }
                    }
                }
            }
        }
    }

    for standard in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        push_path(PathBuf::from(standard));
    }

    if valid_shell_path(&home) {
        let home_path = PathBuf::from(&home);
        for rel in [
            ".local/bin",
            ".npm-global/bin",
            ".volta/bin",
            ".fnm/current/bin",
            ".local/share/mise/shims",
            ".asdf/shims",
        ] {
            push_path(home_path.join(rel));
        }
    }

    let joined = std::env::join_paths(&entries).ok()?;
    let joined_str = joined.to_str()?;
    let valid_path = parse_shell_path(joined_str)?;
    let mut env: Vec<(String, String)> = base_env
        .iter()
        .filter(|(key, _)| key != "PATH")
        .cloned()
        .collect();
    env.push(("PATH".to_string(), valid_path));
    Some(env)
}

#[cfg(desktop)]
async fn run_shell_probe_command(
    command: Command,
    timeout: Duration,
) -> Result<Vec<(String, String)>, &'static str> {
    let output = run_process(command, timeout, SHELL_ENV_TIMEOUT_SENTINEL.to_string())
        .await
        .map_err(|err| {
            if err == SHELL_ENV_TIMEOUT_SENTINEL {
                "shell_env_timeout"
            } else {
                "shell_env_spawn_failed"
            }
        })?;
    if !output.success {
        return Err("shell_env_exit_nonzero");
    }
    parse_shell_environment(&output.stdout, false)
}

#[cfg(desktop)]
async fn resolve_unix_environment_detailed_with(
    base_env: Vec<(String, String)>,
    user_shell: String,
    system_fallback_shell: &str,
    stage1_timeout: Duration,
    stage2_timeout: Duration,
    etc_paths_file: Option<PathBuf>,
    etc_paths_dir: Option<PathBuf>,
) -> ShellEnvResolution {
    let with_shell = |env: &[(String, String)], shell: &str| {
        let mut next: Vec<(String, String)> = env
            .iter()
            .filter(|(key, _)| key != "SHELL")
            .cloned()
            .collect();
        next.push(("SHELL".to_string(), shell.to_string()));
        next
    };

    let family = classify_unix_shell(&user_shell);
    let stage1_reason: &'static str = if family == UnixShellFamily::Other {
        "shell_env_non_posix_shell"
    } else {
        let cmd = shell_environment_command_for_mode(with_shell(&base_env, &user_shell), true);
        match run_shell_probe_command(cmd, stage1_timeout).await {
            Ok(env) => return ShellEnvResolution::Full(env),
            Err(reason) => reason,
        }
    };

    if matches!(family, UnixShellFamily::Posix | UnixShellFamily::Fish) {
        let cmd = shell_environment_command_for_mode(with_shell(&base_env, &user_shell), false);
        if let Ok(env) = run_shell_probe_command(cmd, stage2_timeout).await {
            return ShellEnvResolution::Degraded {
                env,
                reason: stage1_reason.to_string(),
            };
        }
    }

    if user_shell != system_fallback_shell {
        let cmd = shell_environment_command_for_mode(
            with_shell(&base_env, system_fallback_shell),
            false,
        );
        if let Ok(env) = run_shell_probe_command(cmd, stage2_timeout).await {
            return ShellEnvResolution::Degraded {
                env,
                reason: stage1_reason.to_string(),
            };
        }
    }

    let synthesized = tauri::async_runtime::spawn_blocking(move || {
        synthesize_unix_fallback_environment_with_paths(
            &base_env,
            etc_paths_file.as_deref(),
            etc_paths_dir.as_deref(),
        )
    })
    .await
    .ok()
    .flatten();

    match synthesized {
        Some(env) => ShellEnvResolution::Degraded {
            env,
            reason: stage1_reason.to_string(),
        },
        None => ShellEnvResolution::Unavailable {
            reason: stage1_reason.to_string(),
        },
    }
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
pub(crate) async fn resolve_environment_detailed() -> ShellEnvResolution {
    let environment: Vec<_> = std::env::vars().collect();
    if cfg!(windows) {
        return resolve_windows_environment_detailed(environment).await;
    }

    let shell = match environment
        .iter()
        .find(|(key, value)| key == "SHELL" && valid_shell_path(value))
        .map(|(_, value)| value.clone())
    {
        Some(shell) => shell,
        None => configured_login_shell(&environment)
            .await
            .unwrap_or_else(|_| default_unix_shell().to_string()),
    };
    let (etc_paths_file, etc_paths_dir) = if cfg!(target_os = "macos") {
        (
            Some(PathBuf::from("/etc/paths")),
            Some(PathBuf::from("/etc/paths.d")),
        )
    } else {
        (None, None)
    };
    resolve_unix_environment_detailed_with(
        environment,
        shell,
        default_unix_shell(),
        PATH_DISCOVERY_TIMEOUT,
        STAGE2_PATH_DISCOVERY_TIMEOUT,
        etc_paths_file,
        etc_paths_dir,
    )
    .await
}

#[cfg(desktop)]
pub(crate) async fn resolve_environment() -> Result<Vec<(String, String)>, String> {
    match resolve_environment_detailed().await {
        ShellEnvResolution::Full(env) | ShellEnvResolution::Degraded { env, .. } => Ok(env),
        ShellEnvResolution::Unavailable { reason } => Err(reason),
    }
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn verify_no_symlink_segments(
    base: &std::path::Path,
    segments: &[&str],
    require_exec: bool,
    allow_root: bool,
) -> Option<PathBuf> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    extern "C" {
        fn geteuid() -> u32;
    }
    let euid = unsafe { geteuid() };
    let uid_ok = |uid: u32| uid == euid || (allow_root && uid == 0);
    let base_meta = std::fs::symlink_metadata(base).ok()?;
    if base_meta.file_type().is_symlink()
        || !base_meta.file_type().is_dir()
        || !uid_ok(base_meta.uid())
    {
        return None;
    }
    let mut cur = base.to_path_buf();
    for (idx, seg) in segments.iter().enumerate() {
        cur.push(seg);
        let meta = std::fs::symlink_metadata(&cur).ok()?;
        if meta.file_type().is_symlink() || !uid_ok(meta.uid()) {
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
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HelperSigningPolicy<'a> {
    AllowUnsignedDev,
    RequireCodesign(&'a str),
    Reject,
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn is_valid_apple_team_id(value: &str) -> bool {
    value.len() == 10
        && value
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn macos_helper_signing_policy<'a>(
    dev_mode: bool,
    expected_team_id: &'a str,
) -> HelperSigningPolicy<'a> {
    let trimmed = expected_team_id.trim();
    if dev_mode {
        if trimmed.is_empty() {
            return HelperSigningPolicy::AllowUnsignedDev;
        }
        return if is_valid_apple_team_id(trimmed) {
            HelperSigningPolicy::RequireCodesign(trimmed)
        } else {
            HelperSigningPolicy::Reject
        };
    }
    if is_valid_apple_team_id(trimmed) {
        HelperSigningPolicy::RequireCodesign(trimmed)
    } else {
        HelperSigningPolicy::Reject
    }
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn build_macos_helper_codesign_requirement(team_id: &str) -> String {
    format!(
        "=anchor apple generic and identifier \"ai.alook.computer-use\" and certificate leaf[subject.OU] = \"{team_id}\""
    )
}

#[cfg(all(desktop, target_os = "macos"))]
fn codesign_line_has_hardened_runtime(line: &str) -> bool {
    if !line.starts_with("CodeDirectory ") {
        return false;
    }
    line.split_whitespace().any(|token| {
        let Some(rest) = token.strip_prefix("flags=") else {
            return false;
        };
        let Some(start) = rest.find('(') else {
            return false;
        };
        let Some(end) = rest[start + 1..].find(')') else {
            return false;
        };
        rest[start + 1..start + 1 + end]
            .split(',')
            .any(|flag| flag.trim() == "runtime")
    })
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn verify_codesign_identity_output(
    codesign_dvvv_output: &str,
    expected_identifier: &str,
    expected_team_id: &str,
) -> bool {
    if !is_valid_apple_team_id(expected_team_id) {
        return false;
    }
    let mut saw_id = false;
    let mut saw_team = false;
    let mut saw_runtime = false;
    for raw_line in codesign_dvvv_output.lines() {
        let line = raw_line.trim();
        if line == "Signature=adhoc" || line == "TeamIdentifier=not set" {
            return false;
        }
        if line == format!("Identifier={expected_identifier}") {
            saw_id = true;
        } else if line == format!("TeamIdentifier={expected_team_id}") {
            saw_team = true;
        } else if codesign_line_has_hardened_runtime(line) {
            saw_runtime = true;
        }
    }
    saw_id && saw_team && saw_runtime
}

#[cfg(all(desktop, target_os = "macos"))]
fn verify_macos_helper_codesign(helper_app: &std::path::Path, expected_team_id: &str) -> bool {
    if !is_valid_apple_team_id(expected_team_id) {
        return false;
    }
    let requirement = build_macos_helper_codesign_requirement(expected_team_id);
    let mut verify_cmd = Command::new("/usr/bin/codesign");
    verify_cmd.args(["--verify", "--deep", "--strict", "-R", &requirement]);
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
pub(crate) fn verify_macos_helper_app_if_required(helper_app: &std::path::Path) -> bool {
    let expected_team_id = option_env!("ALOOK_APPLE_TEAM_ID").unwrap_or("");
    match macos_helper_signing_policy(crate::app_origin::is_dev_mode(), expected_team_id) {
        HelperSigningPolicy::AllowUnsignedDev => true,
        HelperSigningPolicy::Reject => false,
        HelperSigningPolicy::RequireCodesign(team_id) => {
            verify_macos_helper_codesign(helper_app, team_id)
        }
    }
}

#[cfg(all(desktop, target_os = "macos"))]
fn resolve_bundled_computer_helper_with(
    current_exe: &std::path::Path,
    verify_app: impl FnOnce(&std::path::Path) -> bool,
) -> Option<PathBuf> {
    let contents_dir = current_exe.parent()?.parent()?;
    verify_no_symlink_segments(
        contents_dir,
        &["Helpers", "Alook Computer Use.app", "Contents", "Info.plist"],
        false,
        true,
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
        true,
    )?;
    let helper_app = contents_dir.join("Helpers").join("Alook Computer Use.app");
    if !verify_app(&helper_app) {
        return None;
    }
    Some(helper_bin)
}

#[cfg(all(desktop, target_os = "macos"))]
pub(crate) fn resolve_bundled_computer_helper(current_exe: &std::path::Path) -> Option<PathBuf> {
    resolve_bundled_computer_helper_with(current_exe, verify_macos_helper_app_if_required)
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
#[allow(clippy::disallowed_methods)]
pub(crate) fn spawn_detached_managed_process_detailed(
    program: &std::path::Path,
    args: &[std::ffi::OsString],
    env_entries: &[(String, String)],
    stdin_payload: Option<zeroize::Zeroizing<String>>,
    timeout: Duration,
    timeout_message: String,
) -> Result<DaemonOutput, ManagedProcessSpawnError> {
    use std::io::Write;

    let payload = stdin_payload;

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
            drop(payload);
            return Err(ManagedProcessSpawnError { message: err.to_string(), spawned: false, credential_delivered: false });
        }
    };

    let credential_delivered = payload.is_some();
    let post_err = |msg: String| ManagedProcessSpawnError { message: msg, spawned: true, credential_delivered };

    if let Some(secret) = payload {
        let write_res = if let Some(mut stdin) = child.stdin.take() {
            let res = stdin
                .write_all(secret.as_bytes())
                .and_then(|_| stdin.flush());
            drop(stdin);
            res
        } else {
            Err(std::io::Error::other("child stdin pipe unavailable"))
        };
        drop(secret);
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
    let mut exit_drain_deadline: Option<Instant> = None;
    loop {
        if status.is_none() {
            status = child.try_wait().map_err(|error| post_err(error.to_string()))?;
            if status.is_some() {
                exit_drain_deadline = Some(Instant::now() + PIPE_DRAIN_AFTER_EXIT_TIMEOUT);
            }
        }
        if status.is_some() && stdout.handle.is_finished() && stderr.handle.is_finished() {
            break;
        }
        let now = Instant::now();
        if now >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            join_pipe_bounded(stdout.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
            join_pipe_bounded(stderr.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
            return Err(post_err(timeout_message));
        }
        if let Some(drain_deadline) = exit_drain_deadline {
            if now >= drain_deadline {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(20));
    }

    let stdout_buf = stdout.buf;
    let stderr_buf = stderr.buf;
    join_pipe_bounded(stdout.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
    join_pipe_bounded(stderr.handle, PIPE_JOIN_AFTER_KILL_TIMEOUT);
    let stdout_bytes = snapshot_pipe_bytes(&stdout_buf);
    let stderr_bytes = snapshot_pipe_bytes(&stderr_buf);
    Ok(DaemonOutput {
        success: status.is_some_and(|s| s.success()),
        exit_code: status.and_then(|s| s.code()),
        stdout: String::from_utf8_lossy(&stdout_bytes).trim().to_string(),
        stderr: String::from_utf8_lossy(&stderr_bytes).trim().to_string(),
    })
}

#[cfg(desktop)]
pub(crate) fn spawn_detached_managed_process(
    program: &std::path::Path, args: &[std::ffi::OsString], env_entries: &[(String, String)],
    stdin_payload: Option<zeroize::Zeroizing<String>>, timeout: Duration, timeout_message: String,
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
        let helper = tauri::async_runtime::spawn_blocking(
            crate::computer_permissions::resolve_computer_helper,
        )
        .await
        .ok()
        .flatten();
        if let Some(helper) = helper {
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
pub(crate) fn valid_machine_key(machine_key: &str) -> bool {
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
    let Some(parsed_node) = crate::daemon_manifest::parse_loose_semver(&node_output) else {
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
    if !parsed_node.meets_floor(MIN_NODE_VERSION) {
        return DaemonRuntimeCapability {
            available: false,
            reason: Some(format!(
                "Node.js {node_output} is too old. Node.js 22.12 or newer is required; upgrade Node.js (which includes a compatible npm) or switch your default shell version (e.g. nvm, fnm, or volta) and try again."
            )),
            node_version,
        };
    }
    if let Err(reason) = package_manager {
        return DaemonRuntimeCapability {
            available: false,
            reason: Some(format!(
                "Node.js {node_output} is available, but {reason}. Install {package_manager_name} with Node.js and try again."
            )),
            node_version,
        };
    }
    DaemonRuntimeCapability {
        available: true,
        reason: None,
        node_version,
    }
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
pub(crate) fn build_machine_key_stdin_payload(
    machine_key: &str,
) -> Result<zeroize::Zeroizing<String>, String> {
    #[derive(Serialize)]
    struct StdinMachineKeyPayload<'a> {
        #[serde(rename = "type")]
        kind: &'static str,
        #[serde(rename = "machineKey")]
        machine_key: &'a str,
    }
    serde_json::to_string(&StdinMachineKeyPayload { kind: "machine-key", machine_key })
        .map(zeroize::Zeroizing::new)
        .map_err(|err| format!("failed serializing machine key payload: {err}"))
}

#[cfg(desktop)]
pub(crate) fn daemon_pair_stdin_args(
    machine_key: &str,
    machine_id: Option<&str>,
    is_debug: bool,
) -> Result<(Vec<String>, zeroize::Zeroizing<String>), String> {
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
    Ok((args, build_machine_key_stdin_payload(machine_key)?))
}

#[cfg(desktop)]
fn report_daemon_capability_telemetry(cap: &DaemonRuntimeCapability, started: Instant, env_failed: bool) {
    let code = (!cap.available).then_some(if env_failed { "env_probe_failed" } else if cap.node_version.is_none() { "node_missing" } else { "runtime_unsupported" });
    crate::native_telemetry::report_analytics_event("operation", "native.daemon_setup", "capability_probe", if cap.available { "node_ok" } else { "node_missing" }, if cap.available { "ok" } else { "error" }, code, Some(started.elapsed().as_millis() as u64));
}

#[cfg(desktop)]
fn map_daemon_ipc_error(message: impl Into<String>) -> crate::ipc_error::TauriCommandError {
    let msg = message.into();
    if msg == "untrusted_caller" {
        return crate::ipc_error::TauriCommandError::new("untrusted_caller", "Caller is not trusted");
    }
    let lower = msg.to_ascii_lowercase();
    let code = if let Some(acct_code) = crate::local_bridge::classify_active_account_error(&msg) {
        acct_code
    } else if msg == "Alook local data folder is unavailable." {
        "data_dir_unavailable"
    } else if lower.contains("timed out") {
        "pair_timeout"
    } else if lower.contains("machine key") || lower.contains("pair token") {
        "invalid_pair_token"
    } else if lower.contains("machine identity") || lower.contains("machine id") {
        "invalid_machine_id"
    } else {
        "daemon_pair_failed"
    };
    crate::ipc_error::TauriCommandError::new(code, msg)
}

#[cfg(desktop)]
fn classify_daemon_pair_telemetry(
    result: &Result<CommandResult, crate::ipc_error::TauriCommandError>,
) -> Option<(&'static str, Option<&str>)> {
    match result {
        Ok(cmd) if cmd.busy => None,
        Ok(cmd) if cmd.success => Some(("ok", None)),
        Ok(cmd) if cmd.status == "cancelled" => Some(("cancelled", None)),
        Ok(cmd) => {
            let c = cmd.failure_stage.as_deref().unwrap_or("pair_failed");
            Some((if c.contains("timeout") { "timeout" } else { "error" }, Some(c)))
        }
        Err(err) if err.code == "pair_timeout" || err.message.to_ascii_lowercase().contains("timed out") => {
            Some(("timeout", Some("pair_timeout")))
        }
        Err(_) => Some(("error", Some("pair_failed"))),
    }
}

#[cfg(desktop)]
fn report_daemon_pair_telemetry(
    result: &Result<CommandResult, crate::ipc_error::TauriCommandError>,
    started: Instant,
) {
    let Some((outcome, code)) = classify_daemon_pair_telemetry(result) else {
        return;
    };
    crate::native_telemetry::report_analytics_event("operation", "native.daemon_setup", "pair", "pair", outcome, code, Some(started.elapsed().as_millis() as u64));
}

#[cfg(desktop)]
#[tauri::command]
pub async fn daemon_runtime_capability(
    window: tauri::WebviewWindow,
) -> Result<DaemonRuntimeCapability, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window)?;
    let started = Instant::now();
    if !crate::app_origin::is_dev_mode() {
        let capability = crate::daemon_coordinator::resolve_daemon_runtime_capability().await;
        report_daemon_capability_telemetry(&capability, started, false);
        return Ok(capability);
    }
    let environment = match resolve_environment().await {
        Ok(environment) => environment,
        Err(reason) => {
            let capability = DaemonRuntimeCapability { available: false, reason: Some(reason), node_version: None };
            report_daemon_capability_telemetry(&capability, started, true);
            return Ok(capability);
        }
    };
    let package_manager = daemon_config().command;
    let (node, manager) = tokio::join!(
        probe_runtime_command("node", environment.clone()),
        probe_runtime_command(package_manager, environment),
    );
    let capability = evaluate_runtime_capability_for(node, manager, package_manager);
    report_daemon_capability_telemetry(&capability, started, false);
    Ok(capability)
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
) -> Result<CommandResult, crate::ipc_error::TauriCommandError> {
    daemon_pair_inner(
        window,
        machine_key,
        machine_id,
        expected_owner_user_id,
        auth_generation,
        coordinator,
    )
    .await
}

#[cfg(desktop)]
async fn daemon_pair_inner(
    window: tauri::WebviewWindow,
    machine_key: String,
    machine_id: Option<String>,
    expected_owner_user_id: Option<String>,
    auth_generation: Option<u64>,
    coordinator: tauri::State<'_, crate::daemon_coordinator::DaemonCoordinatorState>,
) -> Result<CommandResult, crate::ipc_error::TauriCommandError> {
    use zeroize::{Zeroize, Zeroizing};

    let machine_key = Zeroizing::new(machine_key);
    crate::native_command_guard::guard(&window)?;
    let (owner, auth_gen) = crate::local_bridge::require_matching_active_account_snapshot(
        expected_owner_user_id.as_deref(),
        auth_generation,
    )
    .map_err(map_daemon_ipc_error)?;
    let Some(_pair_guard) = DaemonPairGuard::acquire(&DAEMON_PAIR_IN_FLIGHT) else {
        return Ok(CommandResult::busy(
            "A connection request is already in progress.",
        ));
    };
    let started = Instant::now();
    let result = async {
    let (stdin_args, stdin_json) = daemon_pair_stdin_args(
        &machine_key,
        machine_id.as_deref(),
        crate::app_origin::is_dev_mode(),
    )?;

    let data_dir = crate::local_bridge::resolve_daemon_data_dir();
    let mut target_mode = crate::daemon_coordinator::DaemonLaunchTargetMode::FirstPair;
    if let Some(target_id) = machine_id.as_deref() {
        let Some(dir) = data_dir.as_deref() else {
            drop(machine_key);
            drop(stdin_json);
            return Err("Alook local data folder is unavailable.".to_string());
        };
        let (server_url, ws_url) = daemon_endpoints_for(crate::app_origin::is_dev_mode());
        match crate::daemon_local_machines::inspect_reconnect_local_ownership(
            dir, target_id, server_url, ws_url, &owner,
        )? {
            crate::daemon_local_machines::InspectReconnectOwnership::Absent => {
                target_mode = crate::daemon_coordinator::DaemonLaunchTargetMode::FirstPair;
            }
            crate::daemon_local_machines::InspectReconnectOwnership::Owned { install_source } => {
                target_mode = crate::daemon_coordinator::DaemonLaunchTargetMode::ExistingMachine {
                    install_source,
                };
            }
        }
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
        crate::daemon_local_machines::evict_recycled_ownership_files_with(
            dir,
            machine_id.as_deref(),
            crate::daemon_local_machines::raw_process_liveness,
            crate::daemon_local_machines::process_liveness,
        )?;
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
            Some(stdin_json),
            dir,
            machine_id.as_deref(),
            Some(&owner),
            Some(auth_gen),
            target_mode,
            Some(&coordinator),
        )
        .await;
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
    }.await;
    let mapped = result.map_err(map_daemon_ipc_error);
    report_daemon_pair_telemetry(&mapped, started);
    mapped
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;

    #[test]
    fn classifies_daemon_pair_telemetry_outcomes() {
        assert_eq!(classify_daemon_pair_telemetry(&Ok(CommandResult::busy("busy"))), None);
        assert_eq!(
            classify_daemon_pair_telemetry(&Ok(CommandResult::started("ok", None, None))),
            Some(("ok", None))
        );
        assert_eq!(
            classify_daemon_pair_telemetry(&Ok(CommandResult::cancelled("cancelled"))),
            Some(("cancelled", None))
        );
        assert_eq!(
            classify_daemon_pair_telemetry(&Ok(CommandResult::failed(
                "fail",
                Some("startup_timeout".into()),
                false,
            ))),
            Some(("timeout", Some("startup_timeout")))
        );
        assert_eq!(
            classify_daemon_pair_telemetry(&Ok(CommandResult::failed(
                "fail",
                Some("runtime_launch".into()),
                true,
            ))),
            Some(("error", Some("runtime_launch")))
        );
        assert_eq!(
            classify_daemon_pair_telemetry(&Err(map_daemon_ipc_error("command timed out"))),
            Some(("timeout", Some("pair_timeout")))
        );
        assert_eq!(
            classify_daemon_pair_telemetry(&Err(map_daemon_ipc_error("boom"))),
            Some(("error", Some("pair_failed")))
        );
        assert_eq!(
            map_daemon_ipc_error("active desktop account is required").code,
            "active_account_required"
        );
        assert_eq!(
            map_daemon_ipc_error("expected desktop account is required").code,
            "active_account_required"
        );
        assert_eq!(
            map_daemon_ipc_error("active desktop account changed").code,
            "account_switched"
        );
    }

    #[test]
    fn serializes_command_result_error_code_omitting_none_and_preserving_message() {
        let started = serde_json::to_value(CommandResult::started("Connected.", None, None)).unwrap();
        assert!(started.get("errorCode").is_none());
        assert_eq!(started["message"], "Connected.");

        let busy = serde_json::to_value(CommandResult::busy("Already pairing.")).unwrap();
        assert_eq!(busy["errorCode"], "daemon_busy");
        assert_eq!(busy["message"], "Already pairing.");

        let cancelled = serde_json::to_value(CommandResult::cancelled("Cancelled.")).unwrap();
        assert_eq!(cancelled["errorCode"], "cancelled");

        let timeout = serde_json::to_value(CommandResult::failed(
            "Timed out.",
            Some("startup_timeout".into()),
            false,
        ))
        .unwrap();
        assert_eq!(timeout["errorCode"], "pair_timeout");
        assert_eq!(timeout["message"], "Timed out.");
    }

    #[test]
    fn runtime_capability_enforces_minimum_node_and_pnpm_versions() {
        let ok_pnpm = || Ok("9.15.0".to_string());

        for old_node in ["v16.0.0", "v20.19.0", "v22.11.9", "v22.12.0-rc.1"] {
            let result = evaluate_runtime_capability_for(Ok(old_node.to_string()), ok_pnpm(), "pnpm");
            assert!(!result.available, "expected {old_node} to be rejected");
            assert_eq!(result.node_version.as_deref(), Some(old_node));
            let reason = result.reason.unwrap();
            assert!(reason.contains(old_node));
            assert!(reason.contains("22.12"));
        }

        for invalid_node in ["not-a-version", "", "v22.12", "v22.12.0\nextra"] {
            let result = evaluate_runtime_capability_for(Ok(invalid_node.to_string()), ok_pnpm(), "pnpm");
            assert!(!result.available, "expected {invalid_node:?} to be rejected");
            let reason = result.reason.unwrap();
            assert!(reason.contains("Could not verify the Node.js version"));
            assert!(reason.contains("22.12"));
        }

        for valid_node in ["v22.12.0", "v22.12.1", "v22.13.0-rc.1", "v24.14.1"] {
            let result = evaluate_runtime_capability_for(Ok(valid_node.to_string()), ok_pnpm(), "pnpm");
            assert!(result.available, "expected {valid_node} + pnpm to be accepted");
            assert!(result.reason.is_none());
            assert_eq!(result.node_version.as_deref(), Some(valid_node));
        }

        let missing_node = evaluate_runtime_capability_for(Err("node was not found".to_string()), ok_pnpm(), "pnpm");
        assert!(!missing_node.available);
        assert!(missing_node.reason.unwrap().contains("22.12"));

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

        let command = shell_environment_command_for(vec![(
            "SHELL".to_string(),
            "relative-shell".to_string(),
        )]);
        assert_eq!(command.get_program(), "/bin/sh");
    }

    #[test]
    fn daemon_config_selects_repository_dev_pnpm_command() {
        let debug = daemon_config();
        assert_eq!(debug.command, "pnpm");
        assert!(debug.base_args.is_empty());
        assert!(debug.cwd.is_some());
    }

    #[test]
    fn windows_uses_command_shims_for_pnpm() {
        assert_eq!(executable_for_platform("node", true), "node");
        assert_eq!(executable_for_platform("pnpm", true), "pnpm.cmd");
        assert_eq!(executable_for_platform("pnpm", false), "pnpm");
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
        let second = root.join("My App").join("bin");
        let expected = std::env::join_paths([&first, &second])
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(parse_shell_path(&expected).as_deref(), Some(expected.as_str()));

        let sep = if cfg!(windows) { ';' } else { ':' };
        let noisy = format!(
            "{sep}{}{sep}{sep}.{sep}./rel{sep}~/bin{sep}relative/dir{sep}{}{sep}",
            first.to_string_lossy(),
            second.to_string_lossy()
        );
        assert_eq!(parse_shell_path(&noisy).as_deref(), Some(expected.as_str()));

        assert!(parse_shell_path("").is_none());
        assert!(parse_shell_path("   ").is_none());
        assert!(parse_shell_path("banner\n/usr/bin").is_none());
        assert!(parse_shell_path("/usr/bin\r/bin").is_none());
        assert!(parse_shell_path("/usr/bin\0/bin").is_none());
        assert!(parse_shell_path("relative/bin").is_none());
        assert!(parse_shell_path(&format!(".{sep}./rel{sep}~/bin{sep}relative/bin")).is_none());
        assert!(parse_shell_path(&format!("{sep}{sep}{sep}")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn shell_environment_retains_non_path_multiline_exports_without_inherited_noise() {
        let parsed = parse_shell_environment(
            "banner\n__ALOOK_ENV_V1__\0PATH=:/usr/bin::.:./rel:~/bin:/Applications/My App/bin:\0HOME=/tmp/test\0SYNTHETIC=line1\n€€=$literal\0",
            false,
        )
        .unwrap();
        assert!(parsed.contains(&("SYNTHETIC".to_string(), "line1\n€€=$literal".to_string())));
        assert_eq!(
            parsed.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()),
            Some("/usr/bin:/Applications/My App/bin")
        );
        assert_eq!(
            parse_shell_environment("PATH=/usr/bin", false),
            Err("shell_env_parse_marker_missing")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0PATH=/bin\0BAD\0", false),
            Err("shell_env_parse_entry_invalid")
        );
    }

    #[test]
    fn parse_shell_environment_classifies_all_failure_reasons_and_sanitizes_path() {
        let oversized = format!("__ALOOK_ENV_V1__\0{}", "a".repeat(1024 * 1024 + 1));
        assert_eq!(
            parse_shell_environment(&oversized, false),
            Err("shell_env_parse_too_large")
        );

        assert_eq!(
            parse_shell_environment("no-marker-here", false),
            Err("shell_env_parse_marker_missing")
        );
        assert_eq!(
            parse_shell_environment("no-marker-here", true),
            Err("shell_env_parse_marker_missing")
        );

        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0HOME=/tmp\0PATH=/usr/bin\0NO_EQUALS\0", false),
            Err("shell_env_parse_entry_invalid")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0=empty_key\0HOME=/tmp\0PATH=/usr/bin\0", false),
            Err("shell_env_parse_entry_invalid")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__{not-json", true),
            Err("shell_env_parse_entry_invalid")
        );
        assert_eq!(
            parse_shell_environment(
                "__ALOOK_ENV_V1__{\"USERPROFILE\":\"C:\\\\Users\\\\alice\",\"PATH\":\"/usr/bin\\u0000\"}",
                true
            ),
            Err("shell_env_parse_entry_invalid")
        );

        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0PATH=/usr/bin\0", false),
            Err("shell_env_parse_home_missing")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0HOME=\0PATH=/usr/bin\0", false),
            Err("shell_env_parse_home_missing")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__{\"PATH\":\"/usr/bin\"}", true),
            Err("shell_env_parse_home_missing")
        );
        assert_eq!(
            parse_shell_environment(
                "__ALOOK_ENV_V1__{\"USERPROFILE\":\"\",\"PATH\":\"/usr/bin\"}",
                true
            ),
            Err("shell_env_parse_home_missing")
        );

        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0HOME=/tmp\0", false),
            Err("shell_env_parse_path_invalid")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0HOME=/tmp\0PATH=.:./rel:~/bin\0", false),
            Err("shell_env_parse_path_invalid")
        );
        assert_eq!(
            parse_shell_environment("__ALOOK_ENV_V1__\0HOME=/tmp\0PATH=/usr/bin\n/bin\0", false),
            Err("shell_env_parse_path_invalid")
        );
        assert_eq!(
            parse_shell_environment(
                "__ALOOK_ENV_V1__{\"USERPROFILE\":\"C:\\\\Users\\\\alice\"}",
                true
            ),
            Err("shell_env_parse_path_invalid")
        );

        let root = std::env::current_dir().unwrap();
        let abs_dir = root.join("Space Dir");
        let sep = if cfg!(windows) { ';' } else { ':' };
        let payload = serde_json::json!({
            "UserProfile": root.to_string_lossy(),
            "Path": format!("{sep}.{sep}{}{sep}relative/bin{sep}", abs_dir.to_string_lossy()),
        });
        let win_stdout = format!("__ALOOK_ENV_V1__{payload}");
        let parsed_win = parse_shell_environment(&win_stdout, true).unwrap();
        let expected_path = std::env::join_paths([&abs_dir]).unwrap().into_string().unwrap();
        assert_eq!(
            parsed_win.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()),
            Some(expected_path.as_str())
        );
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
    fn windows_registry_environment_merges_expands_sanitizes_and_degrades_safely() {
        let base_env = vec![
            ("SystemRoot".into(), r"C:\Windows".into()),
            ("ProgramFiles".into(), r"C:\Program Files".into()),
            ("UserProfile".into(), r"C:\Users\Alice".into()),
            ("AppData".into(), r"C:\Users\Alice\AppData\Roaming".into()),
            ("LocalAppData".into(), r"C:\Users\Alice\AppData\Local".into()),
            ("UserName".into(), "Alice".into()),
            ("Path".into(), r"C:\Inherited\bin;C:\Windows\System32".into()),
        ];
        let snap = WindowsRegistryEnvSnapshot {
            machine: vec![
                WindowsRegEnvValue {
                    name: "Path".into(),
                    value: r#""%SystemRoot%\System32";%NVM_SYMLINK%;\\evil-smb\share;relative\bin;C:\Tools/bin\"#.into(),
                    expandable: true,
                },
                WindowsRegEnvValue {
                    name: "NVM_SYMLINK".into(),
                    value: r"%ProgramFiles%\nodejs".into(),
                    expandable: true,
                },
                WindowsRegEnvValue {
                    name: "SHARED_VAR".into(),
                    value: "from_machine".into(),
                    expandable: false,
                },
                WindowsRegEnvValue {
                    name: "USERPROFILE".into(),
                    value: r"C:\Spoofed\Profile".into(),
                    expandable: false,
                },
            ],
            user: vec![
                WindowsRegEnvValue {
                    name: "Path".into(),
                    value: r"%USERPROFILE%\.local\bin;c:\tools\bin;%APPDATA%\npm".into(),
                    expandable: true,
                },
                WindowsRegEnvValue {
                    name: "SHARED_VAR".into(),
                    value: "from_user".into(),
                    expandable: false,
                },
                WindowsRegEnvValue {
                    name: "USER_CUSTOM".into(),
                    value: r"%LOCALAPPDATA%\Programs".into(),
                    expandable: true,
                },
            ],
        };

        // 1. Full resolution: HKCU overrides HKLM, login vars pinned, multi-pass %VAR% expanded,
        //    Machine;User;inherited PATH order preserved, quotes stripped, UNC/relative rejected, case-insensitive dedup.
        let full = resolve_windows_environment_detailed_with(base_env.clone(), Ok(snap));
        let env = match full {
            ShellEnvResolution::Full(entries) => entries,
            other => panic!("expected Full, got {other:?}"),
        };
        let get = |k: &str| env.iter().find(|(ek, _)| ek == k).map(|(_, v)| v.as_str());
        assert_eq!(get("USERPROFILE"), Some(r"C:\Users\Alice"));
        assert_eq!(get("SHARED_VAR"), Some("from_user"));
        assert_eq!(get("USER_CUSTOM"), Some(r"C:\Users\Alice\AppData\Local\Programs"));
        assert_eq!(
            get("PATH"),
            Some(r"C:\Windows\System32;C:\Program Files\nodejs;C:\Tools/bin\;C:\Users\Alice\.local\bin;C:\Users\Alice\AppData\Roaming\npm;C:\Inherited\bin")
        );

        // 2. Missing HKCU (empty user vec) still succeeds as Full using HKLM + inherited.
        let hklm_only = WindowsRegistryEnvSnapshot {
            machine: vec![WindowsRegEnvValue {
                name: "Path".into(),
                value: r"%SystemRoot%\System32".into(),
                expandable: true,
            }],
            user: Vec::new(),
        };
        assert!(matches!(
            resolve_windows_environment_detailed_with(base_env.clone(), Ok(hklm_only)),
            ShellEnvResolution::Full(_)
        ));

        // 3. Registry failure / timeout degrades cleanly to Degraded using inherited + standard Windows dirs.
        let degraded = resolve_windows_environment_detailed_with(
            vec![
                ("SystemRoot".into(), r"C:\Windows".into()),
                ("UserProfile".into(), r"C:\Users\alice".into()),
                ("AppData".into(), r"C:\Users\alice\AppData\Roaming".into()),
                ("Path".into(), r"C:\Users\alice\Café\bin;\\smb\ignored".into()),
            ],
            Err("shell_env_timeout"),
        );
        match degraded {
            ShellEnvResolution::Degraded { env, reason } => {
                assert_eq!(reason, "shell_env_timeout");
                let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()).unwrap();
                assert!(path.starts_with(r"C:\Users\alice\Café\bin;C:\Windows\System32;"), "got: {path}");
                assert!(path.contains(r"C:\Users\alice\.local\bin"), "got: {path}");
                assert!(path.contains(r"C:\Users\alice\AppData\Roaming\npm"), "got: {path}");
                assert!(!path.contains("smb"));
            }
            other => panic!("expected Degraded, got {other:?}"),
        }

        // 4. Empty Registry PATH degrades cleanly instead of claiming Full.
        let empty_reg = resolve_windows_environment_detailed_with(
            base_env.clone(),
            Ok(WindowsRegistryEnvSnapshot::default()),
        );
        assert!(matches!(
            empty_reg,
            ShellEnvResolution::Degraded { ref reason, .. } if reason == "shell_env_parse_path_invalid"
        ));

        // 5. Missing USERPROFILE returns Unavailable.
        let no_profile = resolve_windows_environment_detailed_with(
            vec![("SystemRoot".into(), r"C:\Windows".into())],
            Err("shell_env_parse_failed"),
        );
        assert_eq!(
            no_profile,
            ShellEnvResolution::Unavailable {
                reason: "shell_env_parse_failed".to_string(),
            }
        );

        // 6. Self-referential %VAR% cycle terminates cleanly without blowing up.
        let mut cyc = std::collections::BTreeMap::new();
        cyc.insert("A".into(), "%B%".into());
        cyc.insert("B".into(), "%A%".into());
        assert_eq!(expand_windows_env_vars("%A%", &cyc), "%A%");

        // 7. PATH cap enforces MAX_WINDOWS_PATH_ENTRIES (256).
        let many: Vec<String> = (0..300).map(|i| format!(r"C:\dir_{i}")).collect();
        let joined = many.join(";");
        let capped = sanitize_windows_path_segments([joined.as_str()]).unwrap();
        assert_eq!(capped.split(';').count(), MAX_WINDOWS_PATH_ENTRIES);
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
            let command = shell_environment_command_for(vec![
                ("SHELL".into(), shell.to_string_lossy().into_owned()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("ZDOTDIR".into(), root.to_string_lossy().into_owned()),
                ("STALE_ONLY".into(), "old".into()),
            ]);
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
        let command = shell_environment_command_for(vec![
            ("SHELL".to_string(), shell.to_string_lossy().to_string()),
            ("HOME".to_string(), root.to_string_lossy().to_string()),
            ("STALE_ONLY".to_string(), "old value".to_string()),
        ]);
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
        assert!(resolve_bundled_computer_helper_with(&exe, |_| true).is_none());
        std::fs::write(&plist, b"<plist/>").unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(resolve_bundled_computer_helper_with(&exe, |_| true).is_none());
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            resolve_bundled_computer_helper_with(&exe, |_| true).as_deref(),
            Some(helper.as_path())
        );
        // Non-dev builds without a configured Apple Team ID must fail closed.
        if !crate::app_origin::is_dev_mode() && option_env!("ALOOK_APPLE_TEAM_ID").unwrap_or("").trim().is_empty() {
            assert!(resolve_bundled_computer_helper(&exe).is_none());
        }

        // Leaf symlink helper must be rejected.
        let real_bin = root.join("outside-helper");
        std::fs::write(&real_bin, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&real_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_file(&helper).unwrap();
        symlink(&real_bin, &helper).unwrap();
        assert!(resolve_bundled_computer_helper_with(&exe, |_| true).is_none());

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
        assert!(resolve_bundled_computer_helper_with(&exe, |_| true).is_none());

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn verifies_macos_helper_codesign_identifier_and_team_id() {
        let valid = "Executable=/Applications/Alook.app/Contents/Helpers/Alook Computer Use.app/Contents/MacOS/Alook Computer Use\nIdentifier=ai.alook.computer-use\nCodeDirectory v=20500 size=577 flags=0x10000(runtime) hashes=12+7 location=embedded\nTeamIdentifier=5RF24VHDQB\n";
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
            valid,
            "ai.alook.computer-use",
            "short"
        ));
        assert!(!verify_codesign_identity_output(
            "Identifier=ai.alook.other\nCodeDirectory v=20500 size=577 flags=0x10000(runtime) hashes=12+7\nTeamIdentifier=5RF24VHDQB\n",
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));
        // Missing hardened runtime flag, ad-hoc signature, and unset TeamIdentifier must fail closed.
        assert!(!verify_codesign_identity_output(
            "Identifier=ai.alook.computer-use\nCodeDirectory v=20400 size=577 flags=0x0(none) hashes=12+7\nTeamIdentifier=5RF24VHDQB\n",
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));
        assert!(!verify_codesign_identity_output(
            "Identifier=ai.alook.computer-use\nCodeDirectory v=20500 size=577 flags=0x10000(runtime) hashes=12+7\nSignature=adhoc\nTeamIdentifier=5RF24VHDQB\n",
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));
        assert!(!verify_codesign_identity_output(
            "Identifier=ai.alook.computer-use\nCodeDirectory v=20500 size=577 flags=0x10000(runtime) hashes=12+7\nTeamIdentifier=not set\n",
            "ai.alook.computer-use",
            "5RF24VHDQB"
        ));

        // Non-dev signing policy fails closed on empty or invalid team IDs.
        assert_eq!(macos_helper_signing_policy(false, ""), HelperSigningPolicy::Reject);
        assert_eq!(macos_helper_signing_policy(false, "bad-id"), HelperSigningPolicy::Reject);
        assert_eq!(
            macos_helper_signing_policy(false, "5RF24VHDQB"),
            HelperSigningPolicy::RequireCodesign("5RF24VHDQB")
        );
        assert_eq!(
            macos_helper_signing_policy(true, ""),
            HelperSigningPolicy::AllowUnsignedDev
        );
        assert_eq!(
            macos_helper_signing_policy(true, "5RF24VHDQB"),
            HelperSigningPolicy::RequireCodesign("5RF24VHDQB")
        );
        assert_eq!(
            macos_helper_signing_policy(true, "bad-id"),
            HelperSigningPolicy::Reject
        );
        assert_eq!(
            build_macos_helper_codesign_requirement("5RF24VHDQB"),
            "=anchor apple generic and identifier \"ai.alook.computer-use\" and certificate leaf[subject.OU] = \"5RF24VHDQB\""
        );
    }

    #[cfg(unix)]
    #[test]
    fn spawn_detached_managed_process_pipes_stdin_and_captures_output() {
        let output = spawn_detached_managed_process(
            std::path::Path::new("/bin/cat"),
            &[],
            &[("PATH".to_string(), "/usr/bin:/bin".to_string())],
            Some(zeroize::Zeroizing::new(
                r#"{"type":"machine-key","machineKey":"cmt_test"}"#.to_string(),
            )),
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
            Some(zeroize::Zeroizing::new("{\"machineKey\":\"cmt_test\"}".to_string())),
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
                Some(zeroize::Zeroizing::new("{\"machineKey\":\"cmt_test\"}".to_string())),
                Duration::from_millis(80),
                "timed out".to_string(),
            )
            .unwrap_err();
            assert!(timeout_err.spawned);
            assert!(timeout_err.credential_delivered);

            // Grandchild inheriting stdout pipe must NOT hang post-kill reader join beyond bounded grace.
            let started = Instant::now();
            let inherited_err = spawn_detached_managed_process_detailed(
                std::path::Path::new("/bin/sh"),
                &["-c".into(), "(sleep 3) & sleep 5".into()],
                &[],
                None,
                Duration::from_millis(80),
                "probe timed out".to_string(),
            )
            .unwrap_err();
            assert!(inherited_err.spawned);
            assert!(started.elapsed() < Duration::from_secs(2), "pipe reader join hung on grandchild");
        }
        assert!(failed.get("machineId").is_none());
        assert!(failed.get("bootTiming").is_none());
        assert_eq!(failed["failureStage"], "runtime_launch");
        assert_eq!(failed["credentialDelivered"], true);
    }

    #[test]
    fn unix_shell_family_classification_and_fish_command_construction() {
        for posix in ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/dash", "/bin/ksh", "/usr/local/bin/mksh", "/bin/ash"] {
            assert_eq!(classify_unix_shell(posix), UnixShellFamily::Posix, "{posix}");
        }
        assert_eq!(classify_unix_shell("/opt/homebrew/bin/fish"), UnixShellFamily::Fish);
        for other in ["/opt/homebrew/bin/nu", "/usr/local/bin/elvish", "/bin/csh", "/bin/tcsh", "/usr/local/bin/pwsh"] {
            assert_eq!(classify_unix_shell(other), UnixShellFamily::Other, "{other}");
        }

        let fish_i = shell_environment_command_for_mode(
            vec![("SHELL".into(), "/opt/homebrew/bin/fish".into())],
            true,
        );
        let fish_i_args: Vec<_> = fish_i.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(fish_i_args[..3], ["-l", "-i", "-c"]);
        assert!(fish_i_args[3].starts_with("/usr/bin/printf '__ALOOK_ENV_V1__\\000'"));

        let fish_ni = shell_environment_command_for_mode(
            vec![("SHELL".into(), "/opt/homebrew/bin/fish".into())],
            false,
        );
        let fish_ni_args: Vec<_> = fish_ni.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(fish_ni_args[..2], ["-l", "-c"]);
        assert!(fish_ni_args[2].starts_with("/usr/bin/printf '__ALOOK_ENV_V1__\\000'"));

        let zsh_i = shell_environment_command_for_mode(
            vec![("SHELL".into(), "/bin/zsh".into())],
            true,
        );
        let zsh_i_args: Vec<_> = zsh_i.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(
            zsh_i_args,
            ["-ic", "command -p printf '__ALOOK_ENV_V1__\\000'; exec /usr/bin/env -0"]
        );

        let zsh_ni = shell_environment_command_for_mode(
            vec![("SHELL".into(), "/bin/zsh".into())],
            false,
        );
        let zsh_ni_args: Vec<_> = zsh_ni.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(
            zsh_ni_args,
            ["-lc", "command -p printf '__ALOOK_ENV_V1__\\000'; exec /usr/bin/env -0"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn posix_shell_probe_resists_printf_hijack_and_broken_path() {
        for name in ["zsh", "bash"] {
            let shell = PathBuf::from(format!("/bin/{name}"));
            if !shell.exists() {
                continue;
            }
            let root = std::env::temp_dir().join(format!(
                "alook-printf-hijack-{}-{name}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();

            let rc_body = "printf() { echo hijacked; }\nexport PATH=\"/nonexistent:/usr/bin:.:~/bin:\"\n";
            if name == "zsh" {
                std::fs::write(root.join(".zshrc"), rc_body).unwrap();
            } else {
                std::fs::write(root.join(".bash_profile"), ". \"$HOME/.bashrc\"\n").unwrap();
                std::fs::write(root.join(".bashrc"), rc_body).unwrap();
            }

            let command = shell_environment_command_for(vec![
                ("SHELL".into(), shell.to_string_lossy().into_owned()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("ZDOTDIR".into(), root.to_string_lossy().into_owned()),
            ]);
            let output =
                run_process_with_timeout(command, Duration::from_secs(2), "timeout".into())
                    .unwrap();
            assert!(output.success, "{name}: stderr={}", output.stderr);
            let env = parse_shell_environment(&output.stdout, false).unwrap();
            assert_eq!(
                env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()),
                Some("/nonexistent:/usr/bin"),
                "{name}"
            );

            // Also verify broken PATH containing no standard directories still emits marker cleanly.
            let broken_rc = "printf() { echo hijacked; }\nexport PATH=\"/nonexistent\"\n";
            if name == "zsh" {
                std::fs::write(root.join(".zshrc"), broken_rc).unwrap();
            } else {
                std::fs::write(root.join(".bashrc"), broken_rc).unwrap();
            }
            let broken_cmd = shell_environment_command_for(vec![
                ("SHELL".into(), shell.to_string_lossy().into_owned()),
                ("HOME".into(), root.to_string_lossy().into_owned()),
                ("ZDOTDIR".into(), root.to_string_lossy().into_owned()),
            ]);
            let broken_out =
                run_process_with_timeout(broken_cmd, Duration::from_secs(2), "timeout".into())
                    .unwrap();
            assert!(broken_out.success, "{name} broken PATH: stderr={}", broken_out.stderr);
            let broken_env = parse_shell_environment(&broken_out.stdout, false).unwrap();
            assert_eq!(
                broken_env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()),
                Some("/nonexistent"),
                "{name} broken PATH"
            );

            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[cfg(unix)]
    #[test]
    fn exited_shell_with_leaked_grandchild_returns_captured_stdout_within_drain_grace() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "(sleep 5) & printf 'captured-before-leak\\n'; exit 0"]);
        let started = Instant::now();
        let output = run_process_with_timeout(
            command,
            Duration::from_secs(4),
            "process timed out".to_string(),
        )
        .expect("exited child with leaked background grandchild should return captured output");
        assert!(output.success);
        assert_eq!(output.exit_code, Some(0));
        assert_eq!(output.stdout, "captured-before-leak");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "expected prompt post-exit drain, elapsed={:?}",
            started.elapsed()
        );
    }

    #[cfg(unix)]
    #[test]
    fn staged_unix_shell_env_fallback_recovers_across_stage2_and_bounded_stage3() {
        use std::os::unix::fs::{symlink, PermissionsExt};

        let root = std::env::temp_dir().join(format!(
            "alook-staged-shell-env-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let write_exec = |name: &str, body: &str| {
            let p = root.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };

        // 1. POSIX shell whose interactive (-ic) mode fails non-zero, but non-interactive (-lc) succeeds.
        let broken_ic_sh = write_exec(
            "bash",
            "#!/bin/sh\nif [ \"$1\" = \"-ic\" ]; then exit 2; fi\nprintf '__ALOOK_ENV_V1__\\000PATH=/usr/local/bin:/usr/bin:/bin\\000HOME=/tmp\\000'\n",
        );
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let res_exit = rt.block_on(resolve_unix_environment_detailed_with(
            vec![("HOME".into(), root.to_string_lossy().into_owned())],
            broken_ic_sh.to_string_lossy().into_owned(),
            "/nonexistent/system/sh",
            Duration::from_secs(2),
            Duration::from_secs(2),
            None,
            None,
        ));
        match res_exit {
            ShellEnvResolution::Degraded { env, reason } => {
                assert_eq!(reason, "shell_env_exit_nonzero");
                assert!(env.iter().any(|(k, v)| k == "PATH" && v.contains("/usr/local/bin")));
            }
            other => panic!("expected Degraded(shell_env_exit_nonzero), got {other:?}"),
        }

        // 2. POSIX shell whose interactive (-ic) mode times out, rescued by Stage 2 (-lc).
        let slow_ic_zsh = write_exec(
            "zsh",
            "#!/bin/sh\nif [ \"$1\" = \"-ic\" ]; then sleep 2; fi\nprintf '__ALOOK_ENV_V1__\\000PATH=/opt/homebrew/bin:/usr/bin:/bin\\000HOME=/tmp\\000'\n",
        );
        let res_timeout = rt.block_on(resolve_unix_environment_detailed_with(
            vec![("HOME".into(), root.to_string_lossy().into_owned())],
            slow_ic_zsh.to_string_lossy().into_owned(),
            "/nonexistent/system/sh",
            Duration::from_millis(120),
            Duration::from_secs(2),
            None,
            None,
        ));
        match res_timeout {
            ShellEnvResolution::Degraded { env, reason } => {
                assert_eq!(reason, "shell_env_timeout");
                assert!(env.iter().any(|(k, v)| k == "PATH" && v.contains("/opt/homebrew/bin")));
            }
            other => panic!("expected Degraded(shell_env_timeout), got {other:?}"),
        }

        // 3. Non-POSIX shell (nu) skips Stage 1 with shell_env_non_posix_shell and rescues via system fallback shell.
        let system_sh = write_exec(
            "sh",
            "#!/bin/sh\nprintf '__ALOOK_ENV_V1__\\000PATH=/usr/bin:/bin\\000HOME=/tmp\\000'\n",
        );
        let res_non_posix = rt.block_on(resolve_unix_environment_detailed_with(
            vec![("HOME".into(), root.to_string_lossy().into_owned())],
            "/opt/homebrew/bin/nu".to_string(),
            &system_sh.to_string_lossy(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            None,
            None,
        ));
        match res_non_posix {
            ShellEnvResolution::Degraded { env, reason } => {
                assert_eq!(reason, "shell_env_non_posix_shell");
                assert!(env.iter().any(|(k, v)| k == "PATH" && v.contains("/usr/bin")));
            }
            other => panic!("expected Degraded(shell_env_non_posix_shell), got {other:?}"),
        }

        // 4. Both Stage 1 & Stage 2 fail -> Stage 3 reads regular /etc/paths + /etc/paths.d/* (rejecting symlinks & >16 KiB files).
        let etc_paths = root.join("etc_paths");
        std::fs::write(&etc_paths, "# comment\n/custom/etc/bin\nrelative/ignored\n").unwrap();
        let etc_paths_d = root.join("etc_paths.d");
        std::fs::create_dir_all(&etc_paths_d).unwrap();
        std::fs::write(etc_paths_d.join("10-good"), "/custom/d/bin\n").unwrap();
        let outside = root.join("outside_paths");
        std::fs::write(&outside, "/evil/symlink/bin\n").unwrap();
        symlink(&outside, etc_paths_d.join("20-symlink")).unwrap();
        std::fs::write(
            etc_paths_d.join("30-oversized"),
            format!("/oversized/bin\n{}", "a".repeat((MAX_ETC_PATHS_FILE_BYTES as usize) + 64)),
        )
        .unwrap();

        let res_stage3 = rt.block_on(resolve_unix_environment_detailed_with(
            vec![("HOME".into(), root.to_string_lossy().into_owned())],
            "/nonexistent/zsh".to_string(),
            "/nonexistent/sh",
            Duration::from_millis(200),
            Duration::from_millis(200),
            Some(etc_paths.clone()),
            Some(etc_paths_d.clone()),
        ));
        match res_stage3 {
            ShellEnvResolution::Degraded { env, reason } => {
                assert_eq!(reason, "shell_env_spawn_failed");
                let path_val = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str()).unwrap();
                assert!(path_val.contains("/custom/etc/bin"), "got: {path_val}");
                assert!(path_val.contains("/custom/d/bin"), "got: {path_val}");
                assert!(path_val.contains("/opt/homebrew/bin"), "got: {path_val}");
                assert!(path_val.contains(&root.join(".local/bin").to_string_lossy().into_owned()));
                assert!(!path_val.contains("relative/ignored"));
                assert!(!path_val.contains("/evil/symlink/bin"));
                assert!(!path_val.contains("/oversized/bin"));
            }
            other => panic!("expected Degraded Stage 3 fallback, got {other:?}"),
        }

        // 5. Missing HOME causes Stage 3 synthesis to fail cleanly with Unavailable.
        assert!(synthesize_unix_fallback_environment_with_paths(&[], Some(&etc_paths), Some(&etc_paths_d)).is_none());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_process_pipe_with_lines_handles_crlf_chunk_boundaries_and_trailing_line() {
        struct Chunked(std::collections::VecDeque<&'static [u8]>);
        impl Read for Chunked {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(f) = self.0.pop_front() else { return Ok(0) };
                let n = f.len().min(buf.len());
                buf[..n].copy_from_slice(&f[..n]);
                if n < f.len() { self.0.push_front(&f[n..]); }
                Ok(n)
            }
        }
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sc = std::sync::Arc::clone(&seen);
        let pipe = read_process_pipe_with_lines(
            Chunked([&b"hel"[..], b"lo\r\nwo", b"rld\nfinal-no-nl"].into()),
            Some(Box::new(move |l: &str| sc.lock().unwrap().push(l.into()))),
        );
        pipe.handle.join().unwrap();
        assert_eq!(*seen.lock().unwrap(), vec!["hello", "world", "final-no-nl"]);
        assert_eq!(String::from_utf8(snapshot_pipe_bytes(&pipe.buf)).unwrap(), "hello\r\nworld\nfinal-no-nl");
    }

    #[cfg(unix)]
    #[test]
    fn run_process_with_stdin_timeout_handles_early_broken_pipe_and_timeout_kill() {
        let mut early = Command::new("/bin/sh");
        early.args(["-c", "echo 'Permission denied' >&2; exit 255"]);
        let out = run_process_with_stdin_timeout(
            early, Some(zeroize::Zeroizing::new("x".repeat(256 * 1024))),
            Duration::from_secs(5), "early timed out".into(), None,
        ).unwrap();
        assert!(!out.success && out.exit_code == Some(255) && out.stderr.contains("Permission denied"));
        let mut slow = Command::new("/bin/sh");
        slow.args(["-c", "sleep 30"]);
        let err = run_process_with_stdin_timeout(
            slow, Some(zeroize::Zeroizing::new("y".repeat(256 * 1024))),
            Duration::from_millis(250), "custom_timeout".into(), None,
        ).unwrap_err();
        assert_eq!(err, "custom_timeout");
    }
}
