use super::{
    decode_windows_startup_approved, format_windows_run_command, resolve_windows_autostart_status,
    windows_run_needs_path_refresh, DesktopAutostartStatus, WindowsStartupApproval,
    WINDOWS_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME, WINDOWS_STARTUP_APPROVED_ENABLED_BYTES,
    WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
};
use std::path::PathBuf;
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS};
use windows::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
    RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_SET_VALUE, REG_BINARY,
    REG_OPTION_NON_VOLATILE, REG_SZ, REG_VALUE_TYPE,
};

const MAX_REG_BYTES: usize = 16 * 1024;

struct RegKeyGuard(HKEY);

impl Drop for RegKeyGuard {
    fn drop(&mut self) {
        unsafe { let _ = RegCloseKey(self.0); }
    }
}

fn encode_utf16_nul_bytes(value: &str) -> Vec<u8> {
    value
        .encode_utf16()
        .chain(std::iter::once(0u16))
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn decode_utf16_nul_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 2 || bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    let end = units.iter().position(|&unit| unit == 0).unwrap_or(units.len());
    String::from_utf16(&units[..end]).ok()
}

fn query_reg_value(subkey: &str, name: &str) -> Option<(REG_VALUE_TYPE, Vec<u8>)> {
    let subkey_wide = HSTRING::from(subkey);
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, &subkey_wide, Some(0), KEY_READ, &mut hkey)
    };
    if open != ERROR_SUCCESS {
        return None;
    }
    let guard = RegKeyGuard(hkey);
    let name_wide = HSTRING::from(name);
    let (mut val_type, mut len) = (REG_VALUE_TYPE::default(), 0u32);
    let probe = unsafe {
        RegQueryValueExW(guard.0, &name_wide, None, Some(&mut val_type), None, Some(&mut len))
    };
    if (probe != ERROR_SUCCESS && probe != ERROR_MORE_DATA)
        || len == 0
        || (len as usize) > MAX_REG_BYTES
    {
        return None;
    }
    let mut buf = vec![0u8; len as usize];
    let mut read_len = len;
    let read = unsafe {
        RegQueryValueExW(
            guard.0,
            &name_wide,
            None,
            Some(&mut val_type),
            Some(buf.as_mut_ptr()),
            Some(&mut read_len),
        )
    };
    if read != ERROR_SUCCESS {
        return None;
    }
    buf.truncate(read_len as usize);
    Some((val_type, buf))
}

fn read_run_value() -> Option<String> {
    let (val_type, bytes) = query_reg_value(WINDOWS_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME)?;
    (val_type == REG_SZ).then(|| decode_utf16_nul_bytes(&bytes)).flatten()
}

fn read_startup_approval() -> WindowsStartupApproval {
    match query_reg_value(WINDOWS_STARTUP_APPROVED_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME) {
        Some((REG_BINARY, bytes)) => decode_windows_startup_approved(Some(&bytes)),
        _ => WindowsStartupApproval::NotPresent,
    }
}

fn set_reg_value(
    subkey: &str,
    name: &str,
    val_type: REG_VALUE_TYPE,
    bytes: &[u8],
) -> Result<(), &'static str> {
    let subkey_wide = HSTRING::from(subkey);
    let mut hkey = HKEY::default();
    let created = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &subkey_wide,
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            None,
            &mut hkey,
            None,
        )
    };
    if created != ERROR_SUCCESS {
        return Err("autostart_registry_open_failed");
    }
    let guard = RegKeyGuard(hkey);
    let name_wide = HSTRING::from(name);
    let status = unsafe { RegSetValueExW(guard.0, &name_wide, None, val_type, Some(bytes)) };
    (status == ERROR_SUCCESS).then_some(()).ok_or("autostart_registry_write_failed")
}

fn delete_reg_value_if_present(subkey: &str, name: &str) -> Result<(), &'static str> {
    let subkey_wide = HSTRING::from(subkey);
    let mut hkey = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(HKEY_CURRENT_USER, &subkey_wide, Some(0), KEY_SET_VALUE, &mut hkey)
    };
    if open == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    if open != ERROR_SUCCESS {
        return Err("autostart_registry_open_failed");
    }
    let guard = RegKeyGuard(hkey);
    let name_wide = HSTRING::from(name);
    let status = unsafe { RegDeleteValueW(guard.0, &name_wide) };
    if status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND {
        Ok(())
    } else {
        Err("autostart_registry_delete_failed")
    }
}

fn current_exe_path() -> Result<PathBuf, &'static str> {
    let raw = std::env::current_exe().map_err(|_| "executable_unavailable")?;
    let canonical = std::fs::canonicalize(&raw).unwrap_or(raw);
    Ok(crate::external_daemon::strip_windows_verbatim_prefix_for_platform(
        &canonical, true,
    ))
}

pub(crate) fn get_status() -> DesktopAutostartStatus {
    if current_exe_path().is_err() {
        return DesktopAutostartStatus::unsupported("executable_unavailable");
    }
    resolve_windows_autostart_status(
        true,
        read_run_value().as_deref(),
        read_startup_approval(),
        None,
    )
}

pub(crate) fn set_enabled(enabled: bool) -> Result<DesktopAutostartStatus, &'static str> {
    let exe = current_exe_path()?;
    if enabled {
        let bytes = encode_utf16_nul_bytes(&format_windows_run_command(&exe)?);
        set_reg_value(WINDOWS_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME, REG_SZ, &bytes)?;
        set_reg_value(
            WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
            WINDOWS_RUN_VALUE_NAME,
            REG_BINARY,
            &WINDOWS_STARTUP_APPROVED_ENABLED_BYTES,
        )?;
    } else {
        delete_reg_value_if_present(WINDOWS_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME)?;
        let _ = delete_reg_value_if_present(
            WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
            WINDOWS_RUN_VALUE_NAME,
        );
    }
    Ok(get_status())
}

pub(crate) fn sync_registered_path_on_startup() {
    let Ok(expected) = current_exe_path().and_then(|exe| format_windows_run_command(&exe)) else {
        return;
    };
    if windows_run_needs_path_refresh(
        read_run_value().as_deref(),
        &expected,
        read_startup_approval(),
    ) {
        let bytes = encode_utf16_nul_bytes(&expected);
        let _ = set_reg_value(WINDOWS_RUN_SUBKEY, WINDOWS_RUN_VALUE_NAME, REG_SZ, &bytes);
    }
}
