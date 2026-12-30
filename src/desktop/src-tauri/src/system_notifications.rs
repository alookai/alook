use crate::current_listener::CurrentListener;
use crate::native_command_guard::guard;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_store::{Store, StoreExt};

const RECORD_VERSION: u8 = 1;
const MAX_RECENT: usize = 256;
const MAX_PENDING_ACTIVATIONS: usize = 32;
#[cfg(target_os = "linux")]
const MAX_LINUX_HANDLES: usize = 128;
const ACTIVATION_SCHEME: &str = "ai.alook.desktop";
const ACTIVATION_HOST: &str = "notification";
const ACTIVATION_PATH: &str = "/open";

pub(crate) fn notification_diagnostics_enabled(app: &AppHandle) -> bool {
    cfg!(all(target_os = "macos", debug_assertions))
        && notification_diagnostic_identity_allowed(
            &app.config().identifier,
            std::env::var("ALOOK_NOTIFICATION_DIAGNOSTICS")
                .ok()
                .as_deref(),
        )
}

fn notification_diagnostic_identity_allowed(identifier: &str, switch: Option<&str>) -> bool {
    identifier == "ai.alook.desktop.qa.madox.notification208" && switch == Some("208")
}

macro_rules! notification_diagnostic {
    ($enabled:expr, $stage:expr, $data:expr) => {
        if $enabled {
            use std::io::Write;
            let time = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|value| value.as_millis());
            let _ = writeln!(std::io::stderr().lock(), "ALOOK208 {}",
                serde_json::json!({ "stage": $stage, "timeMs": time, "data": $data }));
        }
    };
}

#[cfg(all(target_os = "macos", debug_assertions))]
pub(crate) fn diagnose_qa_startup(
    app: &AppHandle,
    phase: &str,
    window: &str,
    result: serde_json::Value,
) {
    notification_diagnostic!(
        notification_diagnostics_enabled(app),
        "native_startup",
        serde_json::json!({
            "phase": phase,
            "window": window,
            "pid": std::process::id(),
            "result": result,
        })
    );
}

#[cfg(any(test, all(target_os = "macos", debug_assertions)))]
fn sanitized_startup_url(mut url: url::Url) -> Result<String, &'static str> {
    url.set_query(None);
    url.set_fragment(None);
    if url.password().is_some() {
        url.set_password(None)
            .map_err(|_| "password_sanitization_failed")?;
    }
    if !url.username().is_empty() {
        url.set_username("")
            .map_err(|_| "username_sanitization_failed")?;
    }
    Ok(url.to_string())
}

#[cfg(all(target_os = "macos", debug_assertions))]
pub(crate) fn diagnose_qa_main_snapshot(window: &WebviewWindow) {
    if !notification_diagnostics_enabled(window.app_handle()) {
        return;
    }
    let visible = window.is_visible();
    diagnose_qa_startup(
        window.app_handle(),
        "main_visible_return",
        window.label(),
        match visible {
            Ok(value) => serde_json::json!({ "status": "ok", "visible": value }),
            Err(error) => serde_json::json!({ "status": "error", "error": error.to_string() }),
        },
    );
    let url = window.url();
    diagnose_qa_startup(
        window.app_handle(),
        "main_url_return",
        window.label(),
        match url {
            Ok(value) => match sanitized_startup_url(value) {
                Ok(value) => serde_json::json!({ "status": "ok", "url": value }),
                Err(error) => serde_json::json!({ "status": "sanitization_error", "error": error }),
            },
            Err(error) => serde_json::json!({ "status": "error", "error": error.to_string() }),
        },
    );
}

#[cfg(all(target_os = "macos", debug_assertions))]
fn log_qa_store_identity(
    window: &str,
    identifier: Option<String>,
    read_time_ms: Option<u128>,
    error: Option<String>,
) {
    notification_diagnostic!(
        true,
        "native_store_identity",
        serde_json::json!({
            "window": window,
            "pid": std::process::id(),
            "identifier": identifier,
            "readTimeMs": read_time_ms,
            "error": error,
        })
    );
}

#[cfg(all(target_os = "macos", debug_assertions))]
pub(crate) fn diagnose_qa_store(window: &WebviewWindow) {
    use objc2::MainThreadMarker;
    use objc2_web_kit::WKWebView;

    if !notification_diagnostics_enabled(window.app_handle()) {
        return;
    }
    let label = window.label().to_owned();
    if !objc2::available!(macos = 14.0) {
        log_qa_store_identity(&label, None, None, Some("macos_14_required".into()));
        return;
    }
    let callback_label = label.clone();
    if let Err(error) = window.with_webview(move |platform| {
        if MainThreadMarker::new().is_none() {
            log_qa_store_identity(&callback_label, None, None, Some("not_main_thread".into()));
            return;
        }
        let Some(webview) = (unsafe { platform.inner().cast::<WKWebView>().as_ref() }) else {
            log_qa_store_identity(
                &callback_label,
                None,
                None,
                Some("webview_unavailable".into()),
            );
            return;
        };
        let identifier = unsafe { webview.configuration().websiteDataStore().identifier() }
            .map(|value| value.UUIDString().to_string());
        let read_time_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|value| value.as_millis());
        let error = read_time_ms
            .is_none()
            .then(|| "read_clock_unavailable".into());
        log_qa_store_identity(&callback_label, identifier, read_time_ms, error);
    }) {
        log_qa_store_identity(&label, None, None, Some(error.to_string()));
    }
}
#[cfg(windows)]
const WINDOWS_APP_ID: &str = "ai.alook.desktop";
#[cfg(windows)]
const WINDOWS_NOTIFICATION_GROUP: &str = "messages";
#[cfg(any(windows, test))]
const WINDOWS_AUMID_REG_SUBKEY: &str = r"Software\Classes\AppUserModelId\ai.alook.desktop";
#[cfg(any(windows, test))]
const WINDOWS_AUMID_DISPLAY_NAME: &str = "Alook";
#[cfg(any(windows, test))]
const MAX_WINDOWS_TOAST_HANDLES: usize = 64;
#[cfg(target_os = "macos")]
const MACOS_AUTH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
#[cfg(target_os = "macos")]
const MACOS_OP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
#[cfg(any(target_os = "macos", test))]
const MACOS_AUTH_GRANTED_TTL: std::time::Duration = std::time::Duration::from_secs(60);
#[cfg(any(target_os = "macos", test))]
const MACOS_AUTH_DENIED_TTL: std::time::Duration = std::time::Duration::from_secs(5);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum NotificationTarget {
    Server {
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        seq: u64,
    },
    Dm {
        #[serde(rename = "channelId")]
        channel_id: String,
        #[serde(rename = "messageId")]
        message_id: String,
        seq: u64,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum NotificationConversation {
    Server {
        #[serde(rename = "serverId")]
        server_id: String,
        #[serde(rename = "channelId")]
        channel_id: String,
    },
    Dm {
        #[serde(rename = "channelId")]
        channel_id: String,
    },
}

impl NotificationConversation {
    fn valid(&self) -> bool {
        match self {
            Self::Server {
                server_id,
                channel_id,
            } => valid_id(server_id) && valid_id(channel_id),
            Self::Dm { channel_id } => valid_id(channel_id),
        }
    }

    fn matches(&self, target: &NotificationTarget) -> bool {
        match (self, target) {
            (
                Self::Server {
                    server_id,
                    channel_id,
                },
                NotificationTarget::Server {
                    server_id: target_server,
                    channel_id: target_channel,
                    ..
                },
            ) => server_id == target_server && channel_id == target_channel,
            (
                Self::Dm { channel_id },
                NotificationTarget::Dm {
                    channel_id: target_channel,
                    ..
                },
            ) => channel_id == target_channel,
            _ => false,
        }
    }
}

impl NotificationTarget {
    #[cfg(any(target_os = "macos", test))]
    fn channel_id(&self) -> &str {
        match self {
            Self::Server { channel_id, .. } | Self::Dm { channel_id, .. } => channel_id,
        }
    }

    #[cfg(any(windows, test))]
    fn conversation(&self) -> NotificationConversation {
        match self {
            Self::Server {
                server_id,
                channel_id,
                ..
            } => NotificationConversation::Server {
                server_id: server_id.clone(),
                channel_id: channel_id.clone(),
            },
            Self::Dm { channel_id, .. } => NotificationConversation::Dm {
                channel_id: channel_id.clone(),
            },
        }
    }

    fn message_id(&self) -> &str {
        match self {
            Self::Server { message_id, .. } | Self::Dm { message_id, .. } => message_id,
        }
    }

    fn valid(&self) -> bool {
        match self {
            Self::Server {
                server_id,
                channel_id,
                message_id,
                seq,
            } => valid_id(server_id) && valid_id(channel_id) && valid_id(message_id) && *seq > 0,
            Self::Dm {
                channel_id,
                message_id,
                seq,
            } => valid_id(channel_id) && valid_id(message_id) && *seq > 0,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationCandidate {
    viewer_user_id: String,
    title: String,
    body: String,
    target: NotificationTarget,
}

impl NotificationCandidate {
    fn valid(&self) -> bool {
        valid_id(&self.viewer_user_id)
            && !self.title.trim().is_empty()
            && self.title.chars().count() <= 256
            && !self.body.trim().is_empty()
            && self.body.chars().count() <= 512
            && self.target.valid()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationActivation {
    notification_id: String,
    viewer_user_id: String,
    target: NotificationTarget,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecentNotification {
    notification_id: String,
    viewer_user_id: String,
    message_id: String,
    target: NotificationTarget,
    activated: bool,
    #[serde(default)]
    dismissed: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotificationRecord {
    version: u8,
    recent: Vec<RecentNotification>,
    #[serde(default)]
    pending_activations: Vec<NotificationActivation>,
}

impl NotificationRecord {
    fn new() -> Self {
        Self {
            version: RECORD_VERSION,
            recent: Vec::new(),
            pending_activations: Vec::new(),
        }
    }

    fn restore(value: serde_json::Value) -> Result<Self, &'static str> {
        let record: Self = serde_json::from_value(value).map_err(|_| "store_invalid")?;
        if record.version != RECORD_VERSION
            || record.recent.len() > MAX_RECENT
            || record.pending_activations.len() > MAX_PENDING_ACTIVATIONS
            || record.recent.iter().any(|item| {
                !valid_notification_id(&item.notification_id)
                    || !valid_id(&item.viewer_user_id)
                    || !valid_id(&item.message_id)
                    || item.message_id != item.target.message_id()
                    || !item.target.valid()
            })
            || record.pending_activations.iter().any(|item| {
                !valid_notification_id(&item.notification_id)
                    || !valid_id(&item.viewer_user_id)
                    || !item.target.valid()
            })
        {
            return Err("store_invalid");
        }
        Ok(record)
    }

    fn claim(&mut self, candidate: &NotificationCandidate) -> Option<String> {
        if !candidate.valid() {
            return None;
        }
        let notification_id =
            deterministic_notification_id(&candidate.viewer_user_id, candidate.target.message_id());
        if self.recent.iter().any(|item| {
            item.notification_id == notification_id
                || (item.viewer_user_id == candidate.viewer_user_id
                    && item.message_id == candidate.target.message_id())
        }) {
            return None;
        }
        self.recent.push(RecentNotification {
            notification_id: notification_id.clone(),
            viewer_user_id: candidate.viewer_user_id.clone(),
            message_id: candidate.target.message_id().to_string(),
            target: candidate.target.clone(),
            activated: false,
            dismissed: false,
        });
        if self.recent.len() > MAX_RECENT {
            self.recent.drain(0..self.recent.len() - MAX_RECENT);
        }
        Some(notification_id)
    }

    fn rollback(&mut self, notification_id: &str) {
        self.recent
            .retain(|item| item.notification_id != notification_id);
        self.pending_activations
            .retain(|item| item.notification_id != notification_id);
    }

    fn activate(&mut self, notification_id: &str) -> Option<NotificationActivation> {
        let item = self
            .recent
            .iter()
            .find(|item| item.notification_id == notification_id)?;
        let activation = NotificationActivation {
            notification_id: item.notification_id.clone(),
            viewer_user_id: item.viewer_user_id.clone(),
            target: item.target.clone(),
        };
        self.enqueue_activation(activation)
    }

    fn enqueue_activation(
        &mut self,
        activation: NotificationActivation,
    ) -> Option<NotificationActivation> {
        if !valid_notification_id(&activation.notification_id)
            || !valid_id(&activation.viewer_user_id)
            || !activation.target.valid()
        {
            return None;
        }
        if !self
            .pending_activations
            .iter()
            .any(|pending| pending.notification_id == activation.notification_id)
        {
            self.pending_activations.push(activation.clone());
            if self.pending_activations.len() > MAX_PENDING_ACTIVATIONS {
                let overflow = self.pending_activations.len() - MAX_PENDING_ACTIVATIONS;
                self.pending_activations.drain(0..overflow);
            }
        }
        Some(activation)
    }

    fn peek_activation(&self) -> Option<NotificationActivation> {
        self.pending_activations.first().cloned()
    }

    fn ack_activation(&mut self, notification_id: &str) -> bool {
        let before = self.pending_activations.len();
        self.pending_activations
            .retain(|item| item.notification_id != notification_id);
        let removed = self.pending_activations.len() != before;
        let mut marked = false;
        if let Some(item) = self
            .recent
            .iter_mut()
            .find(|item| item.notification_id == notification_id && !item.activated)
        {
            item.activated = true;
            marked = true;
        }
        removed || marked
    }

    #[cfg(target_os = "macos")]
    fn has_notification(&self, notification_id: &str) -> bool {
        self.recent
            .iter()
            .any(|item| item.notification_id == notification_id)
    }

    #[cfg(any(target_os = "macos", test))]
    fn presentation_identity(&self, notification_id: &str) -> Option<(String, String)> {
        self.recent
            .iter()
            .find(|item| item.notification_id == notification_id)
            .map(|item| {
                (
                    item.viewer_user_id.clone(),
                    item.target.channel_id().to_string(),
                )
            })
    }

    fn notification_ids(
        &self,
        viewer_user_id: &str,
        conversation: &NotificationConversation,
    ) -> Vec<String> {
        self.recent
            .iter()
            .filter(|item| {
                !item.dismissed
                    && item.viewer_user_id == viewer_user_id
                    && conversation.matches(&item.target)
            })
            .map(|item| item.notification_id.clone())
            .collect()
    }

    fn notification_ids_for_viewer(&self, viewer_user_id: &str) -> Vec<String> {
        self.recent
            .iter()
            .filter(|item| !item.dismissed && item.viewer_user_id == viewer_user_id)
            .map(|item| item.notification_id.clone())
            .collect()
    }

    fn pending_activation_ids_for_viewer(&self, viewer_user_id: &str) -> Vec<String> {
        self.pending_activations
            .iter()
            .filter(|item| item.viewer_user_id == viewer_user_id)
            .map(|item| item.notification_id.clone())
            .collect()
    }

    fn clear_viewer_pending_ids(&mut self, viewer_user_id: &str, snapshot_ids: &[String]) {
        self.pending_activations.retain(|item| {
            item.viewer_user_id != viewer_user_id
                || !snapshot_ids.contains(&item.notification_id)
        });
    }

    fn complete_dismissals(&mut self, notification_ids: &[String]) {
        for item in &mut self.recent {
            if notification_ids.contains(&item.notification_id) {
                item.dismissed = true;
            }
        }
    }
}

pub struct DesktopSystemNotificationState {
    record: Mutex<NotificationRecord>,
    store: Arc<Store<tauri::Wry>>,
    notifications: Mutex<CurrentListener<Channel<()>>>,
}

fn notification_state(
    window: &WebviewWindow,
) -> Result<tauri::State<'_, DesktopSystemNotificationState>, &'static str> {
    window
        .app_handle()
        .try_state::<DesktopSystemNotificationState>()
        .ok_or("store_unavailable")
}

impl DesktopSystemNotificationState {
    fn transact<T>(
        &self,
        action: impl FnOnce(&mut NotificationRecord) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let mut current = self.record.lock().map_err(|_| "store_unavailable")?;
        let mut next = current.clone();
        let result = action(&mut next)?;
        self.store.set(
            "record",
            serde_json::to_value(&next).map_err(|_| "store_unavailable")?,
        );
        if self.store.save().is_err() {
            self.store.set(
                "record",
                serde_json::to_value(&*current).map_err(|_| "store_unavailable")?,
            );
            return Err("store_unavailable");
        }
        *current = next;
        Ok(result)
    }

    fn notify(&self) {
        if let Ok(mut listeners) = self.notifications.lock() {
            listeners.notify(|channel| channel.send(()).is_ok());
        }
    }
}

fn valid_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_notification_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn deterministic_notification_id(viewer_user_id: &str, message_id: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"alook:desktop-notification:v1\0");
    digest.update(viewer_user_id.as_bytes());
    digest.update(b"\0");
    digest.update(message_id.as_bytes());
    let mut bytes: [u8; 16] = digest.finalize()[..16].try_into().expect("fixed digest");
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

fn activation_id_from_url(url: &url::Url) -> Option<String> {
    if url.scheme() != ACTIVATION_SCHEME
        || url.host_str() != Some(ACTIVATION_HOST)
        || url.path() != ACTIVATION_PATH
        || url.username() != ""
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut pairs = url.query_pairs();
    let (key, value) = pairs.next()?;
    if key != "id" || pairs.next().is_some() || !valid_notification_id(&value) {
        return None;
    }
    Some(value.into_owned())
}

#[cfg(any(target_os = "macos", test))]
fn macos_user_info_fields(
    notification_id: &str,
    viewer_user_id: &str,
    target: &NotificationTarget,
) -> Vec<(&'static str, String)> {
    let mut fields = vec![
        ("notificationId", notification_id.to_string()),
        ("viewerUserId", viewer_user_id.to_string()),
    ];
    match target {
        NotificationTarget::Server {
            server_id,
            channel_id,
            message_id,
            seq,
        } => {
            fields.push(("kind", "server".to_string()));
            fields.push(("serverId", server_id.clone()));
            fields.push(("channelId", channel_id.clone()));
            fields.push(("messageId", message_id.clone()));
            fields.push(("seq", seq.to_string()));
        }
        NotificationTarget::Dm {
            channel_id,
            message_id,
            seq,
        } => {
            fields.push(("kind", "dm".to_string()));
            fields.push(("channelId", channel_id.clone()));
            fields.push(("messageId", message_id.clone()));
            fields.push(("seq", seq.to_string()));
        }
    }
    fields
}

#[cfg(any(target_os = "macos", test))]
fn macos_field<'a>(fields: &'a [(String, String)], key: &str) -> Option<&'a str> {
    fields
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, value)| value.as_str())
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_user_info_activation(
    fields: &[(String, String)],
) -> Option<NotificationActivation> {
    let notification_id = macos_field(fields, "notificationId")?;
    let viewer_user_id = macos_field(fields, "viewerUserId")?;
    let kind = macos_field(fields, "kind")?;
    let channel_id = macos_field(fields, "channelId")?;
    let message_id = macos_field(fields, "messageId")?;
    let seq = macos_field(fields, "seq")?.parse::<u64>().ok()?;
    let target = match kind {
        "server" => NotificationTarget::Server {
            server_id: macos_field(fields, "serverId")?.to_string(),
            channel_id: channel_id.to_string(),
            message_id: message_id.to_string(),
            seq,
        },
        "dm" => NotificationTarget::Dm {
            channel_id: channel_id.to_string(),
            message_id: message_id.to_string(),
            seq,
        },
        _ => return None,
    };
    if !valid_notification_id(notification_id)
        || !valid_id(viewer_user_id)
        || !target.valid()
    {
        return None;
    }
    Some(NotificationActivation {
        notification_id: notification_id.to_lowercase(),
        viewer_user_id: viewer_user_id.to_string(),
        target,
    })
}

#[cfg(any(target_os = "macos", test))]
fn macos_user_info_presentation_identity(
    fields: &[(String, String)],
) -> Option<(String, String)> {
    let activation = parse_macos_user_info_activation(fields)?;
    Some((
        activation.viewer_user_id,
        activation.target.channel_id().to_string(),
    ))
}

#[cfg(any(target_os = "macos", test))]
fn merge_unique_ids(mut primary: Vec<String>, secondary: Vec<String>) -> Vec<String> {
    for id in secondary {
        if !primary.contains(&id) {
            primary.push(id);
        }
    }
    primary
}

#[cfg(any(windows, test))]
fn short_hash_12(domain: &[u8], parts: &[&str]) -> String {
    let mut digest = Sha256::new();
    digest.update(domain);
    for part in parts {
        digest.update(b"\0");
        digest.update(part.as_bytes());
    }
    let bytes = digest.finalize();
    format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]
    )
}

#[cfg(any(windows, test))]
fn windows_viewer_group_prefix(viewer_user_id: &str) -> String {
    format!("a1:{}:", short_hash_12(b"alook:win-viewer:v1", &[viewer_user_id]))
}

#[cfg(any(windows, test))]
fn windows_conversation_group(
    viewer_user_id: &str,
    conversation: &NotificationConversation,
) -> String {
    let conv_hash = match conversation {
        NotificationConversation::Server {
            server_id,
            channel_id,
        } => short_hash_12(b"alook:win-conv:v1", &["server", server_id, channel_id]),
        NotificationConversation::Dm { channel_id } => {
            short_hash_12(b"alook:win-conv:v1", &["dm", channel_id])
        }
    };
    format!("{}{}", windows_viewer_group_prefix(viewer_user_id), conv_hash)
}

#[cfg(any(windows, test))]
fn windows_group_matches_viewer(group: &str, viewer_user_id: &str) -> bool {
    group.starts_with(&windows_viewer_group_prefix(viewer_user_id))
}

fn activate(app: &AppHandle, notification_id: &str) {
    activate_with_fallback(app, notification_id, None);
}

fn activate_with_fallback(
    app: &AppHandle,
    notification_id: &str,
    fallback: Option<NotificationActivation>,
) {
    let Some(state) = app.try_state::<DesktopSystemNotificationState>() else {
        return;
    };
    let Ok(Some(_activation)) = state.transact(|record| {
        if let Some(existing) = record.activate(notification_id) {
            return Ok(Some(existing));
        }
        Ok(fallback.and_then(|value| record.enqueue_activation(value)))
    }) else {
        return;
    };
    crate::commands::show_main_window(app);
    crate::native_telemetry::report_notification_pipeline("tap", "ok", None);
    state.notify();
}

fn intake(app: &AppHandle, url: &url::Url) {
    if let Some(notification_id) = activation_id_from_url(url) {
        activate(app, &notification_id);
    }
}

pub fn intake_args(app: &AppHandle, args: &[String]) {
    for url in args.iter().filter_map(|arg| url::Url::parse(arg).ok()) {
        intake(app, &url);
    }
}

pub fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let path = app
        .path()
        .app_data_dir()?
        .join("desktop-system-notifications.json");
    std::fs::create_dir_all(path.parent().ok_or("store_unavailable")?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .mode(0o600)
            .open(&path)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    let store = app.store_builder(path).disable_auto_save().build()?;
    let record = store
        .get("record")
        .and_then(|value| NotificationRecord::restore(value).ok())
        .unwrap_or_else(NotificationRecord::new);
    let state = DesktopSystemNotificationState {
        record: Mutex::new(record),
        store,
        notifications: Mutex::new(CurrentListener::default()),
    };
    state.transact(|_| Ok(()))?;
    app.manage(state);

    #[cfg(target_os = "macos")]
    install_macos_delegate(app);

    #[cfg(windows)]
    register_windows_aumid();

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
    Ok(())
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<DesktopSystemNotificationState>() {
        if let Ok(mut listeners) = state.notifications.lock() {
            listeners.retire();
        }
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum DisplayNotificationError {
    PermissionDenied,
    PermissionTimeout,
    PresentFailed(u64),
}

fn present_telemetry_outcome(
    result: Result<u64, DisplayNotificationError>,
) -> Option<(&'static str, u64)> {
    match result {
        Ok(elapsed_ms) => Some(("ok", elapsed_ms)),
        Err(DisplayNotificationError::PresentFailed(elapsed_ms)) => Some(("error", elapsed_ms)),
        Err(
            DisplayNotificationError::PermissionDenied
            | DisplayNotificationError::PermissionTimeout,
        ) => None,
    }
}

#[cfg(target_os = "macos")]
async fn display_notification_for_show(
    app: &AppHandle,
    notification_id: &str,
    candidate: &NotificationCandidate,
) -> Result<u64, DisplayNotificationError> {
    display_notification(app, notification_id, candidate).await
}

#[cfg(not(target_os = "macos"))]
async fn display_notification_for_show(
    app: &AppHandle,
    notification_id: &str,
    candidate: &NotificationCandidate,
) -> Result<u64, DisplayNotificationError> {
    let started = std::time::Instant::now();
    display_notification(app, notification_id, candidate)
        .await
        .map(|()| started.elapsed().as_millis() as u64)
        .map_err(|()| DisplayNotificationError::PresentFailed(started.elapsed().as_millis() as u64))
}

#[tauri::command]
pub async fn desktop_system_notification_show(
    window: WebviewWindow,
    candidate: NotificationCandidate,
) -> Result<(), &'static str> {
    let diagnostics = notification_diagnostics_enabled(window.app_handle());
    let guarded = guard(&window);
    notification_diagnostic!(
        diagnostics,
        "native.show.guard",
        serde_json::json!({"result": guarded})
    );
    guarded?;
    let state = notification_state(&window)?;
    let valid = candidate.valid();
    notification_diagnostic!(
        diagnostics,
        "native.show.payload",
        serde_json::json!({"valid": valid})
    );
    if !valid {
        return Err("notification_invalid");
    }
    let claimed = state.transact(|record| Ok(record.claim(&candidate)));
    notification_diagnostic!(
        diagnostics,
        "native.show.claim",
        serde_json::json!({
            "viewerUserId": candidate.viewer_user_id, "target": candidate.target, "result": claimed
        })
    );
    let Some(notification_id) = claimed? else {
        return Ok(());
    };
    let displayed =
        display_notification_for_show(window.app_handle(), &notification_id, &candidate).await;
    notification_diagnostic!(
        diagnostics,
        "native.show.return",
        serde_json::json!({
            "notificationId": notification_id, "result": displayed
        })
    );
    if let Some((outcome, duration_ms)) = present_telemetry_outcome(displayed) {
        crate::native_telemetry::report_notification_pipeline(
            "present",
            outcome,
            Some(duration_ms),
        );
    }
    if displayed.is_err() {
        let rolled_back = state.transact(|record| {
            record.rollback(&notification_id);
            Ok(())
        });
        notification_diagnostic!(
            diagnostics,
            "native.show.rollback",
            serde_json::json!({
                "notificationId": notification_id, "result": rolled_back
            })
        );
        rolled_back?;
        return Err("notification_unavailable");
    }
    #[cfg(any(windows, target_os = "linux"))]
    state.notify();
    Ok(())
}

#[tauri::command]
pub fn desktop_system_notification_listen(
    window: WebviewWindow,
    channel: Channel<()>,
) -> Result<u64, &'static str> {
    guard(&window)?;
    let state = notification_state(&window)?;
    let id = state
        .notifications
        .lock()
        .map_err(|_| "listener_unavailable")?
        .install(channel);
    Ok(id)
}

#[tauri::command]
pub fn desktop_system_notification_unlisten(
    window: WebviewWindow,
    registration_id: u64,
) -> Result<(), &'static str> {
    guard(&window)?;
    let state = notification_state(&window)?;
    state
        .notifications
        .lock()
        .map_err(|_| "listener_unavailable")?
        .remove(registration_id);
    Ok(())
}

#[tauri::command]
pub fn desktop_system_notification_peek_activation(
    window: WebviewWindow,
) -> Result<Option<NotificationActivation>, &'static str> {
    guard(&window)?;
    let state = notification_state(&window)?;
    let record = state.record.lock().map_err(|_| "activation_unavailable")?;
    Ok(record.peek_activation())
}

#[tauri::command]
pub fn desktop_system_notification_ack_activation(
    window: WebviewWindow,
    notification_id: String,
) -> Result<(), &'static str> {
    guard(&window)?;
    if !valid_notification_id(&notification_id) {
        return Err("notification_invalid");
    }
    let state = notification_state(&window)?;
    state.transact(|record| {
        record.ack_activation(&notification_id);
        Ok(())
    })
}

#[tauri::command]
pub async fn desktop_system_notification_dismiss(
    window: WebviewWindow,
    notification_id: String,
) -> Result<(), &'static str> {
    let diagnostics = notification_diagnostics_enabled(window.app_handle());
    let guarded = guard(&window);
    notification_diagnostic!(
        diagnostics,
        "native.id.guard",
        serde_json::json!({
            "notificationId": notification_id, "result": guarded
        })
    );
    guarded?;
    let state = notification_state(&window)?;
    let valid = valid_notification_id(&notification_id);
    notification_diagnostic!(
        diagnostics,
        "native.id.payload",
        serde_json::json!({"valid": valid})
    );
    if !valid {
        return Err("notification_invalid");
    }
    let started = std::time::Instant::now();
    dismiss_notifications_confirmed(&[notification_id.clone()], diagnostics)
        .await
        .map_err(|_| {
            crate::native_telemetry::report_notification_pipeline(
                "dismiss",
                "error",
                Some(started.elapsed().as_millis() as u64),
            );
            "notification_unavailable"
        })?;
    let completed = state.transact(|record| {
        record.complete_dismissals(&[notification_id]);
        Ok(())
    });
    notification_diagnostic!(
        diagnostics,
        "native.id.transact",
        serde_json::json!({"result": completed})
    );
    completed
}

#[tauri::command]
pub async fn desktop_system_notification_dismiss_conversation(
    window: WebviewWindow,
    viewer_user_id: String,
    target: NotificationConversation,
) -> Result<(), &'static str> {
    let diagnostics = notification_diagnostics_enabled(window.app_handle());
    let guarded = guard(&window);
    notification_diagnostic!(
        diagnostics,
        "native.conversation.guard",
        serde_json::json!({
            "viewerUserId": viewer_user_id, "target": target, "result": guarded
        })
    );
    guarded?;
    let state = notification_state(&window)?;
    let valid = valid_id(&viewer_user_id) && target.valid();
    notification_diagnostic!(
        diagnostics,
        "native.conversation.payload",
        serde_json::json!({"valid": valid})
    );
    if !valid {
        return Err("notification_invalid");
    }
    let record_ids = {
        let record = state.record.lock().map_err(|_| "store_unavailable")?;
        let ids = record.notification_ids(&viewer_user_id, &target);
        notification_diagnostic!(
            diagnostics,
            "native.conversation.mapping",
            serde_json::json!({
                "matchingRecords": record.recent.iter().filter(|item| item.viewer_user_id == viewer_user_id
                    && target.matches(&item.target)).collect::<Vec<_>>()
            })
        );
        ids
    };
    let started = std::time::Instant::now();
    let notification_ids = dismiss_conversation_os(
        &viewer_user_id,
        &target,
        record_ids,
        diagnostics,
    )
    .await
    .map_err(|_| {
        crate::native_telemetry::report_notification_pipeline(
            "dismiss",
            "error",
            Some(started.elapsed().as_millis() as u64),
        );
        "notification_unavailable"
    })?;
    notification_diagnostic!(
        diagnostics,
        "native.conversation.select",
        serde_json::json!({
            "viewerUserId": viewer_user_id, "target": target, "notificationIds": notification_ids
        })
    );
    if notification_ids.is_empty() {
        return Ok(());
    }
    let completed = state.transact(|record| {
        record.complete_dismissals(&notification_ids);
        Ok(())
    });
    notification_diagnostic!(
        diagnostics,
        "native.conversation.transact",
        serde_json::json!({
            "notificationIds": notification_ids, "result": completed
        })
    );
    completed
}

#[tauri::command]
pub async fn desktop_system_notification_clear_viewer(
    window: WebviewWindow,
    viewer_user_id: String,
) -> Result<(), &'static str> {
    let diagnostics = notification_diagnostics_enabled(window.app_handle());
    guard(&window)?;
    if !valid_id(&viewer_user_id) {
        return Err("notification_invalid");
    }
    let state = notification_state(&window)?;
    let (record_ids, pending_ids) = {
        let record = state.record.lock().map_err(|_| "store_unavailable")?;
        (
            record.notification_ids_for_viewer(&viewer_user_id),
            record.pending_activation_ids_for_viewer(&viewer_user_id),
        )
    };
    let notification_ids = clear_viewer_os(&viewer_user_id, record_ids, diagnostics)
        .await
        .map_err(|_| "notification_unavailable")?;
    state.transact(|record| {
        if !notification_ids.is_empty() {
            record.complete_dismissals(&notification_ids);
        }
        record.clear_viewer_pending_ids(&viewer_user_id, &pending_ids);
        Ok(())
    })
}

#[cfg(any(target_os = "macos", test))]
fn macos_has_app_bundle_identity(
    bundle_path: Option<&std::path::Path>,
    bundle_id: Option<&str>,
) -> bool {
    let has_id = bundle_id.is_some_and(|id| !id.trim().is_empty());
    let is_app = bundle_path.is_some_and(|path| {
        path.extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    });
    has_id && is_app
}

#[cfg(target_os = "macos")]
fn macos_notification_center_available() -> bool {
    static AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        let bundle = objc2_foundation::NSBundle::mainBundle();
        let id = bundle.bundleIdentifier().map(|value| value.to_string());
        let path = bundle
            .bundleURL()
            .path()
            .map(|value| std::path::PathBuf::from(value.to_string()));
        macos_has_app_bundle_identity(path.as_deref(), id.as_deref())
    })
}

#[cfg(any(target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MacosAuthCacheEntry {
    granted: bool,
    recorded_at: std::time::Instant,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Default)]
struct MacosAuthCache {
    entry: Option<MacosAuthCacheEntry>,
}

#[cfg(any(target_os = "macos", test))]
impl MacosAuthCache {
    fn check(&self, now: std::time::Instant) -> Option<bool> {
        let entry = self.entry?;
        let ttl = if entry.granted {
            MACOS_AUTH_GRANTED_TTL
        } else {
            MACOS_AUTH_DENIED_TTL
        };
        (now.saturating_duration_since(entry.recorded_at) < ttl).then_some(entry.granted)
    }

    fn record(&mut self, granted: bool, now: std::time::Instant) {
        self.entry = Some(MacosAuthCacheEntry {
            granted,
            recorded_at: now,
        });
    }

    fn invalidate(&mut self) {
        self.entry = None;
    }
}

#[cfg(target_os = "macos")]
fn macos_auth_cache() -> &'static Mutex<MacosAuthCache> {
    static CACHE: std::sync::OnceLock<Mutex<MacosAuthCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(MacosAuthCache::default()))
}

#[cfg(target_os = "macos")]
async fn wait_for_macos_oneshot<T>(
    receiver: tokio::sync::oneshot::Receiver<T>,
    limit: std::time::Duration,
) -> Result<T, ()> {
    tokio::time::timeout(limit, receiver)
        .await
        .map_err(|_| ())?
        .map_err(|_| ())
}

#[cfg(target_os = "macos")]
async fn notification_diagnostic_pending(stage: &'static str) {
    use block2::RcBlock;
    use objc2_foundation::NSArray;
    use objc2_user_notifications::{UNNotificationRequest, UNUserNotificationCenter};
    use std::ptr::NonNull;

    if !macos_notification_center_available() {
        return;
    }
    let receiver = {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let completion = RcBlock::new(move |requests: NonNull<NSArray<UNNotificationRequest>>| {
            let ids = unsafe { requests.as_ref() }
                .iter()
                .map(|request| request.identifier().to_string())
                .collect::<Vec<_>>();
            notification_diagnostic!(true, stage, serde_json::json!({"pendingIds": ids}));
            if let Some(tx) = sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(Ok(()));
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getPendingNotificationRequestsWithCompletionHandler(&completion);
        receiver
    };
    let result = wait_for_macos_oneshot(receiver, MACOS_OP_TIMEOUT)
        .await
        .and_then(|inner| inner);
    notification_diagnostic!(
        true,
        "os.pending.wait",
        serde_json::json!({"stage": stage, "result": result})
    );
}

#[cfg(target_os = "macos")]
fn extract_macos_user_info_fields(
    content: &objc2_user_notifications::UNNotificationContent,
) -> Vec<(String, String)> {
    use objc2_foundation::NSString;

    let dict = content.userInfo();
    let mut fields = Vec::new();
    for key in [
        "notificationId",
        "viewerUserId",
        "kind",
        "serverId",
        "channelId",
        "messageId",
        "seq",
    ] {
        let ns_key = NSString::from_str(key);
        if let Some(value) = dict.objectForKey(&ns_key) {
            if let Some(text) = value.downcast_ref::<NSString>() {
                fields.push((key.to_string(), text.to_string()));
            }
        }
    }
    fields
}

#[cfg(target_os = "macos")]
async fn macos_os_matching_ids<F>(matches: F) -> Result<Vec<String>, ()>
where
    F: Fn(&[(String, String)]) -> bool + Send + Sync + 'static,
{
    use block2::RcBlock;
    use objc2_foundation::NSArray;
    use objc2_user_notifications::{
        UNNotification, UNNotificationRequest, UNUserNotificationCenter,
    };
    use std::ptr::NonNull;

    if !macos_notification_center_available() {
        return Ok(Vec::new());
    }
    let predicate = Arc::new(matches);
    let delivered_pred = predicate.clone();
    let delivered_rx = {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let completion = RcBlock::new(move |notifications: NonNull<NSArray<UNNotification>>| {
            let mut ids = Vec::new();
            for notification in unsafe { notifications.as_ref() }.iter() {
                let request = notification.request();
                let fields = extract_macos_user_info_fields(&request.content());
                if delivered_pred(&fields) {
                    ids.push(request.identifier().to_string());
                }
            }
            if let Some(tx) = sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(ids);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getDeliveredNotificationsWithCompletionHandler(&completion);
        receiver
    };
    let pending_rx = {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let completion = RcBlock::new(move |requests: NonNull<NSArray<UNNotificationRequest>>| {
            let mut ids = Vec::new();
            for request in unsafe { requests.as_ref() }.iter() {
                let fields = extract_macos_user_info_fields(&request.content());
                if predicate(&fields) {
                    ids.push(request.identifier().to_string());
                }
            }
            if let Some(tx) = sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(ids);
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .getPendingNotificationRequestsWithCompletionHandler(&completion);
        receiver
    };
    let delivered = wait_for_macos_oneshot(delivered_rx, MACOS_OP_TIMEOUT).await?;
    let pending = wait_for_macos_oneshot(pending_rx, MACOS_OP_TIMEOUT).await?;
    Ok(merge_unique_ids(delivered, pending))
}

#[cfg(target_os = "macos")]
async fn dismiss_conversation_os(
    viewer_user_id: &str,
    conversation: &NotificationConversation,
    record_ids: Vec<String>,
    diagnostics: bool,
) -> Result<Vec<String>, ()> {
    let viewer = viewer_user_id.to_string();
    let target = conversation.clone();
    let os_ids = macos_os_matching_ids(move |fields| {
        parse_macos_user_info_activation(fields).is_some_and(|activation| {
            activation.viewer_user_id == viewer && target.matches(&activation.target)
        })
    })
    .await
    .unwrap_or_default();
    let ids = merge_unique_ids(os_ids, record_ids);
    if !ids.is_empty() {
        dismiss_notifications_confirmed(&ids, diagnostics).await?;
    }
    Ok(ids)
}

#[cfg(target_os = "macos")]
async fn clear_viewer_os(
    viewer_user_id: &str,
    record_ids: Vec<String>,
    diagnostics: bool,
) -> Result<Vec<String>, ()> {
    let viewer = viewer_user_id.to_string();
    let os_ids = macos_os_matching_ids(move |fields| {
        parse_macos_user_info_activation(fields)
            .is_some_and(|activation| activation.viewer_user_id == viewer)
    })
    .await
    .unwrap_or_default();
    let ids = merge_unique_ids(os_ids, record_ids);
    if !ids.is_empty() {
        dismiss_notifications_confirmed(&ids, diagnostics).await?;
    }
    Ok(ids)
}

#[cfg(target_os = "macos")]
async fn dismiss_notifications_confirmed(
    notification_ids: &[String],
    diagnostics: bool,
) -> Result<(), ()> {
    use objc2_foundation::{NSArray, NSString};
    use objc2_user_notifications::UNUserNotificationCenter;

    if !macos_notification_center_available() {
        return Ok(());
    }
    if diagnostics {
        notification_diagnostic_pending("os.pending.before").await;
    }
    {
        let identifiers = notification_ids
            .iter()
            .map(|value| NSString::from_str(value))
            .collect::<Vec<_>>();
        let identifier_refs = identifiers.iter().map(|value| &**value).collect::<Vec<_>>();
        let ns_identifiers = NSArray::from_slice(&identifier_refs);
        let center = UNUserNotificationCenter::currentNotificationCenter();
        notification_diagnostic!(
            diagnostics,
            "os.removeDelivered.call",
            serde_json::json!({"notificationIds": notification_ids})
        );
        center.removePendingNotificationRequestsWithIdentifiers(&ns_identifiers);
        center.removeDeliveredNotificationsWithIdentifiers(&ns_identifiers);
    }
    if diagnostics {
        notification_diagnostic_pending("os.pending.after").await;
    }
    Ok(())
}

#[cfg(windows)]
fn dismiss_notifications_with_history(
    history: &windows::UI::Notifications::ToastNotificationHistory,
    notification_ids: &[String],
) {
    use windows::core::HSTRING;

    if let Ok(delivered) = history.GetHistoryWithId(&HSTRING::from(WINDOWS_APP_ID)) {
        if let Ok(size) = delivered.Size() {
            for index in 0..size {
                if let Ok(toast) = delivered.GetAt(index) {
                    if let (Ok(tag), Ok(group)) = (toast.Tag(), toast.Group()) {
                        if notification_ids.contains(&tag.to_string()) {
                            let _ = history.RemoveGroupedTagWithId(
                                &tag,
                                &group,
                                &HSTRING::from(WINDOWS_APP_ID),
                            );
                        }
                    }
                }
            }
        }
    }
    for notification_id in notification_ids {
        let _ = history.RemoveGroupedTagWithId(
            &HSTRING::from(notification_id.as_str()),
            &HSTRING::from(WINDOWS_NOTIFICATION_GROUP),
            &HSTRING::from(WINDOWS_APP_ID),
        );
    }
}

#[cfg(windows)]
async fn dismiss_conversation_os(
    viewer_user_id: &str,
    conversation: &NotificationConversation,
    record_ids: Vec<String>,
    _diagnostics: bool,
) -> Result<Vec<String>, ()> {
    use windows::core::HSTRING;
    use windows::UI::Notifications::ToastNotificationManager;

    if let Ok(mut toasts) = windows_toasts().lock() {
        toasts.remove_where(|id, entry| {
            (entry.viewer_user_id == viewer_user_id && entry.conversation == *conversation)
                || record_ids.iter().any(|candidate| candidate == id)
        });
    }
    let history = ToastNotificationManager::History().map_err(|_| ())?;
    let group = windows_conversation_group(viewer_user_id, conversation);
    let _ = history.RemoveGroupWithId(
        &HSTRING::from(group.as_str()),
        &HSTRING::from(WINDOWS_APP_ID),
    );
    if !record_ids.is_empty() {
        dismiss_notifications_with_history(&history, &record_ids);
    }
    Ok(record_ids)
}

#[cfg(windows)]
async fn clear_viewer_os(
    viewer_user_id: &str,
    record_ids: Vec<String>,
    _diagnostics: bool,
) -> Result<Vec<String>, ()> {
    use windows::core::HSTRING;
    use windows::UI::Notifications::ToastNotificationManager;

    if let Ok(mut toasts) = windows_toasts().lock() {
        toasts.remove_where(|id, entry| {
            entry.viewer_user_id == viewer_user_id
                || record_ids.iter().any(|candidate| candidate == id)
        });
    }
    let history = ToastNotificationManager::History().map_err(|_| ())?;
    if let Ok(delivered) = history.GetHistoryWithId(&HSTRING::from(WINDOWS_APP_ID)) {
        if let Ok(size) = delivered.Size() {
            for index in 0..size {
                if let Ok(toast) = delivered.GetAt(index) {
                    if let (Ok(tag), Ok(group)) = (toast.Tag(), toast.Group()) {
                        let group_str = group.to_string();
                        if windows_group_matches_viewer(&group_str, viewer_user_id) {
                            let _ = history.RemoveGroupedTagWithId(
                                &tag,
                                &group,
                                &HSTRING::from(WINDOWS_APP_ID),
                            );
                        }
                    }
                }
            }
        }
    }
    if !record_ids.is_empty() {
        dismiss_notifications_with_history(&history, &record_ids);
    }
    Ok(record_ids)
}

#[cfg(windows)]
async fn dismiss_notifications_confirmed(
    notification_ids: &[String],
    _diagnostics: bool,
) -> Result<(), ()> {
    use windows::UI::Notifications::ToastNotificationManager;

    if let Ok(mut toasts) = windows_toasts().lock() {
        for notification_id in notification_ids {
            toasts.remove(notification_id);
        }
    }
    let history = ToastNotificationManager::History().map_err(|_| ())?;
    dismiss_notifications_with_history(&history, notification_ids);
    Ok(())
}

#[cfg(any(target_os = "linux", windows, test))]
struct BoundedHandleRegistry<H> {
    entries: Vec<(String, H)>,
    limit: usize,
}

#[cfg(any(target_os = "linux", windows, test))]
impl<H> BoundedHandleRegistry<H> {
    fn new(limit: usize) -> Self {
        Self {
            entries: Vec::new(),
            limit,
        }
    }

    fn insert(&mut self, notification_id: String, handle: H) -> Vec<H> {
        let mut evicted = Vec::new();
        let mut index = 0;
        while index < self.entries.len() {
            if self.entries[index].0 == notification_id {
                evicted.push(self.entries.remove(index).1);
            } else {
                index += 1;
            }
        }
        self.entries.push((notification_id, handle));
        while self.entries.len() > self.limit {
            evicted.push(self.entries.remove(0).1);
        }
        evicted
    }

    fn remove(&mut self, notification_id: &str) -> Option<H> {
        let position = self
            .entries
            .iter()
            .position(|(id, _)| id == notification_id)?;
        Some(self.entries.remove(position).1)
    }

    fn remove_where(&mut self, mut predicate: impl FnMut(&str, &H) -> bool) -> Vec<(String, H)> {
        let mut removed = Vec::new();
        let mut index = 0;
        while index < self.entries.len() {
            if predicate(&self.entries[index].0, &self.entries[index].1) {
                removed.push(self.entries.remove(index));
            } else {
                index += 1;
            }
        }
        removed
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(target_os = "linux")]
struct LinuxNotificationEntry {
    viewer_user_id: String,
    target: NotificationTarget,
    handle: Arc<notify_rust::NotificationHandle>,
    watcher: tauri::async_runtime::JoinHandle<()>,
}

#[cfg(target_os = "linux")]
fn linux_handles() -> &'static Mutex<BoundedHandleRegistry<LinuxNotificationEntry>> {
    static HANDLES: std::sync::OnceLock<Mutex<BoundedHandleRegistry<LinuxNotificationEntry>>> =
        std::sync::OnceLock::new();
    HANDLES.get_or_init(|| Mutex::new(BoundedHandleRegistry::new(MAX_LINUX_HANDLES)))
}

#[cfg(target_os = "linux")]
async fn dismiss_conversation_os(
    viewer_user_id: &str,
    conversation: &NotificationConversation,
    mut record_ids: Vec<String>,
    _diagnostics: bool,
) -> Result<Vec<String>, ()> {
    let entries = {
        let mut registry = linux_handles().lock().map_err(|_| ())?;
        registry.remove_where(|id, entry| {
            record_ids.iter().any(|existing| existing == id)
                || (entry.viewer_user_id == viewer_user_id && conversation.matches(&entry.target))
        })
    };
    for (id, entry) in entries {
        if !record_ids.contains(&id) {
            record_ids.push(id);
        }
        entry.handle.close_async().await;
        entry.watcher.abort();
    }
    Ok(record_ids)
}

#[cfg(target_os = "linux")]
async fn clear_viewer_os(
    viewer_user_id: &str,
    mut record_ids: Vec<String>,
    _diagnostics: bool,
) -> Result<Vec<String>, ()> {
    let entries = {
        let mut registry = linux_handles().lock().map_err(|_| ())?;
        registry.remove_where(|id, entry| {
            record_ids.iter().any(|existing| existing == id)
                || entry.viewer_user_id == viewer_user_id
        })
    };
    for (id, entry) in entries {
        if !record_ids.contains(&id) {
            record_ids.push(id);
        }
        entry.handle.close_async().await;
        entry.watcher.abort();
    }
    Ok(record_ids)
}

#[cfg(target_os = "linux")]
async fn dismiss_notifications_confirmed(
    notification_ids: &[String],
    _diagnostics: bool,
) -> Result<(), ()> {
    let entries = {
        let mut registry = linux_handles().lock().map_err(|_| ())?;
        notification_ids
            .iter()
            .filter_map(|id| registry.remove(id))
            .collect::<Vec<_>>()
    };
    for entry in entries {
        entry.handle.close_async().await;
        entry.watcher.abort();
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn classify_macos_auth_decision(
    cached_auth: Option<bool>,
    live_wait: Option<Result<Result<(), ()>, ()>>,
) -> Result<(), (DisplayNotificationError, Option<&'static str>)> {
    match cached_auth {
        Some(true) => Ok(()),
        Some(false) => Err((DisplayNotificationError::PermissionDenied, None)),
        None => match live_wait {
            Some(Ok(Ok(()))) => Ok(()),
            Some(Ok(Err(()))) => Err((DisplayNotificationError::PermissionDenied, Some("denied"))),
            Some(Err(())) | None => {
                Err((DisplayNotificationError::PermissionTimeout, Some("timeout")))
            }
        },
    }
}

#[cfg(target_os = "macos")]
async fn display_notification(
    app: &AppHandle,
    notification_id: &str,
    candidate: &NotificationCandidate,
) -> Result<u64, DisplayNotificationError> {
    use block2::RcBlock;
    use objc2::runtime::{AnyObject, Bool, ProtocolObject};
    use objc2_foundation::{NSCopying, NSDictionary, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotificationRequest,
        UNNotificationSound, UNUserNotificationCenter,
    };

    if !macos_notification_center_available() {
        return Err(DisplayNotificationError::PresentFailed(0));
    }
    let diagnostics = notification_diagnostics_enabled(app);
    let cached_auth = macos_auth_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .check(std::time::Instant::now());
    let live_wait = if cached_auth.is_none() {
        let authorization = {
            let (sender, receiver) = tokio::sync::oneshot::channel();
            let sender = Mutex::new(Some(sender));
            let completion = RcBlock::new(move |granted: Bool, error: *mut NSError| {
                if let Some(tx) = sender.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(macos_authorization_result(
                        granted.as_bool(),
                        !error.is_null(),
                    ));
                }
            });
            UNUserNotificationCenter::currentNotificationCenter()
                .requestAuthorizationWithOptions_completionHandler(
                    UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound,
                    &completion,
                );
            receiver
        };
        let waited = wait_for_macos_oneshot(authorization, MACOS_AUTH_TIMEOUT).await;
        if let Ok(result) = waited {
            macos_auth_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .record(result.is_ok(), std::time::Instant::now());
        }
        Some(waited)
    } else {
        None
    };
    let authorized = classify_macos_auth_decision(cached_auth, live_wait).map_err(
        |(err, permission_outcome)| {
            if let Some(outcome) = permission_outcome {
                crate::native_telemetry::report_notification_pipeline("permission", outcome, None);
            }
            err
        },
    );
    notification_diagnostic!(
        diagnostics,
        "os.add.authorization",
        serde_json::json!({"notificationId": notification_id, "result": authorized})
    );
    authorized?;

    let started = std::time::Instant::now();
    let scheduled = {
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&candidate.title));
        content.setBody(&NSString::from_str(&candidate.body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));
        content.setThreadIdentifier(&NSString::from_str(candidate.target.channel_id()));
        let fields = macos_user_info_fields(
            notification_id,
            &candidate.viewer_user_id,
            &candidate.target,
        );
        let ns_keys = fields
            .iter()
            .map(|(k, _)| NSString::from_str(k))
            .collect::<Vec<_>>();
        let ns_values = fields
            .iter()
            .map(|(_, v)| NSString::from_str(v))
            .collect::<Vec<_>>();
        let key_refs = ns_keys
            .iter()
            .map(|key| ProtocolObject::<dyn NSCopying>::from_ref(&**key))
            .collect::<Vec<_>>();
        let value_refs = ns_values
            .iter()
            .map(|value| -> &AnyObject { &**value })
            .collect::<Vec<_>>();
        let user_info = NSDictionary::from_slices(&key_refs, &value_refs);
        let user_info_any: &NSDictionary =
            unsafe { &*((&*user_info) as *const _ as *const NSDictionary) };
        unsafe { content.setUserInfo(user_info_any) };
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(notification_id),
            &content,
            None,
        );
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let sender = Mutex::new(Some(sender));
        let id = notification_id.to_string();
        let completion = RcBlock::new(move |error: *mut NSError| {
            notification_diagnostic!(
                diagnostics,
                "os.add.originalCallback",
                serde_json::json!({"notificationId": id, "hasError": !error.is_null()})
            );
            if let Some(tx) = sender
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                let _ = tx.send(macos_add_result(!error.is_null()));
            }
        });
        center.addNotificationRequest_withCompletionHandler(&request, Some(&completion));
        receiver
    };
    let added = wait_for_macos_oneshot(scheduled, MACOS_OP_TIMEOUT)
        .await
        .and_then(|inner| inner);
    let elapsed_ms = started.elapsed().as_millis() as u64;
    if added.is_err() {
        macos_auth_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .invalidate();
        return Err(DisplayNotificationError::PresentFailed(elapsed_ms));
    }
    Ok(elapsed_ms)
}

#[cfg(any(target_os = "macos", test))]
fn macos_authorization_result(granted: bool, has_error: bool) -> Result<(), ()> {
    if granted && !has_error {
        Ok(())
    } else {
        Err(())
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_add_result(has_error: bool) -> Result<(), ()> {
    if has_error {
        Err(())
    } else {
        Ok(())
    }
}

#[cfg(target_os = "macos")]
struct SendablePresentationCompletion(
    block2::RcBlock<dyn Fn(objc2_user_notifications::UNNotificationPresentationOptions)>,
);

// SAFETY: This is only Apple's escaping UN presentation completion. Apple permits
// its invocation from any queue. The owned heap copy is taken once under a mutex;
// no WebKit object, arbitrary block, or borrowed delegate value crosses threads.
#[cfg(target_os = "macos")]
unsafe impl Send for SendablePresentationCompletion {}

#[cfg(target_os = "macos")]
struct PresentationCompletion {
    pending: Mutex<Option<SendablePresentationCompletion>>,
    deadline: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

#[cfg(target_os = "macos")]
impl PresentationCompletion {
    fn new(owned: SendablePresentationCompletion) -> Arc<Self> {
        let decision = Arc::new(Self {
            pending: Mutex::new(Some(owned)),
            deadline: Mutex::new(None),
        });
        let deadline_decision = decision.clone();
        let deadline = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            deadline_decision.finish(false);
        });
        {
            let mut slot = decision
                .deadline
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if decision
                .pending
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .is_some()
            {
                *slot = Some(deadline);
            } else {
                deadline.abort();
            }
        }
        decision
    }

    fn finish(&self, suppress: bool) -> bool {
        let completion = self
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        let Some(completion) = completion else {
            return false;
        };
        if let Some(deadline) = self
            .deadline
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            deadline.abort();
        }
        completion.0.call((macos_presentation_options(suppress),));
        true
    }
}

#[cfg(target_os = "macos")]
impl Drop for PresentationCompletion {
    fn drop(&mut self) {
        self.finish(false);
    }
}

#[cfg(target_os = "macos")]
fn macos_presentation_options(
    suppress: bool,
) -> objc2_user_notifications::UNNotificationPresentationOptions {
    use objc2_user_notifications::UNNotificationPresentationOptions as Options;
    if suppress {
        Options::empty()
    } else {
        Options::Banner | Options::List | Options::Sound
    }
}

#[cfg(target_os = "macos")]
fn decide_macos_presentation(
    app: &AppHandle,
    identifier: String,
    fallback_identity: Option<(String, String)>,
    completion: &block2::DynBlock<
        dyn Fn(objc2_user_notifications::UNNotificationPresentationOptions),
    >,
) {
    use block2::RcBlock;
    use objc2::{runtime::AnyObject, MainThreadMarker};
    use objc2_foundation::{NSError, NSString};
    use objc2_web_kit::WKWebView;

    let identity = app
        .try_state::<DesktopSystemNotificationState>()
        .and_then(|state| state.record.lock().ok()?.presentation_identity(&identifier))
        .or(fallback_identity);
    let Some((viewer, target)) = identity else {
        completion.call((macos_presentation_options(false),));
        return;
    };
    // SAFETY: The delegate supplies a valid block with this exact signature.
    // Heap-copy it before returning from the delegate callback.
    let owned = unsafe { RcBlock::copy(completion as *const _ as *mut _) };
    let Some(owned) = owned else {
        completion.call((macos_presentation_options(false),));
        return;
    };
    let decision = PresentationCompletion::new(SendablePresentationCompletion(owned));
    let Some(window) = app.get_webview_window("main") else {
        decision.finish(false);
        return;
    };
    let identity = serde_json::json!({ "viewerUserId": viewer, "targetId": target });
    let script = format!("(()=>{{try{{return window.alookNativeNotificationPresentationV1?.({identity})===true?'suppress':'present'}}catch{{return 'present'}}}})()");
    let main_decision = decision.clone();
    if window
        .with_webview(move |platform| {
            if MainThreadMarker::new().is_none() {
                main_decision.finish(false);
                return;
            }
            let result_decision = main_decision.clone();
            let callback = RcBlock::new(move |result: *mut AnyObject, error: *mut NSError| {
                // SAFETY: WK owns these callback arguments until this invocation ends.
                let suppress = error.is_null()
                    && unsafe { result.as_ref() }
                        .and_then(|value| value.downcast_ref::<NSString>())
                        .is_some_and(|value| value.to_string() == "suppress");
                result_decision.finish(suppress);
            });
            // SAFETY: Tauri supplies the live WKWebView on the main thread. Guard
            // against null during teardown before evaluating JavaScript.
            let Some(webview) = (unsafe { platform.inner().cast::<WKWebView>().as_ref() }) else {
                main_decision.finish(false);
                return;
            };
            unsafe {
                webview.evaluateJavaScript_completionHandler(
                    &NSString::from_str(&script),
                    Some(&callback),
                );
            }
        })
        .is_err()
    {
        decision.finish(false);
    }
}

#[cfg(target_os = "macos")]
fn install_macos_delegate(app: &AppHandle) {
    use block2::DynBlock;
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::{define_class, msg_send, sel, AnyThread, DefinedClass};
    use objc2_foundation::{NSObject, NSObjectProtocol};
    use objc2_user_notifications::{
        UNNotification, UNNotificationPresentationOptions, UNNotificationResponse,
        UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };

    struct DelegateIvars {
        app: AppHandle,
        previous: Option<Retained<ProtocolObject<dyn UNUserNotificationCenterDelegate>>>,
    }

    define_class!(
        #[unsafe(super = NSObject)]
        #[thread_kind = AnyThread]
        #[ivars = DelegateIvars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                center: &UNUserNotificationCenter,
                notification: &UNNotification,
                completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                let request = notification.request();
                let identifier = request.identifier().to_string();
                let fields = extract_macos_user_info_fields(&request.content());
                let fallback_identity = macos_user_info_presentation_identity(&fields);
                let owned = fallback_identity.is_some()
                    || self
                        .ivars()
                        .app
                        .try_state::<DesktopSystemNotificationState>()
                        .and_then(|state| state.record.lock().ok().map(|record| record.has_notification(&identifier)))
                        .unwrap_or(false);
                if owned {
                    decide_macos_presentation(
                        &self.ivars().app,
                        identifier,
                        fallback_identity,
                        completion,
                    );
                    return;
                }
                if let Some(previous) = &self.ivars().previous {
                    if previous.respondsToSelector(sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:)) {
                        previous.userNotificationCenter_willPresentNotification_withCompletionHandler(
                            center,
                            notification,
                            completion,
                        );
                        return;
                    }
                }
                completion.call((macos_presentation_options(false),));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                completion: &DynBlock<dyn Fn()>,
            ) {
                let request = response.notification().request();
                let identifier = request.identifier().to_string();
                let fields = extract_macos_user_info_fields(&request.content());
                let fallback = parse_macos_user_info_activation(&fields);
                let owned = fallback.is_some()
                    || self
                        .ivars()
                        .app
                        .try_state::<DesktopSystemNotificationState>()
                        .and_then(|state| state.record.lock().ok().map(|record| record.has_notification(&identifier)))
                        .unwrap_or(false);
                if owned {
                    activate_with_fallback(&self.ivars().app, &identifier, fallback);
                    completion.call(());
                    return;
                }
                if let Some(previous) = &self.ivars().previous {
                    if previous.respondsToSelector(sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:)) {
                        previous.userNotificationCenter_didReceiveNotificationResponse_withCompletionHandler(
                            center,
                            response,
                            completion,
                        );
                        return;
                    }
                }
                completion.call(());
            }
        }
    );

    impl Delegate {
        fn new(
            app: AppHandle,
            previous: Option<Retained<ProtocolObject<dyn UNUserNotificationCenterDelegate>>>,
        ) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DelegateIvars { app, previous });
            unsafe { msg_send![super(this), init] }
        }
    }

    if !macos_notification_center_available() {
        return;
    }
    let center = UNUserNotificationCenter::currentNotificationCenter();
    let previous = center.delegate();
    let delegate = Delegate::new(app.clone(), previous);
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    std::mem::forget(delegate);
}

#[cfg(any(windows, test))]
fn encode_utf16_nul_bytes(value: &str) -> Vec<u8> {
    let mut bytes = Vec::with_capacity((value.len() + 1) * 2);
    for unit in value.encode_utf16().chain(std::iter::once(0u16)) {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    bytes
}

#[cfg(any(windows, test))]
fn build_windows_toast_xml(notification_id: &str, title: &str, body: &str) -> String {
    let launch = format!(
        "{ACTIVATION_SCHEME}://{ACTIVATION_HOST}{ACTIVATION_PATH}?id={notification_id}"
    );
    format!(
        concat!(
            "<toast launch=\"{}\"><visual><binding template=\"ToastGeneric\">",
            "<text>{}</text><text>{}</text></binding></visual>",
            "<audio src=\"ms-winsoundevent:Notification.Default\"/></toast>",
        ),
        escape_xml(&launch),
        escape_xml(title),
        escape_xml(body),
    )
}

#[cfg(any(windows, test))]
fn parse_windows_activation_args(raw: &str) -> Option<String> {
    let parsed = url::Url::parse(raw.trim()).ok()?;
    activation_id_from_url(&parsed)
}

#[cfg(windows)]
struct WindowsToastEntry {
    viewer_user_id: String,
    conversation: NotificationConversation,
    _toast: windows::UI::Notifications::ToastNotification,
}

#[cfg(windows)]
fn windows_toasts() -> &'static Mutex<BoundedHandleRegistry<WindowsToastEntry>> {
    static TOASTS: std::sync::OnceLock<Mutex<BoundedHandleRegistry<WindowsToastEntry>>> =
        std::sync::OnceLock::new();
    TOASTS.get_or_init(|| Mutex::new(BoundedHandleRegistry::new(MAX_WINDOWS_TOAST_HANDLES)))
}

#[cfg(windows)]
fn register_windows_aumid() {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    use windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    struct RegKeyGuard(HKEY);
    impl Drop for RegKeyGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }

    let _ = unsafe { SetCurrentProcessExplicitAppUserModelID(&HSTRING::from(WINDOWS_APP_ID)) };
    let subkey = HSTRING::from(WINDOWS_AUMID_REG_SUBKEY);
    let mut hkey = HKEY::default();
    let created = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            &subkey,
            None,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut hkey,
            None,
        )
    };
    if created != ERROR_SUCCESS {
        return;
    }
    let _guard = RegKeyGuard(hkey);
    let value_name = HSTRING::from("DisplayName");
    let display_bytes = encode_utf16_nul_bytes(WINDOWS_AUMID_DISPLAY_NAME);
    let _ = unsafe { RegSetValueExW(hkey, &value_name, None, REG_SZ, Some(&display_bytes)) };
}

#[cfg(windows)]
async fn display_notification(
    app: &AppHandle,
    notification_id: &str,
    candidate: &NotificationCandidate,
) -> Result<(), ()> {
    use windows::core::{IInspectable, Interface, HSTRING};
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{
        ToastActivatedEventArgs, ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification,
        ToastNotificationManager,
    };

    let xml = build_windows_toast_xml(notification_id, &candidate.title, &candidate.body);
    let document = XmlDocument::new().map_err(|_| ())?;
    document.LoadXml(&HSTRING::from(xml)).map_err(|_| ())?;
    let toast = ToastNotification::CreateToastNotification(&document).map_err(|_| ())?;
    toast
        .SetTag(&HSTRING::from(notification_id))
        .map_err(|_| ())?;
    let group =
        windows_conversation_group(&candidate.viewer_user_id, &candidate.target.conversation());
    toast
        .SetGroup(&HSTRING::from(group.as_str()))
        .map_err(|_| ())?;

    let activated_app = app.clone();
    let activated_id = notification_id.to_string();
    let fallback_activation = NotificationActivation {
        notification_id: notification_id.to_string(),
        viewer_user_id: candidate.viewer_user_id.clone(),
        target: candidate.target.clone(),
    };
    let activated_handler =
        TypedEventHandler::<ToastNotification, IInspectable>::new(move |_sender, args| {
            let parsed_id = args
                .as_ref()
                .and_then(|value| value.cast::<ToastActivatedEventArgs>().ok())
                .and_then(|event_args| event_args.Arguments().ok())
                .and_then(|raw| parse_windows_activation_args(&raw.to_string()));
            let target_id = parsed_id.as_deref().unwrap_or(activated_id.as_str());
            if let Ok(mut toasts) = windows_toasts().lock() {
                toasts.remove(target_id);
            }
            activate_with_fallback(
                &activated_app,
                target_id,
                Some(fallback_activation.clone()),
            );
            Ok(())
        });
    toast.Activated(&activated_handler).map_err(|_| ())?;

    let dismissed_id = notification_id.to_string();
    let dismissed_handler =
        TypedEventHandler::<ToastNotification, ToastDismissedEventArgs>::new(move |_, _| {
            if let Ok(mut toasts) = windows_toasts().lock() {
                toasts.remove(&dismissed_id);
            }
            Ok(())
        });
    let _ = toast.Dismissed(&dismissed_handler);

    let failed_id = notification_id.to_string();
    let failed_handler =
        TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(move |_, _| {
            if let Ok(mut toasts) = windows_toasts().lock() {
                toasts.remove(&failed_id);
            }
            Ok(())
        });
    let _ = toast.Failed(&failed_handler);

    let notifier =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(WINDOWS_APP_ID))
            .map_err(|_| ())?;
    if let Ok(mut toasts) = windows_toasts().lock() {
        toasts.insert(
            notification_id.to_string(),
            WindowsToastEntry {
                viewer_user_id: candidate.viewer_user_id.clone(),
                conversation: candidate.target.conversation(),
                _toast: toast.clone(),
            },
        );
    }
    if notifier.Show(&toast).is_err() {
        if let Ok(mut toasts) = windows_toasts().lock() {
            toasts.remove(notification_id);
        }
        return Err(());
    }
    Ok(())
}

#[cfg(any(windows, test))]
fn escape_xml(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LinuxNotificationMetadata {
    appname: &'static str,
    icon: &'static str,
    desktop_entry: &'static str,
    category: &'static str,
}

#[cfg(any(target_os = "linux", test))]
fn linux_notification_metadata() -> LinuxNotificationMetadata {
    LinuxNotificationMetadata {
        appname: "Alook",
        icon: "alook-desktop",
        desktop_entry: "Alook",
        category: "im.received",
    }
}

#[cfg(target_os = "linux")]
async fn display_notification(
    app: &AppHandle,
    notification_id: &str,
    candidate: &NotificationCandidate,
) -> Result<(), ()> {
    let meta = linux_notification_metadata();
    let handle = Arc::new(
        notify_rust::Notification::new()
            .appname(meta.appname)
            .icon(meta.icon)
            .hint(notify_rust::Hint::DesktopEntry(meta.desktop_entry.into()))
            .hint(notify_rust::Hint::Category(meta.category.into()))
            .summary(&candidate.title)
            .body(&candidate.body)
            .action("default", "Open")
            .show_async()
            .await
            .map_err(|_| ())?,
    );
    let watcher_handle = handle.clone();
    let app = app.clone();
    let id = notification_id.to_string();
    let cleanup_id = id.clone();
    let watcher = tauri::async_runtime::spawn(async move {
        watcher_handle
            .wait_for_action_async(|action| {
                if matches!(action, notify_rust::NotificationResponse::Default) {
                    activate(&app, &id);
                }
            })
            .await;
        if let Ok(mut registry) = linux_handles().lock() {
            registry.remove(&cleanup_id);
        }
    });
    let evicted = {
        let mut registry = linux_handles().lock().map_err(|_| ())?;
        registry.insert(
            notification_id.to_string(),
            LinuxNotificationEntry {
                viewer_user_id: candidate.viewer_user_id.clone(),
                target: candidate.target.clone(),
                handle,
                watcher,
            },
        )
    };
    for old in evicted {
        old.handle.close_async().await;
        old.watcher.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_notification_metadata_sets_appname_icon_desktop_entry_and_category() {
        let meta = linux_notification_metadata();
        assert_eq!(meta.appname, "Alook");
        assert_eq!(meta.icon, "alook-desktop");
        assert_eq!(meta.desktop_entry, "Alook");
        assert_eq!(meta.category, "im.received");
    }

    #[test]
    fn startup_url_removes_credentials_query_and_fragment() {
        for input in [
            "https://user:secret@example.com:8443/c/invite?token=secret#private",
            "https://user@example.com:8443/c/invite?token=secret#private",
            "https://:secret@example.com:8443/c/invite?token=secret#private",
        ] {
            assert_eq!(
                sanitized_startup_url(url::Url::parse(input).unwrap()),
                Ok("https://example.com:8443/c/invite".into())
            );
        }
    }

    #[test]
    fn startup_url_preserves_actual_origin_port_and_path() {
        for (input, expected) in [
            (
                "alook-recovery://localhost/bootstrap?private=value#fragment",
                "alook-recovery://localhost/bootstrap",
            ),
            (
                "http://localhost:5173/sign-in?redirect=%2Fc#fragment",
                "http://localhost:5173/sign-in",
            ),
            ("about:blank?private=value#fragment", "about:blank"),
            (
                "file:///actual/bootstrap.html",
                "file:///actual/bootstrap.html",
            ),
        ] {
            assert_eq!(
                sanitized_startup_url(url::Url::parse(input).unwrap()),
                Ok(expected.into())
            );
        }
    }

    #[test]
    fn notification_diagnostics_require_the_exact_qa_identity_and_switch() {
        let qa = "ai.alook.desktop.qa.madox.notification208";
        assert!(notification_diagnostic_identity_allowed(qa, Some("208")));
        for switch in [Some("208 "), Some("0208"), Some("1"), Some(""), None] {
            assert!(!notification_diagnostic_identity_allowed(qa, switch));
        }
        for identifier in [
            "ai.alook.desktop",
            "ai.alook.desktop.qa.madox.notification208.extra",
            "",
        ] {
            assert!(!notification_diagnostic_identity_allowed(
                identifier,
                Some("208")
            ));
        }
    }

    fn target(message_id: &str) -> NotificationTarget {
        NotificationTarget::Server {
            server_id: "server_1".into(),
            channel_id: "channel_1".into(),
            message_id: message_id.into(),
            seq: 1,
        }
    }

    fn candidate(viewer: &str, message: &str) -> NotificationCandidate {
        NotificationCandidate {
            viewer_user_id: viewer.into(),
            title: "Ada".into(),
            body: "Hello".into(),
            target: target(message),
        }
    }

    fn candidate_in(
        viewer: &str,
        server_id: &str,
        channel_id: &str,
        message_id: &str,
    ) -> NotificationCandidate {
        NotificationCandidate {
            viewer_user_id: viewer.into(),
            title: "Ada".into(),
            body: "Hello".into(),
            target: NotificationTarget::Server {
                server_id: server_id.into(),
                channel_id: channel_id.into(),
                message_id: message_id.into(),
                seq: 1,
            },
        }
    }

    #[test]
    fn presentation_identity_uses_only_the_original_bounded_record_including_dismissed_items() {
        let mut record = NotificationRecord::new();
        let id = record.claim(&candidate("viewer_1", "message_1")).unwrap();
        record.complete_dismissals(&[id.clone()]);
        assert_eq!(
            record.presentation_identity(&id),
            Some(("viewer_1".into(), "channel_1".into()))
        );
        assert_eq!(record.presentation_identity("unknown"), None);
    }

    #[cfg(target_os = "macos")]
    fn presentation_test_completion(
    ) -> (Arc<PresentationCompletion>, std::sync::mpsc::Receiver<u64>) {
        let (sender, receiver) = std::sync::mpsc::channel();
        let callback = block2::RcBlock::new(
            move |options: objc2_user_notifications::UNNotificationPresentationOptions| {
                sender.send(options.bits() as u64).unwrap();
            },
        );
        (
            PresentationCompletion::new(SendablePresentationCompletion(callback)),
            receiver,
        )
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn presentation_first_completion_wins_and_cancels_the_deadline() {
        let (decision, receiver) = presentation_test_completion();
        assert!(decision.finish(true));
        assert!(!decision.finish(false));
        assert_eq!(receiver.recv().unwrap(), 0);
        assert!(receiver
            .recv_timeout(std::time::Duration::from_millis(600))
            .is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn presentation_deadline_shows_normally_and_late_true_cannot_consume_it() {
        use objc2_user_notifications::UNNotificationPresentationOptions as Options;

        let (decision, receiver) = presentation_test_completion();
        assert_eq!(
            receiver
                .recv_timeout(std::time::Duration::from_secs(2))
                .unwrap(),
            (Options::Banner | Options::List | Options::Sound).bits() as u64
        );
        assert!(!decision.finish(true));
        assert!(receiver.try_recv().is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn presentation_racing_outcomes_take_the_completion_once() {
        use objc2_user_notifications::UNNotificationPresentationOptions as Options;

        let (decision, receiver) = presentation_test_completion();
        let fallback = decision.clone();
        let thread = std::thread::spawn(move || fallback.finish(false));
        let authorized = decision.finish(true);
        let normal = thread.join().unwrap();
        assert_ne!(authorized, normal);
        assert_eq!(
            receiver.recv().unwrap(),
            if authorized {
                Options::empty().bits() as u64
            } else {
                (Options::Banner | Options::List | Options::Sound).bits() as u64
            }
        );
        assert!(receiver.try_recv().is_err());
    }

    #[test]
    fn deterministic_ids_are_stable_scoped_and_uuid_shaped() {
        let first = deterministic_notification_id("viewer_1", "message_1");
        assert_eq!(
            first,
            deterministic_notification_id("viewer_1", "message_1")
        );
        assert_ne!(
            first,
            deterministic_notification_id("viewer_2", "message_1")
        );
        assert_ne!(
            first,
            deterministic_notification_id("viewer_1", "message_2")
        );
        assert!(valid_notification_id(&first));
        assert_eq!(&first[14..15], "5");
    }

    #[test]
    fn claim_deduplicates_and_bounds_persisted_history() {
        let mut record = NotificationRecord::new();
        let id = record.claim(&candidate("viewer_1", "message_1")).unwrap();
        assert!(record.claim(&candidate("viewer_1", "message_1")).is_none());
        assert!(record.claim(&candidate("viewer_2", "message_1")).is_some());
        record.rollback(&id);
        assert!(record.claim(&candidate("viewer_1", "message_1")).is_some());
        for index in 2..=300 {
            assert!(record
                .claim(&candidate("viewer_1", &format!("message_{index}")))
                .is_some());
        }
        assert_eq!(record.recent.len(), MAX_RECENT);
        assert_eq!(record.recent.last().unwrap().message_id, "message_300");
    }

    #[test]
    fn activation_persists_until_acknowledged_and_includes_viewer_identity() {
        let mut record = NotificationRecord::new();
        let id = record.claim(&candidate("viewer_1", "message_1")).unwrap();
        let activation = record.activate(&id).unwrap();
        assert_eq!(activation.notification_id, id);
        assert_eq!(activation.viewer_user_id, "viewer_1");
        assert_eq!(activation.target, target("message_1"));
        assert!(!record.recent[0].activated);
        assert_eq!(record.peek_activation(), Some(activation.clone()));
        assert_eq!(record.peek_activation(), Some(activation.clone()));

        let mut restored =
            NotificationRecord::restore(serde_json::to_value(record).unwrap()).unwrap();
        assert_eq!(restored.peek_activation(), Some(activation));
        assert!(!restored.recent[0].activated);

        assert!(restored.ack_activation(&id));
        assert!(restored.peek_activation().is_none());
        assert!(restored.recent[0].activated);
        let reclicked = restored.activate(&id).unwrap();
        assert_eq!(reclicked.notification_id, id);
        assert_eq!(restored.peek_activation(), Some(reclicked));
    }

    #[test]
    fn clear_viewer_drops_only_snapshotted_pending_activations_and_preserves_mid_flight_clicks() {
        let mut record = NotificationRecord::new();
        let id_a = record.claim(&candidate("viewer_a", "message_1")).unwrap();
        let id_b = record.claim(&candidate("viewer_b", "message_2")).unwrap();
        assert!(record.activate(&id_a).is_some());
        assert!(record.activate(&id_b).is_some());

        let snapshot_pending = record.pending_activation_ids_for_viewer("viewer_a");
        assert_eq!(snapshot_pending, vec![id_a.clone()]);
        assert_eq!(record.notification_ids_for_viewer("viewer_a"), vec![id_a.clone()]);

        let mid_flight = record.claim(&candidate("viewer_a", "message_3")).unwrap();
        assert!(record.activate(&mid_flight).is_some());

        record.complete_dismissals(&[id_a]);
        record.clear_viewer_pending_ids("viewer_a", &snapshot_pending);

        assert_eq!(
            record.notification_ids_for_viewer("viewer_a"),
            vec![mid_flight.clone()]
        );
        assert_eq!(record.notification_ids_for_viewer("viewer_b"), vec![id_b.clone()]);
        assert_eq!(record.peek_activation().unwrap().notification_id, id_b);
        assert!(record.ack_activation(&id_b));
        assert_eq!(record.peek_activation().unwrap().notification_id, mid_flight);
    }

    #[test]
    fn macos_user_info_round_trips_server_and_dm_evicted_activations() {
        let srv_target = NotificationTarget::Server {
            server_id: "srv_1".into(),
            channel_id: "ch_1".into(),
            message_id: "msg_1".into(),
            seq: 42,
        };
        let srv_id = deterministic_notification_id("viewer_1", "msg_1");
        let srv_fields: Vec<(String, String)> =
            macos_user_info_fields(&srv_id, "viewer_1", &srv_target)
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect();
        let parsed_srv = parse_macos_user_info_activation(&srv_fields).unwrap();
        assert_eq!(parsed_srv.notification_id, srv_id);
        assert_eq!(parsed_srv.viewer_user_id, "viewer_1");
        assert_eq!(parsed_srv.target, srv_target);
        assert_eq!(
            macos_user_info_presentation_identity(&srv_fields),
            Some(("viewer_1".into(), "ch_1".into()))
        );

        let dm_target = NotificationTarget::Dm {
            channel_id: "dm_1".into(),
            message_id: "msg_2".into(),
            seq: 7,
        };
        let dm_id = deterministic_notification_id("viewer_1", "msg_2");
        let dm_fields: Vec<(String, String)> =
            macos_user_info_fields(&dm_id, "viewer_1", &dm_target)
                .into_iter()
                .map(|(k, v)| (k.to_string(), v))
                .collect();
        let parsed_dm = parse_macos_user_info_activation(&dm_fields).unwrap();
        assert_eq!(parsed_dm.target, dm_target);

        let mut record = NotificationRecord::new();
        assert!(record.enqueue_activation(parsed_srv.clone()).is_some());
        assert_eq!(record.peek_activation(), Some(parsed_srv));

        assert_eq!(
            merge_unique_ids(vec!["a".into(), "b".into()], vec!["b".into(), "c".into()]),
            vec!["a".to_string(), "b".to_string(), "c".to_string()]
        );
    }

    #[test]
    fn windows_group_hashes_stay_bounded_and_scoped_by_viewer_and_conversation() {
        let conv_a = NotificationTarget::Server {
            server_id: "srv_1".into(),
            channel_id: "ch_1".into(),
            message_id: "m_1".into(),
            seq: 1,
        }
        .conversation();
        let conv_dm = NotificationTarget::Dm {
            channel_id: "dm_1".into(),
            message_id: "m_2".into(),
            seq: 2,
        }
        .conversation();
        let group_a = windows_conversation_group("viewer_1", &conv_a);
        let group_dm = windows_conversation_group("viewer_1", &conv_dm);
        let group_other = windows_conversation_group("viewer_2", &conv_a);
        assert!(group_a.len() <= 64);
        assert!(group_dm.len() <= 64);
        assert_ne!(group_a, group_dm);
        assert_ne!(group_a, group_other);
        assert!(windows_group_matches_viewer(&group_a, "viewer_1"));
        assert!(windows_group_matches_viewer(&group_dm, "viewer_1"));
        assert!(!windows_group_matches_viewer(&group_other, "viewer_1"));
        assert!(!windows_group_matches_viewer("messages", "viewer_1"));
    }

    #[test]
    fn bounded_handle_registry_evicts_oldest_and_removes_matching_entries() {
        let mut registry = BoundedHandleRegistry::new(3);
        assert!(registry.insert("n1".into(), ("v1", "c1")).is_empty());
        assert!(registry.insert("n2".into(), ("v1", "c2")).is_empty());
        assert!(registry.insert("n3".into(), ("v2", "c1")).is_empty());
        assert_eq!(registry.insert("n4".into(), ("v1", "c1")), vec![("v1", "c1")]);
        assert_eq!(registry.len(), 3);
        let removed = registry.remove_where(|_, (viewer, _)| *viewer == "v1");
        assert_eq!(removed.len(), 2);
        assert_eq!(registry.len(), 1);
        assert_eq!(registry.remove("n3"), Some(("v2", "c1")));
        assert_eq!(registry.remove("n3"), None);
    }

    #[test]
    fn conversation_dismissal_is_exact_across_messages_conversations_and_accounts() {
        let mut record = NotificationRecord::new();
        let same_first = record
            .claim(&candidate_in(
                "viewer_1",
                "server_1",
                "channel_1",
                "message_1",
            ))
            .unwrap();
        let same_second = record
            .claim(&candidate_in(
                "viewer_1",
                "server_1",
                "channel_1",
                "message_2",
            ))
            .unwrap();
        let other_channel = record
            .claim(&candidate_in(
                "viewer_1",
                "server_1",
                "channel_2",
                "message_3",
            ))
            .unwrap();
        let other_viewer = record
            .claim(&candidate_in(
                "viewer_2",
                "server_1",
                "channel_1",
                "message_4",
            ))
            .unwrap();
        let conversation = NotificationConversation::Server {
            server_id: "server_1".to_string(),
            channel_id: "channel_1".to_string(),
        };
        let other_conversation = NotificationConversation::Server {
            server_id: "server_1".to_string(),
            channel_id: "channel_2".to_string(),
        };

        assert_eq!(
            record.notification_ids("viewer_1", &conversation),
            vec![same_first.clone(), same_second.clone()],
        );
        assert_eq!(
            record.notification_ids("viewer_1", &other_conversation),
            vec![other_channel.clone()],
        );
        assert_eq!(
            record.notification_ids("viewer_2", &conversation),
            vec![other_viewer.clone()],
        );
        record.complete_dismissals(&[same_first.clone(), same_second.clone()]);
        assert_eq!(
            record.notification_ids("viewer_1", &conversation),
            Vec::<String>::new()
        );
        assert!(record
            .claim(&candidate_in(
                "viewer_1",
                "server_1",
                "channel_1",
                "message_1"
            ))
            .is_none());
        assert_eq!(
            record.notification_ids("viewer_1", &other_conversation),
            vec![other_channel.clone()],
        );
        assert_eq!(
            record.notification_ids("viewer_2", &conversation),
            vec![other_viewer.clone()],
        );

        let restored = NotificationRecord::restore(serde_json::to_value(record).unwrap()).unwrap();
        assert_eq!(
            restored.notification_ids("viewer_1", &conversation),
            Vec::<String>::new()
        );
        assert_eq!(
            restored.notification_ids("viewer_1", &other_conversation),
            vec![other_channel],
        );
        assert_eq!(
            restored.notification_ids("viewer_2", &conversation),
            vec![other_viewer],
        );
        assert!(restored
            .recent
            .iter()
            .any(|item| item.notification_id == same_first));
        assert!(restored
            .recent
            .iter()
            .any(|item| item.notification_id == same_second));
    }

    #[test]
    fn old_records_without_a_dismissed_field_restore_as_delivered() {
        let id = deterministic_notification_id("viewer_1", "message_1");
        let record = NotificationRecord::restore(serde_json::json!({
            "version": 1,
            "recent": [{
                "notificationId": id,
                "viewerUserId": "viewer_1",
                "messageId": "message_1",
                "target": {
                    "kind": "server",
                    "serverId": "server_1",
                    "channelId": "channel_1",
                    "messageId": "message_1",
                    "seq": 1
                },
                "activated": false
            }]
        }))
        .unwrap();
        assert_eq!(
            record.notification_ids(
                "viewer_1",
                &NotificationConversation::Server {
                    server_id: "server_1".into(),
                    channel_id: "channel_1".into(),
                },
            ),
            vec![id],
        );
    }

    #[test]
    fn restore_rejects_unknown_or_malformed_state() {
        assert!(NotificationRecord::restore(serde_json::json!({
            "version": 1,
            "recent": [],
            "extra": true
        }))
        .is_err());
        assert!(NotificationRecord::restore(serde_json::json!({
            "version": 2,
            "recent": []
        }))
        .is_err());
    }

    #[test]
    fn activation_url_parser_is_exact() {
        let id = deterministic_notification_id("viewer_1", "message_1");
        let valid = url::Url::parse(&format!(
            "{ACTIVATION_SCHEME}://{ACTIVATION_HOST}{ACTIVATION_PATH}?id={id}"
        ))
        .unwrap();
        assert_eq!(activation_id_from_url(&valid), Some(id.clone()));
        for raw in [
            format!("https://notification/open?id={id}"),
            format!("{ACTIVATION_SCHEME}://evil/open?id={id}"),
            format!("{ACTIVATION_SCHEME}://{ACTIVATION_HOST}/elsewhere?id={id}"),
            format!("{ACTIVATION_SCHEME}://{ACTIVATION_HOST}{ACTIVATION_PATH}?id={id}&next=https://evil.test"),
        ] {
            assert!(activation_id_from_url(&url::Url::parse(&raw).unwrap()).is_none());
        }
    }

    #[test]
    fn present_telemetry_outcome_excludes_permission_denials_and_timeouts() {
        assert_eq!(present_telemetry_outcome(Ok(2)), Some(("ok", 2)));
        assert_eq!(
            present_telemetry_outcome(Err(DisplayNotificationError::PresentFailed(15))),
            Some(("error", 15))
        );
        assert_eq!(
            present_telemetry_outcome(Err(DisplayNotificationError::PermissionDenied)),
            None
        );
        assert_eq!(
            present_telemetry_outcome(Err(DisplayNotificationError::PermissionTimeout)),
            None
        );
    }

    #[test]
    fn macos_auth_decision_classifies_cached_denied_live_denied_and_timeout_without_present_error()
    {
        assert_eq!(classify_macos_auth_decision(Some(true), None), Ok(()));
        assert_eq!(classify_macos_auth_decision(None, Some(Ok(Ok(())))), Ok(()));

        let cached_denied = classify_macos_auth_decision(Some(false), None).unwrap_err();
        assert_eq!(
            cached_denied,
            (DisplayNotificationError::PermissionDenied, None)
        );
        assert_eq!(present_telemetry_outcome(Err(cached_denied.0)), None);

        let live_denied = classify_macos_auth_decision(None, Some(Ok(Err(())))).unwrap_err();
        assert_eq!(
            live_denied,
            (DisplayNotificationError::PermissionDenied, Some("denied"))
        );
        assert_eq!(present_telemetry_outcome(Err(live_denied.0)), None);

        let timed_out = classify_macos_auth_decision(None, Some(Err(()))).unwrap_err();
        assert_eq!(
            timed_out,
            (DisplayNotificationError::PermissionTimeout, Some("timeout"))
        );
        assert_eq!(present_telemetry_outcome(Err(timed_out.0)), None);
    }

    #[test]
    fn macos_completion_results_fail_closed() {
        assert_eq!(macos_authorization_result(true, false), Ok(()));
        assert_eq!(macos_authorization_result(false, false), Err(()));
        assert_eq!(macos_authorization_result(true, true), Err(()));
        assert_eq!(macos_add_result(false), Ok(()));
        assert_eq!(macos_add_result(true), Err(()));
    }

    #[test]
    fn macos_bundle_identity_requires_app_extension_and_non_empty_identifier() {
        use std::path::Path;

        assert!(macos_has_app_bundle_identity(
            Some(Path::new("/Applications/Alook.app")),
            Some("ai.alook.desktop")
        ));
        assert!(macos_has_app_bundle_identity(
            Some(Path::new("/Applications/Alook.APP")),
            Some("ai.alook.desktop")
        ));
        assert!(!macos_has_app_bundle_identity(
            Some(Path::new("/usr/local/bin/alook-desktop")),
            Some("ai.alook.desktop")
        ));
        assert!(!macos_has_app_bundle_identity(
            Some(Path::new("/Applications/Alook.app")),
            None
        ));
        assert!(!macos_has_app_bundle_identity(
            Some(Path::new("/Applications/Alook.app")),
            Some("   ")
        ));
        assert!(!macos_has_app_bundle_identity(
            None,
            Some("ai.alook.desktop")
        ));
    }

    #[test]
    fn macos_auth_cache_honors_granted_denied_ttls_and_invalidation() {
        let mut cache = MacosAuthCache::default();
        let t0 = std::time::Instant::now();
        assert_eq!(cache.check(t0), None);

        cache.record(true, t0);
        assert_eq!(
            cache.check(t0 + MACOS_AUTH_GRANTED_TTL - std::time::Duration::from_secs(1)),
            Some(true)
        );
        assert_eq!(cache.check(t0 + MACOS_AUTH_GRANTED_TTL), None);

        cache.record(false, t0);
        assert_eq!(
            cache.check(t0 + MACOS_AUTH_DENIED_TTL - std::time::Duration::from_secs(1)),
            Some(false)
        );
        assert_eq!(cache.check(t0 + MACOS_AUTH_DENIED_TTL), None);

        cache.record(true, t0);
        cache.invalidate();
        assert_eq!(cache.check(t0), None);
    }

    #[test]
    fn windows_toast_xml_and_aumid_helpers_use_foreground_activation() {
        let id = deterministic_notification_id("viewer_1", "msg_1");
        let xml = build_windows_toast_xml(&id, "A & B <title>", "Hello \"world\" 'ok'");
        assert!(!xml.contains("activationType=\"protocol\""));
        assert!(xml.contains(&format!(
            "launch=\"{ACTIVATION_SCHEME}://{ACTIVATION_HOST}{ACTIVATION_PATH}?id={id}\""
        )));
        assert!(xml.contains("<text>A &amp; B &lt;title&gt;</text>"));
        assert!(xml.contains("<text>Hello &quot;world&quot; &apos;ok&apos;</text>"));

        let args = format!("{ACTIVATION_SCHEME}://{ACTIVATION_HOST}{ACTIVATION_PATH}?id={id}");
        assert_eq!(parse_windows_activation_args(&args), Some(id));
        assert_eq!(parse_windows_activation_args("https://evil.example/?id=1"), None);

        let encoded = encode_utf16_nul_bytes(WINDOWS_AUMID_DISPLAY_NAME);
        assert_eq!(encoded, b"A\0l\0o\0o\0k\0\0\0");
        assert!(WINDOWS_AUMID_REG_SUBKEY.ends_with("ai.alook.desktop"));
        assert_eq!(MAX_WINDOWS_TOAST_HANDLES, 64);
    }
}
