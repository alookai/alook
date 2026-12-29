use std::{
    ffi::c_void,
    sync::{Mutex, OnceLock},
};
use tauri::{utils::config::WindowConfig, AppHandle, Manager, WebviewWindow};
use windows::{
    core::BOOL,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{
                DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE,
                DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE,
            },
            Gdi::ScreenToClient,
        },
        UI::{
            Input::KeyboardAndMouse::{
                TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT,
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                EnumChildWindows, GetClientRect, IsZoomed, HTMAXBUTTON, HTTOP, HTTOPLEFT,
                HTTOPRIGHT, HTTRANSPARENT, WM_NCDESTROY, WM_NCHITTEST, WM_NCLBUTTONDBLCLK,
                WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_NCMOUSELEAVE, WM_NCMOUSEMOVE,
            },
        },
    },
};

use crate::{
    desktop_chrome::{ClientRect, DesktopMaximizeButtonState},
    windows_chrome_core::{
        classify_client_point, css_rect_to_physical, dwm_border_colorref,
        supports_win11_snap_layouts, top_resize_border_physical, HitTestZone,
        MaximizeButtonInteraction, PhysicalRect,
    },
};

const TOP_SUBCLASS_ID: usize = 0xA100_6691;
const CHILD_SUBCLASS_ID: usize = 0xA100_6692;

struct WindowsChromeRuntime {
    app: Option<AppHandle>,
    top_hwnd: isize,
    dwm_rounded_ok: bool,
    child_subclass_installed: bool,
    scale_factor: f64,
    is_fullscreen: bool,
    maximize_css_rect: Option<ClientRect>,
    maximize_physical_rect: Option<PhysicalRect>,
    interaction: MaximizeButtonInteraction,
}

impl Default for WindowsChromeRuntime {
    fn default() -> Self {
        Self {
            app: None,
            top_hwnd: 0,
            dwm_rounded_ok: false,
            child_subclass_installed: false,
            scale_factor: 1.0,
            is_fullscreen: false,
            maximize_css_rect: None,
            maximize_physical_rect: None,
            interaction: MaximizeButtonInteraction::default(),
        }
    }
}

static RUNTIME: OnceLock<Mutex<WindowsChromeRuntime>> = OnceLock::new();

fn runtime() -> &'static Mutex<WindowsChromeRuntime> {
    RUNTIME.get_or_init(|| Mutex::new(WindowsChromeRuntime::default()))
}

pub(crate) fn apply_frameless_config(config: &mut WindowConfig) {
    config.decorations = false;
    config.shadow = true;
}

pub(crate) fn install_chrome(window: &WebviewWindow, dark: bool) {
    let _ = window.remove_menu();
    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0 as _);
    let dwm_rounded_ok = apply_dwm_chrome(hwnd, dark);

    let top_installed = unsafe {
        SetWindowSubclass(hwnd, Some(top_window_subclass_proc), TOP_SUBCLASS_ID, 0).as_bool()
    };
    let child_installed = if top_installed {
        subclass_child_windows(hwnd)
    } else {
        false
    };

    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);

    if let Ok(mut guard) = runtime().lock() {
        guard.app = Some(window.app_handle().clone());
        guard.top_hwnd = hwnd.0 as isize;
        guard.dwm_rounded_ok = dwm_rounded_ok;
        guard.child_subclass_installed = child_installed;
        guard.scale_factor = scale_factor;
        guard.is_fullscreen = is_fullscreen;
    }
    crate::native_geometry::changed(window);
}

pub(crate) fn ensure_webview_subclass(window: &WebviewWindow) {
    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0 as _);
    let child_installed = subclass_child_windows(hwnd);
    let changed = runtime().lock().ok().is_some_and(|mut guard| {
        let prev = supports_win11_snap_layouts(
            guard.dwm_rounded_ok,
            guard.child_subclass_installed,
        );
        guard.child_subclass_installed = guard.child_subclass_installed || child_installed;
        let next = supports_win11_snap_layouts(
            guard.dwm_rounded_ok,
            guard.child_subclass_installed,
        );
        prev != next
    });
    if changed {
        crate::native_geometry::changed(window);
    }
}

pub(crate) fn apply_theme_border(window: &WebviewWindow, dark: bool) {
    let Ok(raw_hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = HWND(raw_hwnd.0 as _);
    apply_dwm_border_color(hwnd, dark);
}

pub(crate) fn set_maximize_rect(window: &WebviewWindow, rect: Option<ClientRect>) {
    ensure_webview_subclass(window);
    let zoom = crate::zoom::current_scale(window.app_handle());
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    let physical = rect.and_then(|value| css_rect_to_physical(value, zoom, scale_factor));

    let state_changed = runtime().lock().ok().is_some_and(|mut guard| {
        guard.scale_factor = scale_factor;
        guard.is_fullscreen = is_fullscreen;
        guard.maximize_css_rect = rect;
        guard.maximize_physical_rect = physical;
        if physical.is_none() {
            guard.interaction.reset().is_some()
        } else {
            false
        }
    });
    if state_changed {
        crate::native_geometry::changed(window);
    }
}

pub(crate) fn refresh_window_metrics(window: &WebviewWindow) {
    let zoom = crate::zoom::current_scale(window.app_handle());
    let scale_factor = window.scale_factor().unwrap_or(1.0);
    let is_fullscreen = window.is_fullscreen().unwrap_or(false);
    if let Ok(mut guard) = runtime().lock() {
        guard.scale_factor = scale_factor;
        guard.is_fullscreen = is_fullscreen;
        if is_fullscreen {
            guard.interaction.reset();
        }
        guard.maximize_physical_rect = guard
            .maximize_css_rect
            .and_then(|value| css_rect_to_physical(value, zoom, scale_factor));
    }
}

pub(crate) fn clear_maximize_rect(app: &AppHandle) {
    let state_changed = runtime().lock().ok().is_some_and(|mut guard| {
        guard.maximize_css_rect = None;
        guard.maximize_physical_rect = None;
        guard.interaction.reset().is_some()
    });
    if state_changed {
        if let Some(window) = app.get_webview_window("main") {
            crate::native_geometry::changed(&window);
        }
    }
}

pub(crate) fn snapshot_snap_state() -> (bool, DesktopMaximizeButtonState) {
    runtime()
        .lock()
        .ok()
        .map(|guard| {
            let supports = supports_win11_snap_layouts(
                guard.dwm_rounded_ok,
                guard.child_subclass_installed,
            );
            let state = if supports {
                guard.interaction.state()
            } else {
                DesktopMaximizeButtonState::Idle
            };
            (supports, state)
        })
        .unwrap_or((false, DesktopMaximizeButtonState::Idle))
}

fn apply_dwm_chrome(hwnd: HWND, dark: bool) -> bool {
    let preference = DWMWCP_ROUND;
    let rounded_ok = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const DWM_WINDOW_CORNER_PREFERENCE as *const c_void,
            std::mem::size_of::<DWM_WINDOW_CORNER_PREFERENCE>() as u32,
        )
    }
    .is_ok();
    apply_dwm_border_color(hwnd, dark);
    rounded_ok
}

fn apply_dwm_border_color(hwnd: HWND, dark: bool) {
    let border_color: u32 = dwm_border_colorref(dark);
    let _ = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &border_color as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        )
    };
}

fn subclass_child_windows(top_hwnd: HWND) -> bool {
    struct EnumState {
        top_hwnd: isize,
        installed_any: bool,
    }

    unsafe extern "system" fn enum_child_proc(child: HWND, lparam: LPARAM) -> BOOL {
        let state = &mut *(lparam.0 as *mut EnumState);
        if SetWindowSubclass(
            child,
            Some(child_webview_subclass_proc),
            CHILD_SUBCLASS_ID,
            state.top_hwnd as usize,
        )
        .as_bool()
        {
            state.installed_any = true;
        }
        BOOL::from(true)
    }

    let mut state = EnumState {
        top_hwnd: top_hwnd.0 as isize,
        installed_any: false,
    };
    let _ = unsafe {
        EnumChildWindows(
            Some(top_hwnd),
            Some(enum_child_proc),
            LPARAM(&mut state as *mut EnumState as isize),
        )
    };
    state.installed_any
}

/// Pure Win32 + cached-metric hit-test classifier safe for synchronous `WM_NCHITTEST`:
/// never calls Tauri `WebviewWindow` methods (which borrow `WindowsStore` `RefCell` and allocate channels).
fn hit_test_for_screen_lparam(top_hwnd: HWND, lparam: LPARAM) -> HitTestZone {
    let screen_x = (lparam.0 & 0xffff) as i16 as i32;
    let screen_y = ((lparam.0 >> 16) & 0xffff) as i16 as i32;
    let mut pt = POINT {
        x: screen_x,
        y: screen_y,
    };
    if !unsafe { ScreenToClient(top_hwnd, &mut pt) }.as_bool() {
        return HitTestZone::Client;
    }
    let mut client = RECT::default();
    if unsafe { GetClientRect(top_hwnd, &mut client) }.is_err() {
        return HitTestZone::Client;
    }
    let client_width = client.right - client.left;

    let Ok(guard) = runtime().try_lock() else {
        return HitTestZone::Client;
    };
    let snap_enabled =
        supports_win11_snap_layouts(guard.dwm_rounded_ok, guard.child_subclass_installed);
    let maximize_rect = guard.maximize_physical_rect;
    let scale_factor = guard.scale_factor;
    let is_fullscreen = guard.is_fullscreen;
    drop(guard);

    let is_maximized = unsafe { IsZoomed(top_hwnd) }.as_bool();
    let top_resize_px = top_resize_border_physical(scale_factor);
    classify_client_point(
        pt.x,
        pt.y,
        client_width,
        top_resize_px,
        maximize_rect,
        is_maximized,
        is_fullscreen,
        snap_enabled,
    )
}

fn dispatch_geometry_change(app: Option<AppHandle>) {
    let Some(handle) = app else {
        return;
    };
    let owner = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        if let Some(window) = owner.get_webview_window("main") {
            crate::native_geometry::changed(&window);
        }
    });
}

fn dispatch_toggle_maximize(app: Option<AppHandle>) {
    let Some(handle) = app else {
        return;
    };
    let owner = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        if let Some(window) = owner.get_webview_window("main") {
            if window.is_maximized().unwrap_or(false) {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
    });
}

unsafe extern "system" fn child_webview_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid_subclass: usize,
    ref_data: usize,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => {
            let top_hwnd = HWND(ref_data as *mut c_void);
            if !top_hwnd.0.is_null()
                && hit_test_for_screen_lparam(top_hwnd, lparam) != HitTestZone::Client
            {
                return LRESULT(HTTRANSPARENT as isize);
            }
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(hwnd, Some(child_webview_subclass_proc), CHILD_SUBCLASS_ID);
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}

unsafe extern "system" fn top_window_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid_subclass: usize,
    _ref_data: usize,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => match hit_test_for_screen_lparam(hwnd, lparam) {
            HitTestZone::TopLeftResize => return LRESULT(HTTOPLEFT as isize),
            HitTestZone::TopRightResize => return LRESULT(HTTOPRIGHT as isize),
            HitTestZone::TopResize => return LRESULT(HTTOP as isize),
            HitTestZone::MaximizeButton => return LRESULT(HTMAXBUTTON as isize),
            HitTestZone::Client => {}
        },
        WM_NCMOUSEMOVE => {
            let in_max_button = wparam.0 as u32 == HTMAXBUTTON;
            if in_max_button {
                let mut tme = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_NONCLIENT | TME_LEAVE,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                let _ = TrackMouseEvent(&mut tme);
            }
            let notify_app = runtime().try_lock().ok().and_then(|mut guard| {
                guard
                    .interaction
                    .on_nc_hover(in_max_button)
                    .is_some()
                    .then(|| guard.app.clone())
                    .flatten()
            });
            dispatch_geometry_change(notify_app);
        }
        WM_NCMOUSELEAVE => {
            let notify_app = runtime().try_lock().ok().and_then(|mut guard| {
                guard
                    .interaction
                    .on_nc_mouse_leave()
                    .is_some()
                    .then(|| guard.app.clone())
                    .flatten()
            });
            dispatch_geometry_change(notify_app);
        }
        WM_NCLBUTTONDOWN => {
            if wparam.0 as u32 == HTMAXBUTTON {
                let notify_app = runtime().try_lock().ok().and_then(|mut guard| {
                    guard
                        .interaction
                        .on_nc_lbutton_down(true)
                        .is_some()
                        .then(|| guard.app.clone())
                        .flatten()
                });
                dispatch_geometry_change(notify_app);
                return LRESULT(0);
            }
        }
        WM_NCLBUTTONDBLCLK => {
            if wparam.0 as u32 == HTMAXBUTTON {
                return LRESULT(0);
            }
        }
        WM_NCLBUTTONUP => {
            let in_max_button = wparam.0 as u32 == HTMAXBUTTON;
            let (should_toggle, notify_app, toggle_app) = runtime()
                .try_lock()
                .ok()
                .map(|mut guard| {
                    let (toggle, next) = guard.interaction.on_nc_lbutton_up(in_max_button);
                    let app = guard.app.clone();
                    let notify_app = if next.is_some() { app.clone() } else { None };
                    let toggle_app = if toggle { app } else { None };
                    (toggle, notify_app, toggle_app)
                })
                .unwrap_or((false, None, None));
            dispatch_geometry_change(notify_app);
            if should_toggle {
                dispatch_toggle_maximize(toggle_app);
                return LRESULT(0);
            }
            if in_max_button {
                return LRESULT(0);
            }
        }
        WM_NCDESTROY => {
            let _ = RemoveWindowSubclass(hwnd, Some(top_window_subclass_proc), TOP_SUBCLASS_ID);
            if let Ok(mut guard) = runtime().try_lock() {
                if guard.top_hwnd == hwnd.0 as isize {
                    guard.top_hwnd = 0;
                    guard.child_subclass_installed = false;
                    guard.maximize_css_rect = None;
                    guard.maximize_physical_rect = None;
                    guard.interaction.reset();
                }
            }
        }
        _ => {}
    }
    DefSubclassProc(hwnd, msg, wparam, lparam)
}
