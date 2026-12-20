use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{utils::config::AppDirectoriesOverride, AppHandle};

const SMOKE_DIR_ENV: &str = "ALOOK_CACHE_RESET_SMOKE_DIR";
const SMOKE_ID_ENV: &str = "ALOOK_CACHE_RESET_SMOKE_ID";
const SMOKE_PORT_ENV: &str = "ALOOK_CACHE_RESET_SMOKE_PORT";
const TRIGGER_RESET_FILE: &str = "trigger-reset";
const TRIGGER_EXIT_FILE: &str = "trigger-exit";
const TRIGGER_EVAL_FILE: &str = "trigger-eval";
const TRIGGER_ACTION_FILE: &str = "trigger-action";
const POLL_INTERVAL: Duration = Duration::from_millis(50);

fn smoke_dir() -> Option<PathBuf> {
    let raw = std::env::var_os(SMOKE_DIR_ENV)?;
    if raw.is_empty() {
        return None;
    }
    Some(PathBuf::from(raw))
}

pub(super) fn smoke_port() -> Option<u16> {
    smoke_dir()?;
    std::env::var(SMOKE_PORT_ENV)
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
}

fn sanitize_run_id(raw: Option<&str>) -> String {
    let cleaned: String = raw
        .unwrap_or_default()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "default".to_string()
    } else {
        cleaned
    }
}

#[cfg(any(target_os = "macos", test))]
fn store_uuid(run_id: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};

    let digest = Sha256::digest(format!("alook-cache-reset-smoke:{run_id}").as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    bytes
}

fn apply_config(
    config: &mut tauri::utils::config::Config,
    dir: PathBuf,
    run_id: &str,
    port: Option<u16>,
) {
    config.identifier = format!("ai.alook.desktop.smoke.{run_id}");
    config.app.app_directories_override = Some(AppDirectoriesOverride::Root(dir));
    if let Some(port) = port {
        if let Ok(url) = url::Url::parse(&format!("http://localhost:{port}")) {
            config.build.dev_url = Some(url);
        }
    }
    if let Some(main) = config
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        main.url = tauri::WebviewUrl::CustomProtocol(
            url::Url::parse("alook-recovery://localhost/bootstrap")
                .expect("bootstrap url must parse"),
        );
        main.visible = true;
        #[cfg(target_os = "macos")]
        {
            main.data_store_identifier = Some(store_uuid(run_id));
        }
    }
}

pub fn configure_context(config: &mut tauri::utils::config::Config) {
    let Some(dir) = smoke_dir() else {
        return;
    };
    let run_id = sanitize_run_id(std::env::var(SMOKE_ID_ENV).ok().as_deref());
    apply_config(config, dir, &run_id, smoke_port());
}

fn consume_trigger(path: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let _ = fs::remove_file(path);
    true
}

fn consume_trigger_payload(path: &Path) -> Option<String> {
    let payload = fs::read_to_string(path).ok()?;
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return None;
    }
    let _ = fs::remove_file(path);
    Some(trimmed.to_string())
}

fn dispatch_action(handle: &AppHandle, action: &str) {
    let owner = handle.clone();
    let action = action.to_string();
    let _ = handle.run_on_main_thread(move || {
        let Some(window) = tauri::Manager::get_webview_window(&owner, "main") else {
            return;
        };
        match action.as_str() {
            "hide-window" => {
                let _ = window.minimize();
                let _ = window.hide();
                crate::window_lifecycle::record_transition(&owner, true);
            }
            "show-window" => {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                crate::window_lifecycle::record_transition(&owner, false);
            }
            "reload-c" => {
                if let Ok(url) = url::Url::parse(&super::development_target_url()) {
                    let _ = window.navigate(url);
                }
            }
            _ => {}
        }
    });
}

pub fn start_controller(app: &AppHandle) {
    let Some(dir) = smoke_dir() else {
        return;
    };
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let reset_path = dir.join(TRIGGER_RESET_FILE);
        let exit_path = dir.join(TRIGGER_EXIT_FILE);
        let eval_path = dir.join(TRIGGER_EVAL_FILE);
        let action_path = dir.join(TRIGGER_ACTION_FILE);
        let mut headless_fallback_sent = false;
        let mut boot_wait_ticks: u32 = 0;
        loop {
            if !headless_fallback_sent
                && super::STARTUP
                    .bootstrap_finished
                    .load(std::sync::atomic::Ordering::Acquire)
                && !super::STARTUP
                    .frame_ready
                    .load(std::sync::atomic::Ordering::Acquire)
                && !super::STARTUP
                    .navigation_started
                    .load(std::sync::atomic::Ordering::Acquire)
                && !super::STARTUP
                    .abandoned
                    .load(std::sync::atomic::Ordering::Acquire)
            {
                boot_wait_ticks = boot_wait_ticks.saturating_add(1);
                if boot_wait_ticks >= 5 {
                    headless_fallback_sent = true;
                    let owner = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if let Some(window) = tauri::Manager::get_webview_window(&owner, "main") {
                            super::release_local_placeholder(
                                &window,
                                super::FrameHandoff::bootstrap(),
                            );
                        }
                    });
                }
            }
            if let Some(script) = consume_trigger_payload(&eval_path) {
                let owner = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if let Some(window) = tauri::Manager::get_webview_window(&owner, "main") {
                        let _ = window.eval(script);
                    }
                });
            }
            if let Some(action) = consume_trigger_payload(&action_path) {
                dispatch_action(&handle, &action);
            }
            if consume_trigger(&reset_path) {
                super::handle_menu_event(&handle, super::RESET_WEB_CACHE_MENU_ID);
            }
            if consume_trigger(&exit_path) {
                handle.exit(0);
                break;
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_run_id_keeps_safe_ascii_and_falls_back() {
        assert_eq!(sanitize_run_id(Some("run-123_abc!")), "run-123abc");
        assert_eq!(sanitize_run_id(Some("...")), "default");
        assert_eq!(sanitize_run_id(None), "default");
    }

    #[test]
    fn store_uuid_is_deterministic_rfc4122_v4() {
        let first = store_uuid("run-a");
        let second = store_uuid("run-a");
        let other = store_uuid("run-b");
        assert_eq!(first, second);
        assert_ne!(first, other);
        assert_eq!(first[6] >> 4, 4);
        assert_eq!(first[8] >> 6, 2);
    }

    #[test]
    fn consume_trigger_fires_once() {
        let dir =
            std::env::temp_dir().join(format!("alook-smoke-trigger-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join(TRIGGER_RESET_FILE);
        let _ = fs::remove_file(&file);

        assert!(!consume_trigger(&file));
        fs::write(&file, "1").unwrap();
        assert!(consume_trigger(&file));
        assert!(!consume_trigger(&file));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn consume_trigger_payload_ignores_empty_and_fires_once() {
        let dir =
            std::env::temp_dir().join(format!("alook-smoke-payload-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join(TRIGGER_EVAL_FILE);
        let _ = fs::remove_file(&file);

        assert_eq!(consume_trigger_payload(&file), None);
        fs::write(&file, "   \n").unwrap();
        assert_eq!(consume_trigger_payload(&file), None);
        assert!(file.exists());

        fs::write(&file, "  reload-c \n").unwrap();
        assert_eq!(consume_trigger_payload(&file).as_deref(), Some("reload-c"));
        assert_eq!(consume_trigger_payload(&file), None);

        let _ = fs::remove_dir_all(&dir);
    }
}
