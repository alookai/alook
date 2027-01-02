use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::signature::{Ed25519KeyPair, UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) const OWNER_AUTH_CTRL_DOMAIN: &str = "alook-owner-ctrl-v1\n";
pub(crate) const OWNER_AUTH_MSG_DOMAIN: &str = "alook-owner-msg-v1\n";
pub(crate) const OWNER_AUTH_CERT_DOMAIN: &str = "alook-owner-cert-v1\n";
pub(crate) const OWNER_AUTH_REVOKE_DOMAIN: &str = "alook-owner-revoke-v1\n";
pub(crate) const OWNER_AUTH_RENEW_DOMAIN: &str = "alook-owner-renew-v1\n";
pub(crate) const OWNER_DEVICES_STORE_DOMAIN: &str = "alook-owner-devices-store-v1\n";
pub(crate) const OWNER_BOT_MESSAGE_SCOPE: &str = "bot:message";

pub(crate) const OWNER_AUTH_EPHEMERAL_TTL_MS: u64 = 120_000;
pub(crate) const OWNER_AUTH_CLOCK_SKEW_MS: u64 = 5 * 60_000;
pub(crate) const OWNER_DEVICE_CERT_MAX_TTL_MS: u64 = 30 * 86_400_000;
pub(crate) const OWNER_DEVICE_CERT_ISSUE_TTL_MS: u64 = 14 * 86_400_000;
pub(crate) const OWNER_DEVICE_RENEW_WINDOW_MS: u64 = 7 * 86_400_000;
pub(crate) const OWNER_DEVICE_MAX_LIFETIME_MS: u64 = 90 * 86_400_000;
pub(crate) const OWNER_REVOCATION_ISSUE_TTL_MS: u64 = 7 * 86_400_000;
pub(crate) const OWNER_REVOCATION_RENEW_WINDOW_MS: u64 = 3 * 86_400_000 + 12 * 3_600_000;
pub(crate) const MAX_REVOKED_KEYS: usize = 256;
pub(crate) const KEY_ID_B64_LEN: usize = 22;

const MAX_SAFE_INT: u64 = (1 << 53) - 1;

/// Single source of truth for all 17 owner-auth scopes: `(name, delegatable, human_title)`.
pub(crate) const SCOPES: &[(&str, bool, &str)] = &[
    ("pii:manage", true, "Privacy filter settings"),
    ("accounts:manage", true, "AI provider accounts"),
    ("email:approve_send", true, "Approve outgoing email"),
    ("email:connect", true, "Email account connection"),
    ("im:qr_start", true, "Link WeChat integration"),
    ("im:policy", true, "Messaging integration access"),
    ("local_clones:teardown_remote", true, "Disconnect remote bot"),
    ("local_triggers:manage", true, "Local automation rules"),
    ("bot:bind", true, "Add or update bot on computer"),
    ("bot:delete", true, "Delete bot"),
    ("diagnostics:collect", true, "Collect diagnostic report"),
    ("machine:delete", true, "Delete computer"),
    ("machine:update", true, "Update computer"),
    ("message:send", true, "Send messages"),
    ("bot:message", false, "Bot-to-bot messaging"),
    ("owner:rebind", false, "Replace main computer"),
    ("owner:inventory", false, "Trusted device list"),
];

pub(crate) fn find_scope(scope: &str) -> Option<(bool, &'static str)> {
    SCOPES.iter().find(|&&(n, _, _)| n == scope).map(|&(_, d, t)| (d, t))
}

pub(crate) fn is_valid_scope(scope: &str) -> bool {
    find_scope(scope).is_some()
}

pub(crate) fn is_bot_message_scopes(scopes: &DeviceAllowedScopes) -> bool {
    matches!(scopes, DeviceAllowedScopes::List(list) if list.len() == 1 && list[0] == OWNER_BOT_MESSAGE_SCOPE)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DeviceAllowedScopes {
    Preset(String),
    List(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDeviceCert {
    pub v: u32,
    pub owner_user_id: String,
    pub device_key_id: String,
    pub device_pub_key: String,
    pub device_label: String,
    pub allowed_scopes: DeviceAllowedScopes,
    pub issued_at: u64,
    pub expires_at: u64,
    pub enrolled_at: u64,
    pub max_lifetime_exp: u64,
    pub issuer_key_id: String,
    pub issuer_sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerRevocationList {
    pub v: u32,
    pub owner_user_id: String,
    pub rev: u64,
    pub revoked_key_ids: Vec<String>,
    pub issued_at: u64,
    #[serde(default)]
    pub expires_at: u64,
    pub issuer_key_id: String,
    pub issuer_sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerAuthEnvelope {
    pub v: u32,
    pub alg: String,
    pub key_id: String,
    pub pub_key: String,
    pub owner_user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub scope: String,
    pub nonce: String,
    pub iat: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exp: Option<u64>,
    pub payload_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_revocation_rev: Option<u64>,
    pub sig: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedDeviceRecord {
    pub device_key_id: String,
    pub device_pub_key: String,
    pub device_label: String,
    pub allowed_scopes: DeviceAllowedScopes,
    pub issued_at: u64,
    pub approved_at: u64,
    pub enrolled_at: u64,
    pub max_lifetime_exp: u64,
    pub expires_at: u64,
    pub last_renewed_at: u64,
    pub last_active_at: u64,
    #[serde(default)]
    pub renew_counter: u64,
}

impl TrustedDeviceRecord {
    pub(crate) fn from_cert(cert: &OwnerDeviceCert, approved_at: u64, now_ms: u64, renew_counter: u64) -> Self {
        Self {
            device_key_id: cert.device_key_id.clone(), device_pub_key: cert.device_pub_key.clone(),
            device_label: cert.device_label.clone(), allowed_scopes: cert.allowed_scopes.clone(),
            issued_at: cert.issued_at, approved_at, enrolled_at: cert.enrolled_at,
            max_lifetime_exp: cert.max_lifetime_exp, expires_at: cert.expires_at,
            last_renewed_at: now_ms, last_active_at: now_ms, renew_counter,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerStateSnapshot {
    pub owner_user_id: String,
    pub root_key_id: String,
    pub root_pub_key: String,
    pub revocation_rev: u64,
    #[serde(default)]
    pub is_primary: bool,
    pub trusted_devices: Vec<TrustedDeviceRecord>,
    pub revocation_list: OwnerRevocationList,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed_inventory: Option<OwnerAuthEnvelope>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerTrustBridgeResult {
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pub_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<OwnerStateSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_synced: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_pub_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_key_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_cert_expires_at: Option<u64>,
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn compute_key_id(raw_pub_key: &[u8]) -> Result<String, String> {
    if raw_pub_key.len() != 32 { return Err("invalid Ed25519 public key length".into()); }
    Ok(URL_SAFE_NO_PAD.encode(&Sha256::digest(raw_pub_key)[..16]))
}

pub(crate) fn random_b64url(byte_len: usize) -> Result<String, String> {
    let mut buf = vec![0u8; byte_len];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG failed: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(&buf))
}

pub(crate) fn is_valid_b64url(value: &str, min_len: usize, max_len: usize) -> bool {
    (min_len..=max_len).contains(&value.len())
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub(crate) fn sanitize_dialog_label(raw: &str) -> String {
    let clean: String = raw.chars().filter(|&c| {
        let u = c as u32;
        u > 0x1F && u != 0x7F && !(0x80..=0x9F).contains(&u)
            && !matches!(u, 0x061C | 0x200E | 0x200F | 0x202A..=0x202E | 0x2066..=0x2069)
    }).collect();
    clean.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn canonical_json(value: &Value) -> Result<String, String> {
    match value {
        Value::Null => Ok("null".into()),
        Value::Bool(b) => Ok(if *b { "true" } else { "false" }.into()),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                return (-(MAX_SAFE_INT as i64)..=(MAX_SAFE_INT as i64))
                    .contains(&i)
                    .then(|| i.to_string())
                    .ok_or_else(|| "canonical JSON rejects integer outside JS safe range".into());
            }
            if let Some(u) = n.as_u64() {
                return (u <= MAX_SAFE_INT)
                    .then(|| u.to_string())
                    .ok_or_else(|| "canonical JSON rejects integer outside JS safe range".into());
            }
            let f = n.as_f64().ok_or("canonical JSON rejects non-finite number")?;
            if !f.is_finite() || f.fract() != 0.0 || f.abs() > MAX_SAFE_INT as f64 {
                return Err("canonical JSON rejects non-integer or out-of-range float".into());
            }
            Ok(if f == 0.0 { "0".into() } else { (f as i64).to_string() })
        }
        Value::String(s) => serde_json::to_string(s).map_err(|e| format!("canonical JSON string encode failed: {e}")),
        Value::Array(items) => {
            Ok(format!("[{}]", items.iter().map(canonical_json).collect::<Result<Vec<_>, _>>()?.join(",")))
        }
        Value::Object(map) => {
            let mut entries: Vec<_> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            let parts = entries.into_iter().map(|(k, v)| {
                let ks = serde_json::to_string(k).map_err(|e| format!("canonical JSON key encode failed: {e}"))?;
                Ok(format!("{ks}:{}", canonical_json(v)?))
            }).collect::<Result<Vec<_>, String>>()?;
            Ok(format!("{{{}}}", parts.join(",")))
        }
    }
}

pub(crate) fn compute_payload_hash(payload: &Value) -> Result<String, String> {
    Ok(sha256_hex(canonical_json(payload)?.as_bytes()))
}

pub(crate) fn signing_input(domain: &str, value: &Value) -> Result<String, String> {
    Ok(format!("{domain}{}", canonical_json(value)?))
}

pub(crate) fn sign_domain_json(kp: &Ed25519KeyPair, domain: &str, value: &Value) -> Result<String, String> {
    Ok(URL_SAFE_NO_PAD.encode(kp.sign(signing_input(domain, value)?.as_bytes()).as_ref()))
}

/// Strict cert scope isolation: `"all_delegatable"`, isolated `["bot:message"]`, or 1..=24 delegatable scopes.
pub(crate) fn validate_cert_scopes(raw: &DeviceAllowedScopes) -> Result<DeviceAllowedScopes, String> {
    match raw {
        DeviceAllowedScopes::Preset(p) if p == "all_delegatable" => Ok(DeviceAllowedScopes::Preset(p.clone())),
        DeviceAllowedScopes::Preset(_) => Err("invalid delegated scope preset".into()),
        DeviceAllowedScopes::List(list) => {
            if list.is_empty() || list.len() > 24 { return Err("allowedScopes must contain 1 to 24 scopes".into()); }
            if list.len() == 1 && list[0] == OWNER_BOT_MESSAGE_SCOPE {
                return Ok(DeviceAllowedScopes::List(vec![OWNER_BOT_MESSAGE_SCOPE.into()]));
            }
            let mut dedup = Vec::with_capacity(list.len());
            for s in list {
                if !find_scope(s).is_some_and(|(delegatable, _)| delegatable) {
                    return Err("invalid delegated device cert scope".into());
                }
                if !dedup.contains(s) { dedup.push(s.clone()); }
            }
            Ok(DeviceAllowedScopes::List(dedup))
        }
    }
}

pub(crate) fn decode_ed25519_pubkey(b64: &str) -> Result<(Vec<u8>, String), String> {
    let trimmed = b64.trim();
    if trimmed.len() != 43 { return Err("invalid Ed25519 public key length".into()); }
    let raw = URL_SAFE_NO_PAD.decode(trimmed.as_bytes()).map_err(|_| "invalid Ed25519 public key".to_string())?;
    let id = compute_key_id(&raw)?;
    Ok((raw, id))
}

pub(crate) fn verify_ed25519_b64(raw_pub: &[u8], msg: &[u8], sig_b64: &str) -> Result<(), String> {
    if sig_b64.len() != 86 { return Err("invalid signature length".into()); }
    let raw_sig = URL_SAFE_NO_PAD.decode(sig_b64.as_bytes()).map_err(|_| "invalid signature encoding".to_string())?;
    UnparsedPublicKey::new(&ED25519, raw_pub).verify(msg, &raw_sig).map_err(|_| "signature verification failed".into())
}

pub(crate) fn cert_signing_value(cert: &OwnerDeviceCert) -> Value {
    let mut obj = serde_json::to_value(cert).expect("OwnerDeviceCert serialization");
    if let Some(m) = obj.as_object_mut() { m.remove("issuerSig"); }
    obj
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_envelope(
    kp: &Ed25519KeyPair, key_id: &str, pub_key: &str, owner_user_id: &str, scope: &str,
    machine_id: Option<&str>, payload: &Value, min_revocation_rev: Option<u64>, now_ms: u64,
) -> Result<OwnerAuthEnvelope, String> {
    if !is_valid_scope(scope) { return Err(format!("unsupported owner auth scope: {scope}")); }
    let clean_mid = machine_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let nonce = random_b64url(16)?;
    let payload_hash = compute_payload_hash(payload)?;
    let is_msg = matches!(scope, "message:send" | OWNER_BOT_MESSAGE_SCOPE);
    let exp = (!is_msg).then(|| now_ms.saturating_add(OWNER_AUTH_EPHEMERAL_TTL_MS));
    let mut sign_obj = json!({
        "v": 1, "keyId": key_id, "ownerUserId": owner_user_id, "machineId": clean_mid,
        "scope": scope, "nonce": nonce, "iat": now_ms, "exp": exp,
        "payloadHash": payload_hash, "minRevocationRev": min_revocation_rev,
    });
    sign_obj.as_object_mut().expect("object").retain(|_, v| !v.is_null());
    let domain = if is_msg { OWNER_AUTH_MSG_DOMAIN } else { OWNER_AUTH_CTRL_DOMAIN };
    let sig = sign_domain_json(kp, domain, &sign_obj)?;
    Ok(OwnerAuthEnvelope {
        v: 1, alg: "ed25519".into(), key_id: key_id.into(), pub_key: pub_key.into(),
        owner_user_id: owner_user_id.into(), machine_id: clean_mid, scope: scope.into(),
        nonce, iat: now_ms, exp, payload_hash, min_revocation_rev, sig,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_device_cert(
    kp: &Ed25519KeyPair, issuer_key_id: &str, owner_user_id: &str, device_pub_key: &str, device_label: &str,
    allowed_scopes: &DeviceAllowedScopes, enrolled_at: u64, max_lifetime_exp: u64, ttl_ms: Option<u64>, now_ms: u64,
) -> Result<OwnerDeviceCert, String> {
    let (_, device_key_id) = decode_ed25519_pubkey(device_pub_key)?;
    let label = sanitize_dialog_label(device_label);
    if label.is_empty() || label.len() > 120 { return Err("deviceLabel must be 1 to 120 characters".into()); }
    let scopes = validate_cert_scopes(allowed_scopes)?;
    let ttl = ttl_ms.unwrap_or(OWNER_DEVICE_CERT_ISSUE_TTL_MS);
    if ttl == 0 || ttl > OWNER_DEVICE_CERT_ISSUE_TTL_MS {
        return Err("device cert TTL must be between 1ms and 14 days".into());
    }
    let max_exp = enrolled_at.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS).min(max_lifetime_exp);
    let expires_at = now_ms.saturating_add(ttl).min(max_exp);
    if expires_at <= now_ms {
        return Err("device enrollment has reached its 90-day lifetime limit; pair again".into());
    }
    let mut cert = OwnerDeviceCert {
        v: 1, owner_user_id: owner_user_id.into(), device_key_id, device_pub_key: device_pub_key.trim().into(),
        device_label: label, allowed_scopes: scopes, issued_at: now_ms, expires_at, enrolled_at,
        max_lifetime_exp: max_exp, issuer_key_id: issuer_key_id.into(), issuer_sig: String::new(),
    };
    cert.issuer_sig = sign_domain_json(kp, OWNER_AUTH_CERT_DOMAIN, &cert_signing_value(&cert))?;
    Ok(cert)
}

pub(crate) fn sign_revocation_list(
    kp: &Ed25519KeyPair, issuer_key_id: &str, owner_user_id: &str, rev: u64, revoked_key_ids: &[String], now_ms: u64,
) -> Result<OwnerRevocationList, String> {
    if revoked_key_ids.len() > MAX_REVOKED_KEYS { return Err("revokedKeyIds exceeds maximum capacity".into()); }
    let expires_at = now_ms.saturating_add(OWNER_REVOCATION_ISSUE_TTL_MS);
    let sig = sign_domain_json(kp, OWNER_AUTH_REVOKE_DOMAIN, &json!({
        "v": 1, "ownerUserId": owner_user_id, "rev": rev, "revokedKeyIds": revoked_key_ids,
        "issuedAt": now_ms, "expiresAt": expires_at, "issuerKeyId": issuer_key_id,
    }))?;
    Ok(OwnerRevocationList {
        v: 1, owner_user_id: owner_user_id.into(), rev, revoked_key_ids: revoked_key_ids.to_vec(),
        issued_at: now_ms, expires_at, issuer_key_id: issuer_key_id.into(), issuer_sig: sig,
    })
}

pub(crate) fn is_revocation_list_fresh(crl: &OwnerRevocationList, rev: u64, now_ms: u64) -> bool {
    crl.rev == rev && crl.expires_at.saturating_sub(now_ms) >= OWNER_REVOCATION_RENEW_WINDOW_MS
}

fn clip_preview(clean: &str, with_total: bool) -> String {
    let count = clean.chars().count();
    if count <= 64 { return clean.to_string(); }
    let clipped: String = clean.chars().take(64).collect();
    if with_total { format!("{clipped}… ({count} chars total)") } else { format!("{clipped}…") }
}

const IM_POLICY_ALLOWED_KEYS: &[&str] = &[
    "type", "botId", "triggerId", "provider", "action", "senderId", "enabled", "name",
    "accessPolicy", "allowedSenders", "instruction", "accountEmail", "folderOrLabel",
    "outboundPolicy", "replyMode", "readScope",
];

fn is_routine_im_policy(payload: &Value) -> bool {
    let Some(map) = payload.as_object() else { return false };
    if map.get("type").and_then(Value::as_str) != Some("im:config_sync") {
        return false;
    }
    if map.keys().any(|k| !IM_POLICY_ALLOWED_KEYS.contains(&k.as_str())) {
        return false;
    }
    let has_str = |key: &str, allowed: &[&str]| {
        matches!(map.get(key), Some(Value::String(s)) if allowed.contains(&s.as_str()))
    };
    let absent_or_str = |key: &str, allowed: &[&str]| match map.get(key) {
        None => true,
        Some(Value::String(s)) => allowed.contains(&s.as_str()),
        Some(_) => false,
    };
    match map.get("action").and_then(Value::as_str) {
        Some("upsert") => {
            if !has_str("accessPolicy", &["allowlist"]) {
                return false;
            }
            match map.get("provider").and_then(Value::as_str) {
                Some("gmail") => {
                    has_str("outboundPolicy", &["approval_required"])
                        && has_str("readScope", &["allowed_senders"])
                        && absent_or_str("replyMode", &["read_only", "draft_only", "ask_first"])
                }
                Some("wechat") => {
                    absent_or_str("outboundPolicy", &["approval_required"])
                        && absent_or_str("replyMode", &["read_only", "draft_only", "ask_first"])
                        && absent_or_str("readScope", &["allowed_senders"])
                }
                _ => false,
            }
        }
        Some("allow_sender" | "set_enabled" | "delete") => {
            ["accessPolicy", "outboundPolicy", "replyMode", "readScope"]
                .iter()
                .all(|k| !map.contains_key(*k))
        }
        _ => false,
    }
}

fn is_routine_accounts_manage(payload: &Value) -> bool {
    payload.get("type").and_then(Value::as_str) == Some("accounts:manage")
        && matches!(
            payload.get("operation").and_then(|o| o.get("type")).and_then(Value::as_str),
            Some("switch" | "set_policy" | "reorder" | "rename" | "login_start" | "login_submit_code" | "login_cancel")
        )
}

/// Native OS confirmation on Main Computer is fail-closed: only explicitly allowlisted
/// routine daily controls sign silently; high-risk, widening, and unknown scopes confirm.
pub(crate) fn control_requires_native_confirm(scope: &str, payload: &Value) -> bool {
    match scope {
        "bot:bind"
        | "local_clones:teardown_remote"
        | "email:approve_send"
        | "email:connect"
        | "im:qr_start"
        | "machine:update"
        | "diagnostics:collect"
        | "local_triggers:manage" => false,
        "accounts:manage" => !is_routine_accounts_manage(payload),
        "im:policy" => !is_routine_im_policy(payload),
        _ => true,
    }
}

/// Formats a human-readable confirmation prompt for high-privilege control actions
/// (zero raw scope IDs or internal identifiers).
pub(crate) fn format_control_confirm_dialog(
    scope: &str, _machine_id: Option<&str>, payload: &Value,
) -> (String, String, &'static str) {
    let clean_str = |v: Option<&Value>| v.and_then(Value::as_str).map(sanitize_dialog_label).filter(|s| !s.is_empty());
    let is_rt = scope == "machine:update"
        && payload.get("type").and_then(Value::as_str) == Some("machine:update_runtime");
    let human_title = if is_rt {
        "Update AI runtime"
    } else {
        find_scope(scope).map_or("Account security setting", |(_, t)| t)
    };
    let mut details = Vec::new();
    let op_val = payload.get("operation").unwrap_or(&Value::Null);
    if let Some(t) = clean_str(op_val.get("type")) {
        details.push(format!("Operation: {}", clip_preview(&t, false)));
    }
    let sources = [payload, op_val];
    for (field, label, with_total) in [
        ("runtimeId", "Runtime", false), ("targetVersion", "Version", false), ("name", "Name", false),
        ("label", "Label", false), ("accountEmail", "Email", false), ("folderOrLabel", "Folder", false),
        ("provider", "Service", false), ("decision", "Decision", false), ("action", "Action", false),
        ("accessPolicy", "Access", false), ("outboundPolicy", "Outbound", false),
        ("replyMode", "Reply mode", false), ("readScope", "Read scope", false),
        ("description", "Description", true),
        ("instruction", "Instruction", true), ("seedMemoryMd", "Initial memory", true),
    ] {
        if let Some(val) = sources.iter().find_map(|s| clean_str(s.get(field))) {
            details.push(format!("{label}: {}", clip_preview(&val, with_total)));
        }
    }
    if let Some(enabled) = sources.iter().find_map(|s| s.get("enabled").and_then(Value::as_bool)) {
        details.push(format!("Enabled: {}", if enabled { "Yes" } else { "No" }));
    }
    if let Some(senders) = payload.get("allowedSenders").and_then(Value::as_array) {
        let preview: Vec<String> = senders.iter().filter_map(|v| clean_str(Some(v))).take(3).collect();
        if !preview.is_empty() {
            let suffix = if senders.len() > 3 { format!(" (+{} more)", senders.len() - 3) } else { String::new() };
            details.push(format!("Allowed senders: {}{suffix}", preview.join(", ")));
        }
    }
    let summary = if details.is_empty() {
        format!("Allow Alook to apply this change ({human_title})?")
    } else {
        format!("Allow Alook to apply this change ({human_title})?\n\n{}", details.join("\n"))
    };
    (format!("Confirm {human_title}"), summary, "Allow")
}
