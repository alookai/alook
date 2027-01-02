use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};
#[cfg(any(not(target_os = "android"), test))]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
#[cfg(any(not(target_os = "android"), test))]
use std::time::{Duration, Instant};
use tauri::http::{Request, Response, StatusCode};
use tauri::Manager;
use url::Url;

#[cfg(any(desktop, target_os = "ios"))]
mod cache_reset;
#[cfg(all(desktop, debug_assertions))]
pub(crate) mod cache_reset_smoke;
#[cfg(all(debug_assertions, any(target_os = "ios", target_os = "macos")))]
mod direct_probe;
mod frame_handoff;
#[cfg(all(debug_assertions, target_os = "linux"))]
mod linux_direct_probe;
#[cfg(desktop)]
pub use cache_reset::{handle_menu_event, RESET_WEB_CACHE_LABEL, RESET_WEB_CACHE_MENU_ID};
#[cfg(mobile)]
use frame_handoff::document_code;
#[cfg(any(target_os = "ios", test))]
use frame_handoff::LocalDocument;
#[cfg(desktop)]
pub(crate) use frame_handoff::stop_bootstrap_watch;
use frame_handoff::{consume_local_frame, local_document, FrameDelivery, FrameHandoff};
pub(crate) use frame_handoff::{set_foreground, watch_bootstrap};

pub const SCHEME: &str = "alook-recovery";
const HOST: &str = "alook-recovery.localhost";
const BOOTSTRAP_PATH: &str = "/bootstrap";
pub(crate) const MAPPED_HOST: &str = "alook-startup.invalid";
pub(crate) const MAPPED_BOOTSTRAP_URL: &str = "http://alook-startup.invalid/bootstrap.html";
#[cfg(windows)]
pub(crate) const WINDOWS_BOOTSTRAP_URL: &str = "http://alook-recovery.localhost/bootstrap";
const FRAME_READY_PATH: &str = "/frame-ready";
const FRAME_READY_SCRIPT: &str = r#"(()=>{let sent=false;const ready=()=>{if(sent)return;sent=true;requestAnimationFrame(()=>requestAnimationFrame(()=>{const image=new Image();image.onerror=()=>{if(location.pathname==='/bootstrap')location.replace(new URL('/network-error#reason=initialization',location.href))};image.src=new URL('/frame-ready',location.href).href}))};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready,{once:true});else ready()})()"#;
const RECOVERY_PATH: &str = "/network-error";
const SPLASH_BACKGROUND_LIGHT: &str = "#faf6ee";
const SPLASH_BACKGROUND_DARK: &str = "#000";
#[cfg(any(not(target_os = "android"), test))]
const CRASH_LOOP_WINDOW: Duration = Duration::from_secs(30);
#[cfg(any(not(target_os = "android"), test))]
static RECOVERY_ATTEMPT: AtomicU64 = AtomicU64::new(0);
static STARTUP: StartupRendezvous =
    StartupRendezvous::new(!cfg!(any(windows, target_os = "ios")));
static CRASH_RECOVERY: OnceLock<Mutex<CrashRecoveryState>> = OnceLock::new();
#[cfg(windows)]
static WINDOWS_MAIN_RECREATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
#[cfg(any(target_os = "ios", test))]
static IOS_BACKGROUND_SUSPENDED: AtomicBool = AtomicBool::new(false);

#[cfg(any(not(target_os = "android"), test))]
#[derive(Clone, Debug, PartialEq, Eq)]
enum CrashRecoveryAction {
    Reload(Url),
    Recovery(Url),
}

#[cfg(any(windows, test))]
#[derive(Clone, Debug, PartialEq, Eq)]
enum BrowserRecoveryAction {
    Recreate(Url),
    RecreateRecovery(Url),
    Exhausted,
}

#[derive(Default)]
struct CrashRecoveryState {
    last_allowed_url: Option<Url>,
    #[cfg(any(not(target_os = "android"), test))]
    consecutive_crashes: u32,
    #[cfg(any(not(target_os = "android"), test))]
    last_crash_at: Option<Instant>,
    #[cfg(any(windows, test))]
    browser_exits: u32,
    #[cfg(any(windows, test))]
    last_browser_exit_at: Option<Instant>,
    #[cfg(any(target_os = "ios", test))]
    deferred_reload_target: Option<Url>,
}

impl CrashRecoveryState {
    fn record_allowed_url(&mut self, url: &Url) {
        if !is_recovery_url(url) {
            self.last_allowed_url = Some(url.clone());
            #[cfg(any(target_os = "ios", test))]
            {
                self.deferred_reload_target = None;
            }
        }
    }

    #[cfg(any(not(target_os = "android"), test))]
    fn resolve_recovery_target(
        &self,
        current_url: Option<&str>,
        development: bool,
        http_transport: bool,
    ) -> Url {
        let fallback = Url::parse(crate::app_origin::app_target(development))
            .expect("default target URL must parse");
        current_url
            .and_then(|value| Url::parse(value).ok())
            .filter(|url| {
                !is_recovery_url(url)
                    && navigation_allowed_with_transports(url, development, false, http_transport)
                    && !crate::native_command_guard::is_denied_content_path(url.path())
            })
            .or_else(|| self.last_allowed_url.clone())
            .unwrap_or(fallback)
    }

    #[cfg(any(not(target_os = "android"), test))]
    fn on_process_terminated(
        &mut self,
        now: Instant,
        current_url: Option<&str>,
        development: bool,
        http_transport: bool,
    ) -> CrashRecoveryAction {
        #[cfg(any(target_os = "ios", test))]
        {
            self.deferred_reload_target = None;
        }
        let target = self.resolve_recovery_target(current_url, development, http_transport);

        if self
            .last_crash_at
            .is_some_and(|previous| now.saturating_duration_since(previous) <= CRASH_LOOP_WINDOW)
        {
            self.consecutive_crashes = self.consecutive_crashes.saturating_add(1);
        } else {
            self.consecutive_crashes = 1;
        }
        self.last_crash_at = Some(now);

        if self.consecutive_crashes <= 1 {
            CrashRecoveryAction::Reload(target)
        } else {
            let recovery = recovery_url_for_reason(target.as_str(), http_transport, Some("crash"))
                .unwrap_or_else(initialization_error_url);
            CrashRecoveryAction::Recovery(recovery)
        }
    }

    #[cfg(any(windows, test))]
    fn on_browser_process_exited(
        &mut self,
        now: Instant,
        current_url: Option<&str>,
        development: bool,
    ) -> (BrowserRecoveryAction, u32) {
        let target = self.resolve_recovery_target(current_url, development, true);
        if self
            .last_browser_exit_at
            .is_some_and(|previous| now.saturating_duration_since(previous) <= CRASH_LOOP_WINDOW)
        {
            self.browser_exits = self.browser_exits.saturating_add(1);
        } else {
            self.browser_exits = 1;
        }
        self.last_browser_exit_at = Some(now);
        let action = match self.browser_exits {
            1 => BrowserRecoveryAction::Recreate(target),
            2 => {
                let recovery = recovery_url_for_reason(target.as_str(), true, Some("crash"))
                    .unwrap_or_else(initialization_error_url);
                BrowserRecoveryAction::RecreateRecovery(recovery)
            }
            _ => BrowserRecoveryAction::Exhausted,
        };
        (action, self.browser_exits)
    }

    #[cfg(any(target_os = "ios", test))]
    fn defer_background_termination(
        &mut self,
        current_url: Option<&str>,
        development: bool,
    ) -> Url {
        let target = self.resolve_recovery_target(current_url, development, false);
        self.deferred_reload_target = Some(target.clone());
        target
    }

    #[cfg(any(target_os = "ios", test))]
    fn take_deferred_reload(&mut self) -> Option<Url> {
        self.deferred_reload_target.take()
    }
}

#[cfg(any(windows, test))]
fn handle_browser_process_exited_with(
    state: &mut CrashRecoveryState,
    taint: &crate::native_command_guard::MainWindowTaint,
    now: Instant,
    current_url: Option<&str>,
    development: bool,
) -> (BrowserRecoveryAction, u32) {
    let (action, count) = state.on_browser_process_exited(now, current_url, development);
    if matches!(action, BrowserRecoveryAction::Recreate(_)) {
        taint.clear();
    }
    (action, count)
}

#[cfg(any(target_os = "ios", test))]
fn flush_deferred_reload_with(
    state: &mut CrashRecoveryState,
    taint: &crate::native_command_guard::MainWindowTaint,
    is_background: bool,
) -> Option<Url> {
    if is_background {
        return None;
    }
    set_ios_background_suspended(false);
    let target = state.take_deferred_reload()?;
    taint.clear();
    Some(target)
}

#[cfg(target_os = "ios")]
pub(crate) fn flush_deferred_recovery(app: &tauri::AppHandle) {
    let is_bg = unsafe { platform::ios_application_is_background() };
    let target = {
        let mut state = crash_recovery_state();
        flush_deferred_reload_with(
            &mut state,
            crate::native_command_guard::main_window_taint(),
            is_bg,
        )
    };
    let Some(target) = target else {
        return;
    };
    let owner = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = owner.get_webview_window("main") {
            let _ = window.navigate(target);
        }
    });
}

#[cfg(any(target_os = "ios", test))]
pub(crate) fn set_ios_background_suspended(suspended: bool) {
    IOS_BACKGROUND_SUSPENDED.store(suspended, Ordering::Release);
}

fn crash_recovery_state() -> std::sync::MutexGuard<'static, CrashRecoveryState> {
    CRASH_RECOVERY
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(any(not(target_os = "android"), test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ProcessFailureKind {
    Exited,
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    Unresponsive,
}

#[cfg(any(not(target_os = "android"), test))]
fn handle_process_terminated_with(
    state: &mut CrashRecoveryState,
    taint: &crate::native_command_guard::MainWindowTaint,
    now: Instant,
    current_url: Option<&str>,
    development: bool,
    http_transport: bool,
    failure_kind: ProcessFailureKind,
) -> CrashRecoveryAction {
    let action = state.on_process_terminated(now, current_url, development, http_transport);
    if failure_kind == ProcessFailureKind::Exited
        && matches!(action, CrashRecoveryAction::Reload(_))
    {
        taint.clear();
    }
    action
}

#[cfg(any(not(target_os = "android"), test))]
fn handle_process_terminated(
    current_url: Option<&str>,
    development: bool,
    http_transport: bool,
    failure_kind: ProcessFailureKind,
) -> CrashRecoveryAction {
    let mut state = crash_recovery_state();
    let action = handle_process_terminated_with(
        &mut state,
        crate::native_command_guard::main_window_taint(),
        Instant::now(),
        current_url,
        development,
        http_transport,
        failure_kind,
    );
    let consecutive_crashes = state.consecutive_crashes;
    drop(state);

    let code = match (failure_kind, &action) {
        (ProcessFailureKind::Unresponsive, _) => "render_process_unresponsive",
        (ProcessFailureKind::Exited, CrashRecoveryAction::Recovery(_)) => "crash_loop_recovery",
        (ProcessFailureKind::Exited, CrashRecoveryAction::Reload(_)) => "render_process_exited",
    };
    crate::native_telemetry::report_non_fatal(
        "webview_terminated",
        "webview_recovery",
        "WebViewTerminated",
        code,
        "WebView content process terminated",
        current_url,
        Some(consecutive_crashes),
    );
    action
}

struct StartupRendezvous {
    native_ready: AtomicBool,
    hooks_ready: AtomicBool,
    bootstrap_finished: AtomicBool,
    frame_ready: AtomicBool,
    navigation_started: AtomicBool,
    abandoned: AtomicBool,
    pending_ios_handoff: AtomicU8,
}

impl StartupRendezvous {
    const fn new(native_ready: bool) -> Self {
        Self {
            native_ready: AtomicBool::new(native_ready),
            hooks_ready: AtomicBool::new(false),
            bootstrap_finished: AtomicBool::new(false),
            frame_ready: AtomicBool::new(false),
            navigation_started: AtomicBool::new(false),
            abandoned: AtomicBool::new(false),
            pending_ios_handoff: AtomicU8::new(0),
        }
    }

    fn signal_hooks_ready(&self) -> bool {
        self.hooks_ready.store(true, Ordering::Release);
        self.claim_navigation()
    }

    fn signal_bootstrap_finished(&self) -> bool {
        self.bootstrap_finished.store(true, Ordering::Release);
        self.claim_navigation()
    }

    fn signal_frame_ready(&self) -> bool {
        self.frame_ready.store(true, Ordering::Release);
        self.claim_navigation()
    }

    fn claim_navigation(&self) -> bool {
        !self.abandoned.load(Ordering::Acquire)
            && self.native_ready.load(Ordering::Acquire)
            && self.hooks_ready.load(Ordering::Acquire)
            && self.bootstrap_finished.load(Ordering::Acquire)
            && self.frame_ready.load(Ordering::Acquire)
            && !self.navigation_started.swap(true, Ordering::AcqRel)
    }

    #[cfg(any(windows, test))]
    fn signal_native_ready(&self) -> bool {
        self.native_ready.store(true, Ordering::Release);
        self.claim_navigation()
    }

    #[cfg(any(target_os = "ios", test))]
    fn defer_frame_until_native_ready(&self, document: LocalDocument) -> bool {
        if self.native_ready.load(Ordering::SeqCst) {
            return false;
        }
        let encoded = match document {
            LocalDocument::Bootstrap => 1,
            LocalDocument::Recovery => 2,
        };
        self.pending_ios_handoff.store(encoded, Ordering::SeqCst);
        if self.native_ready.load(Ordering::SeqCst)
            && self.pending_ios_handoff.swap(0, Ordering::SeqCst) != 0
        {
            return false;
        }
        true
    }

    #[cfg(any(target_os = "ios", test))]
    fn signal_native_ready_and_take_pending(&self) -> (bool, Option<LocalDocument>) {
        self.native_ready.store(true, Ordering::SeqCst);
        let pending = match self.pending_ios_handoff.swap(0, Ordering::SeqCst) {
            1 => Some(LocalDocument::Bootstrap),
            2 => Some(LocalDocument::Recovery),
            _ => None,
        };
        let claimed = if pending.is_none() {
            self.claim_navigation()
        } else {
            false
        };
        (claimed, pending)
    }

    fn signal_failure(&self) -> bool {
        self.pending_ios_handoff.store(0, Ordering::Release);
        !self.abandoned.swap(true, Ordering::AcqRel)
    }

    fn abandon(&self) {
        self.pending_ios_handoff.store(0, Ordering::Release);
        self.abandoned.store(true, Ordering::Release);
    }

    #[cfg(any(desktop, target_os = "ios"))]
    pub(super) fn is_abandoned(&self) -> bool {
        self.abandoned.load(Ordering::Acquire)
    }
}

pub fn register_protocol(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .register_uri_scheme_protocol(SCHEME, |context, request| {
            if context.webview_label() == "main"
                && request.method() == tauri::http::Method::GET
                && request.uri().path() == FRAME_READY_PATH
            {
                let handle = context.app_handle().clone();
                let owner = handle.clone();
                let queued = handle.run_on_main_thread(move || {
                    let Some(window) = owner.get_webview_window("main") else {
                        return;
                    };
                    let Ok(url) = window.url() else { return };
                    let Some(document) = local_document(&url) else {
                        return;
                    };
                    consume_local_frame(&STARTUP, document, |action| {
                        crate::startup_log::mark(crate::startup_log::Phase::BootstrapFrameReceived);
                        release_local_placeholder(&window, action);
                    });
                });
                return Response::builder()
                    .status(if queued.is_ok() {
                        StatusCode::ACCEPTED
                    } else {
                        StatusCode::INTERNAL_SERVER_ERROR
                    })
                    .header("cache-control", "no-store")
                    .header("content-type", "image/svg+xml")
                    .body(
                        br#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#
                            .to_vec(),
                    )
                    .expect("frame response must be valid");
            }
            response(request)
        })
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("main-navigation-boundary")
                .on_navigation(|webview, url| {
                    if webview.label() != "main" {
                        return true;
                    }
                    #[cfg(windows)]
                    if crate::windows_startup::consume_placeholder(url) {
                        return true;
                    }
                    #[cfg(desktop)]
                    if crate::local_preview_proxy::is_active_url(webview.app_handle(), url) {
                        return true;
                    }
                    main_webview_navigation_allowed(url, allow_local_development())
                })
                .build(),
        )
}

pub(crate) fn navigation_allowed(url: &Url, development: bool) -> bool {
    navigation_allowed_with_transports(
        url,
        development,
        cfg!(windows),
        cfg!(any(windows, target_os = "android")),
    )
}

pub(crate) fn main_webview_navigation_allowed(url: &Url, development: bool) -> bool {
    navigation_allowed(url, development) || embedded_page_navigation_allowed(url, development)
}

fn is_valid_single_dns_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 63
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn embedded_page_navigation_allowed(url: &Url, development: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    // Sandboxed editor subframes (e.g. Sheets chart/interactive frames) load via `srcdoc`.
    if url.as_str() == "about:srcdoc" {
        return true;
    }

    if url.scheme() == "https" && url.port_or_known_default() == Some(443) {
        if let Some(host) = url.host_str() {
            if host == "page.alook.ai" {
                return true;
            }
            if host == "challenges.cloudflare.com" {
                let path = url.path();
                return path.starts_with("/cdn-cgi/challenge-platform/")
                    || path.starts_with("/turnstile/");
            }
            if let Some(label) = host.strip_suffix(".alook.page") {
                return is_valid_single_dns_label(label);
            }
        }
        return false;
    }

    if development
        && url.scheme() == "http"
        && url.port() == Some(crate::app_origin::DEFAULT_DEV_PORT)
        && url.host_str() == Some("preview.alook.page.localhost")
    {
        return true;
    }

    if development && url.scheme() == "http" && url.port() == Some(8795) {
        if let Some(host) = url.host_str() {
            if host == "localhost" {
                return true;
            }
            if let Some(label) = host.strip_suffix(".content.localhost") {
                return is_valid_single_dns_label(label);
            }
        }
    }

    false
}

#[cfg(test)]
fn navigation_allowed_for(url: &Url, development: bool, windows_startup: bool) -> bool {
    navigation_allowed_with_transports(
        url,
        development,
        windows_startup,
        windows_startup || cfg!(target_os = "android"),
    )
}

fn matches_path_segment(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn is_allowed_app_path(path: &str) -> bool {
    if crate::native_command_guard::is_denied_navigation_path(path) {
        return false;
    }
    matches_path_segment(path, "/c")
        || matches_path_segment(path, "/sign-in")
        || matches_path_segment(path, "/auth")
        || matches_path_segment(path, "/api/auth")
}

pub(super) fn allow_local_development() -> bool {
    #[cfg(all(desktop, debug_assertions))]
    if cache_reset_smoke::smoke_port().is_some() {
        return true;
    }
    crate::app_origin::is_dev_mode()
}

pub(super) fn development_port() -> u16 {
    #[cfg(all(desktop, debug_assertions))]
    if let Some(port) = cache_reset_smoke::smoke_port() {
        return port;
    }
    crate::app_origin::DEFAULT_DEV_PORT
}

#[cfg(desktop)]
pub(super) fn development_target_url() -> String {
    format!("http://localhost:{}/c", development_port())
}

fn navigation_allowed_with_transports(
    url: &Url,
    development: bool,
    windows_startup: bool,
    allow_http_recovery: bool,
) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }

    let allowed_path = is_allowed_app_path(url.path());
    let production = crate::app_origin::is_production_origin_url(url) && allowed_path;
    let recovery = url.query().is_none()
        && matches!(url.path(), BOOTSTRAP_PATH | RECOVERY_PATH)
        && ((url.scheme() == SCHEME
            && url.host_str() == Some("localhost")
            && url.port().is_none())
            || (allow_http_recovery
                && url.scheme() == "http"
                && url.host_str() == Some(HOST)
                && url.port_or_known_default() == Some(80)));
    let local_development =
        development && crate::app_origin::is_dev_origin_url(url, development_port()) && allowed_path;

    production || recovery || local_development || (windows_startup && is_mapped_bootstrap_url(url))
}

fn response(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let (status, csp, body) = match request.uri().path() {
        BOOTSTRAP_PATH => {
            let (csp, html) = bootstrap_document();
            (StatusCode::OK, csp, html.into_bytes())
        },
        RECOVERY_PATH => (
            StatusCode::OK,
            "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'".to_owned(),
            recovery_html().as_bytes().to_vec(),
        ),
        _ => (
            StatusCode::NOT_FOUND,
            "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'".to_owned(),
            Vec::new(),
        ),
    };
    Response::builder()
        .status(status)
        .header("content-type", "text/html; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("referrer-policy", "no-referrer")
        .header("content-security-policy", csp)
        .body(body)
        .expect("recovery response must be valid")
}

#[cfg(any(not(target_os = "android"), test))]
fn accepts_target(target: &str) -> bool {
    Url::parse(target).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && !is_recovery_url(&url)
    })
}

pub(crate) fn is_recovery_url(url: &Url) -> bool {
    url.scheme() == SCHEME
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some(HOST))
        || (cfg!(windows) && url.host_str() == Some(MAPPED_HOST))
}

pub(crate) fn is_bootstrap_url(url: &Url) -> bool {
    is_original_bootstrap_url(url) || (cfg!(windows) && is_mapped_bootstrap_url(url))
}

pub(crate) fn is_original_bootstrap_url(url: &Url) -> bool {
    url.path() == BOOTSTRAP_PATH
        && navigation_allowed_with_transports(url, false, false, true)
        && (url.scheme() == SCHEME || url.host_str() == Some(HOST))
}

fn is_mapped_bootstrap_url(url: &Url) -> bool {
    url.as_str() == MAPPED_BOOTSTRAP_URL
}

#[cfg(any(not(target_os = "android"), test))]
fn recovery_url_for(target: &str, http_transport: bool) -> Option<Url> {
    recovery_url_for_reason(target, http_transport, None)
}

#[cfg(any(not(target_os = "android"), test))]
fn recovery_url_for_reason(target: &str, http_transport: bool, reason: Option<&str>) -> Option<Url> {
    if !accepts_target(target) {
        return None;
    }
    let base = if http_transport {
        format!("http://{HOST}{RECOVERY_PATH}")
    } else {
        format!("{SCHEME}://localhost{RECOVERY_PATH}")
    };
    let mut recovery = Url::parse(&base).ok()?;
    let attempt = RECOVERY_ATTEMPT.fetch_add(1, Ordering::Relaxed) + 1;
    let attempt_str = attempt.to_string();
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer
        .append_pair("target", target)
        .append_pair("attempt", &attempt_str);
    if let Some(reason) = reason {
        serializer.append_pair("reason", reason);
    }
    let fragment = serializer.finish();
    recovery.set_fragment(Some(&fragment));
    Some(recovery)
}

#[cfg(windows)]
fn recovery_url(target: &str) -> Option<Url> {
    recovery_url_for(target, true)
}

#[cfg(not(any(windows, target_os = "android")))]
fn recovery_url(target: &str) -> Option<Url> {
    recovery_url_for(target, false)
}

#[cfg(test)]
fn android_recovers(error_code: i32) -> bool {
    matches!(error_code, -2 | -6 | -7 | -8 | -11)
}

#[cfg(any(target_os = "macos", target_os = "ios", test))]
fn apple_recovers(error_code: isize) -> bool {
    matches!(
        error_code,
        -1001
            | -1003
            | -1004
            | -1005
            | -1006
            | -1009
            | -1200
            | -1201
            | -1202
            | -1203
            | -1204
            | -1205
            | -1206
            | -2000
    )
}

#[cfg(any(windows, test))]
fn windows_recovers(error_code: i32) -> bool {
    matches!(error_code, 1..=7 | 9..=13)
}

#[cfg(any(target_os = "linux", test))]
const LINUX_WEBKIT_NETWORK_ERROR_DOMAIN: &str = "WebKitNetworkError";
#[cfg(any(target_os = "linux", test))]
const LINUX_GIO_ERROR_DOMAIN: &str = "g-io-error-quark";
#[cfg(any(target_os = "linux", test))]
const LINUX_GIO_RESOLVER_ERROR_DOMAIN: &str = "g-resolver-error-quark";
#[cfg(any(target_os = "linux", test))]
const LINUX_GIO_TLS_ERROR_DOMAIN: &str = "g-tls-error-quark";

#[cfg(any(target_os = "linux", test))]
const WEBKIT_NETWORK_ERROR_TRANSPORT: i32 = 300;
#[cfg(any(target_os = "linux", test))]
const WEBKIT_NETWORK_ERROR_FAILED: i32 = 399;

#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_CLOSED: i32 = 18;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_TIMED_OUT: i32 = 24;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_HOST_NOT_FOUND: i32 = 28;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_PARTIAL_INPUT: i32 = 34;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_HOST_UNREACHABLE: i32 = 37;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_NETWORK_UNREACHABLE: i32 = 38;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_CONNECTION_REFUSED: i32 = 39;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_PROXY_FAILED: i32 = 40;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_BROKEN_PIPE: i32 = 44;
#[cfg(any(target_os = "linux", test))]
const G_IO_ERROR_NOT_CONNECTED: i32 = 45;

#[cfg(any(target_os = "linux", test))]
const G_RESOLVER_ERROR_NOT_FOUND: i32 = 0;
#[cfg(any(target_os = "linux", test))]
const G_RESOLVER_ERROR_TEMPORARY_FAILURE: i32 = 1;
#[cfg(any(target_os = "linux", test))]
const G_RESOLVER_ERROR_INTERNAL: i32 = 2;

#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_UNAVAILABLE: i32 = 0;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_MISC: i32 = 1;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_BAD_CERTIFICATE: i32 = 2;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_NOT_TLS: i32 = 3;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_HANDSHAKE: i32 = 4;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_EOF: i32 = 6;
#[cfg(any(target_os = "linux", test))]
const G_TLS_ERROR_INAPPROPRIATE_FALLBACK: i32 = 7;

#[cfg(any(target_os = "linux", test))]
fn linux_recovers(domain: &str, error_code: i32) -> bool {
    match domain {
        LINUX_WEBKIT_NETWORK_ERROR_DOMAIN => matches!(
            error_code,
            WEBKIT_NETWORK_ERROR_TRANSPORT | WEBKIT_NETWORK_ERROR_FAILED
        ),
        LINUX_GIO_ERROR_DOMAIN => matches!(
            error_code,
            G_IO_ERROR_CLOSED
                | G_IO_ERROR_TIMED_OUT
                | G_IO_ERROR_HOST_NOT_FOUND
                | G_IO_ERROR_PARTIAL_INPUT
                | G_IO_ERROR_HOST_UNREACHABLE
                | G_IO_ERROR_NETWORK_UNREACHABLE
                | G_IO_ERROR_CONNECTION_REFUSED
                | G_IO_ERROR_PROXY_FAILED
                | G_IO_ERROR_BROKEN_PIPE
                | G_IO_ERROR_NOT_CONNECTED
        ),
        LINUX_GIO_RESOLVER_ERROR_DOMAIN => matches!(
            error_code,
            G_RESOLVER_ERROR_NOT_FOUND
                | G_RESOLVER_ERROR_TEMPORARY_FAILURE
                | G_RESOLVER_ERROR_INTERNAL
        ),
        LINUX_GIO_TLS_ERROR_DOMAIN => matches!(
            error_code,
            G_TLS_ERROR_UNAVAILABLE
                | G_TLS_ERROR_MISC
                | G_TLS_ERROR_BAD_CERTIFICATE
                | G_TLS_ERROR_NOT_TLS
                | G_TLS_ERROR_HANDSHAKE
                | G_TLS_ERROR_EOF
                | G_TLS_ERROR_INAPPROPRIATE_FALLBACK
        ),
        _ => false,
    }
}

#[cfg(any(desktop, target_os = "ios"))]
pub fn finish_native_creation(window: &tauri::WebviewWindow) {
    #[cfg(desktop)]
    crate::startup_log::mark(crate::startup_log::Phase::NativeHandoffDispatch);
    #[cfg(target_os = "ios")]
    crate::startup_log::mark(crate::startup_log::Phase::NativeContainerReady);

    let ready_window = window.clone();
    let error_window = window.clone();
    #[cfg(all(target_os = "macos", debug_assertions))]
    let (diagnostic_sender, diagnostic_receiver) =
        if crate::system_notifications::notification_diagnostics_enabled(window.app_handle()) {
            let (sender, receiver) = std::sync::mpsc::channel();
            (Some((sender, std::thread::current().id())), Some(receiver))
        } else {
            (None, None)
        };
    #[cfg(all(target_os = "macos", debug_assertions))]
    crate::system_notifications::diagnose_qa_startup(
        window.app_handle(),
        "handoff_call",
        window.label(),
        serde_json::json!({ "status": "call" }),
    );
    let dispatched = window.with_webview(move |platform| {

        #[cfg(desktop)]
        {
            let _ = platform;
            #[cfg(all(target_os = "macos", debug_assertions))]
            if let Some((_, calling_thread)) = &diagnostic_sender {
                let callback_thread = std::thread::current().id();
                crate::system_notifications::diagnose_qa_startup(
                    ready_window.app_handle(),
                    "callback_enter",
                    ready_window.label(),
                    serde_json::json!({
                        "status": "entered",
                        "callingThread": format!("{calling_thread:?}"),
                        "callbackThread": format!("{callback_thread:?}"),
                        "dispatchMode": if *calling_thread == callback_thread { "inline" } else { "queued" },
                    }),
                );
            }
            let mut shown_main = None;
            let capture = crate::system_notifications::notification_diagnostics_enabled(
                ready_window.app_handle(),
            )
            .then_some(&mut shown_main);
            let completed =
                crate::commands::finish_native_startup(ready_window.app_handle(), capture);
            crate::startup_log::native_handoff(completed);
            #[cfg(all(target_os = "macos", debug_assertions))]
            crate::system_notifications::diagnose_qa_startup(
                ready_window.app_handle(),
                "handoff_return",
                ready_window.label(),
                serde_json::json!({ "completed": completed, "snapshot": if completed && shown_main.is_some() { "eligible" } else { "not_run" } }),
            );
            if !completed {
                STARTUP.abandon();
                crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
                eprintln!("native WebView startup handoff unavailable");
                crate::native_telemetry::report_non_fatal(
                    "native_boot_failed",
                    "webview_recovery",
                    "NativeBootError",
                    "startup_handoff_failed",
                    "Native WebView startup handoff unavailable",
                    None,
                    None,
                );
                crate::commands::show_startup_initialization_error(ready_window.app_handle());
            }
            if completed && crate::autostart::is_silent_boot_active() {
                #[cfg(windows)]
                let native_claimed = STARTUP.signal_native_ready();
                #[cfg(not(windows))]
                let native_claimed = false;
                if native_claimed || STARTUP.signal_frame_ready() {
                    finish_frame_delivery(
                        &ready_window,
                        FrameHandoff::bootstrap(),
                        FrameDelivery::Ready(true),
                    );
                }
            } else {
                #[cfg(windows)]
                if completed && STARTUP.signal_native_ready() {
                    finish_frame_delivery(
                        &ready_window,
                        FrameHandoff::bootstrap(),
                        FrameDelivery::Ready(true),
                    );
                }
            }
            #[cfg(all(target_os = "macos", debug_assertions))]
            if let Some((sender, _)) = diagnostic_sender {
                let sent = sender.send((completed, shown_main));
                crate::system_notifications::diagnose_qa_startup(
                    ready_window.app_handle(),
                    "handoff_result_send_return",
                    ready_window.label(),
                    serde_json::json!({
                        "status": if sent.is_ok() { "sent" } else { "receiver_dropped" },
                        "callbackCompletion": "not_inferred",
                    }),
                );
            }
        }
        #[cfg(target_os = "ios")]
        unsafe {
            use objc2::{msg_send, runtime::AnyObject, sel};

            let controller = platform.view_controller().cast::<AnyObject>();
            let webview = platform.inner().cast::<AnyObject>();
            let completed = if controller.is_null() || webview.is_null() {
                false
            } else if let Some(class) = apple_class_method(
                c"UIViewController",
                sel!(alook_finishStartupOverlayForController:webView:),
            ) {
                msg_send![class, alook_finishStartupOverlayForController: controller, webView: webview]
            } else {
                false
            };
            if !completed {
                STARTUP.abandon();
                crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
                eprintln!("native WebView startup handoff unavailable");
                show_native_creation_error();
            } else {
                let (claimed, pending) = STARTUP.signal_native_ready_and_take_pending();
                if let Some(document) = pending {
                    release_local_placeholder(&ready_window, FrameHandoff::from_document(document));
                } else if claimed {
                    finish_frame_delivery(
                        &ready_window,
                        FrameHandoff::bootstrap(),
                        FrameDelivery::Ready(true),
                    );
                }
            }
        }
    });
    #[cfg(all(target_os = "macos", debug_assertions))]
    crate::system_notifications::diagnose_qa_startup(
        window.app_handle(),
        "handoff_dispatch_return",
        window.label(),
        serde_json::json!({ "status": if dispatched.is_ok() { "ok" } else { "error" }, "error": dispatched.as_ref().err().map(ToString::to_string), "callbackCompletion": "not_inferred" }),
    );
    #[cfg(all(target_os = "macos", debug_assertions))]
    if let Some(receiver) = diagnostic_receiver {
        let snapshot = qa_startup_snapshot_candidate(dispatched.is_ok(), receiver.try_recv());
        match snapshot {
            Ok(main) => {
                crate::system_notifications::diagnose_qa_startup(
                    window.app_handle(),
                    "main_snapshot_begin",
                    main.label(),
                    serde_json::json!({ "handoffResult": "completed_with_shown_main", "callbackCompletion": "not_inferred" }),
                );
                crate::system_notifications::diagnose_qa_main_snapshot(&main);
            }
            Err(reason) => crate::system_notifications::diagnose_qa_startup(
                window.app_handle(),
                "main_snapshot_not_run",
                window.label(),
                serde_json::json!({ "reason": reason, "callbackCompletion": "not_inferred" }),
            ),
        }
    }
    if let Err(error) = dispatched {
        crate::startup_log::native_handoff(false);
        eprintln!("native WebView startup callback unavailable: {error}");
        crate::native_telemetry::report_non_fatal(
            "native_boot_failed",
            "webview_recovery",
            "NativeBootError",
            "startup_handoff_dispatch_failed",
            &error.to_string(),
            None,
            None,
        );
        #[cfg(desktop)]
        {
            STARTUP.abandon();
            crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
            crate::commands::show_startup_initialization_error(error_window.app_handle());
        }
        #[cfg(target_os = "ios")]
        if let Err(error) = error_window.run_on_main_thread(show_native_creation_error) {
            eprintln!("native WebView error dispatch unavailable: {error}");
        }
        #[cfg(target_os = "android")]
        let _ = error_window;
    }
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn qa_startup_snapshot_candidate<T>(
    dispatched: bool,
    received: Result<(bool, Option<T>), std::sync::mpsc::TryRecvError>,
) -> Result<T, &'static str> {
    if !dispatched {
        return Err("dispatch_error");
    }
    match received {
        Ok((true, Some(main))) => Ok(main),
        Ok(_) => Err("handoff_not_eligible"),
        Err(std::sync::mpsc::TryRecvError::Empty) => Err("handoff_result_pending"),
        Err(std::sync::mpsc::TryRecvError::Disconnected) => Err("handoff_result_unavailable"),
    }
}

#[cfg(any(target_os = "ios", all(test, target_os = "macos")))]
fn apple_class_method(
    name: &std::ffi::CStr,
    selector: objc2::runtime::Sel,
) -> Option<&'static objc2::runtime::AnyClass> {
    objc2::runtime::AnyClass::get(name).filter(|class| class.metaclass().responds_to(selector))
}

#[cfg(target_os = "ios")]
fn show_native_creation_error() {
    use objc2::{msg_send, sel};

    if let Some(class) = apple_class_method(
        c"UIViewController",
        sel!(alook_showStartupInitializationError),
    ) {
        let _: () = unsafe { msg_send![class, alook_showStartupInitializationError] };
    } else {
        eprintln!("native WebView initialization error bridge unavailable");
    }
}

fn finish_frame_delivery(
    window: &tauri::WebviewWindow,
    action: FrameHandoff,
    delivery: FrameDelivery,
) {
    if matches!(
        delivery,
        FrameDelivery::Ignored | FrameDelivery::Ready(false)
    ) {
        return;
    }
    let pending = window.clone();
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        if app
            .run_on_main_thread(move || {
                let current = pending.url().ok().and_then(|url| local_document(&url));
                if !action.continuation_allowed(&STARTUP, current) {
                    return;
                }
                match delivery {
                    FrameDelivery::Ready(true) => replace_window_with_initial_target(&pending),
                    FrameDelivery::Failed => {
                        initialization_failure(&pending);
                        frame_handoff::show_failure(&pending);
                    }
                    _ => {}
                }
            })
            .is_err()
        {
            crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
            STARTUP.abandon();
        }
    });
}

fn release_local_placeholder(window: &tauri::WebviewWindow, action: FrameHandoff) {
    #[cfg(desktop)]
    {
        let delivery = action.deliver(
            &STARTUP,
            window.url().ok().and_then(|url| local_document(&url)),
            || true,
        );
        finish_frame_delivery(window, action, delivery);
    }
    #[cfg(target_os = "ios")]
    {
        if STARTUP.defer_frame_until_native_ready(action.document()) {
            return;
        }
        let ready_window = window.clone();
        if window.with_webview(move |platform| unsafe {
            use objc2::{msg_send, runtime::AnyObject, sel};
            let controller = platform.view_controller().cast::<AnyObject>();
            let webview = platform.inner().cast::<AnyObject>();
            let Some(class) = apple_class_method(c"UIViewController", sel!(alook_startupDocumentForWebView:)) else { finish_frame_delivery(&ready_window, action, FrameDelivery::Failed); return; };
            let code: isize = if webview.is_null() { 0 } else { msg_send![class, alook_startupDocumentForWebView: webview] };
            let delivery = action.deliver(&STARTUP, document_code(code as i32), || {
                crate::startup_log::mark(crate::startup_log::Phase::NativeHandoffDispatch);
                let completed = if controller.is_null() || webview.is_null() { false } else if let Some(class) = apple_class_method(c"UIViewController", sel!(alook_presentBootstrapForController:webView:)) {
                    msg_send![class, alook_presentBootstrapForController: controller, webView: webview]
                } else { false };
                crate::startup_log::native_handoff(completed);
                completed
            });
            finish_frame_delivery(&ready_window, action, delivery);
        }).is_err() { initialization_failure(window); }
    }
    #[cfg(target_os = "android")]
    {
        let ready_window = window.clone();
        if window
            .with_webview(move |platform| {
                platform.jni_handle().exec(move |env, activity, _webview| {
                    let code = match env
                        .call_method(activity, "alookStartupDocument", "()I", &[])
                        .and_then(|value| value.i())
                    {
                        Ok(code) => code,
                        Err(_) => {
                            let _ = env.exception_clear();
                            finish_frame_delivery(&ready_window, action, FrameDelivery::Failed);
                            return;
                        }
                    };
                    let delivery = action.deliver(&STARTUP, document_code(code), || {
                        match env
                            .call_method(activity, "alookBootstrapFrameReady", "()Z", &[])
                            .and_then(|value| value.z())
                        {
                            Ok(completed) => completed,
                            Err(_) => {
                                let _ = env.exception_clear();
                                false
                            }
                        }
                    });
                    finish_frame_delivery(&ready_window, action, delivery);
                });
            })
            .is_err()
        {
            initialization_failure(window);
        }
    }
}

pub fn attach(window: &tauri::WebviewWindow) {
    crate::startup_log::mark(crate::startup_log::Phase::HooksDispatch);

    let startup_window = window.clone();
    let error_window = window.clone();
    let attach_app = window.app_handle().clone();
    if let Err(error) =
        window.with_webview(move |webview| match platform::attach(webview, attach_app) {
        Ok(()) => {
            crate::startup_log::mark(crate::startup_log::Phase::HooksReady);

            if STARTUP.signal_hooks_ready() {
                finish_frame_delivery(
                    &startup_window,
                    FrameHandoff::bootstrap(),
                    FrameDelivery::Ready(true),
                );
            }
        }
        Err(error) => {
            eprintln!("webview recovery unavailable: {error}");
            crate::native_telemetry::report_non_fatal(
                "native_boot_failed",
                "webview_recovery",
                "NativeBootError",
                "recovery_attach_failed",
                &error,
                None,
                None,
            );
            finish_frame_delivery(
                &startup_window,
                FrameHandoff::bootstrap(),
                FrameDelivery::Failed,
            );
        }
    }) {
        eprintln!("webview recovery callback unavailable: {error}");
        crate::native_telemetry::report_non_fatal(
            "native_boot_failed",
            "webview_recovery",
            "NativeBootError",
            "recovery_callback_failed",
            &error.to_string(),
            None,
            None,
        );
        initialization_failure(&error_window);
    }
}

pub fn on_page_load(
    webview: &tauri::Webview<tauri::Wry>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    #[cfg(all(debug_assertions, any(target_os = "ios", target_os = "macos")))]
    direct_probe::on_page_load(webview, payload);
    if webview.label() == "main" {
        let started = matches!(payload.event(), tauri::webview::PageLoadEvent::Started);
        if is_bootstrap_url(payload.url()) {
            crate::startup_log::mark(if started {
                crate::startup_log::Phase::BootstrapStarted
            } else {
                crate::startup_log::Phase::BootstrapFinished
            });
        } else if is_recovery_url(payload.url()) {
            crate::startup_log::abandon(crate::startup_log::Phase::RecoveryEntered);
            #[cfg(target_os = "linux")]
            if crate::linux_dmabuf::should_mark_healthy_on_page_load(
                webview.label(),
                !started,
                false,
                true,
                false,
            ) {
                crate::linux_dmabuf::mark_boot_healthy();
            }
        } else {
            let development = crate::app_origin::is_dev_mode();
            crate::native_command_guard::observe_main_page_load(payload.url(), development);
            let trusted = crate::native_command_guard::caller_allowed_with_taint(
                "main",
                payload.url(),
                development,
                crate::native_command_guard::is_main_window_tainted(),
            );
            crate::startup_log::document(started, payload.url().as_str(), trusted);
            #[cfg(target_os = "ios")]
            if started && trusted {
                crash_recovery_state().deferred_reload_target = None;
            }
            if !started && trusted {
                crash_recovery_state().record_allowed_url(payload.url());
                #[cfg(target_os = "linux")]
                if crate::linux_dmabuf::should_mark_healthy_on_page_load(
                    webview.label(),
                    true,
                    false,
                    false,
                    true,
                ) {
                    crate::linux_dmabuf::mark_boot_healthy();
                }
            }
        }
    }
    if webview.label() == "main"
        && is_recovery_url(payload.url())
        && payload.url().path() == RECOVERY_PATH
    {
        STARTUP.abandon();
    }
    if webview.label() != "main"
        || !matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
        || !is_bootstrap_url(payload.url())
    {
        return;
    }
    if STARTUP.signal_bootstrap_finished() {
        replace_webview_with_initial_target(webview);
    }
}

fn initial_replace_script(
    development: bool,
    development_url: Option<&Url>,
) -> Result<String, &'static str> {
    let target = if development {
        let expected = format!("http://localhost:{}/", development_port());
        let root = development_url
            .filter(|url| url.as_str() == expected)
            .ok_or("untrusted_development_root")?;
        root.join("c")
            .expect("validated development root must accept the main route")
            .to_string()
    } else {
        crate::app_origin::PRODUCTION_APP_TARGET.to_string()
    };
    let target =
        serde_json::to_string(&target).expect("initial target must serialize as JavaScript string");
    Ok(format!("location.replace({target})"))
}

fn execute_initial_replace_on_window(window: &tauri::WebviewWindow) {
    let result = initial_replace_script(
        allow_local_development(),
        window.config().build.dev_url.as_ref(),
    )
        .map_err(str::to_owned)
        .and_then(|script| window.eval(script).map_err(|error| error.to_string()));
    if let Err(error) = result {
        eprintln!("webview recovery initial navigation unavailable: {error}");
        crate::native_telemetry::report_non_fatal(
            "native_boot_failed",
            "webview_recovery",
            "NativeBootError",
            "initial_navigation_failed",
            &error,
            None,
            None,
        );
        initialization_failure(window);
    }
}

fn replace_window_with_initial_target(window: &tauri::WebviewWindow) {
    crate::native_command_guard::clear_main_window_taint();
    crate::startup_log::request();

    #[cfg(all(debug_assertions, any(target_os = "ios", target_os = "macos")))]
    if direct_probe::try_deliver(window) {
        return;
    }
    #[cfg(all(debug_assertions, target_os = "linux"))]
    if linux_direct_probe::try_deliver(window) {
        return;
    }

    #[cfg(any(desktop, target_os = "ios"))]
    {
        cache_reset::run_before_initial_navigation(window, |target| {
            execute_initial_replace_on_window(&target);
        });
    }
    #[cfg(not(any(desktop, target_os = "ios")))]
    execute_initial_replace_on_window(window);
}

fn replace_webview_with_initial_target(webview: &tauri::Webview<tauri::Wry>) {
    crate::native_command_guard::clear_main_window_taint();
    crate::startup_log::request();

    #[cfg(all(debug_assertions, any(target_os = "ios", target_os = "macos")))]
    if let Some(window) = webview.app_handle().get_webview_window("main") {
        if direct_probe::try_deliver(&window) {
            return;
        }
    }

    #[cfg(all(debug_assertions, target_os = "linux"))]
    if let Some(window) = webview.app_handle().get_webview_window("main") {
        if linux_direct_probe::try_deliver(&window) {
            return;
        }
    }

    #[cfg(any(desktop, target_os = "ios"))]
    if let Some(window) = webview.app_handle().get_webview_window("main") {
        cache_reset::run_before_initial_navigation(&window, |target| {
            execute_initial_replace_on_window(&target);
        });
        return;
    }

    let result = initial_replace_script(
        allow_local_development(),
        webview.config().build.dev_url.as_ref(),
    )
        .map_err(str::to_owned)
        .and_then(|script| webview.eval(script).map_err(|error| error.to_string()));
    if let Err(error) = result {
        eprintln!("webview recovery initial navigation unavailable: {error}");
        crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
        if STARTUP.signal_failure() {
            if let Err(error) = webview.navigate(initialization_error_url()) {
                eprintln!("webview initialization error navigation unavailable: {error}");
            }
        }
    }
}

fn initialization_error_url() -> Url {
    #[cfg(any(windows, target_os = "android"))]
    let base = format!("http://{HOST}{RECOVERY_PATH}#reason=initialization");
    #[cfg(not(any(windows, target_os = "android")))]
    let base = format!("{SCHEME}://localhost{RECOVERY_PATH}#reason=initialization");
    Url::parse(&base).unwrap()
}

fn initialization_failure(window: &tauri::WebviewWindow) {
    crate::startup_log::abandon(crate::startup_log::Phase::InitializationFailed);
    if STARTUP.signal_failure() {
        crate::native_telemetry::report_non_fatal(
            "native_boot_failed",
            "webview_recovery",
            "NativeBootError",
            "initialization_failed",
            "WebView startup initialization failed",
            None,
            None,
        );
        if let Err(error) = window.navigate(initialization_error_url()) {
            eprintln!("webview initialization error navigation unavailable: {error}");
        }
    }
}

fn bootstrap_document() -> (String, String) {
    #[cfg(desktop)]
    {
        desktop_bootstrap_document(FRAME_READY_SCRIPT, "'self'", false)
    }
    #[cfg(mobile)]
    {
        mobile_bootstrap_document()
    }
}

#[cfg(desktop)]
fn desktop_bootstrap_document(
    frame_script: &str,
    image_sources: &str,
    embedded_policy: bool,
) -> (String, String) {
    let mut logo = crate::commands::desktop_loading_logo();
    logo.script.push_str(frame_script);
    let hash = STANDARD.encode(Sha256::digest(logo.script.as_bytes()));
    let csp = format!("default-src 'none'; img-src {image_sources}; style-src 'unsafe-inline'; script-src 'sha256-{hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    let policy = if embedded_policy {
        format!(
            r#"<meta http-equiv="Content-Security-Policy" content="{}">"#,
            csp.replace("; frame-ancestors 'none'", "")
        )
    } else {
        String::new()
    };
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Alook</title>{policy}<style>:root{{color-scheme:light dark;--background:{light}}}html,body{{width:100%;height:100%;margin:0;overflow:hidden;background:var(--background)}}body{{box-sizing:border-box;display:grid;place-items:center}}[data-alook-native-caption]{{display:none;position:fixed;top:0;left:0;right:0;height:var(--app-safe-area-top);z-index:1000;user-select:none}}html[data-alook-native-caption="true"] [data-alook-native-caption]{{display:block}}@media(prefers-color-scheme:dark){{:root{{--background:{dark}}}}}{styles}</style></head><body><div data-alook-native-caption data-tauri-drag-region aria-hidden="true"></div>{markup}<script type="module">{script}</script></body></html>"#,
        light = SPLASH_BACKGROUND_LIGHT,
        dark = SPLASH_BACKGROUND_DARK,
        styles = logo.styles,
        markup = logo.markup,
        script = logo.script,
    );
    (csp, html)
}

#[cfg(any(windows, all(test, desktop)))]
const MAPPED_FRAME_READY_SCRIPT: &str = r#"(()=>{let sent=false;const ready=()=>{if(sent)return;sent=true;requestAnimationFrame(()=>requestAnimationFrame(()=>{const image=new Image();image.onerror=()=>{if(location.pathname==='/bootstrap.html')location.replace('http://alook-recovery.localhost/network-error#reason=initialization')};image.src='http://alook-recovery.localhost/frame-ready'}))};if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready,{once:true});else ready()})()"#;

#[cfg(any(windows, all(test, desktop)))]
pub(crate) fn mapped_bootstrap_document() -> (String, String) {
    desktop_bootstrap_document(
        MAPPED_FRAME_READY_SCRIPT,
        "'self' http://alook-recovery.localhost/frame-ready",
        true,
    )
}

#[cfg(any(mobile, test))]
fn mobile_bootstrap_document() -> (String, String) {
    let logo = include_str!("../../../../assets/alook.svg");
    let html = format!(
        r#"<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Alook</title><style>:root{{color-scheme:light dark;--background:{light}}}html,body{{width:100%;height:100%;margin:0;overflow:hidden;background:var(--background)}}body{{box-sizing:border-box;display:grid;place-items:center}}[data-alook-native-caption]{{display:none;position:fixed;top:0;left:0;right:0;height:var(--app-safe-area-top);z-index:1000;user-select:none}}html[data-alook-native-caption="true"] [data-alook-native-caption]{{display:block}}#logo{{width:106px;height:106px}}#logo svg{{display:block;width:100%;height:100%}}@media(prefers-color-scheme:dark){{:root{{--background:{dark}}}}}</style></head><body><div data-alook-native-caption data-tauri-drag-region aria-hidden="true"></div><div role="status" aria-label="Loading"><div id="logo" aria-hidden="true">{logo}</div></div></body></html>"#,
        light = SPLASH_BACKGROUND_LIGHT,
        dark = SPLASH_BACKGROUND_DARK,
    );
    let hash = STANDARD.encode(Sha256::digest(FRAME_READY_SCRIPT.as_bytes()));
    let csp = format!("default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-{hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    (
        csp,
        html.replace(
            "</body>",
            &format!("<script>{FRAME_READY_SCRIPT}</script></body>"),
        ),
    )
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
mod platform {
    use std::{
        ffi::c_void,
        panic::AssertUnwindSafe,
        sync::{
            atomic::{AtomicBool, Ordering},
            OnceLock,
        },
    };

    use super::{
        accepts_target, apple_recovers, handle_process_terminated, recovery_url,
        CrashRecoveryAction, ProcessFailureKind,
    };
    use objc2::{
        ffi::{
            class_addMethod, objc_getAssociatedObject, objc_setAssociatedObject,
            OBJC_ASSOCIATION_ASSIGN,
        },
        msg_send,
        runtime::{AnyClass, AnyObject, Imp, Sel},
        sel,
    };
    use objc2_foundation::{
        NSError, NSString, NSURLErrorDomain, NSURLErrorFailingURLErrorKey, NSURLRequest, NSURL,
    };

    static MAIN_WEBVIEW_MARKER: u8 = 0;
    struct Hooks {
        class: usize,
        originals: [Option<Imp>; 3],
        installed: AtomicBool,
    }
    static HOOKS: OnceLock<Hooks> = OnceLock::new();

    pub fn attach(
        platform: tauri::webview::PlatformWebview,
        _app: tauri::AppHandle,
    ) -> Result<(), String> {
        let webview = unsafe { webview_object(platform.inner()) };
        let delegate: *mut AnyObject = unsafe { msg_send![webview, navigationDelegate] };
        let delegate = unsafe { delegate.as_ref() }
            .ok_or_else(|| "missing Wry navigation delegate".to_string())?;

        unsafe {
            #[cfg(target_os = "ios")]
            let _: () = msg_send![webview, setAllowsBackForwardNavigationGestures: false];
            objc_setAssociatedObject(
                webview as *const AnyObject as *mut AnyObject,
                marker_key(),
                webview as *const AnyObject as *mut AnyObject,
                OBJC_ASSOCIATION_ASSIGN,
            );
            install_hooks(delegate.class())?;
            let _: () = msg_send![webview, setNavigationDelegate: delegate];
        }

        Ok(())
    }

    fn marker_key() -> *const c_void {
        std::ptr::addr_of!(MAIN_WEBVIEW_MARKER).cast()
    }

    #[cfg(target_os = "macos")]
    unsafe fn webview_object<'a>(pointer: *mut c_void) -> &'a AnyObject {
        let webview = &*pointer.cast::<objc2_web_kit::WKWebView>();
        &*(webview as *const objc2_web_kit::WKWebView).cast::<AnyObject>()
    }

    #[cfg(target_os = "ios")]
    unsafe fn webview_object<'a>(pointer: *mut c_void) -> &'a AnyObject {
        &*pointer.cast::<AnyObject>()
    }

    unsafe fn install_hooks(class: &AnyClass) -> Result<(), String> {
        if let Some(hooks) = HOOKS.get() {
            return if hooks.class == class as *const AnyClass as usize
                && hooks.installed.load(Ordering::Acquire)
            {
                Ok(())
            } else {
                Err("Wry recovery hook installation unavailable".into())
            };
        }
        let selectors = [
            sel!(webView:didFailProvisionalNavigation:withError:),
            sel!(webView:didFailNavigation:withError:),
            sel!(webViewWebContentProcessDidTerminate:),
        ];
        let type_encodings: [&[u8]; 3] = [b"v@:@@@\0", b"v@:@@@\0", b"v@:@\0"];
        let originals =
            selectors.map(|selector| class.instance_method(selector).map(|m| m.implementation()));
        HOOKS
            .set(Hooks {
                class: class as *const AnyClass as usize,
                originals,
                installed: AtomicBool::new(false),
            })
            .map_err(|_| "Wry recovery hooks already recorded".to_string())?;
        let implementations: [Imp; 3] = [
            std::mem::transmute(
                did_fail_provisional
                    as unsafe extern "C-unwind" fn(
                        &AnyObject,
                        Sel,
                        &AnyObject,
                        *mut AnyObject,
                        &NSError,
                    ),
            ),
            std::mem::transmute(
                did_fail
                    as unsafe extern "C-unwind" fn(
                        &AnyObject,
                        Sel,
                        &AnyObject,
                        *mut AnyObject,
                        &NSError,
                    ),
            ),
            std::mem::transmute(
                web_content_process_did_terminate
                    as unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject),
            ),
        ];
        let hooks = HOOKS.get().unwrap();
        install_hook_sequence(
            &hooks.installed,
            |index| {
                if let Some(method) = class.instance_method(selectors[index]) {
                    method.set_implementation(implementations[index]);
                    true
                } else {
                    bool::from(class_addMethod(
                        class as *const AnyClass as *mut AnyClass,
                        selectors[index],
                        implementations[index],
                        type_encodings[index].as_ptr().cast(),
                    ))
                }
            },
            || {
                selectors
                    .iter()
                    .zip(implementations)
                    .all(|(selector, implementation)| {
                        class.instance_method(*selector).is_some_and(|m| {
                            m.implementation() as *const () == implementation as *const ()
                        })
                    })
            },
            || {
                for (selector, original) in selectors.iter().zip(hooks.originals) {
                    if let Some(original) = original {
                        if let Some(method) = class.instance_method(*selector) {
                            method.set_implementation(original);
                        }
                    }
                }
            },
        )
    }

    fn install_hook_sequence(
        installed: &AtomicBool,
        mut install: impl FnMut(usize) -> bool,
        verify: impl FnOnce() -> bool,
        rollback: impl FnOnce(),
    ) -> Result<(), String> {
        for index in 0..3 {
            if !install(index) {
                rollback();
                return Err("failed to install WebKit recovery hook".into());
            }
        }
        if !verify() {
            rollback();
            return Err("WebKit recovery hook verification failed".into());
        }
        installed.store(true, Ordering::Release);
        Ok(())
    }

    unsafe fn failure(
        index: usize,
        delegate: &AnyObject,
        selector: Sel,
        webview: &AnyObject,
        navigation: *mut AnyObject,
        error: &NSError,
    ) {
        if let Some(original) = HOOKS.get().and_then(|hooks| hooks.originals[index]) {
            let callback: unsafe extern "C-unwind" fn(
                &AnyObject,
                Sel,
                &AnyObject,
                *mut AnyObject,
                &NSError,
            ) = std::mem::transmute(original);
            callback(delegate, selector, webview, navigation, error);
        }
        if !HOOKS
            .get()
            .is_some_and(|hooks| hooks.installed.load(Ordering::Acquire))
        {
            return;
        }
        handle_failure(webview, error);
    }

    unsafe extern "C-unwind" fn did_fail_provisional(
        delegate: &AnyObject,
        selector: Sel,
        webview: &AnyObject,
        navigation: *mut AnyObject,
        error: &NSError,
    ) {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| unsafe {
            failure(0, delegate, selector, webview, navigation, error)
        }));
    }
    unsafe extern "C-unwind" fn did_fail(
        delegate: &AnyObject,
        selector: Sel,
        webview: &AnyObject,
        navigation: *mut AnyObject,
        error: &NSError,
    ) {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| unsafe {
            failure(1, delegate, selector, webview, navigation, error)
        }));
    }

    unsafe extern "C-unwind" fn web_content_process_did_terminate(
        delegate: &AnyObject,
        selector: Sel,
        webview: &AnyObject,
    ) {
        let _ = std::panic::catch_unwind(AssertUnwindSafe(|| unsafe {
            if let Some(original) = HOOKS.get().and_then(|hooks| hooks.originals[2]) {
                let callback: unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject) =
                    std::mem::transmute(original);
                callback(delegate, selector, webview);
            }
            if !HOOKS
                .get()
                .is_some_and(|hooks| hooks.installed.load(Ordering::Acquire))
            {
                return;
            }
            handle_process_termination(webview);
        }));
    }

    #[cfg(target_os = "ios")]
    const UI_APPLICATION_STATE_ACTIVE: isize = 0;
    #[cfg(target_os = "ios")]
    const UI_APPLICATION_STATE_BACKGROUND: isize = 2;

    #[cfg(target_os = "ios")]
    unsafe fn ios_application_state() -> Option<isize> {
        let class = AnyClass::get(c"UIApplication")?;
        let app: *mut AnyObject = msg_send![class, sharedApplication];
        if app.is_null() {
            return None;
        }
        Some(msg_send![app, applicationState])
    }

    #[cfg(target_os = "ios")]
    pub(super) unsafe fn ios_application_is_background() -> bool {
        ios_application_state() == Some(UI_APPLICATION_STATE_BACKGROUND)
    }

    #[cfg(target_os = "ios")]
    unsafe fn ios_application_is_not_active() -> bool {
        ios_application_state().is_some_and(|state| state != UI_APPLICATION_STATE_ACTIVE)
    }

    unsafe fn handle_process_termination(webview: &AnyObject) {
        if objc_getAssociatedObject(webview, marker_key()).is_null() {
            return;
        }
        let current_url: Option<String> = {
            let url: Option<objc2::rc::Retained<NSURL>> = msg_send![webview, URL];
            url.and_then(|value| value.absoluteString())
                .map(|value| value.to_string())
        };
        #[cfg(target_os = "ios")]
        if super::IOS_BACKGROUND_SUSPENDED.load(Ordering::Acquire)
            || ios_application_is_not_active()
        {
            super::crash_recovery_state().defer_background_termination(
                current_url.as_deref(),
                crate::app_origin::is_dev_mode(),
            );
            return;
        }
        let target = match handle_process_terminated(
            current_url.as_deref(),
            crate::app_origin::is_dev_mode(),
            false,
            ProcessFailureKind::Exited,
        ) {
            CrashRecoveryAction::Reload(url) | CrashRecoveryAction::Recovery(url) => url,
        };
        let _ = navigate(webview, target.as_str());
    }

    unsafe fn handle_failure(webview: &AnyObject, error: &NSError) {
        if objc_getAssociatedObject(webview, marker_key()).is_null()
            || !error.domain().isEqualToString(NSURLErrorDomain)
            || !apple_recovers(error.code())
        {
            return;
        }

        let target = error
            .userInfo()
            .objectForKey(NSURLErrorFailingURLErrorKey)
            .and_then(|value| value.downcast::<NSURL>().ok())
            .or_else(|| msg_send![webview, URL])
            .and_then(|url| url.absoluteString())
            .map(|value| value.to_string());
        let Some(target) = target.filter(|value| accepts_target(value)) else {
            return;
        };
        let Some(recovery) = recovery_url(&target) else {
            return;
        };
        let _: () = msg_send![webview, stopLoading];
        let _ = navigate(webview, recovery.as_str());
    }

    unsafe fn navigate(webview: &AnyObject, target: &str) -> Result<(), String> {
        let target = NSString::from_str(target);
        let url =
            NSURL::URLWithString(&target).ok_or_else(|| "invalid navigation URL".to_string())?;
        let request = NSURLRequest::requestWithURL(&url);
        let _: *mut AnyObject = msg_send![webview, loadRequest: &*request];
        Ok(())
    }
    #[cfg(test)]
    mod hook_tests {
        use super::*;
        use std::cell::RefCell;

        #[test]
        fn hook_completion_is_published_only_after_all_installs_and_verification() {
            let installed = AtomicBool::new(false);
            let steps = RefCell::new(Vec::new());
            assert!(install_hook_sequence(
                &installed,
                |index| {
                    assert!(!installed.load(Ordering::Acquire));
                    steps.borrow_mut().push(index);
                    true
                },
                || {
                    assert!(!installed.load(Ordering::Acquire));
                    assert_eq!(*steps.borrow(), vec![0, 1, 2]);
                    true
                },
                || panic!("successful installation must not roll back"),
            )
            .is_ok());
            assert!(installed.load(Ordering::Acquire));
        }

        #[test]
        fn every_partial_install_failure_rolls_back_without_publishing_completion() {
            for failure in 0..3 {
                let installed = AtomicBool::new(false);
                let methods = RefCell::new([false; 3]);
                let rolled_back = AtomicBool::new(false);
                assert!(install_hook_sequence(
                    &installed,
                    |index| {
                        assert!(!installed.load(Ordering::Acquire));
                        if index == failure {
                            return false;
                        }
                        methods.borrow_mut()[index] = true;
                        true
                    },
                    || panic!("partial installation must not verify"),
                    || {
                        assert!(!installed.load(Ordering::Acquire));
                        *methods.borrow_mut() = [false; 3];
                        rolled_back.store(true, Ordering::Release);
                    },
                )
                .is_err());
                assert!(!installed.load(Ordering::Acquire));
                assert!(rolled_back.load(Ordering::Acquire));
                assert_eq!(*methods.borrow(), [false; 3]);
            }
        }

        #[test]
        fn unexpected_installed_imp_rolls_back_and_keeps_completion_false() {
            let installed = AtomicBool::new(false);
            let rolled_back = AtomicBool::new(false);
            assert!(install_hook_sequence(
                &installed,
                |_| true,
                || false,
                || rolled_back.store(true, Ordering::Release),
            )
            .is_err());
            assert!(!installed.load(Ordering::Acquire));
            assert!(rolled_back.load(Ordering::Acquire));
        }
    }
}

#[cfg(target_os = "android")]
mod platform {
    pub fn attach(
        _platform: tauri::webview::PlatformWebview,
        _app: tauri::AppHandle,
    ) -> Result<(), String> {
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::{cell::RefCell, rc::Rc};

    use webkit2gtk::{glib, WebView, WebViewExt};

    use super::{
        handle_process_terminated, linux_recovers, recovery_url, CrashRecoveryAction,
        ProcessFailureKind,
    };

    pub fn attach(
        platform: tauri::webview::PlatformWebview,
        _app: tauri::AppHandle,
    ) -> Result<(), String> {
        let webview = platform.inner();
        let tls_owner = Rc::new(RefCell::new(None::<String>));
        let generic_tls_owner = Rc::clone(&tls_owner);
        webview.connect_load_failed(move |webview, _event, failing_uri, error| {
            if generic_tls_owner.borrow().as_deref() == Some(failing_uri) {
                generic_tls_owner.borrow_mut().take();
                return true;
            }
            if !linux_error_recovers(error) {
                return false;
            }
            show_recovery(webview, failing_uri)
        });

        webview.connect_load_failed_with_tls_errors(move |webview, failing_uri, _, _| {
            if !show_recovery(webview, failing_uri) {
                return false;
            }
            tls_owner.replace(Some(failing_uri.to_string()));
            let pending = Rc::downgrade(&tls_owner);
            glib::idle_add_local_once(move || {
                if let Some(pending) = pending.upgrade() {
                    pending.borrow_mut().take();
                }
            });
            true
        });

        webview.connect_web_process_terminated(move |webview, reason| {
            let kind = match reason {
                webkit2gtk::WebProcessTerminationReason::Crashed => {
                    crate::linux_dmabuf::WebProcessTerminationKind::Crashed
                }
                webkit2gtk::WebProcessTerminationReason::ExceededMemoryLimit => {
                    crate::linux_dmabuf::WebProcessTerminationKind::ExceededMemoryLimit
                }
                webkit2gtk::WebProcessTerminationReason::TerminatedByApi => {
                    crate::linux_dmabuf::WebProcessTerminationKind::TerminatedByApi
                }
                _ => crate::linux_dmabuf::WebProcessTerminationKind::Other,
            };
            if crate::linux_dmabuf::should_downgrade_for_termination(kind) {
                crate::linux_dmabuf::record_web_process_crash();
            }
            let current = webview.uri().map(|uri| uri.to_string());
            let target = match handle_process_terminated(
                current.as_deref(),
                crate::app_origin::is_dev_mode(),
                false,
                ProcessFailureKind::Exited,
            ) {
                CrashRecoveryAction::Reload(url) | CrashRecoveryAction::Recovery(url) => url,
            };
            webview.load_uri(target.as_str());
        });

        Ok(())
    }

    fn linux_error_recovers(error: &glib::Error) -> bool {
        let domain = error.domain().as_str().as_str();
        let stash = glib::translate::ToGlibPtr::<*const glib::ffi::GError>::to_glib_none(error);
        let code = unsafe { (*stash.0).code };
        linux_recovers(domain, code)
    }

    fn show_recovery(webview: &WebView, target: &str) -> bool {
        let Some(recovery) = recovery_url(target) else {
            return false;
        };
        webview.stop_loading();
        webview.load_uri(recovery.as_str());
        true
    }

    #[cfg(test)]
    mod linux_error_tests {
        use webkit2gtk::{gio, glib, NetworkError, PolicyError};

        use super::linux_error_recovers;

        #[test]
        fn glib_error_dispatch_matches_typed_webkit_and_gio_domains() {
            for error in [
                glib::Error::new(NetworkError::Transport, "transport"),
                glib::Error::new(NetworkError::Failed, "failed"),
                glib::Error::new(gio::IOErrorEnum::Closed, "closed"),
                glib::Error::new(gio::IOErrorEnum::TimedOut, "timed out"),
                glib::Error::new(gio::IOErrorEnum::HostNotFound, "host not found"),
                glib::Error::new(gio::IOErrorEnum::PartialInput, "partial input"),
                glib::Error::new(gio::IOErrorEnum::HostUnreachable, "host unreachable"),
                glib::Error::new(gio::IOErrorEnum::NetworkUnreachable, "network unreachable"),
                glib::Error::new(gio::IOErrorEnum::ConnectionRefused, "connection refused"),
                glib::Error::new(gio::IOErrorEnum::ProxyFailed, "proxy failed"),
                glib::Error::new(gio::IOErrorEnum::BrokenPipe, "broken pipe"),
                glib::Error::new(gio::IOErrorEnum::NotConnected, "not connected"),
                glib::Error::new(gio::ResolverError::NotFound, "dns not found"),
                glib::Error::new(gio::ResolverError::TemporaryFailure, "dns temporary"),
                glib::Error::new(gio::ResolverError::Internal, "dns internal"),
                glib::Error::new(gio::TlsError::Unavailable, "tls unavailable"),
                glib::Error::new(gio::TlsError::Misc, "tls misc"),
                glib::Error::new(gio::TlsError::BadCertificate, "bad cert"),
                glib::Error::new(gio::TlsError::NotTls, "not tls"),
                glib::Error::new(gio::TlsError::Handshake, "tls handshake"),
                glib::Error::new(gio::TlsError::Eof, "tls eof"),
                glib::Error::new(gio::TlsError::InappropriateFallback, "tls fallback"),
            ] {
                assert!(
                    linux_error_recovers(&error),
                    "expected recovery for {error:?}"
                );
            }

            for error in [
                glib::Error::new(NetworkError::Cancelled, "cancelled"),
                glib::Error::new(NetworkError::UnknownProtocol, "unknown protocol"),
                glib::Error::new(NetworkError::FileDoesNotExist, "missing file"),
                glib::Error::new(PolicyError::Failed, "policy failed"),
                glib::Error::new(PolicyError::CannotShowMimeType, "mime"),
                glib::Error::new(PolicyError::CannotShowUri, "uri"),
                glib::Error::new(PolicyError::FrameLoadInterruptedByPolicyChange, "policy"),
                glib::Error::new(PolicyError::CannotUseRestrictedPort, "port"),
                glib::Error::new(gio::IOErrorEnum::Failed, "generic io"),
                glib::Error::new(gio::IOErrorEnum::NotFound, "not found"),
                glib::Error::new(gio::IOErrorEnum::PermissionDenied, "permission denied"),
                glib::Error::new(gio::IOErrorEnum::Cancelled, "gio cancelled"),
                glib::Error::new(gio::IOErrorEnum::FailedHandled, "handled"),
                glib::Error::new(gio::IOErrorEnum::ProxyAuthFailed, "proxy auth failed"),
                glib::Error::new(gio::IOErrorEnum::ProxyNeedAuth, "proxy need auth"),
                glib::Error::new(gio::IOErrorEnum::ProxyNotAllowed, "proxy not allowed"),
                glib::Error::new(gio::TlsError::CertificateRequired, "client cert required"),
            ] {
                assert!(
                    !linux_error_recovers(&error),
                    "must not recover for {error:?}"
                );
            }
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::{cell::RefCell, collections::HashMap, rc::Rc};
    use webview2_com::{
        CoTaskMemPWSTR,
        Microsoft::Web::WebView2::Win32::{
            ICoreWebView2, COREWEBVIEW2_PROCESS_FAILED_KIND,
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
            COREWEBVIEW2_WEB_ERROR_STATUS,
        },
        NavigationCompletedEventHandler, NavigationStartingEventHandler, ProcessFailedEventHandler,
    };
    use windows::core::{BOOL, PWSTR};

    use super::{
        crash_recovery_state, handle_browser_process_exited_with, handle_process_terminated,
        recovery_url, windows_recovers, BrowserRecoveryAction, CrashRecoveryAction,
        ProcessFailureKind, Url, WINDOWS_MAIN_RECREATE_IN_PROGRESS,
    };
    use std::sync::atomic::Ordering;
    use std::time::Instant;
    use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    struct RecreateMainGuard;

    impl Drop for RecreateMainGuard {
        fn drop(&mut self) {
            WINDOWS_MAIN_RECREATE_IN_PROGRESS.store(false, Ordering::Release);
        }
    }

    struct KeeperWindowGuard(Option<WebviewWindow>);

    impl Drop for KeeperWindowGuard {
        fn drop(&mut self) {
            if let Some(window) = self.0.take() {
                let _ = window.destroy();
            }
        }
    }

    fn recover_browser_process_exit(app: AppHandle) {
        if WINDOWS_MAIN_RECREATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return;
        }
        let guard = RecreateMainGuard;
        let (action, exits) = {
            let mut state = crash_recovery_state();
            handle_browser_process_exited_with(
                &mut state,
                crate::native_command_guard::main_window_taint(),
                Instant::now(),
                None,
                crate::app_origin::is_dev_mode(),
            )
        };
        let code = match &action {
            BrowserRecoveryAction::Recreate(_) => "webview2_browser_process_exited",
            BrowserRecoveryAction::RecreateRecovery(_) => "webview2_browser_process_crash_loop",
            BrowserRecoveryAction::Exhausted => "webview2_browser_process_exhausted",
        };
        crate::native_telemetry::report_non_fatal(
            "webview_terminated",
            "webview_recovery",
            "WebView2BrowserProcessExited",
            code,
            "WebView2 browser process exited unexpectedly",
            None,
            Some(exits),
        );
        let target_url = match action {
            BrowserRecoveryAction::Recreate(url)
            | BrowserRecoveryAction::RecreateRecovery(url) => url,
            BrowserRecoveryAction::Exhausted => {
                drop(guard);
                let owner = app.clone();
                let _ = app.run_on_main_thread(move || {
                    crate::commands::show_startup_initialization_error(&owner);
                });
                return;
            }
        };
        let owner = app.clone();
        if app
            .run_on_main_thread(move || {
                // Clear dead environment first, then keep a hidden window alive during rebuild.
                crate::windows_startup::clear_cached_environment();
                let blank = WebviewUrl::External(Url::parse("about:blank").expect("blank url"));
                let keeper = KeeperWindowGuard(
                    WebviewWindowBuilder::new(&owner, "recovery-keeper", blank)
                        .visible(false)
                        .skip_taskbar(true)
                        .decorations(false)
                        .inner_size(1.0, 1.0)
                        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                        .build()
                        .ok(),
                );
                let (saved_pos, saved_size, was_maximized, was_visible) = owner
                    .get_webview_window("main")
                    .map(|old| {
                        let state = (
                            old.outer_position().ok(),
                            old.inner_size().ok(),
                            old.is_maximized().unwrap_or(false),
                            old.is_visible().unwrap_or(true),
                        );
                        let _ = old.destroy();
                        state
                    })
                    .unwrap_or((None, None, false, true));
                let rebuild_app = owner.clone();
                tauri::async_runtime::spawn(async move {
                    for _ in 0..20 {
                        if rebuild_app.get_webview_window("main").is_none() {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
                    }
                    let main_app = rebuild_app.clone();
                    if rebuild_app
                        .run_on_main_thread(move || {
                            let _guard = guard;
                            let _keeper = keeper;
                            if main_app.get_webview_window("main").is_some() {
                                return;
                            }
                            let Some(mut config) = main_app
                                .config()
                                .app
                                .windows
                                .iter()
                                .find(|w| w.label == "main")
                                .cloned()
                            else {
                                crate::commands::show_startup_initialization_error(&main_app);
                                return;
                            };
                            crate::windows_chrome::apply_frameless_config(&mut config);
                            config.url = WebviewUrl::External(target_url);
                            config.visible = was_visible;
                            let built = WebviewWindowBuilder::from_config(&main_app, &config)
                                .and_then(|b| {
                                    b.on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                                        .build()
                                });
                            let Ok(window) = built else {
                                crate::commands::show_startup_initialization_error(&main_app);
                                return;
                            };
                            if was_maximized {
                                let _ = window.maximize();
                            } else {
                                if let Some(size) = saved_size {
                                    let _ = window.set_size(size);
                                }
                                if let Some(pos) = saved_pos {
                                    let _ = window.set_position(pos);
                                }
                            }
                            if crate::attach_recreated_windows_main(&window).is_err() {
                                crate::commands::show_startup_initialization_error(&main_app);
                            }
                        })
                        .is_err()
                    {
                        crate::commands::show_startup_initialization_error(&rebuild_app);
                    }
                });
            })
            .is_err()
        {
            crate::commands::show_startup_initialization_error(&app);
        }
    }

    pub fn attach(
        platform: tauri::webview::PlatformWebview,
        app: AppHandle,
    ) -> Result<(), String> {
        let webview =
            unsafe { platform.controller().CoreWebView2() }.map_err(|error| error.to_string())?;
        let settings = unsafe { webview.Settings() }.map_err(|error| error.to_string())?;
        unsafe { settings.SetIsBuiltInErrorPageEnabled(false) }
            .map_err(|error| error.to_string())?;

        let pending_navigations = Rc::new(RefCell::new(HashMap::<u64, String>::new()));
        let tracked_starts = Rc::clone(&pending_navigations);
        let starting_handler = NavigationStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut navigation_id = 0u64;
            if unsafe { args.NavigationId(&mut navigation_id) }.is_err() {
                return Ok(());
            }
            let mut uri = PWSTR::null();
            if unsafe { args.Uri(&mut uri) }.is_err() {
                return Ok(());
            }
            let target = webview2_com::take_pwstr(uri);
            let mut pending = tracked_starts.borrow_mut();
            if pending.len() >= 64 {
                pending.clear();
            }
            pending.insert(navigation_id, target);
            Ok(())
        }));
        let mut starting_token = 0;
        unsafe { webview.add_NavigationStarting(&starting_handler, &mut starting_token) }
            .map_err(|error| error.to_string())?;

        let tracked_completions = Rc::clone(&pending_navigations);
        let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
            let (Some(sender), Some(args)) = (sender, args) else {
                return Ok(());
            };
            let mut navigation_id = 0u64;
            let started_uri = if unsafe { args.NavigationId(&mut navigation_id) }.is_ok() {
                tracked_completions.borrow_mut().remove(&navigation_id)
            } else {
                None
            };
            let mut success = BOOL(0);
            unsafe { args.IsSuccess(&mut success) }?;
            if success.0 != 0 {
                return Ok(());
            }
            let mut status = COREWEBVIEW2_WEB_ERROR_STATUS::default();
            unsafe { args.WebErrorStatus(&mut status) }?;
            if !windows_recovers(status.0) {
                return Ok(());
            }
            let target = match started_uri {
                Some(uri) if !uri.is_empty() => uri,
                _ => {
                    let mut source = PWSTR::null();
                    unsafe { sender.Source(&mut source) }?;
                    webview2_com::take_pwstr(source)
                }
            };
            if let Some(recovery) = recovery_url(&target) {
                navigate(&sender, recovery.as_str())?;
            }
            Ok(())
        }));
        let mut token = 0;
        unsafe { webview.add_NavigationCompleted(&handler, &mut token) }
            .map_err(|error| error.to_string())?;

        let process_failed_app = app.clone();
        let process_failed_handler =
            ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let (Some(sender), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind) }?;
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
                    recover_browser_process_exit(process_failed_app.clone());
                    return Ok(());
                }
                if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                    && kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE
                {
                    return Ok(());
                }
                let mut source = PWSTR::null();
                let current = if unsafe { sender.Source(&mut source) }.is_ok() {
                    Some(webview2_com::take_pwstr(source))
                } else {
                    None
                };
                let failure_kind = if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED
                {
                    ProcessFailureKind::Exited
                } else {
                    ProcessFailureKind::Unresponsive
                };
                let target = match handle_process_terminated(
                    current.as_deref(),
                    crate::app_origin::is_dev_mode(),
                    true,
                    failure_kind,
                ) {
                    CrashRecoveryAction::Reload(url) | CrashRecoveryAction::Recovery(url) => url,
                };
                let _ = navigate(&sender, target.as_str());
                Ok(())
            }));
        let mut crash_token = 0;
        unsafe { webview.add_ProcessFailed(&process_failed_handler, &mut crash_token) }
            .map_err(|error| error.to_string())?;

        Ok(())
    }

    fn navigate(webview: &ICoreWebView2, target: &str) -> windows::core::Result<()> {
        let target = CoTaskMemPWSTR::from(target);
        unsafe { webview.Navigate(*target.as_ref().as_pcwstr())? };
        Ok(())
    }
}

fn recovery_html() -> String {
    recovery_html_for(crate::app_origin::is_dev_mode())
}

fn recovery_html_for(development: bool) -> String {
    let dev_flag = if development { "true" } else { "false" };
    let html = r##"<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <title>Alook</title>
  <style>
    :root{color-scheme:light dark;--background:#faf6ee;--foreground:oklch(0.18 0.03 230);--muted-foreground:oklch(0.44 0.03 230);--ring:oklch(0.55 0.03 230);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--background);color:var(--foreground)}
    *{box-sizing:border-box}
    body{min-height:100vh;margin:0;background:var(--background)}
    main{width:100%;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:max(24px,var(--app-safe-area-top,env(safe-area-inset-top))) max(24px,var(--app-safe-area-right,env(safe-area-inset-right))) max(24px,var(--app-safe-area-bottom,env(safe-area-inset-bottom))) max(24px,var(--app-safe-area-left,env(safe-area-inset-left)));text-align:center;cursor:pointer;outline:none;-webkit-user-select:none;user-select:none}
    [data-alook-native-caption]{display:none;position:fixed;top:0;left:0;right:0;height:var(--app-safe-area-top);z-index:1000;user-select:none}
    html[data-alook-native-caption="true"] [data-alook-native-caption]{display:block}
    [data-alook-recovery-controls]{display:none;position:fixed;top:0;right:0;height:var(--app-safe-area-top,38px);z-index:1001;align-items:stretch}
    html[data-alook-native-caption="true"][data-alook-recovery-win-controls="true"] [data-alook-recovery-controls]{display:flex}
    [data-alook-recovery-controls] button{appearance:none;border:0;margin:0;padding:0;width:46px;height:100%;display:inline-flex;align-items:center;justify-content:center;background:transparent;color:var(--foreground);cursor:pointer}
    [data-alook-recovery-controls] button:hover{background:color-mix(in srgb,var(--foreground) 10%,transparent)}
    [data-alook-recovery-controls] button[data-action="close"]:hover{background:#e81123;color:#fff}
    [data-alook-recovery-controls] button:focus-visible{outline:2px solid var(--ring);outline-offset:-2px}
    [data-alook-recovery-controls] svg{width:12px;height:12px;color:currentColor}
    main:focus-visible svg{outline:3px solid var(--ring);outline-offset:4px;border-radius:50%}
    svg{width:48px;height:48px;color:var(--foreground)}
    p{margin:0;color:var(--muted-foreground);font-size:16px;line-height:1.55}
    main[aria-disabled="true"]{cursor:wait}
    main[aria-disabled="true"] svg{opacity:.55}
    @media(prefers-color-scheme:dark){:root{--background:#000;--foreground:oklch(0.93 0.006 80);--muted-foreground:oklch(0.65 0.01 70);--ring:oklch(0.55 0.01 60)}}
  </style>
</head>
<body>
  <div data-alook-native-caption data-tauri-drag-region aria-hidden="true"></div>
  <div data-alook-recovery-controls data-tauri-drag-region="false">
    <button type="button" data-action="minimize" aria-label="Minimize"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M2 6h8"/></svg></button>
    <button type="button" data-action="maximize" aria-label="Maximize"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><rect x="2.2" y="2.2" width="7.6" height="7.6"/></svg></button>
    <button type="button" data-action="close" aria-label="Close"><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg></button>
  </div>
  <main data-testid="webview-recovery" role="button" tabindex="0" aria-label="Refresh">
    <svg data-testid="recovery-refresh-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5"/></svg>
    <p data-testid="recovery-message" role="status" aria-live="polite">Network connection failed. Click to refresh</p>
  </main>
  <script>
    const devAllowed=__ALOOK_DEV_ALLOWED__;
    const surface=document.querySelector('[data-testid="webview-recovery"]');
    const message=document.querySelector('[data-testid="recovery-message"]');
    const defaultMessage="Network connection failed. Click to refresh";
    const retryDelays=[2000,5000,15000,30000];
    const retryWindowMs=90000;
    const retryStorageKey="alook:recovery-retry-step";
    let originalMessage=defaultMessage;
    let target="";
    let reason="";
    let retrying=false;
    let blurred=false;
    let hidden=document.hidden;
    let retryStep=0;
    let retryTimer=0;
    const clearAutoRetry=()=>{if(retryTimer){clearTimeout(retryTimer);retryTimer=0}};
    const loadRetryStep=nextTarget=>{
      try{
        const raw=sessionStorage.getItem(retryStorageKey);
        if(!raw)return 0;
        const parsed=JSON.parse(raw);
        if(parsed&&parsed.target===nextTarget&&Number.isInteger(parsed.step)&&parsed.step>=0&&(!parsed.at||Date.now()-parsed.at<=retryWindowMs))return parsed.step;
        sessionStorage.removeItem(retryStorageKey);
      }catch(_error){}
      return 0;
    };
    const saveRetryStep=()=>{
      try{
        if(!target||retryStep<=0)sessionStorage.removeItem(retryStorageKey);
        else sessionStorage.setItem(retryStorageKey,JSON.stringify({target,step:retryStep,at:Date.now()}));
      }catch(_error){}
    };
    const scheduleAutoRetry=()=>{
      clearAutoRetry();
      if(!target||retrying||reason==="crash"||document.visibilityState!=="visible"||retryStep>=retryDelays.length)return;
      const delay=retryDelays[retryStep];
      retryTimer=setTimeout(()=>{
        retryTimer=0;
        if(!target||retrying||reason==="crash"||document.visibilityState!=="visible")return;
        retryStep+=1;
        saveRetryStep();
        refresh();
      },delay);
    };
    const syncHash=()=>{
      const params=new URLSearchParams(location.hash.slice(1));
      const candidate=params.get("target")||"";
      clearAutoRetry();
      retrying=false;
      retryStep=0;
      target="";
      reason=params.get("reason")||"";
      if(reason==="initialization"){
        originalMessage="App initialization failed. Close and reopen Alook";
      }else if(reason==="crash"){
        originalMessage="Page crashed. Click to reload";
      }else{
        originalMessage=defaultMessage;
      }
      message.textContent=originalMessage;
      try{
        const parsed=new URL(candidate);
        const normalizePath=p=>{if(!p||p.includes("%")||p.includes("\\"))return "";const parts=p.toLowerCase().split("/").filter(Boolean);if(parts.some(s=>s==="."||s===".."))return "";return "/"+parts.join("/")};
        const isDeniedPath=p=>!p||p==="/c/preview"||p.startsWith("/c/preview/")||p==="/p"||p.startsWith("/p/");
        const allowedPath=raw=>{const p=normalizePath(raw);return !isDeniedPath(p)&&(p==="/c"||p.startsWith("/c/")||p==="/sign-in"||p.startsWith("/sign-in/")||p==="/auth"||p.startsWith("/auth/")||p==="/api/auth"||p.startsWith("/api/auth/"))};
        const allowedOrigin=parsed.origin==="__ALOOK_PRODUCTION_ORIGIN__"||(devAllowed&&parsed.origin==="__ALOOK_DEV_ORIGIN__");
        if((parsed.protocol==="http:"||parsed.protocol==="https:")&&parsed.hostname!=="alook-recovery.localhost"&&allowedOrigin&&allowedPath(parsed.pathname)&&!parsed.username&&!parsed.password)target=candidate;
      }catch(_error){}
      if(params.get("reason")==="initialization")target="";
      if(!target)surface.setAttribute("aria-disabled","true");
      else{retryStep=reason==="crash"?0:loadRetryStep(target);surface.setAttribute("aria-disabled","false");scheduleAutoRetry()}
    };
    const refresh=()=>{if(retrying||!target)return;clearAutoRetry();retrying=true;surface.setAttribute("aria-disabled","true");message.textContent="Retrying…";try{location.replace(target)}catch(_error){retrying=false;surface.setAttribute("aria-disabled","false");message.textContent=originalMessage;scheduleAutoRetry()}};
    const manualRefresh=()=>{retryStep=0;saveRetryStep();refresh()};
    const autoRefresh=()=>{if(reason==="crash")return;manualRefresh()};
    syncHash();
    const onKeydown=event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();manualRefresh()}};
    const onBlur=()=>{blurred=true};
    const onFocus=()=>{if(!blurred)return;blurred=false;autoRefresh()};
    const onVisibilityChange=()=>{if(document.hidden||document.visibilityState!=="visible"){hidden=true;clearAutoRetry();return}if(!hidden){scheduleAutoRetry();return}hidden=false;autoRefresh()};
    const recoveryControls=typeof document.querySelector==="function"?document.querySelector('[data-alook-recovery-controls]'):null;
    if(window.__ALOOK_NATIVE_RUNTIME__?.platform==="windows"&&document.documentElement?.dataset){
      document.documentElement.dataset.alookRecoveryWinControls="true";
    }
    const onControlClick=event=>{
      event.stopPropagation();
      const action=event.currentTarget?.getAttribute?.("data-action");
      const current=window.__TAURI__?.window?.getCurrentWindow?.();
      if(!current)return;
      if(action==="minimize"&&typeof current.minimize==="function")void Promise.resolve(current.minimize()).catch(()=>{});
      else if(action==="maximize"&&typeof current.toggleMaximize==="function")void Promise.resolve(current.toggleMaximize()).catch(()=>{});
      else if(action==="close"&&typeof current.close==="function")void Promise.resolve(current.close()).catch(()=>{});
    };
    const listeners=[];
    const listen=(owner,type,handler)=>{owner.addEventListener(type,handler);listeners.push([owner,type,handler])};
    const cleanup=()=>{clearAutoRetry();while(listeners.length){const [owner,type,handler]=listeners.pop();owner.removeEventListener(type,handler)}};
    if(recoveryControls&&typeof recoveryControls.querySelectorAll==="function"){
      for(const btn of recoveryControls.querySelectorAll("button[data-action]"))listen(btn,"click",onControlClick);
    }
    listen(surface,"click",manualRefresh);
    listen(surface,"keydown",onKeydown);
    listen(window,"hashchange",syncHash);
    listen(window,"online",autoRefresh);
    listen(window,"blur",onBlur);
    listen(window,"focus",onFocus);
    listen(document,"visibilitychange",onVisibilityChange);
    listen(window,"pagehide",cleanup);
  </script>
</body>
</html>"##;
    html.replace("__ALOOK_DEV_ALLOWED__", dev_flag)
        .replace(
            "__ALOOK_PRODUCTION_ORIGIN__",
            crate::app_origin::PRODUCTION_ORIGIN,
        )
        .replace("__ALOOK_DEV_ORIGIN__", crate::app_origin::DEV_ORIGIN)
        .replacen("</script>", &format!("{FRAME_READY_SCRIPT}</script>"), 1)
}

#[cfg(test)]
mod tests {
    use std::{fs, path::PathBuf};

    use super::*;

    #[cfg(all(target_os = "macos", debug_assertions))]
    #[test]
    fn qa_snapshot_requires_successful_dispatch_and_completed_shown_main() {
        assert_eq!(
            qa_startup_snapshot_candidate(true, Ok((true, Some(7)))),
            Ok(7)
        );
        for result in [Ok((false, Some(7))), Ok((true, None)), Ok((false, None))] {
            assert_eq!(
                qa_startup_snapshot_candidate(true, result),
                Err("handoff_not_eligible")
            );
        }
        for result in [
            Ok((true, Some(7))),
            Err(std::sync::mpsc::TryRecvError::Empty),
            Err(std::sync::mpsc::TryRecvError::Disconnected),
        ] {
            assert_eq!(
                qa_startup_snapshot_candidate(false, result),
                Err("dispatch_error")
            );
        }
    }

    #[cfg(all(target_os = "macos", debug_assertions))]
    #[test]
    fn qa_snapshot_pending_and_disconnected_results_are_explicitly_not_run() {
        let (sender, receiver) = std::sync::mpsc::channel::<(bool, Option<u8>)>();
        assert_eq!(
            qa_startup_snapshot_candidate(true, receiver.try_recv()),
            Err("handoff_result_pending")
        );
        drop(sender);
        assert_eq!(
            qa_startup_snapshot_candidate(true, receiver.try_recv()),
            Err("handoff_result_unavailable")
        );
    }

    #[cfg(all(target_os = "macos", debug_assertions))]
    #[test]
    fn qa_snapshot_accepts_available_result_without_requiring_sender_completion() {
        let (sender, receiver) = std::sync::mpsc::channel();
        sender.send((true, Some(7))).unwrap();
        assert_eq!(
            qa_startup_snapshot_candidate(true, receiver.try_recv()),
            Ok(7)
        );
        sender.send((false, None)).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apple_class_method_finds_registered_class_selector() {
        assert!(apple_class_method(c"NSString", objc2::sel!(string)).is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apple_class_method_rejects_missing_class_and_selector() {
        assert!(
            apple_class_method(c"AlookMissingStartupBridgeClass", objc2::sel!(string)).is_none()
        );
        assert!(
            apple_class_method(c"NSString", objc2::sel!(alookMissingStartupSelector)).is_none()
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn apple_class_method_rejects_instance_only_selector() {
        let class = objc2::runtime::AnyClass::get(c"NSString").unwrap();
        assert!(class.responds_to(objc2::sel!(length)));
        assert!(apple_class_method(c"NSString", objc2::sel!(length)).is_none());
    }

    fn assert_order(source: &str, parts: &[&str]) {
        let mut offset = 0;
        for part in parts {
            let position = source[offset..]
                .find(part)
                .unwrap_or_else(|| panic!("missing source contract: {part}"));
            offset += position + part.len();
        }
    }

    fn locked_wry_version() -> String {
        let lock = include_str!("../Cargo.lock");
        let mut in_wry = false;
        for line in lock.lines() {
            let trimmed = line.trim();
            if trimmed == "[[package]]" {
                in_wry = false;
            } else if trimmed == "name = \"wry\"" {
                in_wry = true;
            } else if in_wry {
                if let Some(rest) = trimmed.strip_prefix("version = \"") {
                    if let Some(version) = rest.strip_suffix('"') {
                        return version.to_string();
                    }
                }
            }
        }
        panic!("locked wry version not found in Cargo.lock")
    }

    fn wry_android_client_source() -> String {
        let wry_version = locked_wry_version();
        let cargo_home = std::env::var_os("CARGO_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cargo")))
            .expect("Cargo home must be available");
        for registry in fs::read_dir(cargo_home.join("registry/src")).unwrap() {
            let candidate = registry
                .unwrap()
                .path()
                .join(format!("wry-{wry_version}/src/android/kotlin/RustWebViewClient.kt"));
            if candidate.is_file() {
                return fs::read_to_string(candidate).unwrap();
            }
        }
        panic!("locked Wry {wry_version} source not found")
    }

    #[test]
    fn exact_http_targets_round_trip_through_both_protocol_transports() {
        let targets = [
            "https://alook.ai/c",
            "https://alook.ai/c/channel?after=%23€&view=all#message-7",
            "http://127.0.0.1:4317/path?a=hello%20world#end",
        ];
        for target in targets {
            for http_transport in [false, true] {
                let recovery = recovery_url_for(target, http_transport).unwrap();
                assert!(recovery.query().is_none());
                let restored =
                    url::form_urlencoded::parse(recovery.fragment().unwrap_or_default().as_bytes())
                        .find_map(|(key, value)| (key == "target").then(|| value.into_owned()));
                assert_eq!(restored.as_deref(), Some(target));
            }
        }
    }

    #[test]
    fn non_network_and_recovery_targets_are_rejected() {
        for target in [
            "",
            "not a url",
            "javascript:alert(1)",
            "data:text/html,hello",
            "file:///tmp/page.html",
            "alook-recovery://localhost/network-error?target=https://alook.ai/c",
            "http://alook-recovery.localhost/network-error?target=https://alook.ai/c",
            "https://alook-recovery.localhost/network-error?target=https://alook.ai/c",
        ] {
            assert!(!accepts_target(target), "accepted {target}");
            assert!(recovery_url_for(target, false).is_none());
        }
    }

    #[test]
    fn platform_error_allowlists_exclude_control_flow_and_auth_failures() {
        for code in [-2, -6, -7, -8, -11] {
            assert!(android_recovers(code));
        }
        for code in [-1, -3, -4, -5, -9, -10, -12, -13, -14, -15, -16] {
            assert!(!android_recovers(code));
        }

        for code in [
            -1001, -1003, -1004, -1005, -1006, -1009, -1200, -1201, -1202, -1203, -1204, -1205,
            -1206, -2000,
        ] {
            assert!(apple_recovers(code));
        }
        for code in [-999, -1012, -1013, -1015, -1016, -1017] {
            assert!(!apple_recovers(code));
        }

        for code in [1, 2, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13] {
            assert!(windows_recovers(code));
        }
        for code in [0, 8, 14, 15, 16, 17, 18] {
            assert!(!windows_recovers(code));
        }

        for (domain, code) in [
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, WEBKIT_NETWORK_ERROR_TRANSPORT),
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, WEBKIT_NETWORK_ERROR_FAILED),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_CLOSED),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_TIMED_OUT),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_HOST_NOT_FOUND),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_PARTIAL_INPUT),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_HOST_UNREACHABLE),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_NETWORK_UNREACHABLE),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_CONNECTION_REFUSED),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_PROXY_FAILED),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_BROKEN_PIPE),
            (LINUX_GIO_ERROR_DOMAIN, G_IO_ERROR_NOT_CONNECTED),
            (LINUX_GIO_RESOLVER_ERROR_DOMAIN, G_RESOLVER_ERROR_NOT_FOUND),
            (
                LINUX_GIO_RESOLVER_ERROR_DOMAIN,
                G_RESOLVER_ERROR_TEMPORARY_FAILURE,
            ),
            (LINUX_GIO_RESOLVER_ERROR_DOMAIN, G_RESOLVER_ERROR_INTERNAL),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_UNAVAILABLE),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_MISC),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_BAD_CERTIFICATE),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_NOT_TLS),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_HANDSHAKE),
            (LINUX_GIO_TLS_ERROR_DOMAIN, G_TLS_ERROR_EOF),
            (
                LINUX_GIO_TLS_ERROR_DOMAIN,
                G_TLS_ERROR_INAPPROPRIATE_FALLBACK,
            ),
        ] {
            assert!(
                linux_recovers(domain, code),
                "expected Linux recovery for ({domain}, {code})"
            );
        }

        for (domain, code) in [
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, 301),
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, 302),
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, 303),
            (LINUX_WEBKIT_NETWORK_ERROR_DOMAIN, 304),
            ("WebKitPolicyError", 100),
            ("WebKitPolicyError", 101),
            ("WebKitPolicyError", 102),
            ("WebKitPolicyError", 103),
            ("WebKitPolicyError", 199),
            ("WebKitPluginError", 200),
            ("WebKitDownloadError", 400),
            (LINUX_GIO_ERROR_DOMAIN, 0),
            (LINUX_GIO_ERROR_DOMAIN, 1),
            (LINUX_GIO_ERROR_DOMAIN, 14),
            (LINUX_GIO_ERROR_DOMAIN, 19),
            (LINUX_GIO_ERROR_DOMAIN, 27),
            (LINUX_GIO_ERROR_DOMAIN, 30),
            (LINUX_GIO_ERROR_DOMAIN, 35),
            (LINUX_GIO_ERROR_DOMAIN, 41),
            (LINUX_GIO_ERROR_DOMAIN, 42),
            (LINUX_GIO_ERROR_DOMAIN, 43),
            (LINUX_GIO_ERROR_DOMAIN, 46),
            (LINUX_GIO_ERROR_DOMAIN, 47),
            (LINUX_GIO_RESOLVER_ERROR_DOMAIN, 3),
            (LINUX_GIO_TLS_ERROR_DOMAIN, 5),
            (LINUX_GIO_TLS_ERROR_DOMAIN, 8),
            ("soup-session-error-quark", 0),
            ("soup-session-error-quark", 1),
            ("soup-session-error-quark", 2),
            ("soup-session-error-quark", 3),
            ("soup-session-error-quark", 4),
            ("soup-session-error-quark", 5),
            ("soup-session-error-quark", 6),
            ("soup-http-error-quark", 401),
            ("soup-http-error-quark", 403),
            ("soup-http-error-quark", 404),
            ("soup-http-error-quark", 500),
            ("unknown-domain", 0),
        ] {
            assert!(
                !linux_recovers(domain, code),
                "must not recover on Linux for ({domain}, {code})"
            );
        }
    }

    #[test]
    fn recovery_document_has_stable_test_seams_and_lifecycle_retry() {
        let html = recovery_html();
        for test_id in [
            "webview-recovery",
            "recovery-refresh-icon",
            "recovery-message",
        ] {
            assert!(html.contains(&format!("data-testid=\"{test_id}\"")));
        }
        assert!(html.contains("if(retrying||!target)return"));
        assert!(html.contains("location.replace(target)"));
        assert!(html.contains("event.key===\"Enter\"||event.key===\" \""));
        assert!(html.contains("color:var(--foreground)"));
        assert!(html.contains("main:focus-visible svg{outline:3px solid var(--ring)"));
        assert!(html.contains("Network connection failed. Click to refresh"));
        assert!(html.contains("message.textContent=\"Retrying…\""));
        assert!(!html.contains("textContent=target"));
        assert!(!html.contains("autofocus"));
        assert!(!html.contains("surface.focus()"));
        assert!(!html.contains("location.reload"));
        assert!(html.contains("retryDelays=[2000,5000,15000,30000]"));
        assert!(html.contains("document.visibilityState!==\"visible\""));
        assert!(!html.contains("setInterval"));
        for lifecycle_event in ["online", "blur", "focus", "visibilitychange", "pagehide"] {
            assert!(
                html.contains(&format!("listen(window,\"{lifecycle_event}\""))
                    || html.contains(&format!("listen(document,\"{lifecycle_event}\""))
            );
        }
        assert!(html.contains("removeEventListener(type,handler)"));
        assert!(!html.contains("transition:"));
        assert!(!html.contains("linear-gradient"));
        assert!(!html.contains("box-shadow"));
        assert!(!html.contains("#e66b2e"));
        assert!(html.contains("parsed.hostname!==\"alook-recovery.localhost\""));
    }

    fn run_recovery_script_test(harness_js: &str) {
        let html = recovery_html_for(false);
        let script = html
            .split("<script>")
            .nth(1)
            .unwrap()
            .split(FRAME_READY_SCRIPT)
            .next()
            .unwrap();
        let output = std::process::Command::new("node")
            .arg("-e")
            .arg(harness_js)
            .arg(script)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn recovery_windows_caption_controls_activate_only_on_windows_and_dispatch_window_actions() {
        run_recovery_script_test(
            r#"
const vm = require('node:vm'), assert = require('node:assert/strict'), script = process.argv[1];
function runForPlatform(platform) {
  const dataset = {}, calls = [], buttonHandlers = new Map();
  let stoppedCount = 0;
  const buttons = ['minimize', 'maximize', 'close'].map((action) => ({
    getAttribute: (name) => (name === 'data-action' ? action : null),
    addEventListener: (type, fn) => buttonHandlers.set(action + ':' + type, fn),
    removeEventListener: (type) => buttonHandlers.delete(action + ':' + type),
  }));
  const surface = { setAttribute: () => {}, addEventListener: () => {}, removeEventListener: () => {} };
  const context = {
    URL, URLSearchParams,
    location: { hash: '#reason=initialization', replace: () => calls.push('replace') },
    document: {
      hidden: false, documentElement: { dataset }, addEventListener: () => {}, removeEventListener: () => {},
      querySelector: (sel) => sel === '[data-testid="webview-recovery"]' ? surface
        : sel === '[data-testid="recovery-message"]' ? { textContent: '' }
        : sel === '[data-alook-recovery-controls]' ? { querySelectorAll: () => buttons } : null,
    },
    __ALOOK_NATIVE_RUNTIME__: { platform, formFactor: 'desktop' },
    __TAURI__: { window: { getCurrentWindow: () => ({ minimize: async () => calls.push('minimize'), toggleMaximize: async () => calls.push('maximize'), close: async () => calls.push('close') }) } },
    addEventListener: () => {}, removeEventListener: () => {},
  };
  context.window = context;
  vm.runInNewContext(script, context);
  for (const btn of buttons) {
    const handler = buttonHandlers.get(btn.getAttribute('data-action') + ':click');
    assert.equal(typeof handler, 'function');
    handler({ currentTarget: btn, stopPropagation: () => { stoppedCount += 1; } });
  }
  return { dataset, calls, stoppedCount };
}
const winRes = runForPlatform('windows');
assert.equal(winRes.dataset.alookRecoveryWinControls, 'true');
assert.deepEqual(winRes.calls, ['minimize', 'maximize', 'close']);
assert.equal(winRes.stoppedCount, 3);
assert.equal(runForPlatform('macos').dataset.alookRecoveryWinControls, undefined);
"#,
        );
    }

    #[test]
    fn recovery_bounded_backoff_auto_retries_only_when_visible_and_resets_on_manual_or_online() {
        run_recovery_script_test(
            r#"
const vm = require('node:vm'), assert = require('node:assert/strict'), script = process.argv[1];
const storageMap = new Map();
const sessionStorage = { getItem: (k) => storageMap.get(k) ?? null, setItem: (k, v) => storageMap.set(k, String(v)), removeItem: (k) => storageMap.delete(k) };
function boot(visibilityState) {
  let nextId = 1;
  const timers = new Map(), replaces = [], win = new Map(), surf = new Map();
  const surface = { setAttribute: () => {}, addEventListener: (t, fn) => surf.set(t, fn), removeEventListener: (t) => surf.delete(t) };
  const context = {
    URL, URLSearchParams, sessionStorage,
    setTimeout: (fn, delay) => { const id = nextId++; timers.set(id, { fn, delay }); return id; },
    clearTimeout: (id) => timers.delete(id),
    location: { hash: '#target=' + encodeURIComponent('https://alook.ai/c') + '&attempt=1', replace: (url) => replaces.push(url) },
    document: {
      hidden: visibilityState !== 'visible', visibilityState, documentElement: { dataset: {} },
      querySelector: (sel) => sel === '[data-testid="webview-recovery"]' ? surface : sel === '[data-testid="recovery-message"]' ? { textContent: '' } : null,
      addEventListener: () => {}, removeEventListener: () => {},
    },
    addEventListener: (t, fn) => win.set(t, fn), removeEventListener: (t) => win.delete(t),
  };
  context.window = context;
  vm.runInNewContext(script, context);
  return { timers, replaces, win, surf };
}
assert.equal(boot('hidden').timers.size, 0);
const delays = [];
for (const expected of [2000, 5000, 15000, 30000]) {
  const run = boot('visible');
  assert.equal(run.timers.size, 1);
  const timer = [...run.timers.values()][0];
  delays.push(timer.delay);
  timer.fn();
  assert.deepEqual(run.replaces, ['https://alook.ai/c']);
}
assert.deepEqual(delays, [2000, 5000, 15000, 30000]);
const exhausted = boot('visible');
assert.equal(exhausted.timers.size, 0);
exhausted.surf.get('click')();
assert.deepEqual(exhausted.replaces, ['https://alook.ai/c']);
assert.equal([...boot('visible').timers.values()][0].delay, 2000);
for (let i = 0; i < 4; i++) [...boot('visible').timers.values()][0].fn();
const exhausted2 = boot('visible');
assert.equal(exhausted2.timers.size, 0);
exhausted2.win.get('online')();
assert.deepEqual(exhausted2.replaces, ['https://alook.ai/c']);
const afterOnline = boot('visible');
assert.equal([...afterOnline.timers.values()][0].delay, 2000);
afterOnline.win.get('pagehide')();
assert.equal(afterOnline.timers.size, 0);
"#,
        );
    }

    #[test]
    fn protocol_response_is_private_html() {
        let request = Request::builder()
            .uri("alook-recovery://localhost/network-error")
            .body(Vec::new())
            .unwrap();
        let response = response(request);
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert_eq!(response.headers()["x-content-type-options"], "nosniff");
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
        assert_eq!(
            response.headers()["content-type"],
            "text/html; charset=utf-8"
        );
        let csp = response.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        for directive in [
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ] {
            assert!(csp.contains(directive));
        }
        assert!(!csp.contains("navigate-to"));
        assert!(String::from_utf8(response.body().clone())
            .unwrap()
            .contains("Network connection failed. Click to refresh"));
    }

    #[test]
    fn bootstrap_policy_and_unknown_paths_fail_closed() {
        let request = Request::builder()
            .uri("alook-recovery://localhost/bootstrap")
            .body(Vec::new())
            .unwrap();
        let bootstrap_response = response(request);
        let html = String::from_utf8(bootstrap_response.body().clone()).unwrap();
        assert_eq!(bootstrap_response.status(), 200);
        let csp = bootstrap_response.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        for directive in [
            "default-src 'none'",
            "style-src 'unsafe-inline'",
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ] {
            assert!(csp.contains(directive));
        }
        assert_eq!(csp.matches("script-src 'sha256-").count(), 1);
        assert!(csp.contains("img-src 'self'"));
        assert_eq!(
            bootstrap_response.headers()["x-content-type-options"],
            "nosniff"
        );
        assert_eq!(
            bootstrap_response.headers()["referrer-policy"],
            "no-referrer"
        );
        assert!(html.contains(FRAME_READY_SCRIPT));
        assert!(!navigation_allowed(
            &Url::parse("alook-recovery://localhost/frame-ready").unwrap(),
            false
        ));

        let request = Request::builder()
            .uri("alook-recovery://localhost/unknown")
            .body(Vec::new())
            .unwrap();
        let response = response(request);
        assert_eq!(response.status(), 404);
        assert!(response.body().is_empty());
    }

    #[test]
    fn bootstrap_shows_canonical_logo_in_the_current_theme() {
        let (_, html) = bootstrap_document();
        let canonical = include_str!("../../../../assets/alook.svg");
        assert_eq!(html.matches(canonical).count(), 1);
        assert!(html.contains("role=\"status\" aria-label=\"Loading\""));
        assert!(!html.contains("<template"));
        assert!(!html.contains("<img"));
        assert!(!html.contains("data:image"));
        assert!(!html.contains("--alook-mobile-splash-offset-y"));
    }

    #[cfg(desktop)]
    #[test]
    fn desktop_bootstrap_hash_matches_its_exact_normalized_inline_module() {
        let request = Request::builder()
            .uri("alook-recovery://localhost/bootstrap")
            .body(Vec::new())
            .unwrap();
        let result = response(request);
        let csp = result.headers()["content-security-policy"]
            .to_str()
            .unwrap();
        let html = String::from_utf8(result.body().clone()).unwrap();
        assert_eq!(html.matches("<script").count(), 1);
        let script = html
            .split("<script type=\"module\">")
            .nth(1)
            .unwrap()
            .split("</script>")
            .next()
            .unwrap();
        assert_eq!(
            script,
            format!(
                "{}{FRAME_READY_SCRIPT}",
                crate::commands::desktop_loading_logo().script
            )
        );
        assert!(!script.contains('\r'));
        let hash = STANDARD.encode(Sha256::digest(script.as_bytes()));
        assert_eq!(csp, format!("default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-{hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"));
        let tampered = format!("{script} ");
        let altered_hash = STANDARD.encode(Sha256::digest(tampered.as_bytes()));
        assert_ne!(hash, altered_hash);
        assert!(!csp.contains(&altered_hash));
        let windows = script.replace('\n', "\r\n");
        let legacy = script.replace('\n', "\r");
        for raw in [windows, legacy] {
            let parsed = raw.replace("\r\n", "\n").replace('\r', "\n");
            assert_eq!(STANDARD.encode(Sha256::digest(parsed.as_bytes())), hash);
            assert_ne!(STANDARD.encode(Sha256::digest(raw.as_bytes())), hash);
        }
        let splash = crate::commands::splash_html();
        let artwork = crate::commands::desktop_loading_logo().script;
        assert!(splash.contains(&format!("<script type=\"module\">{artwork}</script>")));
        assert!(!splash.contains(FRAME_READY_SCRIPT));
    }

    #[test]
    fn mobile_bootstrap_submits_a_local_frame_without_remote_script_access() {
        let (csp, html) = mobile_bootstrap_document();
        let hash = STANDARD.encode(Sha256::digest(FRAME_READY_SCRIPT.as_bytes()));
        assert_eq!(csp, format!("default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'sha256-{hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"));
        assert_eq!(html.matches("<script").count(), 1);
        assert!(html.contains(&format!("<script>{FRAME_READY_SCRIPT}</script>")));
        assert!(!html.contains("<template"));
        assert_eq!(
            html.matches(include_str!("../../../../assets/alook.svg"))
                .count(),
            1
        );
        assert!(html.contains("#logo{width:106px;height:106px}"));
        assert!(!csp.contains("unsafe-eval"));
        assert!(!csp.contains("connect-src"));
    }

    #[test]
    fn bootstrap_detection_accepts_native_and_mapped_transports() {
        for target in [
            "alook-recovery://localhost/bootstrap",
            "http://alook-recovery.localhost/bootstrap",
        ] {
            assert!(is_bootstrap_url(&Url::parse(target).unwrap()));
        }
        assert!(!is_bootstrap_url(
            &Url::parse("alook-recovery://localhost/network-error").unwrap()
        ));
    }

    #[test]
    fn mapped_bootstrap_permission_has_one_exact_windows_document() {
        let mapped = Url::parse(MAPPED_BOOTSTRAP_URL).unwrap();
        assert!(navigation_allowed_for(&mapped, false, true));
        assert!(!navigation_allowed_for(&mapped, false, false));
        assert!(!is_original_bootstrap_url(&mapped));
        for target in [
            "http://alook-startup.invalid/bootstrap.html?extra=1",
            "http://alook-startup.invalid/bootstrap.html#extra",
            "http://alook-startup.invalid/bootstrap",
            "http://alook-startup.invalid/c",
            "http://alook-startup.invalid:81/bootstrap.html",
            "https://alook-startup.invalid/bootstrap.html",
            "http://user@alook-startup.invalid/bootstrap.html",
            "http://alook-startup.invalid.evil/bootstrap.html",
            "about:blank",
        ] {
            assert!(
                !navigation_allowed_for(&Url::parse(target).unwrap(), false, true),
                "{target}"
            );
        }
    }

    #[cfg(desktop)]
    #[test]
    fn compiled_capabilities_keep_startup_mapping_outside_business_authority() {
        use tauri::ipc::Origin;
        let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
        let authority = context.runtime_authority_mut();
        let production = Origin::Remote {
            url: Url::parse("https://alook.ai/c").unwrap(),
        };
        for command in [
            "native_geometry_snapshot",
            "desktop_system_idle_snapshot",
            "desktop_system_notification_show",
            "desktop_tab_close_listen",
            "desktop_tab_close_unlisten",
            "desktop_window_set_maximize_rect",
        ] {
            assert!(authority
                .resolve_access(command, "main", "main", &production)
                .is_some());
            assert!(authority
                .resolve_access(command, "other", "other", &production)
                .is_none());
            for url in [
                MAPPED_BOOTSTRAP_URL,
                "https://untrusted.invalid/c",
                "http://localhost:3000/c",
            ] {
                let origin = Origin::Remote {
                    url: Url::parse(url).unwrap(),
                };
                assert!(
                    authority
                        .resolve_access(command, "main", "main", &origin)
                        .is_none(),
                    "{command} on {url}"
                );
            }
        }
        let recovery = Origin::Remote {
            url: Url::parse("http://alook-recovery.localhost/bootstrap").unwrap(),
        };
        assert_eq!(
            authority
                .resolve_access("native_geometry_snapshot", "main", "main", &recovery)
                .is_some(),
            cfg!(windows)
        );
        for command in [
            "desktop_system_idle_snapshot",
            "desktop_system_notification_show",
            "desktop_tab_close_listen",
            "desktop_tab_close_unlisten",
            "desktop_window_set_maximize_rect",
        ] {
            assert!(
                authority
                    .resolve_access(command, "main", "main", &recovery)
                    .is_none(),
                "{command} must stay denied on recovery origin"
            );
        }
        let untrusted = Origin::Remote {
            url: Url::parse("https://untrusted.invalid/c").unwrap(),
        };
        for caption_command in [
            "plugin:window|start_dragging",
            "plugin:window|internal_toggle_maximize",
            "plugin:window|minimize",
            "plugin:window|toggle_maximize",
            "plugin:window|close",
        ] {
            assert!(
                authority
                    .resolve_access(caption_command, "main", "main", &production)
                    .is_some(),
                "{caption_command} must be allowed on main/production"
            );
            assert!(
                authority
                    .resolve_access(caption_command, "main", "main", &recovery)
                    .is_some(),
                "{caption_command} must be allowed on main/recovery"
            );
            assert!(
                authority
                    .resolve_access(caption_command, "other", "other", &production)
                    .is_none(),
                "{caption_command} must be denied on non-main"
            );
            assert!(
                authority
                    .resolve_access(caption_command, "main", "main", &untrusted)
                    .is_none(),
                "{caption_command} must be denied on untrusted"
            );
        }
        let local = Origin::Local;
        for command in [
            "desktop_system_idle_snapshot",
            "desktop_system_notification_show",
            "desktop_tab_close_listen",
            "desktop_tab_close_unlisten",
            "desktop_window_set_maximize_rect",
            "daemon_pair",
            "daemon_runtime_capability",
            "close_splashscreen",
            "set_window_theme",
            "desktop_zoom_shortcut",
            "native_oauth_snapshot",
        ] {
            assert!(
                authority
                    .resolve_access(command, "main", "main", &local)
                    .is_none(),
                "{command} must not be accessible from Origin::Local"
            );
        }
        for command in ["ios", "alook_startup_log_ios"] {
            assert!(authority
                .resolve_access(command, "main", "main", &production)
                .is_none());
        }
    }

    #[cfg(desktop)]
    #[test]
    fn mapped_document_embeds_a_policy_for_its_actual_script_and_public_frame_endpoint() {
        let (policy, html) = mapped_bootstrap_document();
        let script = html
            .split("<script type=\"module\">")
            .nth(1)
            .unwrap()
            .split("</script>")
            .next()
            .unwrap();
        let hash = STANDARD.encode(Sha256::digest(script.as_bytes()));
        assert!(policy.contains(&format!("script-src 'sha256-{hash}'")));
        assert!(policy.contains("img-src 'self' http://alook-recovery.localhost/frame-ready;"));
        assert!(html.contains(&format!(
            "content=\"{}\"",
            policy.replace("; frame-ancestors 'none'", "")
        )));
        assert!(!html.contains("frame-ancestors"));
        assert!(!policy.contains("unsafe-eval"));
        assert!(!policy.contains("connect-src"));
        assert!(html.contains(&crate::commands::desktop_loading_logo().markup));
    }

    #[cfg(desktop)]
    #[test]
    fn mapped_frame_signal_uses_the_existing_transport_after_two_frames() {
        let result = std::process::Command::new("node").arg("-e").arg(r#"
const vm=require('node:vm'), assert=require('node:assert/strict');
for(const state of ['loading','complete']) {
 const frames=[],requests=[],replacements=[],listeners=[];let image;
 const context={document:{readyState:state,addEventListener:(_,fn)=>listeners.push(fn)},
 location:{pathname:'/bootstrap.html',replace:v=>replacements.push(v)},requestAnimationFrame:fn=>frames.push(fn),
 Image:class {constructor(){image=this}set src(v){requests.push(v)}}};
 vm.runInNewContext(process.argv[1],context);
 if(state==='loading'){assert.equal(frames.length,0);listeners[0]();listeners[0]()}
 assert.equal(requests.length,0);assert.equal(frames.length,1);
 frames.shift()();assert.equal(requests.length,0);assert.equal(frames.length,1);
 frames.shift()();assert.deepEqual(requests,['http://alook-recovery.localhost/frame-ready']);
 assert.equal(frames.length,0);image.onerror();
 assert.deepEqual(replacements,['http://alook-recovery.localhost/network-error#reason=initialization']);
 context.location.pathname='/c';image.onerror();assert.equal(replacements.length,1);
}
"#).arg(MAPPED_FRAME_READY_SCRIPT).status().unwrap();
        assert!(result.success());
    }

    #[test]
    fn main_navigation_policy_is_fail_closed() {
        for target in [
            "https://alook.ai/c",
            "https://alook.ai/c/me",
            "https://alook.ai/c/channel?after=1#message-2",
            "https://alook.ai/c/invite/token123",
            "https://alook.ai:443/c",
            "https://alook.ai/sign-in",
            "https://alook.ai/sign-in?redirect=%2Fc%2Fme",
            "https://alook.ai/auth/native/start?attempt=abc",
            "https://alook.ai/auth/native/callback?attempt=abc",
            "https://alook.ai/api/auth/callback/github",
            "https://alook.ai/api/auth/callback/google",
            "alook-recovery://localhost/bootstrap",
            "alook-recovery://localhost/network-error#target=https%3A%2F%2Falook.ai%2Fc",
        ] {
            assert!(
                navigation_allowed(&Url::parse(target).unwrap(), false),
                "rejected {target}"
            );
        }

        let http_recovery =
            Url::parse("http://alook-recovery.localhost/network-error#target=https%3A%2F%2Falook.ai%2Fc")
                .unwrap();
        assert!(navigation_allowed_with_transports(
            &http_recovery,
            false,
            false,
            true
        ));
        assert!(!navigation_allowed_with_transports(
            &http_recovery,
            false,
            false,
            false
        ));
        assert_eq!(
            navigation_allowed(&http_recovery, false),
            cfg!(any(windows, target_os = "android"))
        );

        for target in [
            "https://alook.ai/",
            "https://alook.ai/pricing",
            "https://alook.ai/download",
            "https://alook.ai/terms",
            "https://alook.ai/privacy",
            "https://alook.ai/blog",
            "https://alook.ai/blog/post",
            "https://alook.ai/agents",
            "https://alook.ai/compare",
            "https://alook.ai/discord-alternative",
            "https://alook.ai/c-fake",
            "https://alook.ai/c/preview",
            "https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/%70review/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/./preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/c/foo/../preview/channels/c1/attachments/att_1?preview=html",
            "https://alook.ai/p/share-token",
            "https://alook.ai/%70/share-token",
            "https://alook.ai/c/../pricing",
            "https://alook.ai/c/%2e%2e/pricing",
            "https://alook.ai/sign-in-fake",
            "https://alook.ai/auth-fake",
            "https://alook.ai/api/auth-fake",
            "https://alook.ai/api/health",
            "http://alook.ai/c",
            "https://alook.ai.evil.test/c",
            "https://user@alook.ai/c",
            "https://alook.ai:444/c",
            "javascript:alert(1)",
            "about:blank",
            "alook-recovery://evil.test/bootstrap",
            "alook-recovery://localhost/unknown",
            "alook-recovery://localhost/bootstrap?spoof=1",
            "https://alook-recovery.localhost/network-error",
            "http://localhost:3000/c",
        ] {
            assert!(
                !navigation_allowed(&Url::parse(target).unwrap(), false),
                "accepted {target}"
            );
        }

        for target in [
            "http://localhost:3000/c",
            "http://localhost:3000/c/me",
            "http://localhost:3000/sign-in",
            "http://localhost:3000/auth/native/start?attempt=abc",
            "http://localhost:3000/api/auth/callback/github",
        ] {
            assert!(
                navigation_allowed(&Url::parse(target).unwrap(), true),
                "dev rejected {target}"
            );
        }

        for target in [
            "http://localhost:3000/",
            "http://localhost:3000/pricing",
            "http://localhost:3000/download",
            "http://localhost:3000/terms",
            "http://localhost:3000/privacy",
            "http://localhost:3000/blog",
            "http://localhost:3000/discord-alternative",
            "http://localhost:3000/c-fake",
            "http://localhost:3000/c/../pricing",
            "http://127.0.0.1:3000/c",
        ] {
            assert!(
                !navigation_allowed(&Url::parse(target).unwrap(), true),
                "dev accepted {target}"
            );
        }
    }

    #[test]
    fn embedded_page_navigation_is_scoped_to_on_navigation_and_never_widens_recovery_origin() {
        for target in [
            "https://page.alook.ai/alook/open/art_abc123456789#ticket=xyz",
            "https://page.alook.ai/a/art_abc123456789?sourceMessageId=msg_1",
            "https://page.alook.ai:443/a/art_abc123456789",
            "https://art-abc123456789.alook.page/slides/token/",
            "https://art-abc123456789--opaque123.alook.page/",
            "https://art-abc123456789.alook.page:443/",
            "about:srcdoc",
        ] {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, false),
                "main webview rejected embedded page {target}"
            );
            assert!(
                !navigation_allowed(&url, false),
                "recovery/main-origin policy must still reject {target}"
            );
        }

        for target in [
            "http://page.alook.ai/a/art_abc123456789",
            "https://page.alook.ai:8443/a/art_abc123456789",
            "https://user@page.alook.ai/a/art_abc123456789",
            "https://evil.page.alook.ai/a/art_abc123456789",
            "https://alook.page/",
            "http://art-abc123456789.alook.page/",
            "https://art-abc123456789.alook.page:8443/",
            "https://user@art-abc123456789.alook.page/",
            "https://a.b.alook.page/",
            "https://-bad.alook.page/",
            "https://bad-.alook.page/",
            "https://art-abc.alook.page.evil.test/",
            "http://localhost:8795/alook/open/art_abc123456789",
            "http://art-abc123456789.content.localhost:8795/",
            "about:blank",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
        ] {
            let url = Url::parse(target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "production main webview accepted {target}"
            );
        }

        for dev_target in [
            "http://localhost:8795/alook/open/art_abc123456789",
            "http://art-abc123456789.content.localhost:8795/slides/token/",
        ] {
            let url = Url::parse(dev_target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, true),
                "dev main webview rejected {dev_target}"
            );
            assert!(
                !navigation_allowed(&url, true),
                "dev recovery/main-origin policy must still reject {dev_target}"
            );
        }

        for bad_dev_target in [
            "http://a.b.content.localhost:8795/",
            "http://user@localhost:8795/",
            "http://localhost:8796/",
        ] {
            let url = Url::parse(bad_dev_target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, true),
                "dev main webview accepted {bad_dev_target}"
            );
        }
    }

    #[test]
    fn turnstile_iframe_navigation_is_strictly_scoped_to_embedded_allowlist() {
        for allowed in [
            "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/abc/1x00000000000000000000AA/auto/fbE/new/normal/auto/",
            "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
            "https://challenges.cloudflare.com:443/turnstile/v0/widget",
        ] {
            let url = Url::parse(allowed).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, false),
                "main webview rejected Turnstile embedded URL {allowed}"
            );
            assert!(
                main_webview_navigation_allowed(&url, true),
                "dev main webview rejected Turnstile embedded URL {allowed}"
            );
            assert!(
                !navigation_allowed(&url, false),
                "top-level navigation_allowed must reject Turnstile URL {allowed}"
            );
            assert!(
                !navigation_allowed(&url, true),
                "dev top-level navigation_allowed must reject Turnstile URL {allowed}"
            );
        }

        for rejected in [
            "http://challenges.cloudflare.com/cdn-cgi/challenge-platform/test",
            "http://challenges.cloudflare.com/turnstile/v0/",
            "https://challenges.cloudflare.com:8443/cdn-cgi/challenge-platform/test",
            "https://user@challenges.cloudflare.com/cdn-cgi/challenge-platform/test",
            "https://user:pass@challenges.cloudflare.com/turnstile/v0/",
            "https://challenges.cloudflare.com/other",
            "https://challenges.cloudflare.com/turnstile",
            "https://challenges.cloudflare.com/cdn-cgi/challenge-platform",
            "https://challenges.cloudflare.com.evil.com/cdn-cgi/challenge-platform/test",
            "https://evilchallenges.cloudflare.com/turnstile/v0/",
        ] {
            let url = Url::parse(rejected).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "production main webview accepted disallowed Turnstile URL {rejected}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, true),
                "dev main webview accepted disallowed Turnstile URL {rejected}"
            );
        }
    }

    #[test]
    fn native_webview_iframe_contract_matches_rust_navigation_policy() {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct InlineHtmlPreviewContract {
            allowed_production: Vec<String>,
            allowed_development: Vec<String>,
            rejected_first_party_preview: Vec<String>,
            rejected_legacy_api: Vec<String>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OnboardingDemoContract {
            expected_relative_url: String,
            allowed_production: Vec<String>,
            allowed_development: Vec<String>,
            rejected_legacy_public_demo: Vec<String>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct EmbeddedAlookPageContract {
            allowed_production: Vec<String>,
            allowed_development: Vec<String>,
            rejected_production: Vec<String>,
        }

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct NativeWebviewIframeContract {
            inline_html_preview: InlineHtmlPreviewContract,
            onboarding_demo: OnboardingDemoContract,
            embedded_alook_page: EmbeddedAlookPageContract,
        }

        let contract: NativeWebviewIframeContract =
            serde_json::from_str(include_str!("../native-webview-iframe-contract.json"))
                .expect("native-webview-iframe-contract.json must be valid JSON");

        assert!(!contract.inline_html_preview.allowed_production.is_empty());
        assert!(!contract.inline_html_preview.allowed_development.is_empty());
        assert!(!contract.inline_html_preview.rejected_first_party_preview.is_empty());
        assert!(!contract.inline_html_preview.rejected_legacy_api.is_empty());
        assert!(!contract.onboarding_demo.allowed_production.is_empty());
        assert!(!contract.onboarding_demo.allowed_development.is_empty());
        assert!(!contract.onboarding_demo.rejected_legacy_public_demo.is_empty());
        assert!(!contract.embedded_alook_page.allowed_production.is_empty());
        assert!(!contract.embedded_alook_page.allowed_development.is_empty());
        assert!(!contract.embedded_alook_page.rejected_production.is_empty());

        for target in &contract.inline_html_preview.allowed_production {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, false),
                "prod main webview rejected inline HTML preview {target}"
            );
            assert!(
                !navigation_allowed(&url, false),
                "prod app-route policy must reject isolated inline HTML preview {target}"
            );
        }

        for target in &contract.inline_html_preview.allowed_development {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, true),
                "dev main webview rejected inline HTML preview {target}"
            );
            assert!(
                !navigation_allowed(&url, true),
                "dev app-route policy must reject isolated inline HTML preview {target}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted dev inline HTML preview {target}"
            );
        }

        for target in &contract.inline_html_preview.rejected_first_party_preview {
            let url = Url::parse(target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted first-party /c/preview URL {target}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, true),
                "dev main webview accepted first-party /c/preview URL {target}"
            );
            assert!(
                !navigation_allowed(&url, false),
                "prod app-route policy accepted first-party /c/preview URL {target}"
            );
        }

        for target in &contract.inline_html_preview.rejected_legacy_api {
            let url = Url::parse(target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted legacy /api attachment URL {target}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, true),
                "dev main webview accepted legacy /api attachment URL {target}"
            );
        }

        let expected_demo_prod = Url::parse("https://alook.ai")
            .unwrap()
            .join(&contract.onboarding_demo.expected_relative_url)
            .unwrap();
        assert!(
            main_webview_navigation_allowed(&expected_demo_prod, false),
            "main webview rejected canonical onboarding demo {expected_demo_prod}"
        );
        assert!(
            navigation_allowed(&expected_demo_prod, false),
            "app-route policy rejected canonical onboarding demo {expected_demo_prod}"
        );

        for target in &contract.onboarding_demo.allowed_production {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, false),
                "prod main webview rejected onboarding demo {target}"
            );
            assert!(
                navigation_allowed(&url, false),
                "prod app-route policy rejected onboarding demo {target}"
            );
        }

        for target in &contract.onboarding_demo.allowed_development {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, true),
                "dev main webview rejected onboarding demo {target}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted dev onboarding demo {target}"
            );
        }

        for target in &contract.onboarding_demo.rejected_legacy_public_demo {
            let url = Url::parse(target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted legacy public /demo URL {target}"
            );
            assert!(
                !main_webview_navigation_allowed(&url, true),
                "dev main webview accepted legacy public /demo URL {target}"
            );
        }

        for target in &contract.embedded_alook_page.allowed_production {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, false),
                "prod main webview rejected embedded Alook Page {target}"
            );
            assert!(
                !navigation_allowed(&url, false),
                "prod recovery/app policy must still reject embedded Alook Page {target}"
            );
        }

        for target in &contract.embedded_alook_page.allowed_development {
            let url = Url::parse(target).unwrap();
            assert!(
                main_webview_navigation_allowed(&url, true),
                "dev main webview rejected embedded Alook Page {target}"
            );
            assert!(
                !navigation_allowed(&url, true),
                "dev recovery/app policy must still reject embedded Alook Page {target}"
            );
        }

        for target in &contract.embedded_alook_page.rejected_production {
            let url = Url::parse(target).unwrap();
            assert!(
                !main_webview_navigation_allowed(&url, false),
                "prod main webview accepted rejected embedded URL {target}"
            );
        }
    }

    #[cfg(desktop)]
    #[test]
    fn local_preview_navigation_boundary_allows_only_active_proxy_ports() {
        let state = crate::local_preview_proxy::LocalPreviewProxyState::new();
        state.insert_test_port("sess-1", 49123);
        let active = Url::parse("http://127.0.0.1:49123/dashboard?tab=1").unwrap();
        assert!(state.is_active_proxy_url(&active));
        assert!(!main_webview_navigation_allowed(&active, false));
        assert!(!navigation_allowed(&active, false));
        for blocked in [
            "http://127.0.0.1:49124/",
            "http://localhost:49123/",
            "https://127.0.0.1:49123/",
            "http://user@127.0.0.1:49123/",
        ] {
            let url = Url::parse(blocked).unwrap();
            assert!(!state.is_active_proxy_url(&url) && !main_webview_navigation_allowed(&url, false));
        }
        state.close_all_sessions();
        assert!(!state.is_active_proxy_url(&active));
    }

    #[test]
    fn ios_release_app_bound_domains_include_alook_ai_and_alook_page() {
        let plist = include_str!("../Info.ios.release.plist");
        assert!(plist.contains("<key>WKAppBoundDomains</key>"));
        assert!(plist.contains("<string>alook.ai</string>"));
        assert!(plist.contains("<string>alook.page</string>"));
    }

    #[test]
    fn initial_navigation_selects_only_the_original_development_root() {
        let root = Url::parse("http://localhost:3000").unwrap();
        assert_eq!(
            initial_replace_script(true, Some(&root)),
            Ok(r#"location.replace("http://localhost:3000/c")"#.to_string())
        );
        assert_eq!(
            initial_replace_script(false, None),
            Ok(r#"location.replace("https://alook.ai/c")"#.to_string())
        );
        assert_eq!(
            initial_replace_script(false, Some(&root)),
            initial_replace_script(false, None)
        );
        assert_eq!(
            initial_replace_script(true, None),
            Err("untrusted_development_root")
        );
        for target in [
            "http://localhost:3000/c",
            "http://localhost:3000/?source=other",
            "http://localhost:3000/#fragment",
            "http://user@localhost:3000/",
            "http://user:password@localhost:3000/",
            "http://localhost:3001/",
            "http://127.0.0.1:3000/",
            "http://192.168.1.2:3000/",
            "https://localhost:3000/",
            "tauri://localhost/",
            "http://tauri.localhost/",
        ] {
            let target = Url::parse(target).unwrap();
            assert_eq!(
                initial_replace_script(true, Some(&target)),
                Err("untrusted_development_root"),
                "accepted {target}"
            );
            assert_eq!(
                initial_replace_script(false, Some(&target)),
                initial_replace_script(false, None)
            );
        }
    }

    #[test]
    fn development_config_keeps_the_local_bootstrap_and_http_upstream_separate() {
        use tauri::utils::{
            config::{parse::read_from, Config, WebviewUrl},
            platform::Target,
        };
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let project = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let (base, _) = read_from(Target::Android, &project).unwrap();
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let fixture = Fixture(
            std::env::temp_dir().join(format!("alook-config199r4-{}-{nonce}", std::process::id())),
        );
        fs::create_dir(&fixture.0).unwrap();
        fs::write(
            fixture.0.join("tauri.conf.json"),
            serde_json::to_vec(&base).unwrap(),
        )
        .unwrap();
        fs::write(
            fixture.0.join("tauri.android.conf.json"),
            include_str!("../tauri.dev.conf.json"),
        )
        .unwrap();
        let (merged, _) = read_from(Target::Android, &fixture.0).unwrap();
        let mut window = merged["app"]["windows"][0].clone();
        assert_eq!(
            window.as_object_mut().unwrap().remove("url"),
            Some(serde_json::json!("alook-recovery://localhost/bootstrap"))
        );
        assert_eq!(window, base["app"]["windows"][0]);
        assert_eq!(merged["identifier"], base["identifier"]);
        assert_eq!(
            merged["app"]["security"]["capabilities"],
            serde_json::from_str::<serde_json::Value>(include_str!("../tauri.dev.conf.json"))
                .unwrap()["app"]["security"]["capabilities"]
        );
        fs::write(
            fixture.0.join("tauri.conf.json"),
            serde_json::to_vec(&merged).unwrap(),
        )
        .unwrap();
        fs::write(
            fixture.0.join("tauri.android.conf.json"),
            r#"{"bundle":{"android":{"debugApplicationIdSuffix":".qa.config199r4"}}}"#,
        )
        .unwrap();
        let (with_qa, _) = read_from(Target::Android, &fixture.0).unwrap();
        assert_eq!(with_qa["app"], merged["app"]);
        assert_eq!(
            with_qa["bundle"]["android"]["debugApplicationIdSuffix"],
            ".qa.config199r4"
        );
        let config: Config = serde_json::from_value(with_qa).unwrap();
        let upstream = config.build.dev_url.as_ref().unwrap();
        assert_eq!(upstream.as_str(), "http://localhost:3000/");
        assert_eq!(config.app.windows.len(), 1);
        match &config.app.windows[0].url {
            WebviewUrl::CustomProtocol(url) => {
                assert_eq!(url.as_str(), "alook-recovery://localhost/bootstrap")
            }
            other => panic!("unexpected main entry {other:?}"),
        }
        assert_eq!(
            initial_replace_script(true, Some(upstream)),
            Ok(r#"location.replace("http://localhost:3000/c")"#.to_string())
        );
        for path in [
            "c",
            "_next/static/chunk.js",
            "api/health",
            "api/auth/sign-in/email",
            "api/community/users/me/inbox",
        ] {
            assert_eq!(upstream.join(path).unwrap().path(), format!("/{path}"));
        }
    }

    #[test]
    fn invalid_fragment_fails_closed() {
        let html = recovery_html();
        assert!(html.contains("if(!target)surface.setAttribute(\"aria-disabled\",\"true\")"));
        assert!(html.contains("if(retrying||!target)return"));
        assert!(!html.contains("if(!target)target="));
    }

    #[test]
    fn build_configuration_preserves_production_bootstrap_and_target() {
        use tauri::utils::{
            config::{parse::read_from, Config, FrontendDist, WebviewUrl},
            platform::Target,
        };
        let project = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        for target in [
            Target::MacOS,
            Target::Windows,
            Target::Linux,
            Target::Android,
            Target::Ios,
        ] {
            let (merged, _) = read_from(target, &project).unwrap();
            let config: Config = serde_json::from_value(merged).unwrap();
            assert_eq!(
                config.build.dev_url.as_ref().unwrap().as_str(),
                "http://localhost:3000/"
            );
            match config.build.frontend_dist.as_ref().unwrap() {
                FrontendDist::Url(url) => {
                    assert_eq!(url.as_str(), "alook-recovery://localhost/bootstrap");
                    assert!(is_original_bootstrap_url(url));
                }
                other => panic!("unexpected production entry for {target:?}: {other:?}"),
            }
            assert_eq!(config.app.windows.len(), 1);
            let main = &config.app.windows[0];
            assert_eq!(main.label, "main");
            assert!(main.create);
            assert!(!main.visible);
            assert!(
                matches!(&main.url, WebviewUrl::App(path) if path.to_str() == Some("index.html"))
            );
            assert_eq!(
                initial_replace_script(false, config.build.dev_url.as_ref()),
                Ok(r#"location.replace("https://alook.ai/c")"#.to_string())
            );
        }
    }

    #[test]
    fn container_handoff_does_not_wait_for_business_document() {
        let lib = include_str!("lib.rs");
        assert_eq!(
            lib.matches("webview_recovery::finish_native_creation(&window);")
                .count(),
            2
        );
        let apple = include_str!("../gen/apple/Sources/alook-desktop/main.mm");
        assert!(apple.contains("[controller.view.subviews containsObject:webView]"));
        assert!(apple.contains("gAlookStartupCompleted = YES"));
        assert!(!apple.contains("takeSnapshot"));
        assert!(!apple.contains("document.readyState"));
        let activity =
            include_str!("../gen/android/app/src/main/java/ai/alook/android/MainActivity.kt");
        assert!(activity.contains("webView.addOnAttachStateChangeListener(listener)"));
        assert!(activity
            .contains("if (webView.isAttachedToWindow) listener.onViewAttachedToWindow(webView)"));
        assert!(activity.contains("view !== mainWebView || isDestroyed || isFinishing"));
        assert!(activity.contains("mainWebView?.removeOnAttachStateChangeListener(it)"));
        assert!(!activity.contains("postVisualStateCallback"));
        assert!(!activity.contains("postDelayed"));
        let commands = include_str!("commands.rs");
        assert_order(
            commands,
            &[
                "let shown = main.show()",
                "let closed = splash.close()",
                "SPLASH_CLOSED.store(true",
            ],
        );
    }

    #[test]
    fn recovery_install_failure_and_bootstrap_finish_cannot_restart_production() {
        for finished_first in [false, true] {
            let startup = StartupRendezvous::new(true);
            if finished_first {
                assert!(!startup.signal_bootstrap_finished());
            }
            assert!(startup.signal_failure());
            assert!(!startup.signal_failure());
            assert!(!startup.signal_hooks_ready());
            assert!(!startup.signal_bootstrap_finished());
            assert!(!startup.navigation_started.load(Ordering::Acquire));
        }
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_hooks_ready());
        assert!(startup.signal_bootstrap_finished());
        assert!(startup.signal_failure());
        assert!(!startup.signal_failure());
        assert!(!startup.signal_hooks_ready());
        assert!(!startup.signal_bootstrap_finished());
        assert!(
            recovery_html().contains("if(params.get(\"reason\")===\"initialization\")target=\"\"")
        );
        assert!(initialization_error_url()
            .as_str()
            .ends_with("#reason=initialization"));
    }

    #[test]
    fn silent_boot_bypasses_raf_frame_ready_gate_and_ignores_late_frame() {
        // Non-Windows: native_ready starts true; silent handoff signals frame_ready immediately.
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_hooks_ready());
        assert!(startup.signal_bootstrap_finished());
        // Late /frame-ready after silent navigation is ignored without double navigation.
        assert!(!startup.signal_frame_ready());

        // Windows: native_ready starts false; silent handoff signals native_ready + frame_ready.
        let win_startup = StartupRendezvous::new(false);
        assert!(!win_startup.signal_hooks_ready());
        assert!(!win_startup.signal_bootstrap_finished());
        assert!(!win_startup.signal_native_ready());
        assert!(win_startup.signal_frame_ready());
        assert!(!win_startup.signal_frame_ready());
    }

    #[test]
    fn ready_then_finished_starts_once() {
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_hooks_ready());
        assert!(startup.signal_bootstrap_finished());
    }

    #[test]
    fn finished_then_ready_starts_once() {
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_bootstrap_finished());
        assert!(startup.signal_hooks_ready());
    }

    #[test]
    fn duplicate_startup_signals_never_restart() {
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_hooks_ready());
        assert!(startup.signal_bootstrap_finished());
        assert!(!startup.signal_hooks_ready());
        assert!(!startup.signal_bootstrap_finished());
    }

    #[test]
    fn missing_hook_readiness_fails_closed() {
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_bootstrap_finished());
        assert!(!startup.signal_bootstrap_finished());
        assert!(!startup.navigation_started.load(Ordering::Acquire));
    }

    #[test]
    fn every_native_bootstrap_signal_order_claims_navigation_once() {
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            let startup = StartupRendezvous::new(true);
            for (index, signal) in order.into_iter().enumerate() {
                let claimed = match signal {
                    0 => startup.signal_hooks_ready(),
                    1 => startup.signal_bootstrap_finished(),
                    _ => startup.signal_frame_ready(),
                };
                assert_eq!(claimed, index == 2);
            }
            assert!(!startup.signal_hooks_ready());
            assert!(!startup.signal_bootstrap_finished());
            assert!(!startup.signal_frame_ready());
        }
    }

    #[test]
    fn native_handoff_joins_all_four_startup_signals_and_retires_on_failure() {
        for a in 0..4 {
            for b in 0..4 {
                for c in 0..4 {
                    for d in 0..4 {
                        if a == b || a == c || a == d || b == c || b == d || c == d {
                            continue;
                        }
                        for failure_at in 0..=4 {
                            let startup = StartupRendezvous::new(false);
                            for (index, signal) in [a, b, c, d].into_iter().enumerate() {
                                if index == failure_at {
                                    assert!(startup.signal_failure());
                                }
                                let claimed = match signal {
                                    0 => startup.signal_hooks_ready(),
                                    1 => startup.signal_bootstrap_finished(),
                                    2 => startup.signal_frame_ready(),
                                    _ => startup.signal_native_ready(),
                                };
                                assert_eq!(claimed, failure_at == 4 && index == 3);
                            }
                            assert!(!startup.signal_native_ready());
                            assert!(!startup.signal_hooks_ready());
                            assert!(!startup.signal_bootstrap_finished());
                            assert!(!startup.signal_frame_ready());
                            assert_eq!(
                                startup.navigation_started.load(Ordering::Acquire),
                                failure_at == 4
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn missing_frame_and_abandoned_frame_cannot_start_business_navigation() {
        let startup = StartupRendezvous::new(true);
        assert!(!startup.signal_hooks_ready());
        assert!(!startup.signal_bootstrap_finished());
        assert!(!startup.navigation_started.load(Ordering::Acquire));
        startup.abandon();
        assert!(!startup.signal_frame_ready());
        assert!(!startup.navigation_started.load(Ordering::Acquire));
        let startup = StartupRendezvous::new(true);
        startup.signal_failure();
        assert!(!startup.signal_frame_ready());
        assert!(!startup.signal_hooks_ready());
        assert!(!startup.signal_bootstrap_finished());
    }

    #[test]
    fn local_submission_script_waits_for_dom_and_two_frames_and_has_no_retry_loop() {
        let result = std::process::Command::new("node").arg("-e").arg(r#"
const vm = require('node:vm');
const assert = require('node:assert/strict');
for (const state of ['loading', 'complete']) {
 for (const path of ['/bootstrap', '/network-error']) {
  const frames=[], requests=[], replacements=[], listeners=[]; let image;
  const context={ URL, document:{readyState:state,addEventListener:(_event, callback)=>listeners.push(callback)},
   location:{href:'alook-recovery://localhost'+path,pathname:path,replace:value=>replacements.push(String(value))},
   requestAnimationFrame:callback=>frames.push(callback), Image:class {constructor(){image=this} set src(value){requests.push(String(value))}} };
  vm.runInNewContext(process.argv[1],context);
  if(state==='loading'){assert.equal(frames.length,0);listeners[0]();listeners[0]()}
  assert.equal(requests.length,0);assert.equal(frames.length,1);
  frames.shift()();assert.equal(requests.length,0);assert.equal(frames.length,1);
  frames.shift()();assert.deepEqual(requests,['alook-recovery://localhost/frame-ready']);
  assert.equal(frames.length,0);image.onerror();
  assert.deepEqual(replacements,path==='/bootstrap'?['alook-recovery://localhost/network-error#reason=initialization']:[]);
 }
}
"#).arg(FRAME_READY_SCRIPT).output().unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }

    #[test]
    fn android_extension_preserves_network_and_wry_without_page_ready() {
        let extension = include_str!("../.cargo/config.toml");
        assert!(!extension.contains("onPageCommitVisible"));
        assert!(!extension.contains("setWebViewClient"));
        assert_order(
            extension,
            &[
                "override fun onReceivedSslError(",
                "handler.cancel()",
                "WebviewRecovery.handleSslError(view, currentUrl, error.url)",
                "override fun onRenderProcessGone(",
                "WebviewRecovery.handleRenderProcessGone(view, currentUrl, detail.didCrash())",
            ],
        );
        let wry = wry_android_client_source();
        assert!(wry.contains("return Rust.onPageLoading(webView.id, url)"));
        assert!(wry.contains("Rust.onPageLoaded((view as RustWebView).id, url)"));
        let gradle = include_str!("../gen/android/app/build.gradle.kts");
        assert!(gradle.contains("source.occurrencesOf(it.second) == 1"));
        assert!(gradle.contains("wireGeneratedWebViewRecovery"));
        assert!(gradle.contains("verifyGeneratedWebViewRecovery"));
        assert!(gradle.contains("WebviewRecovery.handleMainFrameError("));
        assert!(gradle.contains("WebviewRecovery.handleRenderProcessGone(view, currentUrl, detail.didCrash())"));
        assert!(gradle.contains("handler.cancel()"));
        assert!(gradle.contains("return Rust.onPageLoading(webView.id, url)"));
        assert!(gradle.contains("Rust.onPageLoaded((view as RustWebView).id, url)"));
        assert!(!gradle.contains("WebviewRecovery.handlePageFinished(view, url)"));
        assert!(!gradle.contains("WebviewRecovery.handlePageStarted(view)"));
        assert!(!gradle.contains("applicationIdSuffix"));

        let activity =
            include_str!("../gen/android/app/src/main/java/ai/alook/android/MainActivity.kt");
        assert!(!activity.contains("addJavascriptInterface"));
        assert!(!activity.contains("setOf(\"*\")"));
        assert!(activity.contains("WebViewCompat.addWebMessageListener"));
        assert!(activity.contains("AndroidNativeBridge.allowedOriginRules"));
    }

    #[test]
    fn recovery_url_attempt_increments_and_hashchange_resets_retrying_state() {
        let first = recovery_url_for("https://alook.ai/c", false).unwrap();
        let second = recovery_url_for("https://alook.ai/c", false).unwrap();
        assert_ne!(first.as_str(), second.as_str());
        let first_attempt: u64 =
            url::form_urlencoded::parse(first.fragment().unwrap_or_default().as_bytes())
                .find_map(|(k, v)| (k == "attempt").then(|| v.parse().unwrap()))
                .unwrap();
        let second_attempt: u64 =
            url::form_urlencoded::parse(second.fragment().unwrap_or_default().as_bytes())
                .find_map(|(k, v)| (k == "attempt").then(|| v.parse().unwrap()))
                .unwrap();
        assert!(second_attempt > first_attempt);

        let prod_html = recovery_html_for(false);
        let dev_html = recovery_html_for(true);
        let extract_script = |html: &str| {
            html.split("<script>")
                .nth(1)
                .unwrap()
                .split(FRAME_READY_SCRIPT)
                .next()
                .unwrap()
                .to_string()
        };
        let prod_script = extract_script(&prod_html);
        let dev_script = extract_script(&dev_html);
        let output = std::process::Command::new("node")
            .arg("-e")
            .arg(
                r#"
const vm = require('node:vm');
const assert = require('node:assert/strict');
let nowMs = 1_000_000;
const FakeDate = { now: () => nowMs };
function run(script, initialHash, storageMap = new Map()) {
  const attrs = {};
  const listeners = new Map();
  const timers = [];
  let nextTimerId = 1;
  const add = (target, type, fn) => {
    const key = target + ':' + type;
    listeners.set(key, [...(listeners.get(key) || []), fn]);
  };
  const remove = (target, type, fn) => {
    const key = target + ':' + type;
    listeners.set(key, (listeners.get(key) || []).filter(item => item !== fn));
  };
  const emit = (target, type, event = {}) => {
    for (const fn of (listeners.get(target + ':' + type) || [])) fn(event);
  };
  const surface = {
    setAttribute: (k, v) => { attrs[k] = v; },
    addEventListener: (t, fn) => add('surface', t, fn),
    removeEventListener: (t, fn) => remove('surface', t, fn),
  };
  const message = { textContent: 'Network connection failed. Click to refresh' };
  const replacements = [];
  const location = {
    hash: initialHash,
    replace: value => replacements.push(value),
  };
  const win = {
    addEventListener: (t, fn) => add('window', t, fn),
    removeEventListener: (t, fn) => remove('window', t, fn),
  };
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    querySelector: sel => sel.includes('recovery-message') ? message : surface,
    addEventListener: (t, fn) => add('document', t, fn),
    removeEventListener: (t, fn) => remove('document', t, fn),
  };
  const sessionStorage = {
    getItem: k => storageMap.has(k) ? storageMap.get(k) : null,
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: k => { storageMap.delete(k); },
  };
  const setTimeoutMock = (fn, delay) => {
    const id = nextTimerId++;
    timers.push({ id, fn, delay, cleared: false });
    return id;
  };
  const clearTimeoutMock = id => {
    const item = timers.find(t => t.id === id);
    if (item) item.cleared = true;
  };
  vm.runInNewContext(script, {
    URL,
    URLSearchParams,
    Date: FakeDate,
    location,
    window: win,
    document: doc,
    sessionStorage,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
  });
  return { attrs, message, replacements, location, timers, emit, doc };
}

const prodScript = process.argv[1];
const devScript = process.argv[2];

// 1. Repeated retry recovers via hashchange when attempt increments
const session = run(prodScript, '#target=https%3A%2F%2Falook.ai%2Fc&attempt=1');
assert.equal(session.attrs['aria-disabled'], 'false');
session.emit('surface', 'click');
assert.deepEqual(session.replacements, ['https://alook.ai/c']);
assert.equal(session.attrs['aria-disabled'], 'true');
assert.equal(session.message.textContent, 'Retrying…');
// While retrying, duplicate click is ignored
session.emit('surface', 'click');
assert.equal(session.replacements.length, 1);
// Native navigates to attempt=2 -> hashchange resets retrying state
session.location.hash = '#target=https%3A%2F%2Falook.ai%2Fc&attempt=2';
session.emit('window', 'hashchange');
assert.equal(session.attrs['aria-disabled'], 'false');
assert.equal(session.message.textContent, 'Network connection failed. Click to refresh');
session.emit('surface', 'click');
assert.deepEqual(session.replacements, ['https://alook.ai/c', 'https://alook.ai/c']);

// 2. Untrusted origins, disallowed public paths, and localhost in production fail closed
for (const hash of [
  '#target=https%3A%2F%2Fevil.example%2Fc&attempt=1',
  '#target=http%3A%2F%2Flocalhost%3A3000%2Fc&attempt=1',
  '#target=https%3A%2F%2Fuser%40alook.ai%2Fc&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2F&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fpricing&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc-fake&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc%2Fpreview%2Fchannels%2Fc1%2Fattachments%2Fa1&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc%2FPreview%2Fchannels%2Fc1&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc%2F%2Fpreview%2Fchannels%2Fc1&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc%2F%2570review%2Fchannels%2Fc1&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fc%2F.%2Fpreview%2Fchannels%2Fc1&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2Fp%2Faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&attempt=1',
  '#target=https%3A%2F%2Falook.ai%2FP%2Faaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&attempt=1',
]) {
  const blocked = run(prodScript, hash);
  assert.equal(blocked.attrs['aria-disabled'], 'true');
  blocked.emit('surface', 'click');
  assert.deepEqual(blocked.replacements, []);
}

// 2b. OAuth callback under /api/auth remains permitted in recovery
const oauth = run(prodScript, '#target=https%3A%2F%2Falook.ai%2Fapi%2Fauth%2Fcallback%2Fgoogle&attempt=1');
assert.equal(oauth.attrs['aria-disabled'], 'false');
oauth.emit('surface', 'click');
assert.deepEqual(oauth.replacements, ['https://alook.ai/api/auth/callback/google']);

// 3. Development mode permits http://localhost:3000
const dev = run(devScript, '#target=http%3A%2F%2Flocalhost%3A3000%2Fc&attempt=1');
assert.equal(dev.attrs['aria-disabled'], 'false');
dev.emit('surface', 'click');
assert.deepEqual(dev.replacements, ['http://localhost:3000/c']);

// 4. Crash recovery breaks the crash loop: shows crash copy, schedules zero auto-retries, ignores focus/visibility/online, reloads only on click
const crash = run(prodScript, '#target=https%3A%2F%2Falook.ai%2Fc%2Fbad&attempt=1&reason=crash');
assert.equal(crash.message.textContent, 'Page crashed. Click to reload');
assert.equal(crash.attrs['aria-disabled'], 'false');
assert.equal(crash.timers.length, 0);
crash.emit('window', 'online');
crash.emit('window', 'blur');
crash.emit('window', 'focus');
crash.doc.hidden = true;
crash.doc.visibilityState = 'hidden';
crash.emit('document', 'visibilitychange');
crash.doc.hidden = false;
crash.doc.visibilityState = 'visible';
crash.emit('document', 'visibilitychange');
assert.deepEqual(crash.replacements, []);
assert.equal(crash.timers.length, 0);
crash.emit('surface', 'click');
assert.deepEqual(crash.replacements, ['https://alook.ai/c/bad']);

// 5. Normal network outage stops after 4 bounded retries, then resets after the 90s TTL window or manual click
const netStore = new Map();
const netTarget = 'https://alook.ai/c';
const expectedDelays = [2000, 5000, 15000, 30000];
for (let step = 0; step < expectedDelays.length; step++) {
  const s = run(prodScript, `#target=${encodeURIComponent(netTarget)}&attempt=${step + 1}`, netStore);
  assert.equal(s.timers.length, 1);
  assert.equal(s.timers[0].delay, expectedDelays[step]);
  nowMs += expectedDelays[step];
  s.timers[0].fn();
  assert.deepEqual(s.replacements, [netTarget]);
}
assert.equal(run(prodScript, `#target=${encodeURIComponent(netTarget)}&attempt=5`, netStore).timers.length, 0);
nowMs += 90_001;
const nextOutage = run(prodScript, `#target=${encodeURIComponent(netTarget)}&attempt=6`, netStore);
assert.equal(nextOutage.timers.length, 1);
assert.equal(nextOutage.timers[0].delay, 2000);
assert.equal(netStore.has('alook:recovery-retry-step'), false);
nextOutage.timers[0].fn();
assert.equal(netStore.has('alook:recovery-retry-step'), true);
run(prodScript, `#target=${encodeURIComponent(netTarget)}&attempt=7`, netStore).emit('surface', 'click');
assert.equal(netStore.has('alook:recovery-retry-step'), false);
"#,
            )
            .arg(&prod_script)
            .arg(&dev_script)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn ios_deferred_frame_handoff_waits_for_native_creation_and_delivers_once() {
        // Ordering 1: /frame-ready arrives before finish_native_creation
        let early_frame = StartupRendezvous::new(false);
        assert!(early_frame.defer_frame_until_native_ready(LocalDocument::Bootstrap));
        let (claimed, pending) = early_frame.signal_native_ready_and_take_pending();
        assert!(!claimed);
        assert_eq!(pending, Some(LocalDocument::Bootstrap));
        assert!(!early_frame.defer_frame_until_native_ready(LocalDocument::Bootstrap));
        assert!(!early_frame.signal_hooks_ready());
        assert!(!early_frame.signal_bootstrap_finished());
        assert!(early_frame.signal_frame_ready());

        // Ordering 2: finish_native_creation completes before /frame-ready
        let late_frame = StartupRendezvous::new(false);
        let (claimed, pending) = late_frame.signal_native_ready_and_take_pending();
        assert!(!claimed);
        assert_eq!(pending, None);
        assert!(!late_frame.defer_frame_until_native_ready(LocalDocument::Bootstrap));
        assert!(!late_frame.signal_hooks_ready());
        assert!(!late_frame.signal_bootstrap_finished());
        assert!(late_frame.signal_frame_ready());

        // Ordering 3: failure clears deferred handoff
        let failed = StartupRendezvous::new(false);
        assert!(failed.defer_frame_until_native_ready(LocalDocument::Bootstrap));
        failed.abandon();
        let (claimed, pending) = failed.signal_native_ready_and_take_pending();
        assert!(!claimed);
        assert_eq!(pending, None);
    }

    #[test]
    fn render_process_crash_recovery_reloads_once_then_escalates_on_loop() {
        let mut state = CrashRecoveryState::default();
        let t0 = Instant::now();
        let room = Url::parse("https://alook.ai/c/room").unwrap();
        state.record_allowed_url(&room);

        let first = state.on_process_terminated(t0, Some("https://alook.ai/c/room"), false, false);
        assert_eq!(first, CrashRecoveryAction::Reload(room.clone()));

        let second = state.on_process_terminated(
            t0 + Duration::from_secs(5),
            Some("https://alook.ai/c/room"),
            false,
            false,
        );
        match second {
            CrashRecoveryAction::Recovery(url) => {
                assert_eq!(url.scheme(), SCHEME);
                assert_eq!(url.path(), RECOVERY_PATH);
                let params: std::collections::HashMap<String, String> =
                    url::form_urlencoded::parse(url.fragment().unwrap_or_default().as_bytes())
                        .map(|(k, v)| (k.into_owned(), v.into_owned()))
                        .collect();
                assert_eq!(params.get("target").map(String::as_str), Some("https://alook.ai/c/room"));
                assert_eq!(params.get("reason").map(String::as_str), Some("crash"));
            }
            other => panic!("expected recovery escalation, got {other:?}"),
        }

        // After crash loop window expires, reloads again cleanly
        let after_window = state.on_process_terminated(
            t0 + Duration::from_secs(5) + CRASH_LOOP_WINDOW + Duration::from_secs(1),
            Some("https://untrusted.invalid/phish"),
            false,
            false,
        );
        assert_eq!(after_window, CrashRecoveryAction::Reload(room.clone()));

        let preview_crash = state.on_process_terminated(
            t0 + Duration::from_secs(5) + CRASH_LOOP_WINDOW * 2 + Duration::from_secs(2),
            Some("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html"),
            false,
            false,
        );
        assert_eq!(preview_crash, CrashRecoveryAction::Reload(room));

        let mut fresh_state = CrashRecoveryState::default();
        let preview_without_prior = fresh_state.on_process_terminated(
            t0,
            Some("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html"),
            false,
            false,
        );
        assert_eq!(
            preview_without_prior,
            CrashRecoveryAction::Reload(Url::parse(crate::app_origin::PRODUCTION_APP_TARGET).unwrap())
        );
    }

    #[test]
    fn unresponsive_renderer_preserves_main_window_taint_while_exited_renderer_clears_it() {
        let preview =
            Url::parse("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html")
                .unwrap();
        let app_url = Url::parse("https://alook.ai/c/room").unwrap();
        let t0 = Instant::now();

        let mut state = CrashRecoveryState::default();
        let taint = crate::native_command_guard::MainWindowTaint::new();
        taint.observe_page_load(&preview, false);
        assert!(taint.is_tainted());

        // Windows RENDER_PROCESS_UNRESPONSIVE leaves the live untrusted renderer running until
        // async navigation commits, so sticky MAIN_WINDOW_TAINT MUST remain set.
        let unresponsive = handle_process_terminated_with(
            &mut state,
            &taint,
            t0,
            Some(app_url.as_str()),
            false,
            true,
            ProcessFailureKind::Unresponsive,
        );
        assert_eq!(unresponsive, CrashRecoveryAction::Reload(app_url.clone()));
        assert!(taint.is_tainted());

        // After RENDER_PROCESS_EXITED (outside the crash-loop window), the untrusted renderer
        // is actually gone, so Reload recovery clears MAIN_WINDOW_TAINT cleanly.
        let exited = handle_process_terminated_with(
            &mut state,
            &taint,
            t0 + CRASH_LOOP_WINDOW + Duration::from_secs(1),
            Some(app_url.as_str()),
            false,
            true,
            ProcessFailureKind::Exited,
        );
        assert_eq!(exited, CrashRecoveryAction::Reload(app_url));
        assert!(!taint.is_tainted());
    }

    #[test]
    fn windows_browser_process_exit_escalates_and_resets_after_window() {
        let mut state = CrashRecoveryState::default();
        let taint = crate::native_command_guard::MainWindowTaint::new();
        let room = Url::parse("https://alook.ai/c/room").unwrap();
        let preview =
            Url::parse("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html")
                .unwrap();
        state.record_allowed_url(&room);
        taint.observe_page_load(&preview, false);
        assert!(taint.is_tainted());

        let t0 = Instant::now();
        let (first, count1) =
            handle_browser_process_exited_with(&mut state, &taint, t0, None, false);
        assert_eq!(count1, 1);
        assert_eq!(first, BrowserRecoveryAction::Recreate(room.clone()));
        assert!(!taint.is_tainted());

        let (second, count2) = handle_browser_process_exited_with(
            &mut state,
            &taint,
            t0 + Duration::from_secs(5),
            None,
            false,
        );
        assert_eq!(count2, 2);
        match second {
            BrowserRecoveryAction::RecreateRecovery(url) => {
                assert_eq!(url.scheme(), "http");
                assert_eq!(url.host_str(), Some(HOST));
                assert_eq!(url.path(), RECOVERY_PATH);
                assert!(url.fragment().unwrap_or_default().contains("reason=crash"));
            }
            other => panic!("expected recreate recovery, got {other:?}"),
        }

        let (third, count3) = handle_browser_process_exited_with(
            &mut state,
            &taint,
            t0 + Duration::from_secs(10),
            None,
            false,
        );
        assert_eq!(count3, 3);
        assert_eq!(third, BrowserRecoveryAction::Exhausted);

        let (after_window, count4) = handle_browser_process_exited_with(
            &mut state,
            &taint,
            t0 + Duration::from_secs(10) + CRASH_LOOP_WINDOW + Duration::from_secs(1),
            None,
            false,
        );
        assert_eq!(count4, 1);
        assert_eq!(after_window, BrowserRecoveryAction::Recreate(room));
    }

    #[test]
    fn ios_background_termination_defers_without_crash_escalation_and_flushes_on_resume() {
        let mut state = CrashRecoveryState::default();
        let taint = crate::native_command_guard::MainWindowTaint::new();
        let room = Url::parse("https://alook.ai/c/room").unwrap();
        let preview =
            Url::parse("https://alook.ai/c/preview/channels/c1/attachments/att_1?preview=html")
                .unwrap();
        let t0 = Instant::now();
        state.record_allowed_url(&room);
        taint.observe_page_load(&preview, false);

        // Suspended flag tracks iOS background transitions until returning to foreground.
        set_ios_background_suspended(true);
        assert!(IOS_BACKGROUND_SUSPENDED.load(Ordering::Acquire));

        // Multiple background terminations coalesce and never increment foreground crash count.
        let deferred1 = state.defer_background_termination(Some(room.as_str()), false);
        let deferred2 = state.defer_background_termination(Some("https://evil.invalid/x"), false);
        assert_eq!(deferred1, room);
        assert_eq!(deferred2, room);
        assert_eq!(state.consecutive_crashes, 0);

        // Flushing while still backgrounded is a no-op and preserves suspended flag + deferred URL.
        assert_eq!(flush_deferred_reload_with(&mut state, &taint, true), None);
        assert!(IOS_BACKGROUND_SUSPENDED.load(Ordering::Acquire));
        assert!(taint.is_tainted());

        // Returning to foreground (e.g. Resumed in Inactive state) clears suspended, flushes, and clears taint.
        assert_eq!(
            flush_deferred_reload_with(&mut state, &taint, false),
            Some(room.clone())
        );
        assert!(!IOS_BACKGROUND_SUSPENDED.load(Ordering::Acquire));
        assert!(!taint.is_tainted());
        assert_eq!(flush_deferred_reload_with(&mut state, &taint, false), None);

        // Resuming without a deferred reload still clears the suspended flag so foreground crashes recover.
        set_ios_background_suspended(true);
        assert_eq!(flush_deferred_reload_with(&mut state, &taint, false), None);
        assert!(!IOS_BACKGROUND_SUSPENDED.load(Ordering::Acquire));

        // A real foreground page load clears any stale deferred reload.
        state.defer_background_termination(Some(room.as_str()), false);
        let next_room = Url::parse("https://alook.ai/c/next").unwrap();
        state.record_allowed_url(&next_room);
        assert_eq!(flush_deferred_reload_with(&mut state, &taint, false), None);

        // Foreground crashes after background deferral reload once, then escalate to crash recovery.
        let first = handle_process_terminated_with(
            &mut state,
            &taint,
            t0,
            Some(next_room.as_str()),
            false,
            false,
            ProcessFailureKind::Exited,
        );
        assert_eq!(first, CrashRecoveryAction::Reload(next_room.clone()));
        assert_eq!(state.consecutive_crashes, 1);

        let second = handle_process_terminated_with(
            &mut state,
            &taint,
            t0 + Duration::from_secs(5),
            Some(next_room.as_str()),
            false,
            false,
            ProcessFailureKind::Exited,
        );
        assert!(matches!(second, CrashRecoveryAction::Recovery(_)));
        assert_eq!(state.consecutive_crashes, 2);

        // Foreground termination also clears any stale deferred background URL.
        state.defer_background_termination(Some(room.as_str()), false);
        let _ = handle_process_terminated_with(
            &mut state,
            &taint,
            t0 + CRASH_LOOP_WINDOW + Duration::from_secs(10),
            Some(next_room.as_str()),
            false,
            false,
            ProcessFailureKind::Exited,
        );
        assert_eq!(state.deferred_reload_target, None);
    }

    #[test]
    fn ios_project_metadata_matches_tauri_config() {
        let tauri_conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let version = tauri_conf["version"].as_str().unwrap();
        let project_yml = include_str!("../gen/apple/project.yml");
        let gitignore = include_str!("../.gitignore");

        assert!(gitignore.contains("/gen/apple/alook-desktop_iOS/Info.plist"));
        assert!(project_yml.contains(&format!("CFBundleShortVersionString: {version}")));
        assert!(project_yml.contains("CFBundleURLSchemes: [ai.alook]"));
        assert!(project_yml.contains("NSPhotoLibraryAddUsageDescription:"));
        assert!(project_yml.contains("NSCameraUsageDescription:"));
        assert!(project_yml.contains("NSMicrophoneUsageDescription:"));
        assert!(project_yml.contains("ITSAppUsesNonExemptEncryption: false"));
        assert!(project_yml.contains("UIBackgroundModes:"));
        assert!(project_yml.contains("- remote-notification"));
        assert!(project_yml.contains("DEBUG=1"));
        for orientation in [
            "UIInterfaceOrientationPortrait",
            "UIInterfaceOrientationPortraitUpsideDown",
            "UIInterfaceOrientationLandscapeLeft",
            "UIInterfaceOrientationLandscapeRight",
        ] {
            assert!(
                project_yml.contains(orientation),
                "missing iPad orientation {orientation}"
            );
        }
    }

    #[test]
    fn desktop_commands_and_ios_handlers_enforce_origin_guards_and_release_gates() {
        let daemon = include_str!("daemon_commands.rs");
        assert!(!daemon.contains("cfg!(debug_assertions)"));
        assert!(daemon.contains("app_origin::is_dev_mode()"));
        assert!(include_str!("app_origin.rs").contains("tauri::is_dev()"));
        assert!(daemon.matches("native_command_guard::guard(&window)?").count() >= 2);

        let commands = include_str!("commands.rs");
        assert!(commands.matches("native_command_guard::guard(&window)?").count() >= 2);

        let zoom = include_str!("zoom.rs");
        assert!(zoom.contains("native_command_guard::guard(&window)?"));

        let lib = include_str!("lib.rs");
        assert!(lib.contains("NewWindowResponse::Deny"));
        assert!(lib.contains("webview_recovery::set_foreground(window.is_focused().unwrap_or(false))"));
        assert!(lib.contains("webview_recovery::stop_bootstrap_watch()"));
        assert!(lib.contains("all(debug_assertions, any(target_os = \"macos\""));

        let windows_startup = include_str!("windows_startup.rs");
        assert!(windows_startup.contains("NewWindowResponse::Deny"));
        assert!(windows_startup.contains("decode_locale_name"));

        let apple = include_str!("../gen/apple/Sources/alook-desktop/main.mm");
        assert!(apple.contains("alookIsTrustedMessageOrigin"));
        assert_eq!(apple.matches("alookIsTrustedMessageOrigin(message.frameInfo)").count(), 3);
        assert!(!apple.contains("alook-recovery.localhost"));

        let android_activity = include_str!("../gen/android/app/src/main/java/ai/alook/android/MainActivity.kt");
        assert!(android_activity.contains("webView.removeJavascriptInterface(\"ipc\")"));
        assert!(android_activity.contains("WebViewCompat.removeWebMessageListener(webView, \"ipc\")"));
        assert!(android_activity.contains("AndroidNativeBridge.shouldDispatchMainFrameIpc"));

        let android_gradle = include_str!("../gen/android/app/build.gradle.kts");
        assert!(android_gradle.contains("wireGeneratedWebViewSecurity(generatedWebView, generatedIpc)"));
        assert!(android_gradle.contains("verifyGeneratedWebViewSecurity(generatedWebView, generatedIpc)"));
        assert!(android_gradle.contains("if (name == \"ipc\") return"));
        assert!(android_gradle.contains("ipcSource.contains(\"Rust.ipc(\")"));
        assert!(android_gradle.contains("ipcSource.contains(\"addWebMessageListener(\")"));
        assert!(android_gradle.contains("ipcSource.contains(\"addJavascriptInterface(\")"));
        assert!(android_gradle.contains("ipcSource.contains(\"setOf(\\\"*\\\")\")"));

        let desktop_cap = include_str!("../capabilities/desktop.json");
        assert!(desktop_cap.contains("\"desktop-commands\""));
        assert!(!desktop_cap.contains("dialog:"));
    }

    #[test]
    fn ios_root_scroll_lock_covers_community_and_sign_in_without_locking_document_routes() {
        let apple = include_str!("../gen/apple/Sources/alook-desktop/main.mm");
        let helper_start = apple
            .find("static BOOL alookShouldLockRootScrollPath(NSString *path)")
            .expect("missing alookShouldLockRootScrollPath helper");
        let helper_end = apple[helper_start..]
            .find("\n}\n")
            .map(|offset| helper_start + offset + 2)
            .expect("unterminated alookShouldLockRootScrollPath helper");
        let helper = &apple[helper_start..helper_end];

        assert!(helper.contains("if (path == nil) return NO;"));
        assert!(helper.contains("[path isEqualToString:@\"/c\"]"));
        assert!(helper.contains("[path hasPrefix:@\"/c/\"]"));
        assert!(helper.contains("[path isEqualToString:@\"/sign-in\"]"));
        assert!(helper.contains("[path hasPrefix:@\"/sign-in/\"]"));
        assert!(!helper.contains("[path hasPrefix:@\"/sign-in\"]"));
        assert!(!helper.contains("@\"/terms\""));
        assert!(!helper.contains("@\"/privacy\""));
        assert!(!helper.contains("@\"/blog\""));

        let delegate_start = apple
            .find("- (void)constrainRootScrollView:(UIScrollView *)scrollView {")
            .expect("missing constrainRootScrollView implementation");
        let delegate_end = apple[delegate_start..]
            .find("\n}\n")
            .map(|offset| delegate_start + offset + 2)
            .expect("unterminated constrainRootScrollView method");
        let delegate_body = &apple[delegate_start..delegate_end];
        assert!(delegate_body.contains("!alookShouldLockRootScrollPath(webView.URL.path)"));

        let install_start = apple
            .find("static void alookInstallCommunityRootScrollLock(")
            .expect("missing alookInstallCommunityRootScrollLock helper");
        let install_end = apple[install_start..]
            .find("\n}\n")
            .map(|offset| install_start + offset + 2)
            .expect("unterminated alookInstallCommunityRootScrollLock helper");
        let install_body = &apple[install_start..install_end];
        assert!(install_body.contains("webView.scrollView.delaysContentTouches = NO;"));

        let opaque_start = apple
            .find("static void alookSyncWebViewOpaqueSurface(")
            .expect("missing alookSyncWebViewOpaqueSurface helper");
        let opaque_end = apple[opaque_start..]
            .find("\n}\n")
            .map(|offset| opaque_start + offset + 2)
            .expect("unterminated alookSyncWebViewOpaqueSurface helper");
        let opaque_body = &apple[opaque_start..opaque_end];
        assert!(opaque_body.contains("if (!gAlookStartupCompleted"));
        assert!(opaque_body.contains("alookIsTauriRootController(viewController)"));
        let bg_pos = opaque_body
            .find("webView.underPageBackgroundColor = background;")
            .expect("missing underPageBackgroundColor sync");
        let opaque_pos = opaque_body
            .find("webView.opaque = YES;")
            .expect("missing webView.opaque = YES");
        assert!(bg_pos < opaque_pos, "background colors must be set before enabling webView.opaque");

        let finish_start = apple
            .find("+ (BOOL)alook_finishStartupOverlayForController:")
            .expect("missing alook_finishStartupOverlayForController");
        let finish_end = apple[finish_start..]
            .find("\n}\n")
            .map(|offset| finish_start + offset + 2)
            .expect("unterminated alook_finishStartupOverlayForController");
        let finish_body = &apple[finish_start..finish_end];
        let completed_pos = finish_body
            .find("kAlookStartupCompletedKey")
            .expect("missing kAlookStartupCompletedKey early return");
        let transparent_pos = finish_body
            .find("webView.opaque = NO;")
            .expect("missing webView.opaque = NO");
        assert!(
            completed_pos < transparent_pos,
            "completed-startup early return must run before resetting webView.opaque = NO"
        );
    }
}
