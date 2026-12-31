use crate::current_listener::CurrentListener;
use crate::mobile_system_notification::{
    validate_activation, validate_direct_reply_token, validate_live_status_avatar_base64,
    validate_live_status_avatar_url, validate_live_status_snapshot_json, validate_notification_id,
    validate_permission, validate_provider_token, validate_snapshot, validate_target_id,
    Activation, MobileSystemNotificationError, PermissionResponse, RegistrationSnapshot,
};
use crate::native_command_guard::guard;
use std::sync::Mutex;
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use tauri_plugin_mobile_push::{Activation as NativeActivation, MobilePushExt};

#[derive(Default)]
pub struct MobilePushListenerState {
    listener: Mutex<CurrentListener<Channel<()>>>,
}

pub fn setup(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let notify_handle = handle.clone();
        let channel = Channel::new(move |_| {
            notify_updated(&notify_handle);
            Ok(())
        });
        if handle.mobile_push().listen(channel).await.is_err() {
            eprintln!("mobile push listener registration unavailable");
            return;
        }
        notify_if_pending(&handle);
    });
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<MobilePushListenerState>() {
        if let Ok(mut listener) = state.listener.lock() {
            listener.retire();
        }
    }
}

pub fn notify_updated(app: &AppHandle) {
    if let Some(state) = app.try_state::<MobilePushListenerState>() {
        if let Ok(mut listener) = state.listener.lock() {
            listener.notify(|channel| channel.send(()).is_ok());
        }
    }
}

pub fn notify_if_pending(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let has_pending = handle
            .mobile_push()
            .peek_activation()
            .await
            .ok()
            .flatten()
            .is_some();
        if has_pending {
            notify_updated(&handle);
        }
    });
}

impl From<tauri_plugin_mobile_push::Error> for MobileSystemNotificationError {
    fn from(error: tauri_plugin_mobile_push::Error) -> Self {
        Self {
            code: error.code,
            message: error.message,
        }
    }
}

#[tauri::command]
pub async fn mobile_system_notification_check_permission(
    window: WebviewWindow,
) -> Result<PermissionResponse, MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let started = std::time::Instant::now();
    let native = window
        .app_handle()
        .mobile_push()
        .check_permissions()
        .await
        .map_err(|error| {
            crate::native_telemetry::report_notification_pipeline(
                "permission",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            MobileSystemNotificationError::from(error)
        })?;
    validate_permission(PermissionResponse {
        permission_state: native.permission_state,
    })
}

#[tauri::command]
pub async fn mobile_system_notification_request_permission(
    window: WebviewWindow,
) -> Result<PermissionResponse, MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let started = std::time::Instant::now();
    let native = window
        .app_handle()
        .mobile_push()
        .request_permissions()
        .await
        .map_err(|error| {
            crate::native_telemetry::report_notification_pipeline(
                "permission",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            MobileSystemNotificationError::from(error)
        })?;
    let validated = validate_permission(PermissionResponse {
        permission_state: native.permission_state,
    })?;
    let outcome = match validated.permission_state.as_str() {
        "granted" => "ok",
        "denied" => "denied",
        _ => "suppressed",
    };
    crate::native_telemetry::report_notification_pipeline(
        "permission",
        outcome,
        Some(started.elapsed().as_millis() as u64),
    );
    Ok(validated)
}

#[tauri::command]
pub async fn mobile_system_notification_snapshot(
    window: WebviewWindow,
) -> Result<RegistrationSnapshot, MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let native = window.app_handle().mobile_push().snapshot().await?;
    validate_snapshot(RegistrationSnapshot {
        installation_id: native.installation_id,
        platform: native.platform,
        provider_environment: native.provider_environment,
        provider_token: native.provider_token,
        previous_provider_token: native.previous_provider_token,
        app_version: native.app_version,
        capabilities: native.capabilities,
        live_activity_start_token: native.live_activity_start_token,
        live_activity_push_token: native.live_activity_push_token,
        promoted_notifications_enabled: native.promoted_notifications_enabled,
    })
}

#[tauri::command]
pub async fn mobile_system_notification_acknowledge_registration(
    window: WebviewWindow,
    provider_token: String,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    validate_provider_token(&provider_token)?;
    let started = std::time::Instant::now();
    window
        .app_handle()
        .mobile_push()
        .acknowledge_registration(provider_token)
        .await
        .map_err(|error| {
            crate::native_telemetry::report_notification_pipeline(
                "register",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            MobileSystemNotificationError::from(error)
        })?;
    crate::native_telemetry::report_notification_pipeline(
        "register",
        "ok",
        Some(started.elapsed().as_millis() as u64),
    );
    Ok(())
}

#[tauri::command]
pub async fn mobile_system_notification_peek_activation(
    window: WebviewWindow,
) -> Result<Option<Activation>, MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let native = window.app_handle().mobile_push().peek_activation().await?;
    validate_activation(native.map(|value: NativeActivation| Activation {
        notification_id: value.notification_id,
        message_id: value.message_id,
        target_id: value.target_id,
        viewer_user_id: value.viewer_user_id,
        target_kind: value.target_kind,
        server_id: value.server_id,
        seq: value.seq,
        deep_link_path: value.deep_link_path,
    }))
}

#[tauri::command]
pub async fn mobile_system_notification_ack_activation(
    window: WebviewWindow,
    notification_id: String,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    validate_notification_id(&notification_id)?;
    window
        .app_handle()
        .mobile_push()
        .ack_activation(notification_id)
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_system_notification_clear_viewer(
    window: WebviewWindow,
    viewer_user_id: String,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    validate_target_id(&viewer_user_id)?;
    window
        .app_handle()
        .mobile_push()
        .clear_viewer(viewer_user_id)
        .await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_system_notification_dismiss(
    window: WebviewWindow,
    notification_id: String,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    validate_notification_id(&notification_id)?;
    let started = std::time::Instant::now();
    window
        .app_handle()
        .mobile_push()
        .dismiss_notification(notification_id)
        .await
        .map_err(|error| {
            crate::native_telemetry::report_notification_pipeline(
                "dismiss",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            MobileSystemNotificationError::from(error)
        })?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_system_notification_dismiss_conversation(
    window: WebviewWindow,
    viewer_user_id: String,
    target_id: String,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    validate_target_id(&viewer_user_id)?;
    validate_target_id(&target_id)?;
    let started = std::time::Instant::now();
    window
        .app_handle()
        .mobile_push()
        .dismiss_conversation(viewer_user_id, target_id)
        .await
        .map_err(|error| {
            crate::native_telemetry::report_notification_pipeline(
                "dismiss",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            MobileSystemNotificationError::from(error)
        })?;
    Ok(())
}

#[tauri::command]
pub fn mobile_system_notification_listen(
    window: WebviewWindow,
    channel: Channel<()>,
) -> Result<u64, MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let app = window.app_handle();
    let state = app
        .try_state::<MobilePushListenerState>()
        .ok_or_else(|| {
            MobileSystemNotificationError::new("state_unavailable", "Listener state is unavailable")
        })?;
    let registration_id = state
        .listener
        .lock()
        .map_err(|_| {
            MobileSystemNotificationError::new("state_unavailable", "Listener state is unavailable")
        })?
        .install(channel);
    notify_if_pending(app);
    Ok(registration_id)
}

#[tauri::command]
pub fn mobile_system_notification_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), MobileSystemNotificationError> {
    guard(&window)
        .map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))?;
    let state = window
        .app_handle()
        .try_state::<MobilePushListenerState>()
        .ok_or_else(|| {
            MobileSystemNotificationError::new("state_unavailable", "Listener state is unavailable")
        })?;
    state
        .listener
        .lock()
        .map_err(|_| {
            MobileSystemNotificationError::new("state_unavailable", "Listener state is unavailable")
        })?
        .remove(registration_id);
    Ok(())
}

fn guard_trusted(window: &WebviewWindow) -> Result<(), MobileSystemNotificationError> {
    guard(window).map_err(|code| MobileSystemNotificationError::new(code, "Caller is not trusted"))
}

fn trusted_window_origin(window: &WebviewWindow) -> String {
    window
        .url()
        .ok()
        .and_then(|url| {
            let host = url.host_str().filter(|_| url.scheme() == "https")?;
            Some(match url.port() {
                Some(port) => format!("https://{host}:{port}"),
                None => format!("https://{host}"),
            })
        })
        .unwrap_or_else(|| crate::app_origin::PRODUCTION_ORIGIN.to_string())
}

#[tauri::command]
pub async fn mobile_direct_reply_set_token(
    window: WebviewWindow,
    token: Option<String>,
    owner_user_id: Option<String>,
) -> Result<(), MobileSystemNotificationError> {
    guard_trusted(&window)?;
    if let Some(ref raw_token) = token {
        validate_direct_reply_token(raw_token)?;
    }
    if let Some(ref owner) = owner_user_id {
        validate_target_id(owner)?;
    }
    let origin = Some(trusted_window_origin(&window));
    window.app_handle().mobile_push().set_direct_reply_token(token, owner_user_id, origin).await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_direct_reply_clear_token(
    window: WebviewWindow,
) -> Result<(), MobileSystemNotificationError> {
    guard_trusted(&window)?;
    window.app_handle().mobile_push().set_direct_reply_token(None, None, None).await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_live_status_sync(
    window: WebviewWindow,
    viewer_user_id: String,
    snapshot: serde_json::Value,
) -> Result<(), MobileSystemNotificationError> {
    guard_trusted(&window)?;
    if !viewer_user_id.is_empty() {
        validate_target_id(&viewer_user_id)?;
    }
    let snapshot_json = validate_live_status_snapshot_json(&snapshot)?;
    window.app_handle().mobile_push().sync_live_status(viewer_user_id, snapshot_json).await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_live_status_cache_avatar(
    window: WebviewWindow,
    viewer_user_id: String,
    avatar_url: String,
    data_base64: String,
) -> Result<(), MobileSystemNotificationError> {
    guard_trusted(&window)?;
    validate_target_id(&viewer_user_id)?;
    validate_live_status_avatar_url(&avatar_url)?;
    validate_live_status_avatar_base64(&data_base64)?;
    window.app_handle().mobile_push().cache_live_status_avatar(viewer_user_id, avatar_url, data_base64).await?;
    Ok(())
}

#[tauri::command]
pub async fn mobile_live_status_open_settings(
    window: WebviewWindow,
) -> Result<(), MobileSystemNotificationError> {
    guard_trusted(&window)?;
    window.app_handle().mobile_push().open_live_status_settings().await?;
    Ok(())
}

#[cfg(mobile)]
pub fn intake_live_deep_link(app: &AppHandle, url: &url::Url) -> bool {
    let Some(path) = parse_live_deep_link_url(url) else {
        return false;
    };
    #[cfg(target_os = "ios")]
    {
        if tauri_plugin_mobile_push::intake_live_deep_link(&path) {
            notify_updated(app);
            return true;
        }
    }
    #[cfg(not(target_os = "ios"))]
    let _ = (app, path);
    false
}

pub fn parse_live_deep_link_url(url: &url::Url) -> Option<String> {
    if !url.scheme().eq_ignore_ascii_case("ai.alook")
        || !matches!(url.host_str(), Some(h) if h.eq_ignore_ascii_case("live"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
        || (url.path() != "" && url.path() != "/")
    {
        return None;
    }
    let mut path_param: Option<String> = None;
    for (key, value) in url.query_pairs() {
        if key != "path" || path_param.is_some() {
            return None;
        }
        path_param = Some(value.into_owned());
    }
    let path = path_param?;
    if !crate::mobile_system_notification::valid_deep_link_path(&path) {
        return None;
    }
    Some(path)
}

#[cfg(target_os = "ios")]
#[no_mangle]
pub extern "C" fn alook_mobile_push_prepare_launch() {
    tauri_plugin_mobile_push::install_early_delegate();
}

#[cfg(test)]
mod tests {
    use super::parse_live_deep_link_url;

    #[test]
    fn parses_valid_live_deep_links_and_rejects_untrusted_shapes() {
        let valid = url::Url::parse("ai.alook://live?path=%2Fc%2Fchannels%2Fsrv_1%2Fch_2%3Fseq%3D42").unwrap();
        assert_eq!(
            parse_live_deep_link_url(&valid).as_deref(),
            Some("/c/channels/srv_1/ch_2?seq=42")
        );
        let bots = url::Url::parse("ai.alook://live?path=%2Fc%2Fme%2Fbots").unwrap();
        assert_eq!(parse_live_deep_link_url(&bots).as_deref(), Some("/c/me/bots"));
        let panel = url::Url::parse("ai.alook://live?path=%2Fc%2Fme%3Fpanel%3Dtasks").unwrap();
        assert_eq!(
            parse_live_deep_link_url(&panel).as_deref(),
            Some("/c/me?panel=tasks")
        );

        for raw in [
            "https://alook.ai/live?path=%2Fc%2Fme%2Fbots",
            "ai.alook://other?path=%2Fc%2Fme%2Fbots",
            "ai.alook://user@live?path=%2Fc%2Fme%2Fbots",
            "ai.alook://live/extra?path=%2Fc%2Fme%2Fbots",
            "ai.alook://live?path=%2Fc%2Fme%2Fbots#frag",
            "ai.alook://live?path=%2Fc%2Fme%2Fbots&x=1",
            "ai.alook://live?path=%2F%2Fevil.example%2Fc%2Fme%2Fbots",
            "ai.alook://live?path=%2Fc%2Fme%2F..%2Fadmin",
            "ai.alook://live?path=%2Fc%2Fme",
            "ai.alook://live?path=%2Fc%2Fme%3Fpanel%3Dunknown",
            "ai.alook://live?path=%2Fc%2Fme%3Fpanel%3Dtasks%26x%3D1",
            "ai.alook://live?path=%2Fc%2Fme%3Fpanel%3Dtasks%7Cpipe",
        ] {
            let parsed = url::Url::parse(raw).unwrap();
            assert_eq!(parse_live_deep_link_url(&parsed), None, "expected reject: {raw}");
        }
    }
}
