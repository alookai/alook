use serde::Serialize;
use tauri::WebviewWindow;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSystemIdleSnapshot {
    pub idle_seconds: Option<u64>,
    pub locked: bool,
}

#[cfg(any(target_os = "macos", test))]
fn normalize_idle_seconds_f64(seconds: f64) -> Option<u64> {
    seconds.is_finite().then(|| seconds.max(0.0).floor() as u64)
}

#[cfg(any(windows, test))]
fn idle_seconds_from_windows_ticks(now_tick: u32, last_input_tick: u32) -> u64 {
    u64::from(now_tick.wrapping_sub(last_input_tick)) / 1000
}

#[cfg(target_os = "macos")]
fn read_os_idle_snapshot() -> DesktopSystemIdleSnapshot {
    use std::ffi::c_void;

    const HID_SYSTEM_STATE: i32 = 1;
    const UTF8_ENCODING: u32 = 0x0800_0100;
    const LOCKED_KEY: &[u8] = b"CGSSessionScreenIsLocked";

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state_id: i32, event_type: u32) -> f64;
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: *const c_void;
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFDictionaryGetValue(the_dict: *const c_void, key: *const c_void) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    let idle_seconds = normalize_idle_seconds_f64(unsafe {
        CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, u32::MAX)
    });
    let locked = unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            false
        } else {
            let key = CFStringCreateWithBytes(
                std::ptr::null(),
                LOCKED_KEY.as_ptr(),
                LOCKED_KEY.len() as isize,
                UTF8_ENCODING,
                0,
            );
            let is_locked = !key.is_null() && {
                let value = CFDictionaryGetValue(dict, key);
                CFRelease(key);
                !value.is_null() && value == kCFBooleanTrue
            };
            CFRelease(dict);
            is_locked
        }
    };
    DesktopSystemIdleSnapshot {
        idle_seconds,
        locked,
    }
}

#[cfg(windows)]
fn read_os_idle_snapshot() -> DesktopSystemIdleSnapshot {
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_SWITCHDESKTOP,
    };
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    let locked = unsafe {
        match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_SWITCHDESKTOP) {
            Ok(desktop) => {
                let _ = CloseDesktop(desktop);
                false
            }
            Err(_) => true,
        }
    };
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    let idle_seconds = unsafe {
        GetLastInputInfo(&mut info)
            .as_bool()
            .then(|| idle_seconds_from_windows_ticks(GetTickCount(), info.dwTime))
    };
    DesktopSystemIdleSnapshot {
        idle_seconds,
        locked,
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
fn read_os_idle_snapshot() -> DesktopSystemIdleSnapshot {
    DesktopSystemIdleSnapshot {
        idle_seconds: None,
        locked: false,
    }
}

#[tauri::command]
pub async fn desktop_system_idle_snapshot(
    window: WebviewWindow,
) -> Result<DesktopSystemIdleSnapshot, &'static str> {
    crate::native_command_guard::guard(&window)?;
    #[cfg(target_os = "linux")]
    {
        Ok(crate::linux_dbus::read_idle_snapshot().await)
    }
    #[cfg(not(target_os = "linux"))]
    {
        Ok(read_os_idle_snapshot())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_macos_idle_seconds_and_clamps_edge_values() {
        assert_eq!(normalize_idle_seconds_f64(0.0), Some(0));
        assert_eq!(normalize_idle_seconds_f64(-0.0), Some(0));
        assert_eq!(normalize_idle_seconds_f64(-12.5), Some(0));
        assert_eq!(normalize_idle_seconds_f64(119.9), Some(119));
        assert_eq!(normalize_idle_seconds_f64(120.0), Some(120));
        assert_eq!(normalize_idle_seconds_f64(f64::NAN), None);
        assert_eq!(normalize_idle_seconds_f64(f64::INFINITY), None);
        assert_eq!(normalize_idle_seconds_f64(f64::NEG_INFINITY), None);
        assert_eq!(normalize_idle_seconds_f64(1e30), Some(u64::MAX));
    }

    #[test]
    fn computes_windows_idle_seconds_across_tick_wraparound() {
        assert_eq!(idle_seconds_from_windows_ticks(10_500, 10_500), 0);
        assert_eq!(idle_seconds_from_windows_ticks(15_999, 10_000), 5);
        assert_eq!(idle_seconds_from_windows_ticks(3_000, u32::MAX - 2_000), 5);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_probe_returns_idle_seconds_without_crashing() {
        assert!(read_os_idle_snapshot().idle_seconds.is_some());
    }
}
