use super::{
    build_detached_child_args, format_macos_legacy_launch_agent_plist, is_agent_trampoline_args,
    is_macos_bundle_location_allowed, map_macos_sm_status, write_file_atomic_0600,
    DesktopAutostartStatus, MACOS_AGENT_LABEL, MACOS_AGENT_PLIST_NAME,
};
use crate::macos_app_install_core::{classify_launch_location, resolve_app_bundle};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSApplicationActivationPolicy};
use std::ffi::{c_char, c_void, CString, OsString};
use std::fs;
use std::io;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const APP_NAP_MAX_ASSERTION: Duration = Duration::from_secs(30);
const APP_NAP_POST_SYNC_GRACE: Duration = Duration::from_secs(10);
const ALOOK_SM_SET_ERROR: i32 = -2;
const ALOOK_SM_SET_UNAVAILABLE: i32 = -1;

extern "C" {
    fn setsid() -> i32;
    fn alook_macos_sm_agent_status(plist_name: *const c_char) -> i32;
    fn alook_macos_sm_agent_set_enabled(plist_name: *const c_char, enabled: bool) -> i32;
    fn alook_macos_sm_open_login_items_settings() -> i32;
    fn alook_macos_begin_silent_boot_activity() -> *mut c_void;
    fn alook_macos_end_silent_boot_activity(token: *mut c_void);
}

struct ActivityToken(*mut c_void);
unsafe impl Send for ActivityToken {}

impl Drop for ActivityToken {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { alook_macos_end_silent_boot_activity(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

static SILENT_ACTIVITY: Mutex<Option<ActivityToken>> = Mutex::new(None);
static IS_ACCESSORY_POLICY: AtomicBool = AtomicBool::new(false);
static RELEASE_SCHEDULED: AtomicBool = AtomicBool::new(false);

/// Spawns a detached child in a new session (`setsid`) with `--autostart`,
/// breaking ownership from `launchd` so toggling autostart off never self-SIGTERMs.
#[allow(clippy::disallowed_methods)]
pub(crate) fn spawn_detached_trampoline(exe: &Path, raw_args: &[OsString]) -> io::Result<u32> {
    let mut cmd = Command::new(exe);
    cmd.args(build_detached_child_args(raw_args))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            if setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(cmd.spawn()?.id())
}

pub fn maybe_trampoline_agent() {
    let raw_args: Vec<OsString> = std::env::args_os().collect();
    if !is_agent_trampoline_args(&raw_args) {
        return;
    }
    if let Ok(exe) = std::env::current_exe() {
        if spawn_detached_trampoline(&exe, &raw_args).is_ok() {
            std::process::exit(0);
        }
    }
}

pub(crate) fn apply_silent_boot_policy() {
    if let Some(mtm) = MainThreadMarker::new() {
        NSApplication::sharedApplication(mtm)
            .setActivationPolicy(NSApplicationActivationPolicy::Accessory);
        IS_ACCESSORY_POLICY.store(true, Ordering::SeqCst);
    }
    let raw = unsafe { alook_macos_begin_silent_boot_activity() };
    if raw.is_null() {
        return;
    }
    if let Ok(mut slot) = SILENT_ACTIVITY.lock() {
        *slot = Some(ActivityToken(raw));
    } else {
        unsafe { alook_macos_end_silent_boot_activity(raw) };
        return;
    }
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(APP_NAP_MAX_ASSERTION).await;
        release_silent_boot_activity();
    });
}

pub(crate) fn promote_to_regular_and_activate() {
    release_silent_boot_activity();
    if !IS_ACCESSORY_POLICY.swap(false, Ordering::SeqCst) {
        return;
    }
    if let Some(mtm) = MainThreadMarker::new() {
        let ns_app = NSApplication::sharedApplication(mtm);
        ns_app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
        unsafe {
            let responds: bool = msg_send![&*ns_app, respondsToSelector: sel!(activate)];
            if responds {
                ns_app.activate();
            } else {
                let _: () = msg_send![&*ns_app, activateIgnoringOtherApps: true];
            }
        }
    }
}

pub(crate) fn schedule_activity_release_after_account_sync() {
    if !RELEASE_SCHEDULED.swap(true, Ordering::SeqCst) {
        tauri::async_runtime::spawn(async {
            tokio::time::sleep(APP_NAP_POST_SYNC_GRACE).await;
            release_silent_boot_activity();
        });
    }
}

pub(crate) fn release_silent_boot_activity() {
    if let Ok(mut slot) = SILENT_ACTIVITY.lock() {
        slot.take();
    }
}

fn current_installed_exe() -> Result<PathBuf, &'static str> {
    let raw_exe = std::env::current_exe().map_err(|_| "executable_unavailable")?;
    let exe = fs::canonicalize(&raw_exe).unwrap_or(raw_exe);
    let raw_bundle = resolve_app_bundle(&exe).ok_or("uninstalled_location")?;
    let bundle = fs::canonicalize(&raw_bundle).unwrap_or(raw_bundle);
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .map(|p| fs::canonicalize(&p).unwrap_or(p));
    let location = classify_launch_location(&bundle, home.as_deref());
    is_macos_bundle_location_allowed(&location, &bundle, home.as_deref())
        .then_some(exe)
        .ok_or("uninstalled_location")
}

fn legacy_launch_agent_path() -> Option<PathBuf> {
    let base = PathBuf::from(std::env::var_os("HOME").filter(|v| !v.is_empty())?);
    base.is_absolute().then(|| {
        base.join("Library")
            .join("LaunchAgents")
            .join(format!("{MACOS_AGENT_LABEL}.plist"))
    })
}

fn sm_agent_plist_cstr() -> CString {
    CString::new(MACOS_AGENT_PLIST_NAME).expect("plist name has no interior nul")
}

pub(crate) fn get_status() -> DesktopAutostartStatus {
    if let Err(reason) = current_installed_exe() {
        return DesktopAutostartStatus::unsupported(reason);
    }
    let plist_name = sm_agent_plist_cstr();
    let code = unsafe { alook_macos_sm_agent_status(plist_name.as_ptr()) };
    if let Some(status) = map_macos_sm_status(code) {
        return status;
    }
    let enabled = legacy_launch_agent_path().is_some_and(|p| p.is_file());
    DesktopAutostartStatus::supported(enabled, false, false, false)
}

pub(crate) fn set_enabled(enabled: bool) -> Result<DesktopAutostartStatus, &'static str> {
    let exe = current_installed_exe()?;
    let plist_name = sm_agent_plist_cstr();
    let result = unsafe { alook_macos_sm_agent_set_enabled(plist_name.as_ptr(), enabled) };
    if result == ALOOK_SM_SET_ERROR {
        return Err("autostart_register_failed");
    }
    if result != ALOOK_SM_SET_UNAVAILABLE {
        if let Some(legacy) = legacy_launch_agent_path() {
            let _ = fs::remove_file(legacy);
        }
        return Ok(get_status());
    }
    let path = legacy_launch_agent_path().ok_or("autostart_path_unavailable")?;
    if enabled {
        let body = format_macos_legacy_launch_agent_plist(&exe)?;
        write_file_atomic_0600(&path, body.as_bytes()).map_err(|_| "autostart_write_failed")?;
    } else if path.exists() {
        fs::remove_file(&path).map_err(|_| "autostart_remove_failed")?;
    }
    Ok(get_status())
}

pub(crate) fn open_login_items_settings() -> Result<(), &'static str> {
    let rc = unsafe { alook_macos_sm_open_login_items_settings() };
    (rc == 0).then_some(()).ok_or("autostart_settings_unavailable")
}

pub(crate) fn sync_registered_path_on_startup() {
    let Ok(exe) = current_installed_exe() else {
        return;
    };
    let plist_name = sm_agent_plist_cstr();
    if unsafe { alook_macos_sm_agent_status(plist_name.as_ptr()) } >= 0 {
        return;
    }
    let Some(path) = legacy_launch_agent_path().filter(|p| p.is_file()) else {
        return;
    };
    if let Ok(expected) = format_macos_legacy_launch_agent_plist(&exe) {
        if fs::read_to_string(&path).ok().as_deref() != Some(expected.as_str()) {
            let _ = write_file_atomic_0600(&path, expected.as_bytes());
        }
    }
}
