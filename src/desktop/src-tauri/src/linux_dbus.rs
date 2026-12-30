#[cfg(target_os = "linux")]
use std::ffi::{c_char, c_int, c_ulong, c_void};
#[cfg(target_os = "linux")]
use std::pin::Pin;
#[cfg(target_os = "linux")]
use std::sync::{Mutex, OnceLock};
#[cfg(target_os = "linux")]
use std::time::Duration;
#[cfg(target_os = "linux")]
use tauri::AppHandle;

#[cfg(target_os = "linux")]
use crate::desktop_idle::DesktopSystemIdleSnapshot;

#[cfg(target_os = "linux")]
const DBUS_IDLE_TIMEOUT: Duration = Duration::from_millis(400);
#[cfg(target_os = "linux")]
const TRAY_WATCHER_TIMEOUT: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct LinuxOsSuspendState {
    locked: bool,
    sleeping: bool,
}

impl LinuxOsSuspendState {
    pub(crate) fn apply(&mut self, signal: OsLifecycleSignal) -> bool {
        match signal {
            OsLifecycleSignal::LockState(locked) => self.locked = locked,
            OsLifecycleSignal::PrepareForSleep(sleeping) => self.sleeping = sleeping,
        }
        self.locked || self.sleeping
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum OsLifecycleSignal {
    LockState(bool),
    PrepareForSleep(bool),
}

pub(crate) fn select_linux_idle_seconds(
    mutter_ms: Option<u64>,
    freedesktop_ms: Option<u64>,
    xss_ms: Option<u64>,
) -> Option<u64> {
    mutter_ms
        .or(freedesktop_ms)
        .or(xss_ms)
        .map(|ms| ms / 1000)
}

pub(crate) fn select_linux_locked(
    freedesktop_active: Option<bool>,
    gnome_active: Option<bool>,
    logind_locked: Option<bool>,
) -> bool {
    freedesktop_active
        .or(gnome_active)
        .or(logind_locked)
        .unwrap_or(false)
}

pub(crate) fn should_probe_x11_idle(display_env: Option<&str>) -> bool {
    display_env.is_some_and(|value| !value.trim().is_empty())
}

pub(crate) fn resolve_login_session_id(xdg_session_id: Option<&str>) -> String {
    xdg_session_id
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("auto")
        .to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SignalMatchSpec {
    pub(crate) interface: &'static str,
    pub(crate) member: &'static str,
    pub(crate) path: Option<String>,
}

pub(crate) fn build_system_bus_match_specs(session_path: Option<&str>) -> Vec<SignalMatchSpec> {
    let mut specs = vec![SignalMatchSpec {
        interface: "org.freedesktop.login1.Manager",
        member: "PrepareForSleep",
        path: Some("/org/freedesktop/login1".to_string()),
    }];
    if let Some(path) = session_path.map(str::trim).filter(|value| !value.is_empty()) {
        specs.push(SignalMatchSpec {
            interface: "org.freedesktop.login1.Session",
            member: "Lock",
            path: Some(path.to_string()),
        });
        specs.push(SignalMatchSpec {
            interface: "org.freedesktop.login1.Session",
            member: "Unlock",
            path: Some(path.to_string()),
        });
    }
    specs
}

pub(crate) fn resolve_tray_host_available(
    tray_created: bool,
    watcher_owned: bool,
    host_registered: bool,
) -> bool {
    tray_created && watcher_owned && host_registered
}

pub(crate) fn classify_dbus_signal(
    interface: &str,
    member: &str,
    bool_arg: Option<bool>,
) -> Option<OsLifecycleSignal> {
    match (interface, member) {
        ("org.freedesktop.ScreenSaver" | "org.gnome.ScreenSaver", "ActiveChanged") => {
            bool_arg.map(OsLifecycleSignal::LockState)
        }
        ("org.freedesktop.login1.Session", "Lock") => Some(OsLifecycleSignal::LockState(true)),
        ("org.freedesktop.login1.Session", "Unlock") => Some(OsLifecycleSignal::LockState(false)),
        ("org.freedesktop.login1.Manager", "PrepareForSleep") => {
            bool_arg.map(OsLifecycleSignal::PrepareForSleep)
        }
        _ => None,
    }
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct XScreenSaverInfo {
    window: c_ulong,
    state: c_int,
    kind: c_int,
    til_or_since: c_ulong,
    idle: c_ulong,
    event_mask: c_ulong,
}

#[cfg(target_os = "linux")]
fn probe_x11_idle_ms() -> Option<u64> {
    let display_env = std::env::var("DISPLAY").ok();
    if !should_probe_x11_idle(display_env.as_deref()) {
        return None;
    }

    type XOpenDisplayFn = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    type XDefaultRootWindowFn = unsafe extern "C" fn(*mut c_void) -> c_ulong;
    type XFreeFn = unsafe extern "C" fn(*mut c_void) -> c_int;
    type XCloseDisplayFn = unsafe extern "C" fn(*mut c_void) -> c_int;
    type XssAllocInfoFn = unsafe extern "C" fn() -> *mut XScreenSaverInfo;
    type XssQueryInfoFn =
        unsafe extern "C" fn(*mut c_void, c_ulong, *mut XScreenSaverInfo) -> c_int;

    const RTLD_FLAGS: c_int = libc::RTLD_LAZY | libc::RTLD_LOCAL;

    unsafe {
        let x11 = libc::dlopen(c"libX11.so.6".as_ptr(), RTLD_FLAGS);
        if x11.is_null() {
            return None;
        }
        let xss = libc::dlopen(c"libXss.so.1".as_ptr(), RTLD_FLAGS);
        if xss.is_null() {
            libc::dlclose(x11);
            return None;
        }

        let result = (|| -> Option<u64> {
            let open_ptr = libc::dlsym(x11, c"XOpenDisplay".as_ptr());
            let root_ptr = libc::dlsym(x11, c"XDefaultRootWindow".as_ptr());
            let free_ptr = libc::dlsym(x11, c"XFree".as_ptr());
            let close_ptr = libc::dlsym(x11, c"XCloseDisplay".as_ptr());
            let alloc_ptr = libc::dlsym(xss, c"XScreenSaverAllocInfo".as_ptr());
            let query_ptr = libc::dlsym(xss, c"XScreenSaverQueryInfo".as_ptr());
            if open_ptr.is_null()
                || root_ptr.is_null()
                || free_ptr.is_null()
                || close_ptr.is_null()
                || alloc_ptr.is_null()
                || query_ptr.is_null()
            {
                return None;
            }

            let x_open_display: XOpenDisplayFn = std::mem::transmute(open_ptr);
            let x_default_root_window: XDefaultRootWindowFn = std::mem::transmute(root_ptr);
            let x_free: XFreeFn = std::mem::transmute(free_ptr);
            let x_close_display: XCloseDisplayFn = std::mem::transmute(close_ptr);
            let xss_alloc_info: XssAllocInfoFn = std::mem::transmute(alloc_ptr);
            let xss_query_info: XssQueryInfoFn = std::mem::transmute(query_ptr);

            let display = x_open_display(std::ptr::null());
            if display.is_null() {
                return None;
            }
            let info = xss_alloc_info();
            let idle_ms = if info.is_null() {
                None
            } else {
                let root = x_default_root_window(display);
                let ok = xss_query_info(display, root, info) != 0;
                let value = ok.then(|| u64::from((*info).idle));
                x_free(info.cast::<c_void>());
                value
            };
            x_close_display(display);
            idle_ms
        })();

        libc::dlclose(xss);
        libc::dlclose(x11);
        result
    }
}

#[cfg(target_os = "linux")]
pub fn has_appindicator_library() -> bool {
    const CANDIDATES: [&std::ffi::CStr; 2] = [
        c"libayatana-appindicator3.so.1",
        c"libappindicator3.so.1",
    ];
    for lib in CANDIDATES {
        let handle = unsafe { libc::dlopen(lib.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL) };
        if !handle.is_null() {
            unsafe {
                libc::dlclose(handle);
            }
            return true;
        }
    }
    false
}

#[cfg(target_os = "linux")]
async fn query_bool_property(
    conn: &zbus::Connection,
    destination: &str,
    path: &str,
    interface: &str,
    property: &str,
) -> Option<bool> {
    let reply = conn
        .call_method(
            Some(destination),
            path,
            Some("org.freedesktop.DBus.Properties"),
            "Get",
            &(interface, property),
        )
        .await
        .ok()?;
    let value: zbus::zvariant::OwnedValue = reply.body().deserialize().ok()?;
    bool::try_from(value).ok()
}

#[cfg(target_os = "linux")]
async fn resolve_logind_session_path(conn: &zbus::Connection) -> Option<String> {
    let session_id = resolve_login_session_id(std::env::var("XDG_SESSION_ID").ok().as_deref());
    if let Ok(reply) = conn
        .call_method(
            Some("org.freedesktop.login1"),
            "/org/freedesktop/login1",
            Some("org.freedesktop.login1.Manager"),
            "GetSession",
            &(session_id.as_str(),),
        )
        .await
    {
        if let Ok(path) = reply.body().deserialize::<zbus::zvariant::OwnedObjectPath>() {
            return Some(path.as_str().to_string());
        }
    }
    let reply = conn
        .call_method(
            Some("org.freedesktop.login1"),
            "/org/freedesktop/login1",
            Some("org.freedesktop.login1.Manager"),
            "GetSessionByPID",
            &(std::process::id(),),
        )
        .await
        .ok()?;
    let path: zbus::zvariant::OwnedObjectPath = reply.body().deserialize().ok()?;
    Some(path.as_str().to_string())
}

#[cfg(target_os = "linux")]
pub(crate) async fn query_status_notifier_state_async() -> (bool, bool) {
    let Ok(conn) = zbus::Connection::session().await else {
        return (false, false);
    };
    let watcher_owned = conn
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus"),
            "NameHasOwner",
            &("org.kde.StatusNotifierWatcher",),
        )
        .await
        .ok()
        .and_then(|reply| reply.body().deserialize::<bool>().ok())
        .unwrap_or(false);
    if !watcher_owned {
        return (false, false);
    }
    let host_registered = query_bool_property(
        &conn,
        "org.kde.StatusNotifierWatcher",
        "/StatusNotifierWatcher",
        "org.kde.StatusNotifierWatcher",
        "IsStatusNotifierHostRegistered",
    )
    .await
    .unwrap_or(false);
    (watcher_owned, host_registered)
}

#[cfg(target_os = "linux")]
pub fn query_status_notifier_state() -> (bool, bool) {
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(TRAY_WATCHER_TIMEOUT, query_status_notifier_state_async())
            .await
            .unwrap_or((false, false))
    })
}

#[cfg(target_os = "linux")]
async fn call_dbus_unit<T>(
    conn: &zbus::Connection,
    destination: &str,
    path: &str,
    interface: &str,
    method: &str,
) -> Option<T>
where
    T: for<'d> zbus::zvariant::DynamicDeserialize<'d>,
{
    let reply = conn
        .call_method(Some(destination), path, Some(interface), method, &())
        .await
        .ok()?;
    reply.body().deserialize::<T>().ok()
}

#[cfg(target_os = "linux")]
async fn read_idle_snapshot_inner() -> DesktopSystemIdleSnapshot {
    let session = zbus::Connection::session().await.ok();

    let mutter_ms = match session.as_ref() {
        Some(conn) => {
            call_dbus_unit::<u64>(
                conn,
                "org.gnome.Mutter.IdleMonitor",
                "/org/gnome/Mutter/IdleMonitor/Core",
                "org.gnome.Mutter.IdleMonitor",
                "GetIdletime",
            )
            .await
        }
        None => None,
    };

    let freedesktop_ms = match (mutter_ms, session.as_ref()) {
        (None, Some(conn)) => call_dbus_unit::<u32>(
            conn,
            "org.freedesktop.ScreenSaver",
            "/ScreenSaver",
            "org.freedesktop.ScreenSaver",
            "GetSessionIdleTime",
        )
        .await
        .map(u64::from),
        _ => None,
    };

    let xss_ms = if mutter_ms.is_none() && freedesktop_ms.is_none() {
        tokio::task::spawn_blocking(probe_x11_idle_ms)
            .await
            .ok()
            .flatten()
    } else {
        None
    };

    let freedesktop_active = match session.as_ref() {
        Some(conn) => {
            call_dbus_unit::<bool>(
                conn,
                "org.freedesktop.ScreenSaver",
                "/ScreenSaver",
                "org.freedesktop.ScreenSaver",
                "GetActive",
            )
            .await
        }
        None => None,
    };

    let gnome_active = match (freedesktop_active, session.as_ref()) {
        (None, Some(conn)) => {
            call_dbus_unit::<bool>(
                conn,
                "org.gnome.ScreenSaver",
                "/org/gnome/ScreenSaver",
                "org.gnome.ScreenSaver",
                "GetActive",
            )
            .await
        }
        _ => None,
    };

    let logind_locked = if freedesktop_active.is_none() && gnome_active.is_none() {
        match zbus::Connection::system().await.ok() {
            Some(sys_conn) => match resolve_logind_session_path(&sys_conn).await {
                Some(path) => {
                    query_bool_property(
                        &sys_conn,
                        "org.freedesktop.login1",
                        &path,
                        "org.freedesktop.login1.Session",
                        "LockedHint",
                    )
                    .await
                }
                None => None,
            },
            None => None,
        }
    } else {
        None
    };

    DesktopSystemIdleSnapshot {
        idle_seconds: select_linux_idle_seconds(mutter_ms, freedesktop_ms, xss_ms),
        locked: select_linux_locked(freedesktop_active, gnome_active, logind_locked),
    }
}

#[cfg(target_os = "linux")]
pub async fn read_idle_snapshot() -> DesktopSystemIdleSnapshot {
    tokio::time::timeout(DBUS_IDLE_TIMEOUT, read_idle_snapshot_inner())
        .await
        .unwrap_or(DesktopSystemIdleSnapshot {
            idle_seconds: None,
            locked: false,
        })
}

#[cfg(target_os = "linux")]
static MONITOR_TASKS: OnceLock<Mutex<Vec<tauri::async_runtime::JoinHandle<()>>>> = OnceLock::new();

#[cfg(target_os = "linux")]
static OS_SUSPEND_STATE: Mutex<LinuxOsSuspendState> = Mutex::new(LinuxOsSuspendState {
    locked: false,
    sleeping: false,
});

#[cfg(target_os = "linux")]
fn monitor_tasks() -> &'static Mutex<Vec<tauri::async_runtime::JoinHandle<()>>> {
    MONITOR_TASKS.get_or_init(|| Mutex::new(Vec::new()))
}

#[cfg(target_os = "linux")]
async fn next_stream_message(
    stream: &mut zbus::MessageStream,
) -> Option<zbus::Result<zbus::Message>> {
    use zbus::export::futures_core::Stream;
    std::future::poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)).await
}

#[cfg(target_os = "linux")]
async fn register_signal_match(
    conn: &zbus::Connection,
    interface: &str,
    member: &str,
    path: Option<&str>,
) {
    let Ok(builder) = zbus::MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(interface)
    else {
        return;
    };
    let Ok(builder) = builder.member(member) else {
        return;
    };
    let builder = match path {
        Some(object_path) => match builder.path(object_path) {
            Ok(updated) => updated,
            Err(_) => return,
        },
        None => builder,
    };
    let rule = builder.build().to_string();
    let _ = conn
        .call_method(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            Some("org.freedesktop.DBus"),
            "AddMatch",
            &(rule.as_str(),),
        )
        .await;
}

#[cfg(target_os = "linux")]
fn handle_dbus_message(app: &AppHandle, message: &zbus::Message) {
    if message.message_type() != zbus::message::Type::Signal {
        return;
    }
    let header = message.header();
    let Some(interface) = header.interface().map(|value| value.as_str()) else {
        return;
    };
    let Some(member) = header.member().map(|value| value.as_str()) else {
        return;
    };
    let bool_arg = message.body().deserialize::<bool>().ok();
    if let Some(signal) = classify_dbus_signal(interface, member, bool_arg) {
        let os_suspended = OS_SUSPEND_STATE
            .lock()
            .ok()
            .map(|mut state| state.apply(signal))
            .unwrap_or(match signal {
                OsLifecycleSignal::LockState(locked) => locked,
                OsLifecycleSignal::PrepareForSleep(sleeping) => sleeping,
            });
        crate::window_lifecycle::record_os_transition(app, os_suspended);
    }
}

#[cfg(target_os = "linux")]
async fn run_session_bus_monitor(app: AppHandle) {
    let Ok(conn) = zbus::Connection::session().await else {
        return;
    };
    let mut stream = zbus::MessageStream::from(&conn);
    register_signal_match(&conn, "org.freedesktop.ScreenSaver", "ActiveChanged", None).await;
    register_signal_match(&conn, "org.gnome.ScreenSaver", "ActiveChanged", None).await;
    while let Some(item) = next_stream_message(&mut stream).await {
        if let Ok(message) = item {
            handle_dbus_message(&app, &message);
        }
    }
}

#[cfg(target_os = "linux")]
async fn run_system_bus_monitor(app: AppHandle) {
    let Ok(conn) = zbus::Connection::system().await else {
        return;
    };
    let session_path = resolve_logind_session_path(&conn).await;
    let mut stream = zbus::MessageStream::from(&conn);
    for spec in build_system_bus_match_specs(session_path.as_deref()) {
        register_signal_match(&conn, spec.interface, spec.member, spec.path.as_deref()).await;
    }
    while let Some(item) = next_stream_message(&mut stream).await {
        if let Ok(message) = item {
            handle_dbus_message(&app, &message);
        }
    }
}

#[cfg(target_os = "linux")]
pub fn start_session_monitor(app: AppHandle) {
    let Ok(mut tasks) = monitor_tasks().lock() else {
        return;
    };
    if !tasks.is_empty() {
        return;
    }
    tasks.push(tauri::async_runtime::spawn(run_session_bus_monitor(
        app.clone(),
    )));
    tasks.push(tauri::async_runtime::spawn(run_system_bus_monitor(app)));
}

#[cfg(target_os = "linux")]
pub fn stop_session_monitor() {
    if let Ok(mut tasks) = monitor_tasks().lock() {
        for handle in tasks.drain(..) {
            handle.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_and_lock_fallback_order_prefers_first_available_source() {
        assert_eq!(
            select_linux_idle_seconds(Some(12_900), Some(3_000), Some(1_000)),
            Some(12)
        );
        assert_eq!(
            select_linux_idle_seconds(None, Some(45_500), Some(1_000)),
            Some(45)
        );
        assert_eq!(select_linux_idle_seconds(None, None, Some(9_999)), Some(9));
        assert_eq!(select_linux_idle_seconds(None, None, None), None);

        assert!(select_linux_locked(Some(true), Some(false), Some(false)));
        assert!(!select_linux_locked(Some(false), Some(true), Some(true)));
        assert!(select_linux_locked(None, Some(true), Some(false)));
        assert!(select_linux_locked(None, None, Some(true)));
        assert!(!select_linux_locked(None, None, None));
    }

    #[test]
    fn classifies_screensaver_and_logind_signals_strictly() {
        assert_eq!(
            classify_dbus_signal("org.freedesktop.ScreenSaver", "ActiveChanged", Some(true)),
            Some(OsLifecycleSignal::LockState(true))
        );
        assert_eq!(
            classify_dbus_signal("org.gnome.ScreenSaver", "ActiveChanged", Some(false)),
            Some(OsLifecycleSignal::LockState(false))
        );
        assert_eq!(
            classify_dbus_signal("org.freedesktop.ScreenSaver", "ActiveChanged", None),
            None
        );
        assert_eq!(
            classify_dbus_signal("org.freedesktop.login1.Session", "Lock", None),
            Some(OsLifecycleSignal::LockState(true))
        );
        assert_eq!(
            classify_dbus_signal("org.freedesktop.login1.Session", "Unlock", None),
            Some(OsLifecycleSignal::LockState(false))
        );
        assert_eq!(
            classify_dbus_signal("org.freedesktop.login1.Manager", "PrepareForSleep", Some(true)),
            Some(OsLifecycleSignal::PrepareForSleep(true))
        );
        assert_eq!(
            classify_dbus_signal(
                "org.freedesktop.login1.Manager",
                "PrepareForSleep",
                Some(false)
            ),
            Some(OsLifecycleSignal::PrepareForSleep(false))
        );
        assert_eq!(
            classify_dbus_signal("org.example.Other", "ActiveChanged", Some(true)),
            None
        );

        let mut os_state = LinuxOsSuspendState::default();
        assert!(os_state.apply(OsLifecycleSignal::LockState(true)));
        assert!(os_state.apply(OsLifecycleSignal::PrepareForSleep(true)));
        assert!(os_state.apply(OsLifecycleSignal::PrepareForSleep(false)));
        assert!(!os_state.apply(OsLifecycleSignal::LockState(false)));
    }

    #[test]
    fn tray_host_and_x11_helpers_fail_closed_when_unavailable() {
        assert!(resolve_tray_host_available(true, true, true));
        assert!(!resolve_tray_host_available(false, true, true));
        assert!(!resolve_tray_host_available(true, false, true));
        assert!(!resolve_tray_host_available(true, true, false));
        assert!(should_probe_x11_idle(Some(":0")));
        assert!(!should_probe_x11_idle(Some("   ")));
        assert!(!should_probe_x11_idle(None));
        assert_eq!(resolve_login_session_id(Some(" 42 ")), "42");
        assert_eq!(resolve_login_session_id(Some("")), "auto");
        assert_eq!(resolve_login_session_id(None), "auto");

        let scoped = build_system_bus_match_specs(Some("/org/freedesktop/login1/session/_31"));
        assert_eq!(scoped.len(), 3);
        assert!(scoped.iter().all(|spec| spec.path.is_some()));
        assert_eq!(scoped[1].interface, "org.freedesktop.login1.Session");
        assert_eq!(scoped[1].member, "Lock");
        assert_eq!(scoped[2].interface, "org.freedesktop.login1.Session");
        assert_eq!(scoped[2].member, "Unlock");

        for missing in [None, Some(""), Some("   ")] {
            let fallback = build_system_bus_match_specs(missing);
            assert_eq!(fallback.len(), 1);
            assert_eq!(fallback[0].interface, "org.freedesktop.login1.Manager");
            assert_eq!(fallback[0].member, "PrepareForSleep");
            assert!(fallback
                .iter()
                .all(|spec| spec.interface != "org.freedesktop.login1.Session"));
        }
    }
}
