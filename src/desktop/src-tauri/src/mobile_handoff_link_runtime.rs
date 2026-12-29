use crate::app_origin::is_dev_mode;
use crate::current_listener::CurrentListener;
use crate::mobile_handoff_link::{
    handoff_route_url, should_navigate_to_handoff, MobileHandoffStore,
};
use crate::native_command_guard::{guard, is_main_window_tainted};
use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use url::Url;

#[derive(Default)]
pub struct MobileHandoffLinkState {
    store: Mutex<MobileHandoffStore>,
    listener: Mutex<CurrentListener<Channel<()>>>,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn handoff_state(
    window: &WebviewWindow,
) -> Result<tauri::State<'_, MobileHandoffLinkState>, &'static str> {
    window
        .app_handle()
        .try_state::<MobileHandoffLinkState>()
        .ok_or("state_unavailable")
}

fn notify_active_listener(app: &AppHandle) -> bool {
    let Some(state) = app.try_state::<MobileHandoffLinkState>() else {
        return false;
    };
    let Ok(mut listener) = state.listener.lock() else {
        return false;
    };
    let mut delivered = false;
    listener.notify(|channel| {
        let ok = channel.send(()).is_ok();
        if ok {
            delivered = true;
        }
        ok
    });
    delivered
}

fn navigate_if_ready(app: &AppHandle, current_url: &Url) {
    let is_dev = is_dev_mode();
    if !should_navigate_to_handoff(current_url, is_dev, is_main_window_tainted()) {
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.navigate(handoff_route_url(is_dev));
    }
}

pub fn intake(app: &AppHandle, url: &Url) -> bool {
    let Some(state) = app.try_state::<MobileHandoffLinkState>() else {
        return false;
    };
    let accepted = state
        .store
        .lock()
        .map(|mut store| store.intake(url, now(), is_dev_mode()))
        .unwrap_or(false);
    if !accepted {
        return false;
    }
    if !notify_active_listener(app) {
        if let Some(window) = app.get_webview_window("main") {
            if let Ok(current_url) = window.url() {
                navigate_if_ready(app, &current_url);
            }
        }
    }
    true
}

pub fn maybe_navigate_pending(app: &AppHandle, current_url: &Url) {
    let Some(state) = app.try_state::<MobileHandoffLinkState>() else {
        return;
    };
    let has_pending = state
        .store
        .lock()
        .map(|mut store| store.has_pending(now()))
        .unwrap_or(false);
    if has_pending {
        navigate_if_ready(app, current_url);
    }
}

pub fn notify_if_pending(app: &AppHandle) {
    let Some(state) = app.try_state::<MobileHandoffLinkState>() else {
        return;
    };
    let has_pending = state
        .store
        .lock()
        .map(|mut store| store.has_pending(now()))
        .unwrap_or(false);
    if has_pending {
        let _ = notify_active_listener(app);
    }
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<MobileHandoffLinkState>() {
        if let Ok(mut listener) = state.listener.lock() {
            listener.retire();
        }
    }
}

#[tauri::command]
pub fn mobile_handoff_listen(
    window: WebviewWindow,
    channel: Channel<()>,
) -> Result<u64, &'static str> {
    guard(&window)?;
    let state = handoff_state(&window)?;
    let id = state
        .listener
        .lock()
        .map_err(|_| "listener_unavailable")?
        .install(channel);
    notify_if_pending(window.app_handle());
    Ok(id)
}

#[tauri::command]
pub fn mobile_handoff_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = handoff_state(&window)?;
    state
        .listener
        .lock()
        .map_err(|_| "listener_unavailable")?
        .remove(registration_id);
    Ok(())
}

#[tauri::command]
pub fn mobile_handoff_take_token(window: WebviewWindow) -> Result<Option<String>, &'static str> {
    guard(&window)?;
    let state = handoff_state(&window)?;
    let token = state
        .store
        .lock()
        .map_err(|_| "state_unavailable")?
        .take(now());
    Ok(token)
}
