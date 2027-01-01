use crate::ipc_error::TauriCommandError as Err;
use crate::mobile_system_notification::validate_target_id;
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(mobile)]
use {crate::native_command_guard::guard, tauri::{Manager, WebviewWindow}, tauri_plugin_mobile_push::MobilePushExt};

const SIGN_DOMAINS: &[&str] = &["alook-owner-msg-v1\n", "alook-owner-ctrl-v1\n", "alook-owner-renew-v1\n"];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileOwnerAuthRequest {
    pub action: String,
    pub owner_user_id: Option<String>,
    pub device_label: Option<String>,
    pub owner_handle: Option<String>,
    #[serde(default)] pub create: bool,
    pub owner_root_pub_key: Option<String>,
    pub cert: Option<Value>,
    #[serde(default)] pub min_revocation_rev: u64,
    pub signing_input: Option<String>,
    #[serde(default)] pub cert_only: bool,
}

fn bad(msg: &str) -> Err { Err::new("invalid_request", msg) }
pub(crate) fn is_b64url_len(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn is_invisible_or_ctrl(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{180E}'
                | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}'
                | '\u{3164}' | '\u{FEFF}' | '\u{FFA0}'
        )
}

pub(crate) fn clean_owner_handle(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let body = trimmed.strip_prefix('@').unwrap_or(trimmed);
    let (name, disc) = body.rsplit_once('#')?;
    if disc.len() < 4 || !disc.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let name_len = name.chars().count();
    if name_len == 0 || name_len > 80 || name.starts_with(' ') || name.ends_with(' ') || name.contains("  ") {
        return None;
    }
    if name.chars().any(|c| {
        (c != ' ' && c.is_whitespace()) || is_invisible_or_ctrl(c) || matches!(c, '/' | '@' | '#')
    }) {
        return None;
    }
    Some(body.to_string())
}

pub(crate) fn validate_and_build_plugin_payload(req: MobileOwnerAuthRequest) -> Result<(Value, bool), Err> {
    if let Some(ref owner) = req.owner_user_id { validate_target_id(owner)?; }
    let label = req.device_label.as_deref().map(str::trim)
        .map(|t| (!t.is_empty() && t.len() <= 120).then(|| t.to_string()).ok_or_else(|| bad("Device label is invalid")))
        .transpose()?;
    let handle = req.owner_handle.as_deref().and_then(clean_owner_handle);
    if req.action == "clear" {
        return Ok((json!({ "action": "clear", "ownerUserId": req.owner_user_id, "certOnly": req.cert_only }), false));
    }
    let owner = req.owner_user_id.as_deref().ok_or_else(|| bad("Owner user id is required"))?;
    match req.action.as_str() {
        "load" if req.create && label.is_none() => Err(bad("Device label is required")),
        "load" => Ok((json!({
            "action": "load", "ownerUserId": owner, "deviceLabel": label, "ownerHandle": handle, "create": req.create,
        }), false)),
        "saveCert" => {
            let root = req.owner_root_pub_key.as_deref().filter(|s| is_b64url_len(s, 43))
                .ok_or_else(|| bad("Owner device cert payload is invalid"))?;
            let cert_json = req.cert.as_ref().filter(|v| v.is_object())
                .and_then(|v| serde_json::to_string(v).ok()).filter(|s| s.len() <= 8 * 1024)
                .ok_or_else(|| bad("Owner device cert payload is invalid"))?;
            Ok((json!({
                "action": "saveCert", "ownerUserId": owner, "ownerRootPubKey": root, "certJson": cert_json,
                "minRevocationRev": req.min_revocation_rev, "deviceLabel": label, "ownerHandle": handle,
            }), false))
        }
        "sign" => {
            let input = req.signing_input.as_deref()
                .filter(|s| s.len() <= 16 * 1024 && SIGN_DOMAINS.iter().any(|p| s.starts_with(p)))
                .ok_or_else(|| bad("Owner signing input is invalid"))?;
            Ok((json!({ "action": "sign", "ownerUserId": owner, "signingInput": input }), true))
        }
        _ => Err(bad("Unknown owner device action")),
    }
}

#[cfg(mobile)]
#[tauri::command]
pub async fn mobile_owner_auth(window: WebviewWindow, request: MobileOwnerAuthRequest) -> Result<Value, Err> {
    guard(&window).map_err(|c| Err::new(c, "Caller is not trusted"))?;
    let (payload, is_sign) = validate_and_build_plugin_payload(request)?;
    let res = window.app_handle().mobile_push().owner_device_auth(payload).await.map_err(Err::from)?;
    if is_sign && !res.get("signature").and_then(Value::as_str).is_some_and(|s| is_b64url_len(s, 86)) {
        return Err(Err::new("invalid_native_response", "Native signature is invalid"));
    }
    Ok(res)
}
#[cfg(test)]
#[path = "mobile_owner_auth_tests.rs"]
mod tests;
