#[cfg(desktop)]
use std::time::UNIX_EPOCH;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow};
use url::Url;

#[cfg(desktop)]
use super::{
    allow_local_development, development_target_url, is_recovery_url, matches_path_segment,
    navigation_allowed,
};
use super::{is_bootstrap_url, STARTUP};

#[cfg(desktop)]
pub const RESET_WEB_CACHE_MENU_ID: &str = "reset-web-cache";
#[cfg(desktop)]
pub const RESET_WEB_CACHE_LABEL: &str = "Reset Cache & Reload";

const INSTALL_STAMP_FILE: &str = "web-cache-stamp";
const RETRY_MARKER_SEPARATOR: &str = "\tretry=";
const MAX_INSTALL_STAMP_RETRIES: u8 = 3;
#[cfg(target_os = "windows")]
const STARTUP_CLEAR_TIMEOUT: Duration = Duration::from_secs(6);
#[cfg(not(target_os = "windows"))]
const STARTUP_CLEAR_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(all(desktop, target_os = "windows"))]
const MANUAL_CLEAR_TIMEOUT: Duration = Duration::from_secs(6);
#[cfg(all(desktop, not(target_os = "windows")))]
const MANUAL_CLEAR_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(desktop)]
const UNLOAD_WAIT_TIMEOUT: Duration = Duration::from_millis(500);
#[cfg(desktop)]
const UNLOAD_POLL_INTERVAL: Duration = Duration::from_millis(20);

static CACHE_RESET_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static STAMP_TMP_COUNTER: AtomicU64 = AtomicU64::new(0);
#[cfg(test)]
thread_local! {
    static THREAD_STAMP_WRITES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

struct ResetGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> ResetGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self { flag })
    }
}

impl Drop for ResetGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

#[cfg(any(desktop, test))]
fn format_install_stamp(version: &str, exe_mtime_secs: Option<u64>) -> String {
    match exe_mtime_secs {
        Some(secs) => format!("{version}:{secs}"),
        None => version.to_string(),
    }
}

#[cfg(any(target_os = "ios", test))]
fn format_ios_bundle_stamp(
    short_version: Option<&str>,
    build_version: Option<&str>,
    fallback_version: &str,
) -> String {
    let short = short_version
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let build = build_version
        .map(str::trim)
        .filter(|value| !value.is_empty());
    match (short, build) {
        (Some(short), Some(build)) => format!("{short}+{build}"),
        (Some(short), None) => short.to_string(),
        (None, Some(build)) => format!("{fallback_version}+{build}"),
        (None, None) => fallback_version.to_string(),
    }
}

#[cfg(desktop)]
fn current_install_stamp(version: &str) -> String {
    let mtime = std::env::current_exe()
        .ok()
        .and_then(|path| fs::metadata(path).ok())
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs());
    format_install_stamp(version, mtime)
}

#[cfg(target_os = "ios")]
fn current_install_stamp(fallback_version: &str) -> String {
    use objc2_foundation::{NSBundle, NSString};

    let info = NSBundle::mainBundle().infoDictionary();
    let read_key = |key: &str| -> Option<String> {
        let dict = info.as_ref()?;
        let ns_key = NSString::from_str(key);
        let value = dict.objectForKey(&ns_key)?;
        value.downcast::<NSString>().ok().map(|s| s.to_string())
    };
    let short_version = read_key("CFBundleShortVersionString");
    let build_version = read_key("CFBundleVersion");
    format_ios_bundle_stamp(
        short_version.as_deref(),
        build_version.as_deref(),
        fallback_version,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstallStampState {
    Completed,
    NeedsClear { prior_attempts: u8 },
    Exhausted,
}

fn format_retry_stamp(current_stamp: &str, attempts: u8) -> String {
    format!("{current_stamp}{RETRY_MARKER_SEPARATOR}{attempts}")
}

fn evaluate_install_stamp(
    stored: Option<&str>,
    current_stamp: &str,
    max_retries: u8,
) -> InstallStampState {
    let Some(trimmed) = stored.map(str::trim) else {
        return InstallStampState::NeedsClear { prior_attempts: 0 };
    };
    if trimmed == current_stamp {
        return InstallStampState::Completed;
    }
    if let Some(attempts) = trimmed
        .strip_prefix(current_stamp)
        .and_then(|rest| rest.strip_prefix(RETRY_MARKER_SEPARATOR))
        .and_then(|value| value.parse::<u8>().ok())
    {
        if attempts >= max_retries {
            return InstallStampState::Exhausted;
        }
        return InstallStampState::NeedsClear {
            prior_attempts: attempts,
        };
    }
    InstallStampState::NeedsClear { prior_attempts: 0 }
}

fn next_stamp_payload(
    current_stamp: &str,
    prior_attempts: u8,
    result: Result<(), ()>,
) -> String {
    match result {
        Ok(()) => current_stamp.to_string(),
        Err(()) => format_retry_stamp(current_stamp, prior_attempts.saturating_add(1)),
    }
}

fn install_stamp_state(path: &Path, current_stamp: &str) -> InstallStampState {
    let stored = fs::read_to_string(path).ok();
    evaluate_install_stamp(stored.as_deref(), current_stamp, MAX_INSTALL_STAMP_RETRIES)
}

fn persist_install_stamp(path: &Path, stamp: &str) -> bool {
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let seq = STAMP_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    #[cfg(test)]
    THREAD_STAMP_WRITES.with(|count| count.set(count.get() + 1));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(INSTALL_STAMP_FILE);
    let tmp = path.with_file_name(format!("{file_name}.tmp.{}.{seq}", std::process::id()));
    if fs::write(&tmp, stamp).is_ok() && fs::rename(&tmp, path).is_ok() {
        return true;
    }
    let _ = fs::remove_file(&tmp);
    fs::write(path, stamp).is_ok()
}

fn persist_late_ok_install_stamp(path: &Path, expected_stamp: &str) -> bool {
    match fs::read_to_string(path) {
        Ok(stored) => {
            let trimmed = stored.trim();
            if trimmed == expected_stamp {
                return true;
            }
            if !trimmed
                .strip_prefix(expected_stamp)
                .is_some_and(|rest| rest.starts_with(RETRY_MARKER_SEPARATOR))
            {
                return false;
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return false,
    }
    persist_install_stamp(path, expected_stamp)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StartupStampPhase {
    Pending,
    PrimaryWritten,
    LateOkFirst,
}

struct StartupStampReconciler {
    path: PathBuf,
    stamp: String,
    prior_attempts: u8,
    phase: Mutex<StartupStampPhase>,
}

impl StartupStampReconciler {
    fn new(path: PathBuf, stamp: String, prior_attempts: u8) -> Self {
        Self {
            path,
            stamp,
            prior_attempts,
            phase: Mutex::new(StartupStampPhase::Pending),
        }
    }

    fn record_primary(&self, result: Result<(), ()>) -> Result<(), ()> {
        let mut phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        let effective = if result.is_ok() || *phase == StartupStampPhase::LateOkFirst {
            Ok(())
        } else {
            Err(())
        };
        let payload = next_stamp_payload(&self.stamp, self.prior_attempts, effective);
        let _ = persist_install_stamp(&self.path, &payload);
        *phase = StartupStampPhase::PrimaryWritten;
        effective
    }

    fn record_late_ok(&self) -> bool {
        let mut phase = self.phase.lock().unwrap_or_else(|e| e.into_inner());
        if *phase == StartupStampPhase::Pending {
            *phase = StartupStampPhase::LateOkFirst;
            return true;
        }
        persist_late_ok_install_stamp(&self.path, &self.stamp)
    }
}

fn current_stamp_path_and_value(handle: &AppHandle) -> Option<(PathBuf, String)> {
    let path = handle
        .path()
        .app_config_dir()
        .ok()?
        .join(INSTALL_STAMP_FILE);
    let stamp = current_install_stamp(&handle.package_info().version.to_string());
    Some((path, stamp))
}

fn pending_install_stamp(handle: &AppHandle) -> Option<(PathBuf, String, u8)> {
    let (path, stamp) = current_stamp_path_and_value(handle)?;
    match install_stamp_state(&path, &stamp) {
        InstallStampState::NeedsClear { prior_attempts } => Some((path, stamp, prior_attempts)),
        InstallStampState::Completed | InstallStampState::Exhausted => None,
    }
}

#[cfg(desktop)]
fn resolve_reset_reload_url(current: Option<&Url>, development: bool) -> Url {
    let fallback_str = if development {
        development_target_url()
    } else {
        crate::app_origin::PRODUCTION_APP_TARGET.to_string()
    };
    let fallback = Url::parse(&fallback_str).expect("default reset target URL must parse");

    current
        .filter(|url| {
            !is_recovery_url(url)
                && !is_bootstrap_url(url)
                && navigation_allowed(url, development)
                && !crate::native_command_guard::is_denied_content_path(url.path())
                && (matches_path_segment(url.path(), "/c")
                    || matches_path_segment(url.path(), "/sign-in"))
        })
        .cloned()
        .unwrap_or(fallback)
}

#[cfg(desktop)]
fn should_use_reload(current: Option<&Url>, target: &Url) -> bool {
    current.is_some_and(|url| url == target && target.fragment().is_some())
}

fn should_proceed_initial_navigation(startup_abandoned: bool, current_url: Option<&Url>) -> bool {
    !startup_abandoned && current_url.is_some_and(is_bootstrap_url)
}

fn run_once<T: Send + 'static>(
    done: impl FnOnce(T) + Send + 'static,
) -> impl Fn(T) + Clone + Send + Sync + 'static {
    let slot = Arc::new(Mutex::new(Some(done)));
    move |value| {
        let callback = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(callback) = callback {
            callback(value);
        }
    }
}

fn clear_web_cache_with_timeout(
    window: &WebviewWindow,
    timeout: Duration,
    on_late_ok: Option<Box<dyn FnOnce() + Send + Sync>>,
    on_done: impl FnOnce(Result<(), ()>) + Send + 'static,
) {
    let completed = Arc::new(AtomicBool::new(false));
    let finish = run_once(on_done);
    let finish_timeout = finish.clone();
    let completed_timeout = Arc::clone(&completed);
    let on_timeout = move || {
        if !completed_timeout.swap(true, Ordering::AcqRel) {
            crate::native_telemetry::report_non_fatal(
                "native_boot_failed",
                "cache_reset",
                "CacheResetTimeout",
                "cache_reset_timeout",
                "Selective web cache clear timed out",
                None,
                None,
            );
            finish_timeout(Err(()));
        }
    };
    #[cfg(desktop)]
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(timeout).await;
        on_timeout();
    });
    #[cfg(target_os = "ios")]
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(timeout);
        on_timeout();
    });

    let finish_ok = finish.clone();
    let completed_ok = Arc::clone(&completed);
    let late_ok = Mutex::new(on_late_ok);
    let finish_err = finish.clone();
    let completed_err = Arc::clone(&completed);
    let completed_dispatch_err = Arc::clone(&completed);
    if let Err(error) = window.with_webview(move |platform| {
        let mark_done = move |result: Result<(), String>| {
            if !completed_ok.swap(true, Ordering::AcqRel) {
                match result {
                    Ok(()) => finish_ok(Ok(())),
                    Err(clear_error) => {
                        eprintln!("selective web cache clear failed: {clear_error}");
                        crate::native_telemetry::report_non_fatal(
                            "native_boot_failed",
                            "cache_reset",
                            "CacheResetError",
                            "cache_reset_error",
                            &clear_error,
                            None,
                            None,
                        );
                        finish_ok(Err(()));
                    }
                }
            } else if result.is_ok() {
                if let Some(callback) = late_ok
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                {
                    tauri::async_runtime::spawn_blocking(callback);
                }
            }
        };
        if let Err(clear_error) = clear_platform_web_cache(platform, mark_done) {
            eprintln!("selective web cache clear unavailable: {clear_error}");
            if !completed_err.swap(true, Ordering::AcqRel) {
                crate::native_telemetry::report_non_fatal(
                    "native_boot_failed",
                    "cache_reset",
                    "CacheResetError",
                    "cache_reset_error",
                    &clear_error,
                    None,
                    None,
                );
                tauri::async_runtime::spawn(async move {
                    finish_err(Err(()));
                });
            }
        }
    }) {
        eprintln!("selective web cache clear dispatch unavailable: {error}");
        if !completed_dispatch_err.swap(true, Ordering::AcqRel) {
            crate::native_telemetry::report_non_fatal(
                "native_boot_failed",
                "cache_reset",
                "CacheResetError",
                "cache_reset_dispatch_error",
                &error.to_string(),
                None,
                None,
            );
            tauri::async_runtime::spawn(async move {
                finish(Err(()));
            });
        }
    }
}

pub(super) fn run_before_initial_navigation(
    window: &WebviewWindow,
    proceed: impl FnOnce(WebviewWindow) + Send + 'static,
) {
    let Some((stamp_path, stamp, prior_attempts)) = pending_install_stamp(window.app_handle())
    else {
        proceed(window.clone());
        return;
    };
    let Some(guard) = ResetGuard::acquire(&CACHE_RESET_IN_PROGRESS) else {
        return;
    };
    let app = window.app_handle().clone();
    let target_window = window.clone();
    let reconciler = Arc::new(StartupStampReconciler::new(stamp_path, stamp, prior_attempts));
    let late_reconciler = Arc::clone(&reconciler);
    let on_late_ok: Box<dyn FnOnce() + Send + Sync> = Box::new(move || {
        let _ = late_reconciler.record_late_ok();
    });
    clear_web_cache_with_timeout(window, STARTUP_CLEAR_TIMEOUT, Some(on_late_ok), move |result| {
        let effective = reconciler.record_primary(result);
        if effective.is_err() && prior_attempts.saturating_add(1) >= MAX_INSTALL_STAMP_RETRIES {
            crate::native_telemetry::report_non_fatal(
                "native_boot_failed",
                "cache_reset",
                "CacheResetRetriesExhausted",
                "cache_reset_retries_exhausted",
                "Selective web cache clear exhausted startup retries",
                None,
                Some(u32::from(MAX_INSTALL_STAMP_RETRIES)),
            );
        }
        let dispatch_window = target_window.clone();
        if app
            .run_on_main_thread(move || {
                let _guard = guard;
                if should_proceed_initial_navigation(
                    STARTUP.is_abandoned(),
                    dispatch_window.url().ok().as_ref(),
                ) {
                    proceed(dispatch_window);
                }
            })
            .is_err()
        {
            super::initialization_failure(&target_window);
        }
    });
}

#[cfg(desktop)]
pub fn handle_menu_event(handle: &AppHandle, id: &str) -> bool {
    if id != RESET_WEB_CACHE_MENU_ID {
        return false;
    }
    reset_web_cache_and_reload(handle);
    true
}

#[cfg(desktop)]
fn reset_park_url() -> Url {
    #[cfg(windows)]
    let raw = super::WINDOWS_BOOTSTRAP_URL;
    #[cfg(not(windows))]
    let raw = "alook-recovery://localhost/bootstrap";
    Url::parse(raw).expect("reset park URL must parse")
}

#[cfg(desktop)]
pub fn reset_web_cache_and_reload(handle: &AppHandle) {
    let Some(guard) = ResetGuard::acquire(&CACHE_RESET_IN_PROGRESS) else {
        return;
    };
    let owner = handle.clone();
    let _ = handle.run_on_main_thread(move || {
        crate::commands::show_main_window(&owner);
        let Some(window) = owner.get_webview_window("main") else {
            drop(guard);
            return;
        };
        let current = window.url().ok();
        let target = resolve_reset_reload_url(current.as_ref(), allow_local_development());
        STARTUP.abandon();
        crate::native_command_guard::clear_main_window_taint();
        // Unload the active origin first so WKWebView/WebView2 release live Service Worker
        // clients before removing ServiceWorkerRegistrations and CacheStorage.
        let parked = current.as_ref().is_some_and(is_bootstrap_url)
            || window.navigate(reset_park_url()).is_ok();
        let wait_app = owner.clone();
        let wait_window = window.clone();
        tauri::async_runtime::spawn(async move {
            if parked {
                let deadline = tokio::time::Instant::now() + UNLOAD_WAIT_TIMEOUT;
                while tokio::time::Instant::now() < deadline {
                    if wait_window
                        .url()
                        .ok()
                        .as_ref()
                        .is_some_and(is_bootstrap_url)
                    {
                        break;
                    }
                    tokio::time::sleep(UNLOAD_POLL_INTERVAL).await;
                }
            }
            let clear_app = wait_app.clone();
            let clear_window = wait_window.clone();
            if wait_app
                .run_on_main_thread(move || {
                    let nav_app = clear_app.clone();
                    let nav_window = clear_window.clone();
                    clear_web_cache_with_timeout(
                        &clear_window,
                        MANUAL_CLEAR_TIMEOUT,
                        None,
                        move |result| {
                            if result.is_ok() {
                                if let Some((path, stamp)) = current_stamp_path_and_value(&nav_app)
                                {
                                    persist_install_stamp(&path, &stamp);
                                }
                            }
                            let _ = nav_app.run_on_main_thread(move || {
                                let _guard = guard;
                                let result = if should_use_reload(
                                    nav_window.url().ok().as_ref(),
                                    &target,
                                ) {
                                    nav_window.reload()
                                } else {
                                    nav_window.navigate(target)
                                };
                                if let Err(error) = result {
                                    eprintln!("reset web cache reload failed: {error}");
                                }
                            });
                        },
                    );
                })
                .is_err()
            {
                eprintln!("reset web cache dispatch failed");
            }
        });
    });
}

#[cfg(target_os = "windows")]
fn clear_platform_web_cache(
    platform: tauri::webview::PlatformWebview,
    on_done: impl Fn(Result<(), String>) + Send + Sync + 'static,
) -> Result<(), String> {
    use webview2_com::{
        ClearBrowsingDataCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile2, ICoreWebView2_13,
            COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
            COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
            COREWEBVIEW2_BROWSING_DATA_KINDS_SERVICE_WORKERS,
        },
    };
    use windows::core::Interface;

    let webview = unsafe { platform.controller().CoreWebView2() }.map_err(|e| e.to_string())?;
    let webview13: ICoreWebView2_13 = webview.cast().map_err(|e| e.to_string())?;
    let profile = unsafe { webview13.Profile() }.map_err(|e| e.to_string())?;
    let profile2: ICoreWebView2Profile2 = profile.cast().map_err(|e| e.to_string())?;
    let kinds = COREWEBVIEW2_BROWSING_DATA_KINDS_SERVICE_WORKERS
        | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE
        | COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE;
    let handler = ClearBrowsingDataCompletedHandler::create(Box::new(move |result| {
        on_done(result.map_err(|error| error.to_string()));
        Ok(())
    }));
    unsafe { profile2.ClearBrowsingData(kinds, &handler) }.map_err(|e| e.to_string())
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn clear_platform_web_cache(
    platform: tauri::webview::PlatformWebview,
    on_done: impl Fn(Result<(), String>) + Send + Sync + 'static,
) -> Result<(), String> {
    use block2::RcBlock;
    use objc2_foundation::{NSDate, NSSet};
    use objc2_web_kit::{
        WKWebsiteDataStore, WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeFetchCache,
        WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeServiceWorkerRegistrations,
    };

    #[cfg(target_os = "macos")]
    let store = {
        use objc2_web_kit::WKWebView;
        let ptr = platform.inner();
        if !ptr.is_null() {
            let webview = unsafe { &*ptr.cast::<WKWebView>() };
            unsafe { webview.configuration().websiteDataStore() }
        } else {
            let mtm = objc2::MainThreadMarker::new()
                .ok_or_else(|| "missing WKWebView pointer off main thread".to_string())?;
            unsafe { WKWebsiteDataStore::defaultDataStore(mtm) }
        }
    };
    #[cfg(target_os = "ios")]
    let store = {
        let _ = platform;
        let mtm = objc2::MainThreadMarker::new()
            .ok_or_else(|| "iOS cache reset invoked off main thread".to_string())?;
        unsafe { WKWebsiteDataStore::defaultDataStore(mtm) }
    };
    let types = unsafe {
        NSSet::from_slice(&[
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache,
            WKWebsiteDataTypeFetchCache,
            WKWebsiteDataTypeServiceWorkerRegistrations,
        ])
    };
    let epoch = NSDate::distantPast();
    let handler = RcBlock::new(move || on_done(Ok(())));
    unsafe {
        store.removeDataOfTypes_modifiedSince_completionHandler(&types, &epoch, &handler);
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn clear_platform_web_cache(
    platform: tauri::webview::PlatformWebview,
    on_done: impl Fn(Result<(), String>) + Send + Sync + 'static,
) -> Result<(), String> {
    use webkit2gtk::{gio, glib, WebViewExt, WebsiteDataManagerExtManual, WebsiteDataTypes};

    let webview = platform.inner();
    let manager = webview
        .website_data_manager()
        .ok_or_else(|| "missing WebKit WebsiteDataManager".to_string())?;
    let types = WebsiteDataTypes::DISK_CACHE
        | WebsiteDataTypes::MEMORY_CACHE
        | WebsiteDataTypes::OFFLINE_APPLICATION_CACHE
        | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
        | WebsiteDataTypes::DOM_CACHE;
    manager.clear(
        types,
        glib::TimeSpan::from_seconds(0),
        None::<&gio::Cancellable>,
        move |result| {
            on_done(result.map_err(|error| error.to_string()));
        },
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app_origin::{DEV_APP_TARGET, PRODUCTION_APP_TARGET};
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn install_stamp_formats_with_and_without_mtime_and_detects_upgrade_or_reinstall() {
        assert_eq!(
            format_install_stamp("0.1.108", Some(1_700_000_000)),
            "0.1.108:1700000000"
        );
        assert_eq!(format_install_stamp("0.1.108", None), "0.1.108");

        let dir =
            std::env::temp_dir().join(format!("alook-cache-stamp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let stamp_path = dir.join(INSTALL_STAMP_FILE);

        let initial = format_install_stamp("0.1.108", Some(100));
        assert_eq!(
            install_stamp_state(&stamp_path, &initial),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );

        persist_install_stamp(&stamp_path, &initial);
        assert_eq!(
            install_stamp_state(&stamp_path, &initial),
            InstallStampState::Completed
        );
        assert_eq!(
            install_stamp_state(&stamp_path, &format_install_stamp("0.1.109", Some(100))),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );
        assert_eq!(
            install_stamp_state(&stamp_path, &format_install_stamp("0.1.108", Some(200))),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );
        assert_eq!(
            install_stamp_state(&stamp_path, &format_install_stamp("0.1.108", None)),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_stamp_writes_clean_only_on_ok_and_bounds_retries_per_build() {
        let dir = std::env::temp_dir().join(format!(
            "alook-cache-stamp-retry-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let stamp_path = dir.join(INSTALL_STAMP_FILE);
        let stamp = format_install_stamp("26.12.2804", Some(1_700_000_123));

        for expected_prior in 0..MAX_INSTALL_STAMP_RETRIES {
            assert_eq!(
                install_stamp_state(&stamp_path, &stamp),
                InstallStampState::NeedsClear {
                    prior_attempts: expected_prior
                }
            );
            let retry_payload = next_stamp_payload(&stamp, expected_prior, Err(()));
            persist_install_stamp(&stamp_path, &retry_payload);
        }

        assert_eq!(
            install_stamp_state(&stamp_path, &stamp),
            InstallStampState::Exhausted
        );

        // A newer build stamp resets retries cleanly.
        let newer = format_install_stamp("26.12.2805", Some(1_700_000_200));
        assert_eq!(
            install_stamp_state(&stamp_path, &newer),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );

        // Corrupt retry suffix falls back to fresh attempt rather than skipping.
        persist_install_stamp(&stamp_path, &format!("{stamp}{RETRY_MARKER_SEPARATOR}nan"));
        assert_eq!(
            install_stamp_state(&stamp_path, &stamp),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );

        // Succeeding persists the plain clean stamp, healing any retry state.
        let clean_payload = next_stamp_payload(&stamp, 2, Ok(()));
        assert_eq!(clean_payload, stamp);
        persist_install_stamp(&stamp_path, &clean_payload);
        assert_eq!(
            install_stamp_state(&stamp_path, &stamp),
            InstallStampState::Completed
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reset_reload_url_preserves_allowed_app_routes_and_falls_back_safely() {
        let room = Url::parse("https://alook.ai/c/channels/s1/c1?seq=42").unwrap();
        assert_eq!(resolve_reset_reload_url(Some(&room), false), room);

        let sign_in = Url::parse("https://alook.ai/sign-in").unwrap();
        assert_eq!(resolve_reset_reload_url(Some(&sign_in), false), sign_in);

        let dev_room = Url::parse("http://localhost:3000/c/me").unwrap();
        assert_eq!(resolve_reset_reload_url(Some(&dev_room), true), dev_room);
        assert_eq!(
            resolve_reset_reload_url(Some(&dev_room), false).as_str(),
            PRODUCTION_APP_TARGET
        );

        for untrusted in [
            "alook-recovery://localhost/bootstrap",
            "alook-recovery://localhost/network-error#target=https://alook.ai/c",
            "http://alook-recovery.localhost/network-error#reason=crash",
            "about:blank",
            "https://alook.ai/api/auth/callback/google?code=123",
            "https://alook.ai/auth/native/return",
            "https://alook.ai/c/preview/123",
            "https://alook.ai/p/some-page",
            "https://evil.example/c/me",
        ] {
            let parsed = Url::parse(untrusted).unwrap();
            assert_eq!(
                resolve_reset_reload_url(Some(&parsed), false).as_str(),
                PRODUCTION_APP_TARGET,
                "expected fallback for {untrusted}"
            );
        }

        assert_eq!(
            resolve_reset_reload_url(None, false).as_str(),
            PRODUCTION_APP_TARGET
        );
        assert_eq!(
            resolve_reset_reload_url(None, true).as_str(),
            DEV_APP_TARGET
        );
    }

    #[test]
    fn reset_guard_prevents_concurrent_resets_and_releases_on_drop() {
        let flag = AtomicBool::new(false);
        let first = ResetGuard::acquire(&flag);
        assert!(first.is_some());
        assert!(ResetGuard::acquire(&flag).is_none());
        drop(first);
        assert!(ResetGuard::acquire(&flag).is_some());
    }

    #[test]
    fn run_once_executes_callback_at_most_once_across_clones() {
        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        let trigger = run_once(move |result: Result<(), ()>| {
            assert!(result.is_ok());
            counter.fetch_add(1, Ordering::SeqCst);
        });
        let clone = trigger.clone();
        trigger(Ok(()));
        clone(Err(()));
        trigger(Err(()));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn should_use_reload_handles_same_url_fragments_without_false_positives() {
        let with_fragment = Url::parse("https://alook.ai/c/me#msg-42").unwrap();
        let without_fragment = Url::parse("https://alook.ai/c/me").unwrap();
        let other_with_fragment = Url::parse("https://alook.ai/c/me#msg-99").unwrap();

        assert!(should_use_reload(Some(&with_fragment), &with_fragment));
        assert!(!should_use_reload(
            Some(&without_fragment),
            &without_fragment
        ));
        assert!(!should_use_reload(
            Some(&other_with_fragment),
            &with_fragment
        ));
        assert!(!should_use_reload(None, &with_fragment));
    }

    #[test]
    fn should_proceed_initial_navigation_requires_live_bootstrap_document() {
        let bootstrap = Url::parse("alook-recovery://localhost/bootstrap").unwrap();
        let network_error =
            Url::parse("alook-recovery://localhost/network-error#reason=initialization").unwrap();
        let app_page = Url::parse("https://alook.ai/c").unwrap();

        assert!(should_proceed_initial_navigation(false, Some(&bootstrap)));
        assert!(!should_proceed_initial_navigation(true, Some(&bootstrap)));
        assert!(!should_proceed_initial_navigation(
            false,
            Some(&network_error)
        ));
        assert!(!should_proceed_initial_navigation(false, Some(&app_page)));
        assert!(!should_proceed_initial_navigation(false, None));
    }

    #[test]
    fn ios_bundle_stamp_combines_short_version_and_build_number_with_fallbacks() {
        assert_eq!(
            format_ios_bundle_stamp(Some("26.12.2901"), Some("42"), "26.12.0"),
            "26.12.2901+42"
        );
        // Same marketing version with bumped CFBundleVersion produces a distinct stamp.
        assert_ne!(
            format_ios_bundle_stamp(Some("26.12.2901"), Some("42"), "26.12.0"),
            format_ios_bundle_stamp(Some("26.12.2901"), Some("43"), "26.12.0")
        );
        assert_eq!(
            format_ios_bundle_stamp(Some("26.12.2901"), Some("  "), "26.12.0"),
            "26.12.2901"
        );
        assert_eq!(
            format_ios_bundle_stamp(None, Some("42"), "26.12.0"),
            "26.12.0+42"
        );
        assert_eq!(format_ios_bundle_stamp(None, None, "26.12.0"), "26.12.0");

        // Verify iOS bundle stamps flow through Ok-only persistence and bounded retries.
        let stamp_v1 = format_ios_bundle_stamp(Some("26.12.2901"), Some("42"), "26.12.0");
        let retry1 = next_stamp_payload(&stamp_v1, 0, Err(()));
        assert_eq!(
            evaluate_install_stamp(Some(&retry1), &stamp_v1, MAX_INSTALL_STAMP_RETRIES),
            InstallStampState::NeedsClear { prior_attempts: 1 }
        );
        let clean = next_stamp_payload(&stamp_v1, 1, Ok(()));
        assert_eq!(
            evaluate_install_stamp(Some(&clean), &stamp_v1, MAX_INSTALL_STAMP_RETRIES),
            InstallStampState::Completed
        );
        let stamp_v2 = format_ios_bundle_stamp(Some("26.12.2901"), Some("43"), "26.12.0");
        assert_eq!(
            evaluate_install_stamp(Some(&clean), &stamp_v2, MAX_INSTALL_STAMP_RETRIES),
            InstallStampState::NeedsClear { prior_attempts: 0 }
        );
    }

    #[test]
    fn reset_park_url_is_allowed_bootstrap_document() {
        let park = reset_park_url();
        assert!(is_bootstrap_url(&park));
        assert!(navigation_allowed(&park, false));
    }

    #[test]
    fn late_ok_after_timeout_upgrades_retry_stamp_without_clobbering_newer_builds() {
        let dir = std::env::temp_dir().join(format!("alook-cache-late-ok-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let stamp_path = dir.join(INSTALL_STAMP_FILE);
        let stamp_v1 = format_install_stamp("26.12.3002", Some(1_700_000_100));
        let stamp_v2 = format_install_stamp("26.12.3003", Some(1_700_000_200));

        // 1. Timeout writes retry=1; late Err(()) leaves retry=1; late Ok(()) upgrades to Completed.
        let rec = StartupStampReconciler::new(stamp_path.clone(), stamp_v1.clone(), 0);
        assert_eq!(rec.record_primary(Err(())), Err(()));
        assert_eq!(install_stamp_state(&stamp_path, &stamp_v1), InstallStampState::NeedsClear { prior_attempts: 1 });
        assert!(rec.record_late_ok());
        assert_eq!(install_stamp_state(&stamp_path, &stamp_v1), InstallStampState::Completed);

        // 2. Already-completed stamp skips redundant write; newer build stamp is never clobbered.
        let writes_before = THREAD_STAMP_WRITES.with(|count| count.get());
        assert!(rec.record_late_ok());
        assert_eq!(THREAD_STAMP_WRITES.with(|count| count.get()), writes_before);
        assert!(persist_install_stamp(&stamp_path, &next_stamp_payload(&stamp_v2, 0, Err(()))));
        assert!(!rec.record_late_ok());
        assert_eq!(install_stamp_state(&stamp_path, &stamp_v2), InstallStampState::NeedsClear { prior_attempts: 1 });

        // 3. Non-NotFound read error (directory at stamp path) fails closed without overwriting.
        let dir_as_stamp = dir.join("dir-stamp");
        fs::create_dir_all(&dir_as_stamp).unwrap();
        assert!(!persist_late_ok_install_stamp(&dir_as_stamp, &stamp_v1));
        assert!(dir_as_stamp.is_dir());

        // 4. Race ordering: late Ok(()) beats timeout write -> resolves Ok(()) directly.
        let _ = fs::remove_file(&stamp_path);
        let race_rec = StartupStampReconciler::new(stamp_path.clone(), stamp_v1.clone(), 2);
        assert!(race_rec.record_late_ok());
        assert_eq!(race_rec.record_primary(Err(())), Ok(()));
        assert_eq!(install_stamp_state(&stamp_path, &stamp_v1), InstallStampState::Completed);

        // 5. Concurrent persist_install_stamp writes use unique temp files and never collide.
        let handles: Vec<_> = (0..6).map(|_| {
            let (p, s) = (stamp_path.clone(), stamp_v1.clone());
            std::thread::spawn(move || persist_install_stamp(&p, &s))
        }).collect();
        for h in handles {
            assert!(h.join().unwrap());
        }
        assert_eq!(install_stamp_state(&stamp_path, &stamp_v1), InstallStampState::Completed);

        // 6. Platform timeout bounds: Windows uses 6s for startup & manual clear; non-Windows 2s/3s.
        #[cfg(target_os = "windows")]
        {
            assert_eq!(STARTUP_CLEAR_TIMEOUT, Duration::from_secs(6));
            assert_eq!(MANUAL_CLEAR_TIMEOUT, Duration::from_secs(6));
        }
        #[cfg(not(target_os = "windows"))]
        {
            assert_eq!(STARTUP_CLEAR_TIMEOUT, Duration::from_secs(2));
            #[cfg(desktop)]
            assert_eq!(MANUAL_CLEAR_TIMEOUT, Duration::from_secs(3));
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
