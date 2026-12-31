use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionResponse {
    pub permission_state: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationSnapshot {
    pub installation_id: String,
    pub platform: String,
    pub provider_environment: String,
    pub provider_token: Option<String>,
    pub previous_provider_token: Option<String>,
    pub app_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_activity_start_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_activity_push_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub promoted_notifications_enabled: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activation {
    pub notification_id: String,
    pub message_id: String,
    pub target_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewer_user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deep_link_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct MobileSystemNotificationError {
    pub code: String,
    pub message: String,
}

impl MobileSystemNotificationError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

fn safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_target_id(target_id: &str) -> Result<(), MobileSystemNotificationError> {
    if safe_id(target_id) {
        Ok(())
    } else {
        Err(MobileSystemNotificationError::new(
            "invalid_request",
            "Notification target id is invalid",
        ))
    }
}

fn uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23]
            .into_iter()
            .all(|index| bytes[index] == b'-')
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| [8, 13, 18, 23].contains(&index) || byte.is_ascii_hexdigit())
}

fn valid_token(value: &str) -> bool {
    (16..=4096).contains(&value.len()) && !value.chars().any(char::is_control)
}

fn valid_hex_live_activity_token(value: &str) -> bool {
    (64..=512).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_capability_flag(value: &str) -> bool {
    matches!(
        value,
        "rich_ios" | "direct_reply_android" | "live_activity_ios" | "live_updates_android"
    )
}

const ALLOWED_PANEL_IDS: &[&str] = &["tasks"];

pub fn valid_deep_link_path(value: &str) -> bool {
    if value.is_empty()
        || value.len() > 300
        || value.contains("..")
        || value.contains("//")
        || value.contains('|')
        || value.contains('#')
        || value.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    let (path, query) = value.split_once('?').map_or((value, None), |(p, q)| (p, Some(q)));
    if path == "/c/me" {
        return query
            .and_then(|q| q.strip_prefix("panel="))
            .is_some_and(|panel| ALLOWED_PANEL_IDS.contains(&panel));
    }
    if let Some(q) = query {
        let valid_seq = q
            .strip_prefix("seq=")
            .filter(|s| !s.is_empty() && !s.starts_with('0'))
            .and_then(|s| s.parse::<u64>().ok())
            .is_some_and(|n| n > 0);
        if !valid_seq {
            return false;
        }
    }
    if path == "/c/me/bots" {
        return true;
    }
    if let Some(target) = path.strip_prefix("/c/me/") {
        return safe_id(target);
    }
    path.strip_prefix("/c/channels/")
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(server_id, channel_id)| safe_id(server_id) && safe_id(channel_id))
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_direct_reply_token(token: &str) -> Result<(), MobileSystemNotificationError> {
    let valid = token
        .strip_prefix("adr_")
        .is_some_and(|hex| hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    if valid {
        Ok(())
    } else {
        Err(MobileSystemNotificationError::new("invalid_request", "Direct reply token is invalid"))
    }
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_live_status_snapshot_json(
    value: &serde_json::Value,
) -> Result<String, MobileSystemNotificationError> {
    if !value.is_object() {
        return Err(MobileSystemNotificationError::new("invalid_request", "Live status snapshot must be an object"));
    }
    let serialized = serde_json::to_string(value)
        .map_err(|_| MobileSystemNotificationError::new("invalid_request", "Live status snapshot is invalid"))?;
    if serialized.len() > 1536 {
        return Err(MobileSystemNotificationError::new("invalid_request", "Live status snapshot exceeds maximum size"));
    }
    Ok(serialized)
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_live_status_avatar_url(value: &str) -> Result<(), MobileSystemNotificationError> {
    let invalid = || MobileSystemNotificationError::new("invalid_request", "Live status avatar url is invalid");
    if value.is_empty() || value.len() > 180 || value.contains("..") {
        return Err(invalid());
    }
    let (path, query) = value.split_once('?').map_or((value, None), |(p, q)| (p, Some(q)));
    let valid_path = path
        .strip_prefix("/api/community/users/")
        .and_then(|rest| rest.strip_suffix("/avatar"))
        .is_some_and(safe_id);
    let valid_query = query.map_or(true, |q| {
        q.strip_prefix("v=")
            .is_some_and(|v| !v.is_empty() && !v.starts_with('0') && v.bytes().all(|b| b.is_ascii_digit()))
    });
    if valid_path && valid_query { Ok(()) } else { Err(invalid()) }
}

#[cfg_attr(not(mobile), allow(dead_code))]
pub fn validate_live_status_avatar_base64(value: &str) -> Result<(), MobileSystemNotificationError> {
    let invalid = || MobileSystemNotificationError::new("invalid_request", "Live status avatar data is invalid");
    const MAX_BYTES: usize = 16 * 1024;
    if value.is_empty() || value.len() > 21_848 {
        return Err(invalid());
    }
    let out = STANDARD.decode(value).map_err(|_| invalid())?;
    let is_image = out.starts_with(&[0xFF, 0xD8, 0xFF])
        || out.starts_with(&[0x89, 0x50, 0x4E, 0x47])
        || (out.len() >= 12 && &out[0..4] == b"RIFF" && &out[8..12] == b"WEBP");
    if !out.is_empty() && out.len() <= MAX_BYTES && is_image { Ok(()) } else { Err(invalid()) }
}

pub fn validate_permission(
    permission: PermissionResponse,
) -> Result<PermissionResponse, MobileSystemNotificationError> {
    if matches!(
        permission.permission_state.as_str(),
        "granted" | "denied" | "prompt"
    ) {
        Ok(permission)
    } else {
        Err(MobileSystemNotificationError::new(
            "invalid_native_response",
            "Native permission state is invalid",
        ))
    }
}

pub fn validate_snapshot(
    snapshot: RegistrationSnapshot,
) -> Result<RegistrationSnapshot, MobileSystemNotificationError> {
    if !uuid(&snapshot.installation_id)
        || !matches!(snapshot.platform.as_str(), "ios" | "android")
        || !matches!(
            snapshot.provider_environment.as_str(),
            "sandbox" | "production"
        )
        || (snapshot.platform == "android" && snapshot.provider_environment != "production")
        || snapshot
            .provider_token
            .as_deref()
            .is_some_and(|token| !valid_token(token))
        || snapshot
            .previous_provider_token
            .as_deref()
            .is_some_and(|token| !valid_token(token))
        || snapshot.previous_provider_token.is_some()
            && snapshot.previous_provider_token == snapshot.provider_token
        || snapshot
            .app_version
            .as_deref()
            .is_some_and(|version| version.is_empty() || version.len() > 128)
        || snapshot.capabilities.as_ref().is_some_and(|caps| {
            caps.len() > 4 || caps.iter().any(|flag| !valid_capability_flag(flag))
        })
        || snapshot
            .live_activity_start_token
            .as_deref()
            .is_some_and(|token| !valid_hex_live_activity_token(token))
        || snapshot
            .live_activity_push_token
            .as_deref()
            .is_some_and(|token| !valid_hex_live_activity_token(token))
    {
        return Err(MobileSystemNotificationError::new(
            "invalid_native_response",
            "Native registration state is invalid",
        ));
    }
    Ok(snapshot)
}

pub fn validate_provider_token(token: &str) -> Result<(), MobileSystemNotificationError> {
    if valid_token(token) {
        Ok(())
    } else {
        Err(MobileSystemNotificationError::new(
            "invalid_request",
            "Provider token is invalid",
        ))
    }
}

pub fn validate_notification_id(
    notification_id: &str,
) -> Result<(), MobileSystemNotificationError> {
    if uuid(notification_id) {
        Ok(())
    } else {
        Err(MobileSystemNotificationError::new(
            "invalid_request",
            "Notification id is invalid",
        ))
    }
}

pub fn validate_activation(
    activation: Option<Activation>,
) -> Result<Option<Activation>, MobileSystemNotificationError> {
    if let Some(value) = activation.as_ref() {
        if !uuid(&value.notification_id)
            || !safe_id(&value.message_id)
            || !safe_id(&value.target_id)
            || value
                .viewer_user_id
                .as_deref()
                .is_some_and(|viewer| !safe_id(viewer))
            || value
                .target_kind
                .as_deref()
                .is_some_and(|kind| !matches!(kind, "dm" | "server"))
            || (value.target_kind.as_deref() == Some("dm") && value.server_id.is_some())
            || value
                .server_id
                .as_deref()
                .is_some_and(|server| !safe_id(server))
            || value.seq.is_some_and(|seq| seq == 0)
            || value
                .deep_link_path
                .as_deref()
                .is_some_and(|path| !valid_deep_link_path(path))
        {
            return Err(MobileSystemNotificationError::new(
                "invalid_native_response",
                "Native notification route is invalid",
            ));
        }
    }
    Ok(activation)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> RegistrationSnapshot {
        RegistrationSnapshot {
            installation_id: "123e4567-e89b-42d3-a456-426614174000".to_string(),
            platform: "ios".to_string(),
            provider_environment: "sandbox".to_string(),
            provider_token: Some("0123456789abcdef".to_string()),
            previous_provider_token: None,
            app_version: Some("0.1.36".to_string()),
            capabilities: None,
            live_activity_start_token: None,
            live_activity_push_token: None,
            promoted_notifications_enabled: None,
        }
    }

    #[test]
    fn accepts_only_allowlisted_permission_states() {
        for state in ["granted", "denied", "prompt"] {
            let permission = PermissionResponse {
                permission_state: state.to_string(),
            };
            assert_eq!(
                validate_permission(permission).unwrap().permission_state,
                state
            );
        }

        let error = validate_permission(PermissionResponse {
            permission_state: "unknown".to_string(),
        })
        .unwrap_err();
        assert_eq!(error.code, "invalid_native_response");
    }

    #[test]
    fn accepts_valid_provider_tokens_and_rejects_invalid_values() {
        assert!(validate_provider_token("0123456789abcdef").is_ok());
        assert!(validate_provider_token(&"a".repeat(4096)).is_ok());

        for token in [
            "short".to_string(),
            "0123456789abcde\n".to_string(),
            "a".repeat(4097),
        ] {
            let error = validate_provider_token(&token).unwrap_err();
            assert_eq!(error.code, "invalid_request");
            assert!(!error.message.contains(&token));
        }
    }

    #[test]
    fn accepts_exact_mobile_registration_state() {
        assert!(validate_snapshot(snapshot()).is_ok());
        let mut android = snapshot();
        android.platform = "android".to_string();
        android.provider_environment = "production".to_string();
        android.previous_provider_token = Some("fedcba9876543210".to_string());
        assert!(validate_snapshot(android).is_ok());
    }

    #[test]
    fn rejects_invalid_registration_state_without_echoing_tokens() {
        for mutate in [
            |value: &mut RegistrationSnapshot| value.installation_id = "bad".to_string(),
            |value: &mut RegistrationSnapshot| value.platform = "desktop".to_string(),
            |value: &mut RegistrationSnapshot| value.provider_token = Some("short".to_string()),
            |value: &mut RegistrationSnapshot| {
                value.previous_provider_token = value.provider_token.clone()
            },
        ] {
            let mut value = snapshot();
            mutate(&mut value);
            let error = validate_snapshot(value).unwrap_err();
            assert_eq!(error.code, "invalid_native_response");
            assert!(!error.message.contains("0123456789abcdef"));
        }

        let mut android = snapshot();
        android.platform = "android".to_string();
        assert!(validate_snapshot(android).is_err());
    }

    #[test]
    fn accepts_only_allowlisted_activation_shape_values() {
        let value = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: Some("server".to_string()),
            server_id: Some("server_1".to_string()),
            seq: Some(42),
            deep_link_path: Some("/c/channels/server_1/channel-2?seq=42".to_string()),
        };
        assert!(validate_activation(Some(value)).is_ok());
        assert!(validate_activation(None).is_ok());

        let dm_value = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "dm-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: Some("dm".to_string()),
            server_id: None,
            seq: Some(5),
            deep_link_path: None,
        };
        let dm_json = serde_json::to_string(&dm_value).unwrap();
        assert!(dm_json.contains("\"targetKind\":\"dm\""));
        assert!(!dm_json.contains("serverId"));
        assert!(validate_activation(Some(dm_value)).is_ok());

        let legacy = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: None,
            target_kind: None,
            server_id: None,
            seq: None,
            deep_link_path: None,
        };
        assert!(!serde_json::to_string(&legacy)
            .unwrap()
            .contains("targetKind"));
        assert!(validate_activation(Some(legacy.clone())).is_ok());

        let invalid = Activation {
            notification_id: "bad".to_string(),
            message_id: "../message".to_string(),
            target_id: "channel".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: None,
            server_id: None,
            seq: None,
            deep_link_path: None,
        };
        assert!(validate_activation(Some(invalid)).is_err());

        let invalid_viewer = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("../viewer".to_string()),
            target_kind: None,
            server_id: None,
            seq: None,
            deep_link_path: None,
        };
        assert!(validate_activation(Some(invalid_viewer)).is_err());

        let invalid_kind = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: Some("group".to_string()),
            server_id: None,
            seq: None,
            deep_link_path: None,
        };
        assert!(validate_activation(Some(invalid_kind)).is_err());

        let contradictory_dm = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: Some("dm".to_string()),
            server_id: Some("server_1".to_string()),
            seq: Some(1),
            deep_link_path: None,
        };
        assert!(validate_activation(Some(contradictory_dm)).is_err());

        let invalid_server = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: None,
            server_id: Some("../server".to_string()),
            seq: Some(42),
            deep_link_path: None,
        };
        assert!(validate_activation(Some(invalid_server)).is_err());

        let invalid_seq = Activation {
            notification_id: "4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e".to_string(),
            message_id: "message_1".to_string(),
            target_id: "channel-2".to_string(),
            viewer_user_id: Some("viewer_1".to_string()),
            target_kind: None,
            server_id: Some("server_1".to_string()),
            seq: Some(0),
            deep_link_path: None,
        };
        assert!(validate_activation(Some(invalid_seq)).is_err());

        assert!(validate_activation(Some(Activation {
            deep_link_path: Some("/c/me?panel=tasks".to_string()),
            ..legacy.clone()
        }))
        .is_ok());
        assert!(validate_activation(Some(Activation {
            deep_link_path: Some("/c/me/bots".to_string()),
            ..legacy.clone()
        }))
        .is_ok());

        for bad_link in [
            "//evil.example/c/me/bots",
            "https://evil.example/c/me/bots",
            "/c/me/../admin",
            "/c/me",
            "/c/me?panel=unknown",
            "/c/me?panel=tasks&extra=1",
            "/c/me?panel=tasks#frag",
            "/c/me?panel=tasks|pipe",
            "/c/me/bots?foo=1",
            "/c/me/bots?seq=0",
        ] {
            assert!(validate_activation(Some(Activation {
                deep_link_path: Some(bad_link.to_string()),
                ..legacy.clone()
            }))
            .is_err());
        }
    }

    #[test]
    fn validates_direct_reply_tokens_capabilities_and_live_status_budget() {
        assert!(validate_direct_reply_token(&format!("adr_{}", "a".repeat(64))).is_ok());
        assert!(validate_direct_reply_token("short").is_err());
        assert!(validate_direct_reply_token(&format!("adr_{}", "A".repeat(64))).is_err());

        let mut cap_snap = snapshot();
        cap_snap.capabilities = Some(vec![
            "direct_reply_android".to_string(),
            "live_updates_android".to_string(),
        ]);
        cap_snap.promoted_notifications_enabled = Some(true);
        assert!(validate_snapshot(cap_snap.clone()).is_ok());
        cap_snap.capabilities = Some(vec!["unknown".to_string()]);
        assert!(validate_snapshot(cap_snap).is_err());

        let ok_json = serde_json::json!({ "version": 1, "phase": "active" });
        assert!(validate_live_status_snapshot_json(&ok_json).is_ok());
        let big_json = serde_json::json!({ "pad": "x".repeat(2000) });
        assert!(validate_live_status_snapshot_json(&big_json).is_err());
    }

    #[test]
    fn accepts_only_uuid_shaped_notification_ids() {
        assert!(validate_notification_id("4f3bb3fd-5d7f-4a26-8e0e-3ddd1154f71e").is_ok());
        assert!(validate_notification_id("bad").is_err());
    }

    #[test]
    fn uses_the_same_safe_id_contract_for_viewers_and_targets() {
        for value in ["viewer_1", "channel-2", &"a".repeat(128)] {
            assert!(validate_target_id(value).is_ok());
        }
        for value in ["", "../viewer", "channel:1", &"a".repeat(129)] {
            assert!(validate_target_id(value).is_err());
        }
    }

    #[test]
    fn validates_live_status_avatar_url_and_base64_bounds() {
        assert!(validate_live_status_avatar_url("/api/community/users/bot_1/avatar").is_ok());
        assert!(validate_live_status_avatar_url("/api/community/users/bot-2/avatar?v=3").is_ok());
        for bad in [
            "", "/api/community/bots/bot_1/avatar", "https://alook.ai/api/community/users/u1/avatar",
            "https://lh3.googleusercontent.com/a/example", "/api/community/users/../avatar",
            "/api/community/users/u1/avatar?v=0", "/api/community/users/u1/avatar?v=1&x=2",
        ] {
            assert!(validate_live_status_avatar_url(bad).is_err(), "expected reject: {bad}");
        }
        let jpeg = STANDARD.encode([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]);
        let png = STANDARD.encode([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        let webp = STANDARD.encode(b"RIFF\x04\x00\x00\x00WEBP");
        assert!(validate_live_status_avatar_base64(&jpeg).is_ok());
        assert!(validate_live_status_avatar_base64(&png).is_ok());
        assert!(validate_live_status_avatar_base64(&webp).is_ok());
        let mut oversized = vec![0xFF, 0xD8, 0xFF];
        oversized.resize(16 * 1024 + 1, 0xAB);
        assert!(validate_live_status_avatar_base64(&STANDARD.encode(&oversized)).is_err());
        assert!(validate_live_status_avatar_base64("").is_err());
        assert!(validate_live_status_avatar_base64("%%%not-base64%%%").is_err());
        assert!(validate_live_status_avatar_base64(&STANDARD.encode(b"not-an-image")).is_err());
    }
}
