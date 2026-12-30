use crate::current_listener::CurrentListener;
use crate::file_save::{
    ensure_non_symlink_dir, ensure_regular_single_link_path, ensure_single_link_handle,
};
use crate::native_command_guard::guard;
use crate::native_oauth::{Exchange, Proof, Record, Registration, Snapshot};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use tauri_plugin_deep_link::DeepLinkExt;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
use tauri_plugin_opener::OpenerExt;
use zeroize::Zeroizing;

const MAX_OAUTH_STORE_BYTES: u64 = 64 * 1024;

const MAX_PENDING_BRIDGE_URLS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeOauthSignal {
    CandidateReady,
    WindowResumed,
    #[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
    SessionCancelled,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
#[derive(Default)]
struct PendingUrlBuffer {
    ready: bool,
    urls: Vec<String>,
}

#[cfg_attr(not(any(target_os = "ios", test)), allow(dead_code))]
impl PendingUrlBuffer {
    fn push_or_ready(&mut self, raw: String) -> bool {
        if self.ready {
            return true;
        }
        if self.urls.len() < MAX_PENDING_BRIDGE_URLS && !self.urls.contains(&raw) {
            self.urls.push(raw);
        }
        false
    }

    fn mark_ready_and_drain(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.urls)
    }
}

#[derive(Deserialize)]
struct StoredOauthEnvelope {
    record: serde_json::Value,
}

#[derive(Serialize)]
struct StoredOauthRecord<'a> {
    record: &'a Record,
}

pub struct NativeOauthState {
    record: Mutex<Record>,
    store_path: PathBuf,
    notifications: Mutex<CurrentListener<Channel<NativeOauthSignal>>>,
}

fn random_temp_suffix() -> Result<String, &'static str> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| "store_unavailable")?;
    let mut out = String::with_capacity(16);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

fn atomic_replace_file(from: &Path, to: &Path) -> Result<(), &'static str> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            MoveFileExW(
                PCWSTR(src.as_ptr()),
                PCWSTR(dst.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|_| "store_unavailable")
    }
    #[cfg(not(windows))]
    {
        fs::rename(from, to).map_err(|_| "store_unavailable")
    }
}

fn read_oauth_record_file(path: &Path, time: u64) -> Result<Option<Record>, &'static str> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("store_unavailable"),
        Ok(_) => {}
    }
    ensure_regular_single_link_path(path).map_err(|_| "store_unavailable")?;
    let file = fs::File::open(path).map_err(|_| "store_unavailable")?;
    ensure_single_link_handle(&file, path).map_err(|_| "store_unavailable")?;
    let len = file.metadata().map_err(|_| "store_unavailable")?.len();
    if len == 0 {
        return Ok(None);
    }
    if len > MAX_OAUTH_STORE_BYTES {
        return Err("store_unavailable");
    }
    let mut buf = Zeroizing::new(Vec::with_capacity(len as usize));
    file.take(MAX_OAUTH_STORE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "store_unavailable")?;
    if buf.len() as u64 > MAX_OAUTH_STORE_BYTES {
        return Err("store_unavailable");
    }
    let Ok(envelope) = serde_json::from_slice::<StoredOauthEnvelope>(&buf) else {
        return Ok(None);
    };
    Ok(Record::restore(envelope.record, time).ok())
}

fn write_oauth_record_atomic(path: &Path, record: &Record) -> Result<(), &'static str> {
    let parent = path.parent().ok_or("store_unavailable")?;
    ensure_non_symlink_dir(parent).map_err(|_| "store_unavailable")?;
    if fs::symlink_metadata(path).is_ok() {
        ensure_regular_single_link_path(path).map_err(|_| "store_unavailable")?;
    }
    let payload = Zeroizing::new(
        serde_json::to_vec(&StoredOauthRecord { record }).map_err(|_| "store_unavailable")?,
    );
    let tmp_path = parent.join(format!(".native-oauth.{}.tmp", random_temp_suffix()?));
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let write_res = (|| {
        let mut tmp_file = options.open(&tmp_path).map_err(|_| "store_unavailable")?;
        ensure_single_link_handle(&tmp_file, &tmp_path).map_err(|_| "store_unavailable")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tmp_file
                .set_permissions(fs::Permissions::from_mode(0o600))
                .map_err(|_| "store_unavailable")?;
        }
        tmp_file
            .write_all(&payload)
            .map_err(|_| "store_unavailable")?;
        tmp_file.sync_all().map_err(|_| "store_unavailable")?;
        drop(tmp_file);
        atomic_replace_file(&tmp_path, path)?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn oauth_failure_telemetry_message(stage: &str, code: &str) -> String {
    format!("Native OAuth {stage} failed: {code}")
}

fn report_oauth_failure(stage: &str, code: &str) {
    let message = oauth_failure_telemetry_message(stage, code);
    let surface_url = format!("{}/sign-in", crate::app_origin::PRODUCTION_ORIGIN);
    crate::native_telemetry::report_non_fatal(
        "native_exception",
        "native_oauth",
        "NativeOauthError",
        code,
        &message,
        Some(&surface_url),
        None,
    );
}

fn oauth_state(window: &WebviewWindow) -> Result<tauri::State<'_, NativeOauthState>, &'static str> {
    window
        .app_handle()
        .try_state::<NativeOauthState>()
        .ok_or_else(|| {
            report_oauth_failure("state", "store_unavailable");
            "store_unavailable"
        })
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn commit_record<T>(
    current: &mut Record,
    time: u64,
    action: impl FnOnce(&mut Record) -> Result<T, &'static str>,
    persist: impl FnOnce(&Record, &Record) -> Result<(), &'static str>,
) -> Result<T, &'static str> {
    let mut next = current.clone();
    next.cleanup(time);
    let result = action(&mut next)?;
    persist(&next, current)?;
    *current = next;
    Ok(result)
}

impl NativeOauthState {
    fn transact<T>(
        &self,
        action: impl FnOnce(&mut Record) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let mut current = self.record.lock().map_err(|_| {
            report_oauth_failure("store", "store_unavailable");
            "store_unavailable"
        })?;
        commit_record(&mut current, now(), action, |next, _prior| {
            if write_oauth_record_atomic(&self.store_path, next).is_err() {
                report_oauth_failure("store", "store_unavailable");
                return Err("store_unavailable");
            }
            Ok(())
        })
    }
    fn notify(&self, signal: NativeOauthSignal) {
        if let Ok(mut listeners) = self.notifications.lock() {
            listeners.notify(|channel| channel.send(signal).is_ok());
        }
    }
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<NativeOauthState>() {
        if let Ok(mut listeners) = state.notifications.lock() {
            listeners.retire();
        }
    }
}

pub fn notify_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<NativeOauthState>() {
        state.notify(NativeOauthSignal::WindowResumed);
    }
}

fn intake(app: &AppHandle, url: &url::Url) {
    #[cfg(mobile)]
    if crate::mobile_system_notification_runtime::intake_live_deep_link(app, url) {
        return;
    }
    #[cfg(mobile)]
    if crate::mobile_handoff_link_runtime::intake(app, url) {
        return;
    }
    let Some(state) = app.try_state::<NativeOauthState>() else {
        return;
    };
    match state.transact(|record| record.intake(url, now())) {
        Ok(true) => {
            #[cfg(target_os = "ios")]
            ios_bridge::cancel_session(None);
            #[cfg(desktop)]
            crate::commands::show_main_window(app);
            state.notify(NativeOauthSignal::CandidateReady);
        }
        Ok(false) => {}
        Err(code) => {
            report_oauth_failure("callback", code);
        }
    }
}

#[cfg(target_os = "ios")]
fn on_ios_session_cancelled(app: &AppHandle, attempt_id: &str) {
    let Some(state) = app.try_state::<NativeOauthState>() else {
        return;
    };
    let cancelled = state
        .transact(|record| record.cancel_if_idle(attempt_id))
        .unwrap_or(false);
    if cancelled {
        state.notify(NativeOauthSignal::SessionCancelled);
    }
}

#[cfg(target_os = "ios")]
mod ios_bridge {
    use super::{intake, on_ios_session_cancelled, PendingUrlBuffer};
    use objc2::{msg_send, runtime::AnyClass};
    use objc2_foundation::NSString;
    use std::sync::{Mutex, OnceLock};
    use tauri::AppHandle;

    struct Bridge {
        app: Option<AppHandle>,
        buffer: PendingUrlBuffer,
    }

    static BRIDGE: OnceLock<Mutex<Bridge>> = OnceLock::new();

    fn bridge() -> &'static Mutex<Bridge> {
        BRIDGE.get_or_init(|| {
            Mutex::new(Bridge {
                app: None,
                buffer: PendingUrlBuffer::default(),
            })
        })
    }

    pub fn attach(app: &AppHandle) {
        let pending = {
            let Ok(mut guard) = bridge().lock() else {
                return;
            };
            guard.app = Some(app.clone());
            guard.buffer.mark_ready_and_drain()
        };
        for raw in pending {
            if let Ok(url) = url::Url::parse(&raw) {
                intake(app, &url);
            }
        }
        unsafe {
            if let Some(class) = AnyClass::get(c"AlookNativeOauth") {
                let _: () = msg_send![class, installSceneColdLaunchHook];
            }
        }
    }

    pub fn start_session(attempt_id: &str, start_url: &str) -> Result<(), &'static str> {
        unsafe {
            let Some(class) = AnyClass::get(c"AlookNativeOauth") else {
                return Err("browser_unavailable");
            };
            let ns_attempt = NSString::from_str(attempt_id);
            let ns_url = NSString::from_str(start_url);
            let started: bool = msg_send![
                class,
                startSessionForAttempt: &*ns_attempt,
                startURL: &*ns_url
            ];
            if started {
                Ok(())
            } else {
                Err("browser_unavailable")
            }
        }
    }

    pub fn cancel_session(attempt_id: Option<&str>) {
        unsafe {
            let Some(class) = AnyClass::get(c"AlookNativeOauth") else {
                return;
            };
            match attempt_id {
                Some(id) => {
                    let ns_attempt = NSString::from_str(id);
                    let _: () = msg_send![class, cancelSessionForAttempt: &*ns_attempt];
                }
                None => {
                    let nil: *const NSString = std::ptr::null();
                    let _: () = msg_send![class, cancelSessionForAttempt: nil];
                }
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn alook_native_oauth_intake_url(bytes: *const u8, len: usize) {
        if bytes.is_null() || len == 0 || len > 2048 {
            return;
        }
        let slice = unsafe { std::slice::from_raw_parts(bytes, len) };
        let Ok(raw) = std::str::from_utf8(slice) else {
            return;
        };
        let raw = raw.to_string();
        let app = {
            let Ok(mut guard) = bridge().lock() else {
                return;
            };
            if guard.buffer.push_or_ready(raw.clone()) {
                guard.app.clone()
            } else {
                None
            }
        };
        if let Some(app) = app {
            if let Ok(url) = url::Url::parse(&raw) {
                intake(&app, &url);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn alook_native_oauth_session_cancelled(bytes: *const u8, len: usize) {
        if bytes.is_null() || len == 0 || len > 128 {
            return;
        }
        let slice = unsafe { std::slice::from_raw_parts(bytes, len) };
        let Ok(attempt_id) = std::str::from_utf8(slice) else {
            return;
        };
        let app = {
            let Ok(guard) = bridge().lock() else {
                return;
            };
            guard.app.clone()
        };
        if let Some(app) = app {
            on_ios_session_cancelled(&app, attempt_id);
        }
    }
}

#[cfg(target_os = "android")]
mod android_bridge {
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::WebviewWindow;

    const LAUNCH_TIMEOUT: Duration = Duration::from_secs(5);

    pub fn open_start(window: &WebviewWindow, start_url: &str) -> Result<(), &'static str> {
        let (tx, rx) = mpsc::sync_channel::<bool>(1);
        let url = start_url.to_string();
        let dispatched = window.with_webview(move |platform| {
            platform.jni_handle().exec(move |env, activity, _webview| {
                let launched = match env.new_string(&url) {
                    Ok(jurl) => match env
                        .call_method(
                            activity,
                            "alookOpenNativeOauth",
                            "(Ljava/lang/String;)Z",
                            &[(&jurl).into()],
                        )
                        .and_then(|value| value.z())
                    {
                        Ok(ok) => ok,
                        Err(_) => {
                            let _ = env.exception_clear();
                            false
                        }
                    },
                    Err(_) => {
                        let _ = env.exception_clear();
                        false
                    }
                };
                let _ = tx.send(launched);
            });
        });
        if dispatched.is_err() {
            return Err("browser_unavailable");
        }
        match rx.recv_timeout(LAUNCH_TIMEOUT) {
            Ok(true) => Ok(()),
            _ => Err("browser_unavailable"),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn run_optional_deep_link_registration<E: std::fmt::Display>(
    register: impl FnOnce() -> Result<(), E>,
) -> bool {
    match register() {
        Ok(()) => true,
        Err(error) => {
            eprintln!("linux deep-link registration unavailable: {error}");
            report_oauth_failure("deep_link", "deep_link_register_failed");
            false
        }
    }
}

pub fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let path = app.path().app_data_dir()?.join("native-oauth.json");
    let parent = path.parent().ok_or("store_unavailable")?;
    ensure_non_symlink_dir(parent)?;
    let record = match read_oauth_record_file(&path, now())? {
        Some(restored) => restored,
        None => Record::new()?,
    };
    let state = NativeOauthState {
        record: Mutex::new(record),
        store_path: path,
        notifications: Mutex::new(CurrentListener::default()),
    };
    state.transact(|_| Ok(()))?;
    #[cfg(target_os = "linux")]
    let _ = run_optional_deep_link_registration(|| app.deep_link().register_all());
    app.manage(state);
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            intake(&handle, &url);
        }
    });
    if let Some(urls) = app.deep_link().get_current()? {
        for url in urls {
            intake(app, &url);
        }
    }
    #[cfg(target_os = "ios")]
    ios_bridge::attach(app);
    Ok(())
}

#[tauri::command]
pub fn native_oauth_snapshot(window: WebviewWindow) -> Result<Option<Snapshot>, &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| Ok(record.snapshot()))
}

#[tauri::command]
pub fn native_oauth_listen(
    window: WebviewWindow,
    channel: Channel<NativeOauthSignal>,
) -> Result<u64, &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    let id = state
        .notifications
        .lock()
        .map_err(|_| "listener_unavailable")?
        .install(channel);
    Ok(id)
}

#[tauri::command]
pub fn native_oauth_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state
        .notifications
        .lock()
        .map_err(|_| "listener_unavailable")?
        .remove(registration_id);
    Ok(())
}

#[tauri::command]
pub fn native_oauth_prepare(
    window: WebviewWindow,
    provider: String,
    redirect_path: String,
) -> Result<Registration, &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| record.prepare(&provider, &redirect_path, std::env::consts::OS, now()))
}

#[tauri::command]
pub fn native_oauth_open_start(
    window: WebviewWindow,
    attempt_id: String,
    start_url: String,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| record.open(&attempt_id, &start_url, crate::app_origin::is_dev_mode()))?;
    #[cfg(target_os = "ios")]
    let opened = ios_bridge::start_session(&attempt_id, &start_url);
    #[cfg(target_os = "android")]
    let opened = android_bridge::open_start(&window, &start_url);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    let opened = window
        .app_handle()
        .opener()
        .open_url(start_url, None::<&str>)
        .map_err(|_| "browser_unavailable");
    if opened.is_err() {
        report_oauth_failure("open_start", "browser_unavailable");
        let _ = state.transact(|record| {
            record.rollback_open(&attempt_id);
            Ok(())
        });
        return Err("browser_unavailable");
    }
    Ok(())
}

#[tauri::command]
pub fn native_oauth_pending_exchange(
    window: WebviewWindow,
) -> Result<Option<Exchange>, &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| Ok(record.pending()))
}

#[tauri::command]
pub fn native_oauth_reject_candidate(
    window: WebviewWindow,
    attempt_id: String,
    candidate_id: String,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| {
        record.reject(&attempt_id, &candidate_id);
        Ok(())
    })
}

#[tauri::command]
pub fn native_oauth_finish(
    window: WebviewWindow,
    attempt_id: String,
    candidate_id: String,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    state.transact(|record| {
        record.finish(&attempt_id, &candidate_id);
        Ok(())
    })?;
    #[cfg(target_os = "ios")]
    ios_bridge::cancel_session(Some(&attempt_id));
    Ok(())
}

#[tauri::command]
pub fn native_oauth_cancel(
    window: WebviewWindow,
    attempt_id: Option<String>,
) -> Result<Option<Proof>, &'static str> {
    guard(&window)?;
    let state = oauth_state(&window)?;
    let cancelled = state.transact(|record| {
        let id = attempt_id.or_else(|| record.snapshot().map(|a| a.attempt_id));
        match id {
            Some(id) => record.cancel(&id),
            None => Ok(None),
        }
    })?;
    #[cfg(target_os = "ios")]
    if let Some(proof) = &cancelled {
        ios_bridge::cancel_session(Some(&proof.attempt_id));
    }
    Ok(cancelled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_command_guard::caller_allowed;
    #[test]
    fn durable_commit_precedes_proof_release_and_notification() {
        let time = 1_000_000;
        let mut record = Record::new().unwrap();
        let attempt = record.prepare("github", "/c/me", "macos", time).unwrap();
        let before = serde_json::to_value(&record).unwrap();
        let failed = commit_record(
            &mut record,
            time,
            |r| r.cancel(&attempt.attempt_id),
            |_, _| Err("disk_full"),
        );
        assert!(matches!(failed, Err("disk_full")));
        assert_eq!(serde_json::to_value(&record).unwrap(), before);
        let mut disk = serde_json::Value::Null;
        let proof = commit_record(
            &mut record,
            time,
            |r| r.cancel(&attempt.attempt_id),
            |next, _| {
                disk = serde_json::to_value(next).unwrap();
                Ok(())
            },
        )
        .unwrap();
        assert!(proof.is_some());
        assert!(Record::restore(disk, time).unwrap().snapshot().is_none());
    }

    #[test]
    fn candidates_arriving_before_listener_or_after_failed_send_survive_reload() {
        let time = 1_000_000;
        let mut record = Record::new().unwrap();
        let attempt = record.prepare("github", "/c/me", "macos", time).unwrap();
        record
            .open(
                &attempt.attempt_id,
                &format!(
                    "https://alook.ai/auth/native/start?attempt={}",
                    attempt.attempt_id
                ),
                false,
            )
            .unwrap();
        let raw = format!(
            "ai.alook.desktop://auth/native/return?attempt={}&code={}",
            attempt.attempt_id,
            "c".repeat(32)
        );
        let mut disk = serde_json::Value::Null;
        let accepted = commit_record(
            &mut record,
            time,
            |r| r.intake(&url::Url::parse(&raw).unwrap(), time),
            |next, _| {
                disk = serde_json::to_value(next).unwrap();
                Ok(())
            },
        )
        .unwrap();
        assert!(accepted);
        let mut slots = CurrentListener::<()>::default();
        slots.notify(|_| panic!("not registered"));
        slots.install(());
        slots.notify(|_| false);
        let mut restored = Record::restore(disk, time).unwrap();
        assert!(restored.pending().is_some());
        assert!(!restored
            .intake(&url::Url::parse(&raw).unwrap(), time)
            .unwrap());
    }

    #[test]
    fn commands_require_main_and_exact_build_origin() {
        for (url, debug, expected) in [
            ("https://alook.ai/sign-in", false, true),
            ("http://localhost:3000/sign-in", true, true),
            ("http://localhost:3000/sign-in", false, false),
            ("https://alook.ai.evil.test", false, false),
            ("https://auth.alook.ai", false, false),
            ("https://alook.ai:8443", false, false),
            ("https://user@alook.ai", false, false),
        ] {
            let url = url::Url::parse(url).unwrap();
            assert_eq!(caller_allowed("main", &url, debug), expected);
            assert!(!caller_allowed("splash", &url, debug));
        }
    }

    #[test]
    fn oauth_signals_serialize_distinctly_for_callbacks_and_window_resumes() {
        assert_eq!(
            serde_json::to_value(NativeOauthSignal::CandidateReady).unwrap(),
            serde_json::json!("candidate_ready")
        );
        assert_eq!(
            serde_json::to_value(NativeOauthSignal::WindowResumed).unwrap(),
            serde_json::json!("window_resumed")
        );
        assert_eq!(
            serde_json::to_value(NativeOauthSignal::SessionCancelled).unwrap(),
            serde_json::json!("session_cancelled")
        );
    }

    #[test]
    fn cold_launch_url_buffer_deduplicates_bounds_and_drains_once_ready() {
        let mut buffer = PendingUrlBuffer::default();
        assert!(!buffer.push_or_ready("https://auth.alook.ai/auth/native/return?a=1".into()));
        assert!(!buffer.push_or_ready("https://auth.alook.ai/auth/native/return?a=1".into()));
        for index in 0..20 {
            assert!(!buffer.push_or_ready(format!("ai.alook://auth/native/return?n={index}")));
        }
        let drained = buffer.mark_ready_and_drain();
        assert_eq!(drained.len(), MAX_PENDING_BRIDGE_URLS);
        assert_eq!(drained[0], "https://auth.alook.ai/auth/native/return?a=1");
        assert!(buffer.mark_ready_and_drain().is_empty());
        assert!(buffer.push_or_ready("https://auth.alook.ai/auth/native/return?after=1".into()));
    }

    #[test]
    fn cancel_if_idle_clears_matching_attempt_only_when_no_candidates_are_queued() {
        let time = 1_000_000;
        let mut record = Record::new().unwrap();
        let attempt = record
            .prepare("github", "/c/me", std::env::consts::OS, time)
            .unwrap();
        let start_url = format!(
            "https://alook.ai/auth/native/start?attempt={}",
            attempt.attempt_id
        );
        record.open(&attempt.attempt_id, &start_url, false).unwrap();

        assert!(!record.cancel_if_idle("other-attempt").unwrap());
        assert!(record.snapshot().is_some());

        let mut with_candidate = record.clone();
        let prefix = if matches!(std::env::consts::OS, "ios" | "android") {
            "https://auth.alook.ai/auth/native/return"
        } else {
            "ai.alook.desktop://auth/native/return"
        };
        let callback = format!(
            "{prefix}?attempt={}&code={}",
            attempt.attempt_id,
            "c".repeat(32)
        );
        assert!(with_candidate
            .intake(&url::Url::parse(&callback).unwrap(), time)
            .unwrap());
        assert!(!with_candidate.cancel_if_idle(&attempt.attempt_id).unwrap());
        assert!(with_candidate.snapshot().is_some());

        assert!(record.cancel_if_idle(&attempt.attempt_id).unwrap());
        assert!(record.snapshot().is_none());
    }

    #[test]
    fn rollback_open_reverts_waiting_while_keeping_cancel_proof_available() {
        let time = 1_000_000;
        let mut record = Record::new().unwrap();
        let attempt = record.prepare("github", "/c/me", "macos", time).unwrap();
        let start_url = format!(
            "https://alook.ai/auth/native/start?attempt={}",
            attempt.attempt_id
        );
        record.open(&attempt.attempt_id, &start_url, false).unwrap();
        assert_eq!(
            serde_json::to_value(record.snapshot()).unwrap()["waiting"],
            serde_json::json!(true)
        );
        record.rollback_open(&attempt.attempt_id);
        assert_eq!(
            serde_json::to_value(record.snapshot()).unwrap()["waiting"],
            serde_json::json!(false)
        );
        assert!(record.cancel(&attempt.attempt_id).unwrap().is_some());
        assert!(record.snapshot().is_none());
    }

    #[test]
    fn linux_deep_link_registration_failure_is_non_fatal() {
        assert!(run_optional_deep_link_registration(|| Ok::<(), &str>(())));
        assert!(!run_optional_deep_link_registration(|| Err(
            "xdg-mime unavailable"
        )));
    }

    #[test]
    fn oauth_failure_telemetry_message_uses_only_static_stage_and_code() {
        let msg = oauth_failure_telemetry_message("open_start", "browser_unavailable");
        assert_eq!(msg, "Native OAuth open_start failed: browser_unavailable");
        assert!(!msg.contains("://"));
        report_oauth_failure("open_start", "browser_unavailable");
    }

    #[test]
    fn oauth_store_persists_atomically_with_0600_compat_and_rejects_links() {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).unwrap();
        let dir = std::env::temp_dir().join(format!("alook-oauth-store-{:x?}", bytes));
        let path = dir.join("native-oauth.json");
        let time = 1_000_000;

        let mut record = Record::new().unwrap();
        let reg = record.prepare("github", "/c/me", "macos", time).unwrap();
        write_oauth_record_atomic(&path, &record).unwrap();

        // Stored envelope remains compatible with {"record": ...} readers and enforces 0o600 on Unix.
        let raw = fs::read_to_string(&path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert!(parsed.get("record").is_some());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::symlink_metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        let restored = read_oauth_record_file(&path, time).unwrap().unwrap();
        assert_eq!(
            restored.snapshot().unwrap().attempt_id,
            reg.attempt_id
        );

        // Hardlinked store target must be rejected on both read and write.
        let hard_alias = dir.join("hard-alias.json");
        fs::hard_link(&path, &hard_alias).unwrap();
        assert!(read_oauth_record_file(&path, time).is_err());
        assert!(write_oauth_record_atomic(&path, &record).is_err());
        fs::remove_file(&hard_alias).unwrap();

        // Symlinked store target must be rejected on both read and write.
        #[cfg(unix)]
        {
            let sym_path = dir.join("sym-oauth.json");
            std::os::unix::fs::symlink(&path, &sym_path).unwrap();
            assert!(read_oauth_record_file(&sym_path, time).is_err());
            assert!(write_oauth_record_atomic(&sym_path, &record).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
