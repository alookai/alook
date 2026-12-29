use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
use tauri::{
    menu::{Menu, MenuItem, MenuItemBuilder, PredefinedMenuItem, HELP_SUBMENU_ID},
    AppHandle, Manager,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::UpdaterExt;

pub const CHECK_FOR_UPDATES_MENU_ID: &str = "check-for-updates";
const GITHUB_REPOSITORY_MENU_ID: &str = "github-repository";
const GITHUB_REPOSITORY_URL: &str = "https://github.com/alookai/alook";
const STAGED_UPDATE_FILE: &str = "pending-update.bin";
const STAGED_UPDATE_TMP_FILE: &str = "pending-update.bin.tmp";
const UPDATE_CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const UPDATE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const AUTO_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(30);
const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const WAKE_RECONNECT_DEBOUNCE: Duration = Duration::from_secs(15 * 60);
const DEFAULT_UPDATE_LABEL: &str = "Check for Updates…";
const RESTART_TO_UPDATE_LABEL: &str = "Restart to Update";

#[cfg(debug_assertions)]
const SIMULATE_AVAILABLE_MENU_ID: &str = "simulate-update-available";
#[cfg(debug_assertions)]
const SIMULATE_PROGRESS_MENU_ID: &str = "simulate-update-progress";
#[cfg(debug_assertions)]
const SIMULATE_COMPLETE_MENU_ID: &str = "simulate-update-complete";
#[cfg(debug_assertions)]
const SIMULATE_FAILURE_MENU_ID: &str = "simulate-update-failure";

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static UPDATE_MENU_ITEMS: Mutex<Vec<MenuItem<tauri::Wry>>> = Mutex::new(Vec::new());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateMenuAction {
    Check,
    OpenRepository,
    #[cfg(debug_assertions)]
    SimulateAvailable,
    #[cfg(debug_assertions)]
    SimulateProgress,
    #[cfg(debug_assertions)]
    SimulateComplete,
    #[cfg(debug_assertions)]
    SimulateFailure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UpdateMenuLocation {
    Application,
    Help,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct UpdateMenuLayout {
    location: UpdateMenuLocation,
    repository_position: usize,
    check_position: usize,
    separator_position: usize,
    simulator_position: usize,
}

struct StagedUpdate {
    version: String,
    path: PathBuf,
    update: Option<tauri_plugin_updater::Update>,
}

#[derive(Default)]
pub struct UpdaterState {
    staged: Mutex<Option<StagedUpdate>>,
    last_check_at: Mutex<Option<Instant>>,
}

impl UpdaterState {
    fn has_staged(&self) -> bool {
        self.staged
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .as_ref()
            .is_some_and(|staged| staged.path.is_file())
    }

    fn is_same_version_staged(&self, version: &str) -> bool {
        let guard = self
            .staged
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let (staged_version, artifact_exists) = match guard.as_ref() {
            Some(staged) => (Some(staged.version.as_str()), staged.path.is_file()),
            None => (None, false),
        };
        should_skip_download_for_staged(staged_version, version, artifact_exists)
    }

    fn stage(&self, staged: StagedUpdate) {
        let mut slot = self
            .staged
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        *slot = Some(staged);
    }

    fn take_staged(&self) -> Option<StagedUpdate> {
        self.staged
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
    }

    fn restore_if_empty(&self, staged: StagedUpdate) {
        let mut slot = self
            .staged
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if slot.is_none() {
            *slot = Some(staged);
        }
    }

    fn mark_check_started(&self, now: Instant) {
        *self
            .last_check_at
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(now);
    }

    fn should_trigger_wake_check(&self, now: Instant, in_progress: bool) -> bool {
        let last_check = *self
            .last_check_at
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        should_trigger_wake_or_reconnect(
            last_check,
            now,
            WAKE_RECONNECT_DEBOUNCE,
            self.has_staged(),
            in_progress,
        )
    }
}

struct UpdateInProgressGuard<'a> {
    flag: &'a AtomicBool,
}

impl<'a> UpdateInProgressGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self { flag })
    }
}

impl Drop for UpdateInProgressGuard<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::SeqCst);
    }
}

fn should_skip_download_for_staged(
    staged_version: Option<&str>,
    incoming_version: &str,
    artifact_exists: bool,
) -> bool {
    artifact_exists && staged_version == Some(incoming_version)
}

fn should_trigger_wake_or_reconnect(
    last_check_at: Option<Instant>,
    now: Instant,
    debounce: Duration,
    has_staged: bool,
    in_progress: bool,
) -> bool {
    if has_staged || in_progress {
        return false;
    }
    !last_check_at.is_some_and(|prev| now.saturating_duration_since(prev) < debounce)
}

fn can_install_silently_on_quit(
    target_os: &str,
    macos_bundle_writable: bool,
    linux_is_appimage: bool,
) -> bool {
    match target_os {
        "windows" => true,
        "macos" => macos_bundle_writable,
        "linux" => linux_is_appimage,
        _ => false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_app_bundle_path(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name().and_then(|name| name.to_str()) != Some("MacOS") {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name().and_then(|name| name.to_str()) != Some("Contents") {
        return None;
    }
    let bundle = contents_dir.parent()?;
    if bundle.extension().and_then(|ext| ext.to_str()) == Some("app") {
        Some(bundle.to_path_buf())
    } else {
        None
    }
}

#[cfg(any(target_os = "macos", test))]
fn is_directory_writable(dir: &Path) -> bool {
    tempfile::Builder::new()
        .prefix(".alook-update-probe-")
        .tempfile_in(dir)
        .is_ok()
}

#[cfg(any(target_os = "macos", test))]
fn is_macos_bundle_writable(bundle: &Path) -> bool {
    bundle.parent().is_some_and(is_directory_writable) && is_directory_writable(bundle)
}

fn current_platform_allows_silent_quit_install() -> bool {
    #[cfg(target_os = "windows")]
    {
        can_install_silently_on_quit("windows", false, false)
    }
    #[cfg(target_os = "macos")]
    {
        let writable = std::env::current_exe()
            .ok()
            .and_then(|exe| macos_app_bundle_path(&exe))
            .is_some_and(|bundle| is_macos_bundle_writable(&bundle));
        can_install_silently_on_quit("macos", writable, false)
    }
    #[cfg(target_os = "linux")]
    {
        let is_appimage = std::env::var_os("APPIMAGE").is_some_and(|value| !value.is_empty());
        can_install_silently_on_quit("linux", false, is_appimage)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        can_install_silently_on_quit(std::env::consts::OS, false, false)
    }
}

fn staged_artifact_paths_in(cache_dir: &Path) -> (PathBuf, PathBuf) {
    (
        cache_dir.join(STAGED_UPDATE_FILE),
        cache_dir.join(STAGED_UPDATE_TMP_FILE),
    )
}

fn staged_artifact_paths(handle: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let dir = handle
        .path()
        .app_cache_dir()
        .map_err(|error| format!("app cache dir unavailable: {error}"))?;
    Ok(staged_artifact_paths_in(&dir))
}

fn write_staged_artifact(path: &Path, tmp_path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let _ = fs::remove_file(tmp_path);

    let mut open = OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600);
    }

    let write_result = (|| -> std::io::Result<()> {
        let mut file = open.open(tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(tmp_path, fs::Permissions::from_mode(0o600))?;
        }
        #[cfg(windows)]
        {
            let _ = fs::remove_file(path);
        }
        fs::rename(tmp_path, path)
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(tmp_path);
    }
    write_result
}

fn cleanup_staged_artifacts_in(cache_dir: &Path) {
    let (path, tmp_path) = staged_artifact_paths_in(cache_dir);
    let _ = fs::remove_file(path);
    let _ = fs::remove_file(tmp_path);
}

fn cleanup_stale_staged_artifacts(handle: &AppHandle) {
    if let Ok(cache_dir) = handle.path().app_cache_dir() {
        cleanup_staged_artifacts_in(&cache_dir);
    }
}

fn menu_action(id: &str) -> Option<UpdateMenuAction> {
    match id {
        CHECK_FOR_UPDATES_MENU_ID => Some(UpdateMenuAction::Check),
        GITHUB_REPOSITORY_MENU_ID => Some(UpdateMenuAction::OpenRepository),
        #[cfg(debug_assertions)]
        SIMULATE_AVAILABLE_MENU_ID => Some(UpdateMenuAction::SimulateAvailable),
        #[cfg(debug_assertions)]
        SIMULATE_PROGRESS_MENU_ID => Some(UpdateMenuAction::SimulateProgress),
        #[cfg(debug_assertions)]
        SIMULATE_COMPLETE_MENU_ID => Some(UpdateMenuAction::SimulateComplete),
        #[cfg(debug_assertions)]
        SIMULATE_FAILURE_MENU_ID => Some(UpdateMenuAction::SimulateFailure),
        _ => None,
    }
}

fn normalized_progress(downloaded: u64, total: Option<u64>) -> f64 {
    total
        .filter(|value| *value > 0)
        .map(|value| (downloaded as f64 / value as f64) * 100.0)
        .unwrap_or(0.0)
        .clamp(0.0, 100.0)
}

fn update_menu_layout(target_os: &str) -> UpdateMenuLayout {
    if target_os == "macos" {
        UpdateMenuLayout {
            location: UpdateMenuLocation::Application,
            repository_position: 1,
            check_position: 3,
            separator_position: 4,
            simulator_position: 5,
        }
    } else {
        UpdateMenuLayout {
            location: UpdateMenuLocation::Help,
            repository_position: 1,
            check_position: 0,
            separator_position: 1,
            simulator_position: 1,
        }
    }
}

fn register_update_menu_item(item: MenuItem<tauri::Wry>) {
    UPDATE_MENU_ITEMS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .push(item);
}

fn set_update_menu(label: &str, enabled: bool) {
    let items = UPDATE_MENU_ITEMS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    for item in items.iter() {
        let _ = item.set_text(label);
        let _ = item.set_enabled(enabled);
    }
}

fn restore_idle_menu(handle: &AppHandle) {
    if handle.state::<UpdaterState>().has_staged() {
        set_update_menu(RESTART_TO_UPDATE_LABEL, true);
    } else {
        set_update_menu(DEFAULT_UPDATE_LABEL, true);
    }
}

pub fn build_app_menu(handle: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::default(handle)?;
    let layout = update_menu_layout(std::env::consts::OS);
    let target_menu = match layout.location {
        UpdateMenuLocation::Application => menu
            .items()?
            .first()
            .and_then(|item| item.as_submenu())
            .cloned(),
        UpdateMenuLocation::Help => menu
            .get(HELP_SUBMENU_ID)
            .and_then(|item| item.as_submenu().cloned()),
    };

    if let Some(target_menu) = target_menu {
        let repository_item =
            MenuItemBuilder::with_id(GITHUB_REPOSITORY_MENU_ID, "GitHub Repository…")
                .build(handle)?;
        target_menu.insert(&repository_item, layout.repository_position)?;
        let check_item = MenuItemBuilder::with_id(CHECK_FOR_UPDATES_MENU_ID, DEFAULT_UPDATE_LABEL)
            .build(handle)?;
        let separator = PredefinedMenuItem::separator(handle)?;
        target_menu.insert(&check_item, layout.check_position)?;
        target_menu.insert(&separator, layout.separator_position)?;
        register_update_menu_item(check_item);

        #[cfg(debug_assertions)]
        {
            use tauri::menu::SubmenuBuilder;
            let simulator = SubmenuBuilder::new(handle, "Update Simulator")
                .text(SIMULATE_AVAILABLE_MENU_ID, "Update Staged")
                .text(SIMULATE_PROGRESS_MENU_ID, "Downloading 42%")
                .text(SIMULATE_COMPLETE_MENU_ID, "Ready to Restart")
                .text(SIMULATE_FAILURE_MENU_ID, "Update Failed")
                .build()?;
            target_menu.insert(&simulator, layout.simulator_position)?;
        }
    }

    Ok(menu)
}

pub fn register_tray_update_item(item: MenuItem<tauri::Wry>) {
    register_update_menu_item(item);
}

pub fn handle_menu_event(handle: &AppHandle, id: &str) -> bool {
    let Some(action) = menu_action(id) else {
        return false;
    };

    match action {
        UpdateMenuAction::Check => {
            if handle.state::<UpdaterState>().has_staged() {
                apply_staged_and_restart(handle);
            } else {
                let app = handle.clone();
                tauri::async_runtime::spawn(async move {
                    manual_check_and_stage(&app).await;
                });
            }
        }
        UpdateMenuAction::OpenRepository => {
            if let Err(error) = handle
                .opener()
                .open_url(GITHUB_REPOSITORY_URL, None::<&str>)
            {
                eprintln!("failed to open GitHub repository: {error}");
            }
        }
        #[cfg(debug_assertions)]
        UpdateMenuAction::SimulateAvailable => simulate_available(),
        #[cfg(debug_assertions)]
        UpdateMenuAction::SimulateProgress => simulate_progress(handle),
        #[cfg(debug_assertions)]
        UpdateMenuAction::SimulateComplete => simulate_complete(handle),
        #[cfg(debug_assertions)]
        UpdateMenuAction::SimulateFailure => simulate_failure(handle),
    }
    true
}

fn report_update(
    surface: &str,
    target: &str,
    outcome: &str,
    error_code: Option<&str>,
    started: Instant,
) {
    crate::native_telemetry::report_analytics_event(
        "lifecycle",
        "native.update",
        surface,
        target,
        outcome,
        error_code,
        Some(started.elapsed().as_millis() as u64),
    );
}

fn update_install_failed_message(target_os: &str) -> &'static str {
    match target_os {
        "windows" => "Alook couldn’t install the update. Try again from the system tray.",
        "linux" => {
            "Alook couldn’t install the update. Try again from the Help menu or system tray."
        }
        _ => "Alook couldn’t install the update. Try again from the Alook menu.",
    }
}

fn show_update_in_progress(handle: &AppHandle) {
    handle
        .dialog()
        .message("An update is already in progress.")
        .title("Alook")
        .buttons(MessageDialogButtons::OkCustom("OK".into()))
        .show(|_| {});
}

fn show_check_error(handle: &AppHandle, error: &str) {
    eprintln!("[alook-updater] update check failed: {error}");
    handle
        .dialog()
        .message("Alook couldn’t check for updates. Check your connection and try again.")
        .title("Update Check Failed")
        .buttons(MessageDialogButtons::OkCustom("Close".into()))
        .show(|_| {});
}

fn show_install_error(handle: &AppHandle) {
    handle
        .dialog()
        .message(update_install_failed_message(std::env::consts::OS))
        .title("Update Failed")
        .buttons(MessageDialogButtons::OkCustom("Close".into()))
        .show(|_| {});
}

async fn download_and_stage(
    handle: &AppHandle,
    mut update: tauri_plugin_updater::Update,
    show_menu_progress: bool,
) -> Result<String, (&'static str, String)> {
    let version = update.version.clone();
    let state = handle.state::<UpdaterState>();
    if state.is_same_version_staged(&version) {
        set_update_menu(RESTART_TO_UPDATE_LABEL, true);
        return Ok(version);
    }

    update.timeout = Some(UPDATE_DOWNLOAD_TIMEOUT);
    if show_menu_progress {
        set_update_menu("Downloading Update… 0%", false);
    }

    let mut downloaded = 0_u64;
    let mut displayed_bucket = 0_u8;
    let bytes = update
        .download(
            move |chunk_size, total| {
                if !show_menu_progress {
                    return;
                }
                downloaded += chunk_size as u64;
                let percent = normalized_progress(downloaded, total);
                let bucket = (percent / 5.0).floor() as u8;
                if bucket > displayed_bucket {
                    displayed_bucket = bucket;
                    set_update_menu(&format!("Downloading Update… {:.0}%", percent), false);
                }
            },
            || {},
        )
        .await
        .map_err(|error| ("updater_download_failed", error.to_string()))?;

    let (path, tmp_path) =
        staged_artifact_paths(handle).map_err(|error| ("updater_stage_path_failed", error))?;
    let write_path = path.clone();
    tauri::async_runtime::spawn_blocking(move || write_staged_artifact(&write_path, &tmp_path, &bytes))
        .await
        .map_err(|error| ("updater_stage_join_failed", error.to_string()))?
        .map_err(|error| ("updater_stage_write_failed", error.to_string()))?;

    state.stage(StagedUpdate {
        version: version.clone(),
        path,
        update: Some(update),
    });
    set_update_menu(RESTART_TO_UPDATE_LABEL, true);
    Ok(version)
}

async fn manual_check_and_stage(handle: &AppHandle) {
    let Some(update_guard) = UpdateInProgressGuard::acquire(&UPDATE_IN_PROGRESS) else {
        show_update_in_progress(handle);
        return;
    };

    handle.state::<UpdaterState>().mark_check_started(Instant::now());
    set_update_menu("Checking for Updates…", false);
    let check_started = Instant::now();
    let updater = match handle
        .updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
    {
        Ok(updater) => updater,
        Err(error) => {
            restore_idle_menu(handle);
            let error_text = error.to_string();
            crate::native_telemetry::report_non_fatal(
                "updater_failed",
                "updater",
                "UpdaterError",
                "updater_build_failed",
                &error_text,
                None,
                None,
            );
            report_update(
                "manual_check",
                "failed",
                "error",
                Some("updater_build_failed"),
                check_started,
            );
            show_check_error(handle, &error_text);
            return;
        }
    };

    match updater.check().await {
        Ok(Some(update)) => {
            report_update("manual_check", "available", "ok", None, check_started);
            let stage_started = Instant::now();
            match download_and_stage(handle, update, true).await {
                Ok(version) => {
                    report_update("manual_stage", "staged", "ok", None, stage_started);
                    drop(update_guard);
                    let app = handle.clone();
                    handle
                        .dialog()
                        .message(format!(
                            "Alook {version} is ready. Restart to finish the update."
                        ))
                        .title("Ready to Restart")
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            "Restart Now".into(),
                            "Later".into(),
                        ))
                        .show(move |restart| {
                            if restart {
                                apply_staged_and_restart(&app);
                            }
                        });
                }
                Err((code, error_text)) => {
                    eprintln!("[alook-updater] manual update staging failed: {error_text}");
                    crate::native_telemetry::report_non_fatal(
                        "updater_failed",
                        "updater",
                        "UpdaterError",
                        code,
                        &error_text,
                        None,
                        None,
                    );
                    report_update("manual_stage", "failed", "error", Some(code), stage_started);
                    restore_idle_menu(handle);
                    show_install_error(handle);
                }
            }
        }
        Ok(None) => {
            report_update("manual_check", "up_to_date", "ok", None, check_started);
            restore_idle_menu(handle);
            handle
                .dialog()
                .message(format!(
                    "Alook {} is the latest version.",
                    handle.package_info().version
                ))
                .title("Alook Is Up to Date")
                .buttons(MessageDialogButtons::OkCustom("Done".into()))
                .show(|_| {});
        }
        Err(error) => {
            restore_idle_menu(handle);
            let error_text = error.to_string();
            crate::native_telemetry::report_non_fatal(
                "updater_failed",
                "updater",
                "UpdaterError",
                "updater_check_failed",
                &error_text,
                None,
                None,
            );
            report_update(
                "manual_check",
                "failed",
                "error",
                Some("updater_check_failed"),
                check_started,
            );
            show_check_error(handle, &error_text);
        }
    }
}

fn apply_staged_and_restart(handle: &AppHandle) {
    let Some(update_guard) = UpdateInProgressGuard::acquire(&UPDATE_IN_PROGRESS) else {
        show_update_in_progress(handle);
        return;
    };
    let Some(staged) = handle.state::<UpdaterState>().take_staged() else {
        set_update_menu(DEFAULT_UPDATE_LABEL, true);
        return;
    };
    let Some(update) = staged.update else {
        set_update_menu(DEFAULT_UPDATE_LABEL, true);
        return;
    };

    set_update_menu("Installing Update…", false);
    let app = handle.clone();
    let version = staged.version;
    let path = staged.path;
    tauri::async_runtime::spawn(async move {
        let _guard = update_guard;
        let install_started = Instant::now();
        let read_path = path.clone();
        let outcome = tauri::async_runtime::spawn_blocking(move || {
            let bytes = match fs::read(&read_path) {
                Ok(bytes) => bytes,
                Err(error) => {
                    return (
                        update,
                        Err(("updater_staged_read_failed", error.to_string())),
                    );
                }
            };
            let update = update.restart_after_install(true);
            let result = update
                .install(&bytes)
                .map_err(|error| ("updater_install_failed", error.to_string()));
            (update, result)
        })
        .await;

        match outcome {
            Ok((_update, Ok(()))) => {
                let _ = fs::remove_file(&path);
                report_update("install", "installed", "ok", None, install_started);
                #[cfg(not(windows))]
                app.restart();
            }
            Ok((update, Err((code, error_text)))) => {
                eprintln!("[alook-updater] staged update install failed: {error_text}");
                crate::native_telemetry::report_non_fatal(
                    "updater_failed",
                    "updater",
                    "UpdaterError",
                    code,
                    &error_text,
                    None,
                    None,
                );
                report_update("install", "failed", "error", Some(code), install_started);
                if path.is_file() {
                    app.state::<UpdaterState>().restore_if_empty(StagedUpdate {
                        version,
                        path,
                        update: Some(update),
                    });
                    set_update_menu(RESTART_TO_UPDATE_LABEL, true);
                } else {
                    set_update_menu(DEFAULT_UPDATE_LABEL, true);
                }
                show_install_error(&app);
            }
            Err(error) => {
                let error_text = error.to_string();
                eprintln!("[alook-updater] staged update task failed: {error_text}");
                crate::native_telemetry::report_non_fatal(
                    "updater_failed",
                    "updater",
                    "UpdaterError",
                    "updater_install_join_failed",
                    &error_text,
                    None,
                    None,
                );
                report_update(
                    "install",
                    "failed",
                    "error",
                    Some("updater_install_join_failed"),
                    install_started,
                );
                restore_idle_menu(&app);
                show_install_error(&app);
            }
        }
    });
}

pub fn install_staged_on_quit(handle: &AppHandle) {
    if !current_platform_allows_silent_quit_install() {
        return;
    }
    if UPDATE_IN_PROGRESS.load(Ordering::SeqCst) {
        return;
    }
    let Some(state) = handle.try_state::<UpdaterState>() else {
        return;
    };
    let Some(staged) = state.take_staged() else {
        return;
    };
    let Some(update) = staged.update else {
        return;
    };
    let bytes = match fs::read(&staged.path) {
        Ok(bytes) => bytes,
        Err(error) => {
            eprintln!("[alook-updater] quit install read failed: {error}");
            let _ = fs::remove_file(&staged.path);
            return;
        }
    };
    match update.restart_after_install(false).install(&bytes) {
        Ok(()) => {
            let _ = fs::remove_file(&staged.path);
        }
        Err(error) => {
            eprintln!("[alook-updater] quit install failed: {error}");
        }
    }
}

async fn check_automatic_update_once(handle: AppHandle) {
    let Some(_update_guard) = UpdateInProgressGuard::acquire(&UPDATE_IN_PROGRESS) else {
        return;
    };

    handle.state::<UpdaterState>().mark_check_started(Instant::now());
    let check_started = Instant::now();
    let check_result = match handle
        .updater_builder()
        .timeout(UPDATE_CHECK_TIMEOUT)
        .build()
    {
        Ok(updater) => updater
            .check()
            .await
            .map_err(|err| ("updater_auto_check_failed", err.to_string())),
        Err(err) => Err(("updater_auto_build_failed", err.to_string())),
    };

    let found = match check_result {
        Ok(found) => {
            report_update(
                "auto_check",
                if found.is_some() {
                    "available"
                } else {
                    "up_to_date"
                },
                "ok",
                None,
                check_started,
            );
            found
        }
        Err((code, error_text)) => {
            crate::native_telemetry::report_non_fatal(
                "updater_failed",
                "updater",
                "UpdaterError",
                code,
                &error_text,
                None,
                None,
            );
            report_update("auto_check", "failed", "error", Some(code), check_started);
            None
        }
    };

    if let Some(update) = found {
        if handle
            .state::<UpdaterState>()
            .is_same_version_staged(&update.version)
        {
            set_update_menu(RESTART_TO_UPDATE_LABEL, true);
            return;
        }
        let stage_started = Instant::now();
        match download_and_stage(&handle, update, false).await {
            Ok(_) => {
                report_update("auto_stage", "staged", "ok", None, stage_started);
            }
            Err((code, error_text)) => {
                eprintln!("[alook-updater] silent update staging failed: {error_text}");
                crate::native_telemetry::report_non_fatal(
                    "updater_failed",
                    "updater",
                    "UpdaterError",
                    code,
                    &error_text,
                    None,
                    None,
                );
                report_update("auto_stage", "failed", "error", Some(code), stage_started);
            }
        }
    }
}

pub fn trigger_wake_or_reconnect_check(handle: &AppHandle) {
    let Some(state) = handle.try_state::<UpdaterState>() else {
        return;
    };
    if !state.should_trigger_wake_check(Instant::now(), UPDATE_IN_PROGRESS.load(Ordering::SeqCst)) {
        return;
    }
    let app = handle.clone();
    tauri::async_runtime::spawn(async move {
        check_automatic_update_once(app).await;
    });
}

#[cfg(target_os = "macos")]
pub fn on_app_reopen(handle: &AppHandle, has_visible_windows: bool) {
    if !has_visible_windows {
        trigger_wake_or_reconnect_check(handle);
    }
}

pub fn auto_check_updates(handle: AppHandle) {
    cleanup_stale_staged_artifacts(&handle);
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(AUTO_CHECK_INITIAL_DELAY).await;
        loop {
            check_automatic_update_once(handle.clone()).await;
            tokio::time::sleep(AUTO_CHECK_INTERVAL).await;
        }
    });
}

#[cfg(debug_assertions)]
fn simulate_available() {
    set_update_menu(RESTART_TO_UPDATE_LABEL, true);
}

#[cfg(debug_assertions)]
fn simulate_progress(handle: &AppHandle) {
    set_update_menu("Downloading Update… 42%", false);
    handle
        .dialog()
        .message("Downloading Alook 9.9.9-test\n\n42% complete\n\nThis is a local UI simulation.")
        .title("Downloading Update")
        .buttons(MessageDialogButtons::OkCustom("Done".into()))
        .show(|_| {});
    set_update_menu(DEFAULT_UPDATE_LABEL, true);
}

#[cfg(debug_assertions)]
fn simulate_complete(handle: &AppHandle) {
    set_update_menu(RESTART_TO_UPDATE_LABEL, true);
    let message = concat!(
        "Alook 9.9.9-test is ready. Restart to finish the update.\n\n",
        "This is a local UI simulation; Alook will not restart.",
    );
    handle
        .dialog()
        .message(message)
        .title("Ready to Restart")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Restart Now".into(),
            "Later".into(),
        ))
        .show(|_| {});
    set_update_menu(DEFAULT_UPDATE_LABEL, true);
}

#[cfg(debug_assertions)]
fn simulate_failure(handle: &AppHandle) {
    set_update_menu(DEFAULT_UPDATE_LABEL, true);
    handle
        .dialog()
        .message(format!(
            "{}\n\nSimulated network failure",
            update_install_failed_message(std::env::consts::OS)
        ))
        .title("Update Failed")
        .buttons(MessageDialogButtons::OkCustom("Close".into()))
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_staged(version: &str, path: PathBuf) -> StagedUpdate {
        StagedUpdate {
            version: version.to_string(),
            path,
            update: None,
        }
    }

    #[test]
    fn schedule_and_timeout_constants_match_silent_updater_policy() {
        assert_eq!(AUTO_CHECK_INITIAL_DELAY, Duration::from_secs(30));
        assert_eq!(AUTO_CHECK_INTERVAL, Duration::from_secs(60 * 60));
        assert_eq!(WAKE_RECONNECT_DEBOUNCE, Duration::from_secs(15 * 60));
        assert_eq!(UPDATE_CHECK_TIMEOUT, Duration::from_secs(15));
        assert_eq!(UPDATE_DOWNLOAD_TIMEOUT, Duration::from_secs(10 * 60));
    }

    #[test]
    fn wake_or_reconnect_check_honors_debounce_staged_and_in_progress_guards() {
        let t0 = Instant::now();
        assert!(should_trigger_wake_or_reconnect(
            None,
            t0,
            WAKE_RECONNECT_DEBOUNCE,
            false,
            false
        ));
        assert!(!should_trigger_wake_or_reconnect(
            Some(t0),
            t0 + Duration::from_secs(60),
            WAKE_RECONNECT_DEBOUNCE,
            false,
            false
        ));
        assert!(should_trigger_wake_or_reconnect(
            Some(t0),
            t0 + WAKE_RECONNECT_DEBOUNCE,
            WAKE_RECONNECT_DEBOUNCE,
            false,
            false
        ));
        assert!(!should_trigger_wake_or_reconnect(
            None,
            t0,
            WAKE_RECONNECT_DEBOUNCE,
            true,
            false
        ));
        assert!(!should_trigger_wake_or_reconnect(
            None,
            t0,
            WAKE_RECONNECT_DEBOUNCE,
            false,
            true
        ));
    }

    #[test]
    fn staged_update_state_skips_same_version_and_prevents_double_take() {
        let dir = tempfile::tempdir().unwrap();
        let (path, tmp_path) = staged_artifact_paths_in(dir.path());
        write_staged_artifact(&path, &tmp_path, b"signed-archive-bytes").unwrap();

        let state = UpdaterState::default();
        assert!(!state.has_staged());
        assert!(!state.is_same_version_staged("2.0.0"));

        state.stage(test_staged("2.0.0", path.clone()));
        assert!(state.has_staged());
        assert!(state.is_same_version_staged("2.0.0"));
        assert!(!state.is_same_version_staged("2.1.0"));

        // Taking once clears the slot so restart cannot double-install on Exit.
        let taken = state.take_staged().unwrap();
        assert_eq!(taken.version, "2.0.0");
        assert!(!state.has_staged());
        assert!(state.take_staged().is_none());

        // Restoring on recoverable failure keeps staged state intact.
        state.restore_if_empty(taken);
        assert!(state.has_staged());

        // Missing file on disk invalidates staged skip check.
        fs::remove_file(&path).unwrap();
        assert!(!state.has_staged());
        assert!(!state.is_same_version_staged("2.0.0"));
    }

    #[test]
    fn should_skip_download_requires_matching_version_and_existing_artifact() {
        assert!(!should_skip_download_for_staged(None, "2.0.0", true));
        assert!(!should_skip_download_for_staged(Some("1.9.0"), "2.0.0", true));
        assert!(!should_skip_download_for_staged(Some("2.0.0"), "2.0.0", false));
        assert!(should_skip_download_for_staged(Some("2.0.0"), "2.0.0", true));
    }

    #[test]
    fn updater_state_wake_check_respects_mark_check_started_and_staged_slot() {
        let dir = tempfile::tempdir().unwrap();
        let (path, tmp_path) = staged_artifact_paths_in(dir.path());
        write_staged_artifact(&path, &tmp_path, b"payload").unwrap();

        let state = UpdaterState::default();
        let t0 = Instant::now();
        assert!(state.should_trigger_wake_check(t0, false));
        assert!(!state.should_trigger_wake_check(t0, true));

        state.mark_check_started(t0);
        assert!(!state.should_trigger_wake_check(t0 + Duration::from_secs(60), false));
        assert!(state.should_trigger_wake_check(t0 + WAKE_RECONNECT_DEBOUNCE, false));

        state.stage(test_staged("2.0.0", path));
        assert!(!state.should_trigger_wake_check(t0 + WAKE_RECONNECT_DEBOUNCE, false));
    }

    #[test]
    fn updater_state_stage_replaces_older_version_and_restore_does_not_clobber() {
        let dir = tempfile::tempdir().unwrap();
        let (path, tmp_path) = staged_artifact_paths_in(dir.path());
        write_staged_artifact(&path, &tmp_path, b"payload").unwrap();

        let state = UpdaterState::default();
        state.stage(test_staged("2.0.0", path.clone()));
        state.stage(test_staged("2.1.0", path.clone()));
        assert!(state.is_same_version_staged("2.1.0"));
        assert!(!state.is_same_version_staged("2.0.0"));

        state.restore_if_empty(test_staged("1.9.0", path));
        assert!(state.is_same_version_staged("2.1.0"));
    }

    #[test]
    fn write_staged_artifact_is_atomic_restrictive_and_cleaned_up() {
        let dir = tempfile::tempdir().unwrap();
        let (path, tmp_path) = staged_artifact_paths_in(dir.path());

        write_staged_artifact(&path, &tmp_path, b"first-payload").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"first-payload");
        assert!(!tmp_path.exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Overwriting replaces atomically with the newer payload.
        write_staged_artifact(&path, &tmp_path, b"second-payload").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"second-payload");
        assert!(!tmp_path.exists());

        cleanup_staged_artifacts_in(dir.path());
        assert!(!path.exists());
        assert!(!tmp_path.exists());
    }

    #[test]
    fn write_staged_artifact_creates_nested_cache_dir_and_cleanup_removes_temp_files() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("nested").join("cache");
        let (path, tmp_path) = staged_artifact_paths_in(&nested);
        assert_eq!(path, nested.join(STAGED_UPDATE_FILE));
        assert_eq!(tmp_path, nested.join(STAGED_UPDATE_TMP_FILE));

        write_staged_artifact(&path, &tmp_path, b"nested-bytes").unwrap();
        fs::write(&tmp_path, b"stale-temp").unwrap();
        assert!(path.is_file());
        assert!(tmp_path.is_file());

        cleanup_staged_artifacts_in(&nested);
        assert!(!path.exists());
        assert!(!tmp_path.exists());
    }

    #[test]
    fn silent_quit_install_policy_avoids_interactive_auth_prompts() {
        assert!(can_install_silently_on_quit("windows", false, false));
        assert!(can_install_silently_on_quit("macos", true, false));
        assert!(!can_install_silently_on_quit("macos", false, false));
        assert!(can_install_silently_on_quit("linux", false, true));
        assert!(!can_install_silently_on_quit("linux", false, false));
        assert!(!can_install_silently_on_quit("freebsd", true, true));
    }

    #[test]
    fn macos_bundle_path_and_writability_probe_validate_bundle_layout() {
        assert_eq!(
            macos_app_bundle_path(Path::new("/Applications/Alook.app/Contents/MacOS/Alook")),
            Some(PathBuf::from("/Applications/Alook.app"))
        );
        assert_eq!(
            macos_app_bundle_path(Path::new("/usr/local/bin/alook")),
            None
        );

        let dir = tempfile::tempdir().unwrap();
        let bundle = dir.path().join("Alook.app");
        fs::create_dir_all(&bundle).unwrap();
        assert!(is_macos_bundle_writable(&bundle));
    }

    #[test]
    fn macos_bundle_path_rejects_non_app_and_missing_directories_are_not_writable() {
        assert_eq!(
            macos_app_bundle_path(Path::new("/Applications/Alook.dir/Contents/MacOS/Alook")),
            None
        );
        assert_eq!(
            macos_app_bundle_path(Path::new("/Applications/Alook.app/Contents/Helpers/Alook")),
            None
        );
        assert_eq!(macos_app_bundle_path(Path::new("/Alook")), None);

        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("Missing.app");
        assert!(!is_macos_bundle_writable(&missing));
    }

    #[test]
    fn update_lock_releases_on_every_scope_exit() {
        let flag = AtomicBool::new(false);
        let guard = UpdateInProgressGuard::acquire(&flag).unwrap();
        assert!(flag.load(Ordering::SeqCst));
        assert!(UpdateInProgressGuard::acquire(&flag).is_none());
        drop(guard);
        assert!(!flag.load(Ordering::SeqCst));
        assert!(UpdateInProgressGuard::acquire(&flag).is_some());
    }

    #[test]
    fn progress_is_stable_for_unknown_zero_and_oversized_totals() {
        assert_eq!(normalized_progress(10, None), 0.0);
        assert_eq!(normalized_progress(10, Some(0)), 0.0);
        assert_eq!(normalized_progress(50, Some(100)), 50.0);
        assert_eq!(normalized_progress(120, Some(100)), 100.0);
    }

    #[test]
    fn menu_routes_checks_and_repository_through_the_app_handler() {
        assert_eq!(
            menu_action(CHECK_FOR_UPDATES_MENU_ID),
            Some(UpdateMenuAction::Check)
        );
        assert_eq!(
            menu_action(GITHUB_REPOSITORY_MENU_ID),
            Some(UpdateMenuAction::OpenRepository)
        );
        assert_eq!(menu_action("update"), None);
        assert_eq!(menu_action("unknown"), None);
    }

    #[cfg(debug_assertions)]
    #[test]
    fn debug_simulator_menu_actions_route_distinctly() {
        assert_eq!(
            menu_action(SIMULATE_AVAILABLE_MENU_ID),
            Some(UpdateMenuAction::SimulateAvailable)
        );
        assert_eq!(
            menu_action(SIMULATE_PROGRESS_MENU_ID),
            Some(UpdateMenuAction::SimulateProgress)
        );
        assert_eq!(
            menu_action(SIMULATE_COMPLETE_MENU_ID),
            Some(UpdateMenuAction::SimulateComplete)
        );
        assert_eq!(
            menu_action(SIMULATE_FAILURE_MENU_ID),
            Some(UpdateMenuAction::SimulateFailure)
        );
    }

    #[test]
    fn labels_and_failure_copy_match_each_desktop_platform() {
        assert_eq!(DEFAULT_UPDATE_LABEL, "Check for Updates…");
        assert_eq!(RESTART_TO_UPDATE_LABEL, "Restart to Update");
        assert_eq!(
            update_install_failed_message("windows"),
            "Alook couldn’t install the update. Try again from the system tray."
        );
        assert_eq!(
            update_install_failed_message("macos"),
            "Alook couldn’t install the update. Try again from the Alook menu."
        );
        assert_eq!(
            update_install_failed_message("linux"),
            "Alook couldn’t install the update. Try again from the Help menu or system tray."
        );
    }

    #[test]
    fn native_update_menu_uses_each_platform_convention() {
        assert_eq!(
            update_menu_layout("macos"),
            UpdateMenuLayout {
                location: UpdateMenuLocation::Application,
                repository_position: 1,
                check_position: 3,
                separator_position: 4,
                simulator_position: 5,
            }
        );
        for target_os in ["windows", "linux"] {
            assert_eq!(
                update_menu_layout(target_os),
                UpdateMenuLayout {
                    location: UpdateMenuLocation::Help,
                    repository_position: 1,
                    check_position: 0,
                    separator_position: 1,
                    simulator_position: 1,
                }
            );
        }
    }

    #[test]
    fn tauri_config_sets_passive_windows_updater_install_mode() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            config["plugins"]["updater"]["windows"]["installMode"].as_str(),
            Some("passive")
        );
    }

    #[test]
    fn desktop_lifecycle_wires_quit_install_and_wake_reconnect_checks() {
        let lib_source = include_str!("lib.rs");
        let lifecycle_source = include_str!("window_lifecycle.rs");
        assert!(lib_source.contains("updater::UpdaterState::default()"));
        assert!(lib_source.contains("updater::install_staged_on_quit(app)"));
        assert_eq!(lib_source.matches("updater::handle_menu_event").count(), 1);
        assert!(
            lifecycle_source
                .matches("updater::trigger_wake_or_reconnect_check")
                .count()
                >= 2
        );
    }

    #[test]
    fn background_updater_is_async_and_non_interruptive() {
        let full = include_str!("updater.rs");
        let prod = full.split("#[cfg(test)]").next().unwrap();
        assert!(prod.contains("tokio::time::sleep(AUTO_CHECK_INITIAL_DELAY).await"));
        assert!(prod.contains("tokio::time::sleep(AUTO_CHECK_INTERVAL).await"));
        assert!(prod.contains("update.restart_after_install(true)"));
        assert!(prod.contains("update.restart_after_install(false)"));
        assert!(!prod.contains("show_main_window"));
        assert!(!prod.contains("NotificationExt"));
        assert!(!prod.contains("download_and_install"));
    }

    #[test]
    fn write_staged_artifact_removes_temp_file_when_rename_fails() {
        let dir = tempfile::tempdir().unwrap();
        let (path, tmp_path) = staged_artifact_paths_in(dir.path());
        fs::create_dir_all(path.join("nested")).unwrap();

        let err = write_staged_artifact(&path, &tmp_path, b"signed-bytes");
        assert!(err.is_err());
        assert!(!tmp_path.exists());
    }

    #[test]
    fn manual_restart_and_quit_paths_use_explicit_timeout_deadlines() {
        let full = include_str!("updater.rs");
        let prod = full.split("#[cfg(test)]").next().unwrap();
        assert!(prod.matches(".timeout(UPDATE_CHECK_TIMEOUT)").count() >= 2);
        assert!(prod.contains("update.timeout = Some(UPDATE_DOWNLOAD_TIMEOUT)"));
        assert!(prod.contains("write_staged_artifact"));
        assert!(prod.contains("cleanup_stale_staged_artifacts"));
    }
}
