use super::{
    format_linux_desktop_entry, parse_linux_desktop_entry, resolve_linux_autostart_dir,
    resolve_linux_exec_path, write_file_atomic_0600, DesktopAutostartStatus,
    LINUX_DESKTOP_FILE_NAME,
};
use std::fs;
use std::path::PathBuf;

fn desktop_file_path() -> Result<PathBuf, &'static str> {
    let dir = resolve_linux_autostart_dir(&|key| std::env::var_os(key))
        .ok_or("autostart_dir_unavailable")?;
    Ok(dir.join(LINUX_DESKTOP_FILE_NAME))
}

fn current_exec_path() -> Result<PathBuf, &'static str> {
    let appimage = std::env::var_os("APPIMAGE");
    let exe = std::env::current_exe().ok();
    resolve_linux_exec_path(appimage.as_deref(), exe.as_deref(), &|p| p.is_file())
}

pub(crate) fn get_status() -> DesktopAutostartStatus {
    if let Err(reason) = current_exec_path() {
        return DesktopAutostartStatus::unsupported(reason);
    }
    let Ok(path) = desktop_file_path() else {
        return DesktopAutostartStatus::unsupported("autostart_dir_unavailable");
    };
    let Ok(contents) = fs::read_to_string(&path) else {
        return DesktopAutostartStatus::supported(false, false, false, false);
    };
    let parsed = parse_linux_desktop_entry(&contents);
    DesktopAutostartStatus::supported(parsed.enabled, false, parsed.disabled_by_system, false)
}

pub(crate) fn set_enabled(enabled: bool) -> Result<DesktopAutostartStatus, &'static str> {
    let exe = current_exec_path()?;
    let path = desktop_file_path()?;
    if enabled {
        let body = format_linux_desktop_entry(&exe)?;
        write_file_atomic_0600(&path, body.as_bytes()).map_err(|_| "autostart_write_failed")?;
    } else if path.exists() {
        fs::remove_file(&path).map_err(|_| "autostart_remove_failed")?;
    }
    Ok(get_status())
}

pub(crate) fn sync_registered_path_on_startup() {
    let (Ok(exe), Ok(path)) = (current_exec_path(), desktop_file_path()) else {
        return;
    };
    let Ok(contents) = fs::read_to_string(&path) else {
        return;
    };
    let parsed = parse_linux_desktop_entry(&contents);
    if !parsed.enabled || parsed.disabled_by_system {
        return;
    }
    if let Ok(expected) = format_linux_desktop_entry(&exe) {
        if contents != expected {
            let _ = write_file_atomic_0600(&path, expected.as_bytes());
        }
    }
}
