use serde::Serialize;
use std::ffi::{OsStr, OsString};
use std::path::Path;
#[cfg(any(target_os = "linux", test))]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::WebviewWindow;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "macos")]
pub use macos::maybe_trampoline_agent as maybe_trampoline_macos_agent;
#[cfg(target_os = "macos")]
pub(crate) use macos::{
    apply_silent_boot_policy as apply_macos_silent_boot_policy,
    promote_to_regular_and_activate as promote_macos_to_regular_and_activate,
    release_silent_boot_activity as release_macos_silent_boot_activity,
    schedule_activity_release_after_account_sync as schedule_macos_silent_boot_activity_release,
};

pub const AUTOSTART_ARG: &str = "--autostart";
pub const AUTOSTART_AGENT_ARG: &str = "--autostart-agent";
pub const DESKTOP_DEEP_LINK_SCHEME: &str = "ai.alook.desktop:";

#[cfg(any(target_os = "macos", test))]
pub(crate) const MACOS_AGENT_PLIST_NAME: &str = "ai.alook.desktop.autostart.plist";
#[cfg(any(target_os = "macos", test))]
pub(crate) const MACOS_AGENT_LABEL: &str = "ai.alook.desktop.autostart";
#[cfg(any(windows, test))]
pub(crate) const WINDOWS_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(any(windows, test))]
pub(crate) const WINDOWS_STARTUP_APPROVED_RUN_SUBKEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
#[cfg(any(windows, test))]
pub(crate) const WINDOWS_RUN_VALUE_NAME: &str = "Alook";
#[cfg(any(target_os = "linux", test))]
pub(crate) const LINUX_DESKTOP_FILE_NAME: &str = "ai.alook.desktop.desktop";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAutostartStatus {
    pub supported: bool,
    pub enabled: bool,
    pub requires_approval: bool,
    pub disabled_by_system: bool,
    pub can_open_os_settings: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
}

impl DesktopAutostartStatus {
    pub(crate) fn supported(
        enabled: bool,
        requires_approval: bool,
        disabled_by_system: bool,
        can_open_os_settings: bool,
    ) -> Self {
        Self {
            supported: true,
            enabled,
            requires_approval,
            disabled_by_system,
            can_open_os_settings,
            unsupported_reason: None,
        }
    }

    pub(crate) fn unsupported(reason: &str) -> Self {
        Self {
            supported: false,
            enabled: false,
            requires_approval: false,
            disabled_by_system: false,
            can_open_os_settings: false,
            unsupported_reason: Some(reason.to_string()),
        }
    }
}

pub(crate) struct SilentBootState {
    requested: AtomicBool,
    active: AtomicBool,
    main_ever_shown: AtomicBool,
}

impl SilentBootState {
    pub(crate) const fn new() -> Self {
        Self {
            requested: AtomicBool::new(false),
            active: AtomicBool::new(false),
            main_ever_shown: AtomicBool::new(false),
        }
    }

    pub(crate) fn init(&self, silent: bool) {
        self.requested.store(silent, Ordering::SeqCst);
        self.active.store(silent, Ordering::SeqCst);
        self.main_ever_shown.store(false, Ordering::SeqCst);
    }

    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn is_requested(&self) -> bool {
        self.requested.load(Ordering::Acquire)
    }

    pub(crate) fn is_active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }

    #[cfg(any(target_os = "linux", test))]
    pub(crate) fn has_main_ever_been_shown(&self) -> bool {
        self.main_ever_shown.load(Ordering::Acquire)
    }

    pub(crate) fn abort(&self) {
        self.active.store(false, Ordering::SeqCst);
    }

    pub(crate) fn mark_main_shown_first_time(&self) -> bool {
        self.active.store(false, Ordering::SeqCst);
        !self.main_ever_shown.swap(true, Ordering::SeqCst)
    }
}

static SILENT_BOOT: SilentBootState = SilentBootState::new();

pub(crate) fn is_deep_link_arg(arg: &str) -> bool {
    arg.trim()
        .get(..DESKTOP_DEEP_LINK_SCHEME.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(DESKTOP_DEEP_LINK_SCHEME))
}

fn classify_launch_args<I, S>(args: I) -> (bool, bool)
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let (mut has_autostart, mut has_deep_link) = (false, false);
    for arg in args.into_iter().skip(1) {
        let value = arg.as_ref();
        if value == OsStr::new(AUTOSTART_ARG) || value == OsStr::new(AUTOSTART_AGENT_ARG) {
            has_autostart = true;
        } else if value.to_str().is_some_and(is_deep_link_arg) {
            has_deep_link = true;
        }
    }
    (has_autostart, has_deep_link)
}

pub fn is_agent_trampoline_args<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    args.into_iter()
        .skip(1)
        .any(|arg| arg.as_ref() == OsStr::new(AUTOSTART_AGENT_ARG))
}

pub fn build_detached_child_args<I, S>(args: I) -> Vec<OsString>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut out = Vec::new();
    let mut has_autostart = false;
    for arg in args.into_iter().skip(1) {
        let value = arg.as_ref();
        if value == OsStr::new(AUTOSTART_AGENT_ARG) || value == OsStr::new(AUTOSTART_ARG) {
            if !has_autostart {
                out.push(OsString::from(AUTOSTART_ARG));
                has_autostart = true;
            }
        } else {
            out.push(value.to_os_string());
        }
    }
    if !has_autostart {
        out.push(OsString::from(AUTOSTART_ARG));
    }
    out
}

pub fn should_boot_silently_from_args<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let (has_autostart, has_deep_link) = classify_launch_args(args);
    has_autostart && !has_deep_link
}

pub(crate) fn should_reveal_on_second_instance(args: &[String]) -> bool {
    let (has_autostart, has_deep_link) = classify_launch_args(args);
    !has_autostart || has_deep_link
}

pub(crate) fn init_launch_mode() {
    SILENT_BOOT.init(should_boot_silently_from_args(std::env::args_os()));
}

#[cfg(target_os = "macos")]
pub(crate) fn is_silent_boot_requested() -> bool {
    SILENT_BOOT.is_requested()
}

pub(crate) fn is_silent_boot_active() -> bool {
    SILENT_BOOT.is_active()
}

#[cfg(target_os = "linux")]
pub(crate) fn has_main_ever_been_shown() -> bool {
    SILENT_BOOT.has_main_ever_been_shown()
}

pub(crate) fn abort_silent_boot() {
    SILENT_BOOT.abort();
}

pub(crate) fn mark_main_shown_first_time() -> bool {
    SILENT_BOOT.mark_main_shown_first_time()
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn is_macos_bundle_location_allowed(
    location: &crate::macos_app_install_core::LaunchLocation,
    bundle: &Path,
    home: Option<&Path>,
) -> bool {
    use crate::macos_app_install_core::LaunchLocation;

    if matches!(
        location,
        LaunchLocation::NonBundle
            | LaunchLocation::Translocated
            | LaunchLocation::MountedVolume { .. }
    ) {
        return false;
    }
    home.is_none_or(|dir| !bundle.starts_with(dir.join("Downloads")))
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn map_macos_sm_status(code: i32) -> Option<DesktopAutostartStatus> {
    match code {
        0 => Some(DesktopAutostartStatus::supported(false, false, false, true)),
        1 => Some(DesktopAutostartStatus::supported(true, false, false, true)),
        2 => Some(DesktopAutostartStatus::supported(false, true, true, true)),
        3 => Some(DesktopAutostartStatus::unsupported("agent_plist_missing")),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn format_macos_legacy_launch_agent_plist(exe: &Path) -> Result<String, &'static str> {
    let raw = exe.to_str().ok_or("invalid_executable_path")?;
    if raw.is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("invalid_executable_path");
    }
    let escaped = raw
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;");
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \
         \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
           <key>Label</key><string>{MACOS_AGENT_LABEL}</string>\n\
           <key>ProgramArguments</key>\n\
           <array><string>{escaped}</string><string>{AUTOSTART_AGENT_ARG}</string></array>\n\
           <key>RunAtLoad</key><true/>\n\
           <key>KeepAlive</key><false/>\n\
           <key>AbandonProcessGroup</key><true/>\n\
           <key>ProcessType</key><string>Interactive</string>\n\
           <key>LimitLoadToSessionType</key><string>Aqua</string>\n\
         </dict>\n\
         </plist>\n"
    ))
}

#[cfg(any(windows, test))]
pub(crate) const WINDOWS_STARTUP_APPROVED_ENABLED_BYTES: [u8; 12] =
    [0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WindowsStartupApproval {
    NotPresent,
    Enabled,
    Disabled,
}

#[cfg(any(windows, test))]
pub(crate) fn decode_windows_startup_approved(bytes: Option<&[u8]>) -> WindowsStartupApproval {
    match bytes {
        Some(raw) if raw.len() >= 12 && (raw[0] & 0x01) == 0x01 => WindowsStartupApproval::Disabled,
        Some(raw) if raw.len() >= 12 => WindowsStartupApproval::Enabled,
        _ => WindowsStartupApproval::NotPresent,
    }
}

#[cfg(any(windows, test))]
pub(crate) fn format_windows_run_command(exe: &Path) -> Result<String, &'static str> {
    let normalized =
        crate::external_daemon::strip_windows_verbatim_prefix_for_platform(exe, true);
    let trimmed = normalized
        .to_str()
        .ok_or("invalid_executable_path")?
        .trim();
    if trimmed.is_empty() || trimmed.contains('"') || trimmed.chars().any(|c| c.is_control()) {
        return Err("invalid_executable_path");
    }
    Ok(format!("\"{trimmed}\" {AUTOSTART_ARG}"))
}

#[cfg(any(windows, test))]
pub(crate) fn parse_windows_run_executable(command: &str) -> Option<String> {
    let trimmed = command.trim();
    let exe = if let Some(rest) = trimmed.strip_prefix('"') {
        rest[..rest.find('"')?].trim()
    } else {
        trimmed.split_whitespace().next()?
    };
    (!exe.is_empty()).then(|| exe.to_string())
}

#[cfg(any(windows, test))]
pub(crate) fn resolve_windows_autostart_status(
    supported: bool,
    run_command: Option<&str>,
    approval: WindowsStartupApproval,
    unsupported_reason: Option<&str>,
) -> DesktopAutostartStatus {
    if !supported {
        return DesktopAutostartStatus::unsupported(unsupported_reason.unwrap_or("unavailable"));
    }
    let has_run = run_command.is_some_and(|cmd| !cmd.trim().is_empty());
    let disabled_by_system = has_run && approval == WindowsStartupApproval::Disabled;
    DesktopAutostartStatus::supported(has_run && !disabled_by_system, false, disabled_by_system, false)
}

#[cfg(any(windows, test))]
pub(crate) fn windows_run_needs_path_refresh(
    current_run_value: Option<&str>,
    expected_command: &str,
    approval: WindowsStartupApproval,
) -> bool {
    if approval == WindowsStartupApproval::Disabled {
        return false;
    }
    let Some(existing) = current_run_value else {
        return false;
    };
    parse_windows_run_executable(existing)
        .is_some_and(|exe| exe.to_ascii_lowercase().ends_with("alook-desktop.exe"))
        && existing.trim() != expected_command
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn resolve_linux_autostart_dir(
    get_env: &impl Fn(&str) -> Option<OsString>,
) -> Option<PathBuf> {
    if let Some(base) = get_env("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    {
        return Some(base.join("autostart"));
    }
    let home = get_env("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())?;
    Some(home.join(".config").join("autostart"))
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn is_ephemeral_appimage_mount(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|raw| raw.starts_with("/tmp/.mount_") || raw.contains("/.mount_"))
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn resolve_linux_exec_path(
    appimage_env: Option<&OsStr>,
    current_exe: Option<&Path>,
    path_exists: &impl Fn(&Path) -> bool,
) -> Result<PathBuf, &'static str> {
    if let Some(raw) = appimage_env.filter(|v| !v.is_empty()) {
        let candidate = PathBuf::from(raw);
        return if candidate.is_absolute()
            && !is_ephemeral_appimage_mount(&candidate)
            && path_exists(&candidate)
        {
            Ok(candidate)
        } else {
            Err("appimage_path_unavailable")
        };
    }
    let exe = current_exe.ok_or("executable_unavailable")?;
    if !exe.is_absolute() || is_ephemeral_appimage_mount(exe) {
        return Err("ephemeral_executable_path");
    }
    Ok(exe.to_path_buf())
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn escape_xdg_exec_arg(value: &str) -> Result<String, &'static str> {
    if value.is_empty() || value.chars().any(|c| c.is_control()) {
        return Err("invalid_executable_path");
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' | '`' | '$' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            '%' => out.push_str("%%"),
            _ => out.push(ch),
        }
    }
    out.push('"');
    Ok(out)
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn format_linux_desktop_entry(exe: &Path) -> Result<String, &'static str> {
    let escaped = escape_xdg_exec_arg(exe.to_str().ok_or("invalid_executable_path")?)?;
    Ok(format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Version=1.0\n\
         Name=Alook\n\
         Comment=Multi-Agent Collaboration for Team and Friends\n\
         Exec={escaped} {AUTOSTART_ARG}\n\
         Icon=alook-desktop\n\
         Terminal=false\n\
         Hidden=false\n\
         X-GNOME-Autostart-enabled=true\n"
    ))
}

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedLinuxDesktopEntry {
    pub(crate) enabled: bool,
    pub(crate) disabled_by_system: bool,
    pub(crate) exec_line: Option<String>,
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_linux_desktop_entry(contents: &str) -> ParsedLinuxDesktopEntry {
    let (mut in_entry, mut hidden, mut gnome_enabled) = (false, false, true);
    let mut exec_line = None;
    for line in contents.lines().map(str::trim) {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_entry = line == "[Desktop Entry]";
            continue;
        }
        if !in_entry {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match (key.trim(), value.trim()) {
            ("Hidden", v) => hidden = v.eq_ignore_ascii_case("true"),
            ("X-GNOME-Autostart-enabled", v) => gnome_enabled = !v.eq_ignore_ascii_case("false"),
            ("Exec", v) if !v.is_empty() => exec_line = Some(v.to_string()),
            _ => {}
        }
    }
    let disabled_by_system = exec_line.is_some() && (hidden || !gnome_enabled);
    ParsedLinuxDesktopEntry {
        enabled: exec_line.is_some() && !disabled_by_system,
        disabled_by_system,
        exec_line,
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinuxTrayWatchdogDecision {
    KeepWaiting,
    StaySilent,
    RevealMain,
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn decide_linux_tray_watchdog_step(
    silent_still_active: bool,
    tray_host_available: bool,
    timed_out: bool,
) -> LinuxTrayWatchdogDecision {
    if !silent_still_active || tray_host_available {
        LinuxTrayWatchdogDecision::StaySilent
    } else if timed_out {
        LinuxTrayWatchdogDecision::RevealMain
    } else {
        LinuxTrayWatchdogDecision::KeepWaiting
    }
}

pub(crate) fn sync_registered_path_on_startup() {
    if cfg!(debug_assertions) || crate::app_origin::is_dev_mode() {
        return;
    }
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        macos::sync_registered_path_on_startup();
        #[cfg(windows)]
        windows::sync_registered_path_on_startup();
        #[cfg(target_os = "linux")]
        linux::sync_registered_path_on_startup();
    });
}

fn read_platform_status() -> DesktopAutostartStatus {
    if cfg!(debug_assertions) || crate::app_origin::is_dev_mode() {
        return DesktopAutostartStatus::unsupported("dev_build");
    }
    #[cfg(target_os = "macos")]
    return macos::get_status();
    #[cfg(windows)]
    return windows::get_status();
    #[cfg(target_os = "linux")]
    return linux::get_status();
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    DesktopAutostartStatus::unsupported("unsupported_platform")
}

fn set_platform_enabled(enabled: bool) -> Result<DesktopAutostartStatus, &'static str> {
    if cfg!(debug_assertions) || crate::app_origin::is_dev_mode() {
        return Err("autostart_dev_build");
    }
    #[cfg(target_os = "macos")]
    return macos::set_enabled(enabled);
    #[cfg(windows)]
    return windows::set_enabled(enabled);
    #[cfg(target_os = "linux")]
    return linux::set_enabled(enabled);
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        let _ = enabled;
        Err("autostart_unsupported")
    }
}

fn open_platform_settings() -> Result<(), &'static str> {
    #[cfg(target_os = "macos")]
    return macos::open_login_items_settings();
    #[cfg(not(target_os = "macos"))]
    Err("autostart_settings_unavailable")
}

fn map_autostart_error(code: &'static str) -> crate::ipc_error::TauriCommandError {
    let message = match code {
        "untrusted_caller" => "Caller is not trusted",
        "autostart_dev_build" => "Launch at login is unavailable in development builds.",
        "autostart_unsupported" => "Launch at login is not supported on this platform.",
        "autostart_settings_unavailable" => "Could not open Login Items settings on this platform.",
        "autostart_unavailable" => "Could not update launch at login right now.",
        _ => code,
    };
    crate::ipc_error::TauriCommandError::new(code, message)
}

#[tauri::command]
pub async fn desktop_autostart_status(
    window: WebviewWindow,
) -> Result<DesktopAutostartStatus, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window).map_err(map_autostart_error)?;
    tauri::async_runtime::spawn_blocking(read_platform_status)
        .await
        .map_err(|_| map_autostart_error("autostart_unavailable"))
}

#[tauri::command]
pub async fn desktop_autostart_set_enabled(
    window: WebviewWindow,
    enabled: bool,
) -> Result<DesktopAutostartStatus, crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window).map_err(map_autostart_error)?;
    tauri::async_runtime::spawn_blocking(move || set_platform_enabled(enabled))
        .await
        .map_err(|_| map_autostart_error("autostart_unavailable"))?
        .map_err(map_autostart_error)
}

#[tauri::command]
pub async fn desktop_autostart_open_settings(
    window: WebviewWindow,
) -> Result<(), crate::ipc_error::TauriCommandError> {
    crate::native_command_guard::guard(&window).map_err(map_autostart_error)?;
    tauri::async_runtime::spawn_blocking(open_platform_settings)
        .await
        .map_err(|_| map_autostart_error("autostart_settings_unavailable"))?
        .map_err(map_autostart_error)
}

#[cfg(unix)]
pub(crate) fn write_file_atomic_0600(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    drop(file);
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

#[cfg(test)]
mod tests;
