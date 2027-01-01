#[path = "owner_auth_bridge.rs"]
mod owner_auth_bridge;
#[path = "owner_auth_crypto.rs"]
mod owner_auth_crypto;
#[path = "owner_auth_keystore.rs"]
mod owner_auth_keystore;
#[path = "owner_auth_pake.rs"]
mod owner_auth_pake;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use owner_auth_bridge::{post_bridge_sync, send_bridge_request};
use owner_auth_crypto::*;
use owner_auth_keystore::{default_key_store, OwnerKeyStore};
use owner_auth_pake::*;
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Manager, WebviewWindow};

pub(crate) const NATIVE_REBIND_SECRET_HEADER: &str = "X-Alook-Native-Rebind-Secret";
const OWNER_DEVICES_VERSION: u32 = 3;
const MAX_DEVICES_BYTES: u64 = 256 * 1024;
const MAX_TRUSTED_DEVICES: usize = 64;
const MAX_RECENT_RENEW_NONCES: usize = 64;
const MAX_CHALLENGES_PER_MIN: usize = 10;
const MAX_ACTIVE_PAKE_SESSIONS: usize = 8;
const MAX_PAKE_ATTEMPTS: u8 = 3;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TimedKey {
    key: String,
    expires_at: u64,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredDevicesState {
    pub(crate) version: u32,
    pub(crate) owner_user_id: String,
    pub(crate) revocation_rev: u64,
    #[serde(default)]
    pub(crate) is_primary: bool,
    #[serde(default)]
    pub(crate) pending_local_rebind: bool,
    #[serde(default)]
    revoked_entries: Vec<TimedKey>,
    #[serde(default)]
    pub(crate) trusted_devices: Vec<TrustedDeviceRecord>,
    #[serde(default)]
    recent_renew_nonces: Vec<TimedKey>,
    #[serde(default)]
    cached_revocation_list: Option<OwnerRevocationList>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignedDevicesFile {
    state: StoredDevicesState,
    sig: String,
}

#[derive(Debug, Clone)]
struct PakeSession {
    x: [u8; 32],
    w: [u8; 32],
    p_a: [u8; 65],
    device_label: String,
    requested_scopes: DeviceAllowedScopes,
    attempts_left: u8,
    expires_at: u64,
}

pub(crate) struct LoadedOwnerIdentity {
    pub(crate) key_pair: Ed25519KeyPair,
    pub(crate) owner_user_id: String,
    pub(crate) pub_key: String,
    pub(crate) key_id: String,
}

struct AccountRuntime {
    identity: Arc<LoadedOwnerIdentity>,
    devices: StoredDevicesState,
    devices_path: PathBuf,
    pake_sessions: HashMap<String, PakeSession>,
    challenge_timestamps: VecDeque<u64>,
}

impl AccountRuntime {
    fn save_devices(&self) -> Result<(), String> {
        let val = serde_json::to_value(&self.devices).map_err(|e| e.to_string())?;
        let sig = sign_domain_json(&self.identity.key_pair, OWNER_DEVICES_STORE_DOMAIN, &val)?;
        let bytes = serde_json::to_vec(&SignedDevicesFile { state: self.devices.clone(), sig })
            .map_err(|e| e.to_string())?;
        crate::managed_runtime::write_private_bytes_atomic(&self.devices_path, &bytes)
    }
}

static RUNTIME: OnceLock<RwLock<HashMap<(PathBuf, String), AccountRuntime>>> = OnceLock::new();
static PENDING_PRIMARY_CONFIRM: OnceLock<std::sync::Mutex<HashMap<String, (bool, std::time::Instant)>>> =
    OnceLock::new();
static NATIVE_REBIND_SECRET: OnceLock<String> = OnceLock::new();

fn runtime() -> &'static RwLock<HashMap<(PathBuf, String), AccountRuntime>> {
    RUNTIME.get_or_init(|| RwLock::new(HashMap::new()))
}

fn pending_primary_confirm() -> &'static std::sync::Mutex<HashMap<String, (bool, std::time::Instant)>> {
    PENDING_PRIMARY_CONFIRM.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

/// Process-scoped ephemeral secret shared with Desktop-spawned local daemons via
/// `ALOOK_DESKTOP_NATIVE_REBIND_SECRET` to prove native rebind confirmation.
pub(crate) fn native_rebind_secret() -> &'static str {
    NATIVE_REBIND_SECRET.get_or_init(|| random_b64url(32).expect("OS CSPRNG unavailable for native rebind secret"))
}

pub(crate) fn clear_identity_cache_for_account_switch() {
    runtime().write().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
    pending_primary_confirm().lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
}

fn now_unix_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn tag_err(code: &str, err: String) -> String {
    if err.starts_with('[') { err } else { format!("[{code}] {err}") }
}

fn sanitize_account_segment(owner_user_id: &str) -> Result<String, String> {
    let t = owner_user_id.trim();
    if t.is_empty() || t.len() > 128
        || !t.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        || t.starts_with('.') || t.contains("..")
    {
        return Err("ownerUserId is invalid".into());
    }
    Ok(t.into())
}

fn identity_from_pkcs8(owner_user_id: &str, pkcs8: &[u8]) -> Result<Arc<LoadedOwnerIdentity>, String> {
    let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8)
        .map_err(|_| "[keychain_unavailable] corrupt owner root key in OS keychain".to_string())?;
    let raw_pub = key_pair.public_key().as_ref();
    Ok(Arc::new(LoadedOwnerIdentity {
        pub_key: URL_SAFE_NO_PAD.encode(raw_pub), key_id: compute_key_id(raw_pub)?,
        owner_user_id: owner_user_id.trim().into(), key_pair,
    }))
}

fn load_identity(
    dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore, create: bool,
) -> Result<Option<Arc<LoadedOwnerIdentity>>, String> {
    let clean_acct = sanitize_account_segment(owner_user_id)?;
    let pkcs8 = match store.load_pkcs8(dir, &clean_acct)? {
        Some(existing) => existing,
        None if !create => return Ok(None),
        None => {
            let doc = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new())
                .map_err(|_| "[keychain_unavailable] Ed25519 keygen failed".to_string())?;
            store.store_pkcs8(dir, &clean_acct, doc.as_ref())?;
            zeroize::Zeroizing::new(doc.as_ref().to_vec())
        }
    };
    Ok(Some(identity_from_pkcs8(owner_user_id, &pkcs8)?))
}

fn load_devices_state(path: &Path, identity: &LoadedOwnerIdentity) -> Result<StoredDevicesState, String> {
    let Some(bytes) = crate::managed_runtime::read_regular_file_nofollow(path, MAX_DEVICES_BYTES)
        .map_err(|e| format!("[devices_store_corrupt] {e}"))?
    else {
        return Ok(StoredDevicesState {
            version: OWNER_DEVICES_VERSION, owner_user_id: identity.owner_user_id.clone(), revocation_rev: 0,
            is_primary: false, pending_local_rebind: false, revoked_entries: Vec::new(),
            trusted_devices: Vec::new(), recent_renew_nonces: Vec::new(), cached_revocation_list: None,
        });
    };
    let signed: SignedDevicesFile = serde_json::from_slice(&bytes)
        .map_err(|_| "[devices_store_corrupt] owner devices store is corrupt or unsigned".to_string())?;
    let state_val = serde_json::to_value(&signed.state)
        .map_err(|e| format!("[devices_store_corrupt] failed checking devices store: {e}"))?;
    verify_ed25519_b64(
        identity.key_pair.public_key().as_ref(),
        signing_input(OWNER_DEVICES_STORE_DOMAIN, &state_val)?.as_bytes(),
        &signed.sig,
    ).map_err(|_| "[devices_store_corrupt] owner devices store signature verification failed".to_string())?;
    if signed.state.owner_user_id != identity.owner_user_id {
        return Err("[devices_store_corrupt] owner devices store account mismatch".into());
    }
    Ok(signed.state)
}

fn with_account_mut_opt<T>(
    dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore, create: bool,
    f: impl FnOnce(&mut AccountRuntime) -> Result<T, String>,
) -> Result<Option<T>, String> {
    let key = (dir.to_path_buf(), owner_user_id.to_string());
    let mut accounts = runtime().write().unwrap_or_else(std::sync::PoisonError::into_inner);
    if !accounts.contains_key(&key) {
        let Some(identity) = load_identity(dir, owner_user_id, store, create)? else { return Ok(None); };
        let devices_path = dir.join(format!("owner-devices-{}.json", sanitize_account_segment(owner_user_id)?));
        let devices = load_devices_state(&devices_path, &identity)?;
        accounts.insert(key.clone(), AccountRuntime {
            identity, devices, devices_path, pake_sessions: HashMap::new(), challenge_timestamps: VecDeque::new(),
        });
    }
    Ok(Some(f(accounts.get_mut(&key).expect("account exists"))?))
}

fn with_account_mut<T>(
    dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore,
    f: impl FnOnce(&mut AccountRuntime) -> Result<T, String>,
) -> Result<T, String> {
    Ok(with_account_mut_opt(dir, owner_user_id, store, true, f)?.expect("create=true"))
}

fn read_account<T>(
    dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore, create: bool, f: impl Fn(&AccountRuntime) -> T,
) -> Result<Option<T>, String> {
    let key = (dir.to_path_buf(), owner_user_id.to_string());
    if let Some(acct) = runtime().read().unwrap_or_else(std::sync::PoisonError::into_inner).get(&key) {
        return Ok(Some(f(acct)));
    }
    with_account_mut_opt(dir, owner_user_id, store, create, |acct| Ok(f(acct)))
}

fn ensure_revocation_list(acct: &mut AccountRuntime, now_ms: u64) -> Result<OwnerRevocationList, String> {
    if let Some(cached) = acct.devices.cached_revocation_list.as_ref() {
        if is_revocation_list_fresh(cached, acct.devices.revocation_rev, now_ms) { return Ok(cached.clone()); }
    }
    let ids: Vec<String> = acct.devices.revoked_entries.iter().map(|e| e.key.clone()).collect();
    let list = sign_revocation_list(
        &acct.identity.key_pair, &acct.identity.key_id, &acct.identity.owner_user_id,
        acct.devices.revocation_rev, &ids, now_ms,
    ).map_err(|e| tag_err("crl_refresh_failed", e))?;
    acct.devices.cached_revocation_list = Some(list.clone());
    acct.save_devices().map_err(|e| tag_err("crl_refresh_failed", e))?;
    Ok(list)
}

fn build_state_snapshot(
    acct: &AccountRuntime, rev_list: OwnerRevocationList, primary_label: Option<&str>, now_ms: u64,
) -> Result<OwnerStateSnapshot, String> {
    let signed_inventory = primary_label.map(|raw_label| {
        let label_val = Some(sanitize_dialog_label(raw_label)).filter(|s| !s.is_empty())
            .map(Value::String).unwrap_or(Value::Null);
        let summaries: Vec<Value> = acct.devices.trusted_devices.iter().map(|d| json!({
            "deviceKeyId": d.device_key_id, "deviceLabel": d.device_label, "approvedAt": d.approved_at,
            "lastActiveAt": d.last_active_at, "expiresAt": d.expires_at, "allowedScopes": d.allowed_scopes,
        })).collect();
        let inv = json!({
            "type": "owner:inventory", "ownerUserId": acct.identity.owner_user_id,
            "primaryDeviceLabel": label_val, "trustedDevices": summaries,
        });
        let floor = (acct.devices.revocation_rev > 0).then_some(acct.devices.revocation_rev);
        sign_envelope(
            &acct.identity.key_pair, &acct.identity.key_id, &acct.identity.pub_key,
            &acct.identity.owner_user_id, "owner:inventory", None, &inv, floor, now_ms,
        ).map_err(|e| tag_err("sign_failed", e))
    }).transpose()?;
    Ok(OwnerStateSnapshot {
        owner_user_id: acct.identity.owner_user_id.clone(), root_key_id: acct.identity.key_id.clone(),
        root_pub_key: acct.identity.pub_key.clone(), revocation_rev: acct.devices.revocation_rev,
        is_primary: is_primary_account(&acct.devices),
        trusted_devices: acct.devices.trusted_devices.clone(), revocation_list: rev_list, signed_inventory,
    })
}

fn enforce_device_capacity(
    devices: &mut StoredDevicesState, exclude_id: Option<&str>, now_ms: u64,
) -> Result<(), String> {
    devices.trusted_devices.retain(|d| d.expires_at > now_ms && exclude_id.is_none_or(|id| d.device_key_id != id));
    if devices.trusted_devices.len() >= MAX_TRUSTED_DEVICES {
        return Err("trusted devices capacity exceeded (max 64); remove an existing device first".into());
    }
    Ok(())
}

fn validate_req_id(request_id: &str) -> Result<&str, String> {
    let id = request_id.trim();
    if id.is_empty() || id.len() > 128 { return Err("invalid requestId".into()); }
    Ok(id)
}

fn validate_device_label(device_label: &str) -> Result<String, String> {
    let clean = sanitize_dialog_label(device_label);
    if clean.is_empty() || clean.len() > 120 { return Err("invalid deviceLabel".into()); }
    Ok(clean)
}

fn get_state_impl(
    dir: &Path, owner_user_id: &str, primary_label: Option<&str>, store: &dyn OwnerKeyStore, now_ms: u64, create: bool,
) -> Result<Option<OwnerStateSnapshot>, String> {
    let key = (dir.to_path_buf(), owner_user_id.to_string());
    if let Some(acct) = runtime().read().unwrap_or_else(std::sync::PoisonError::into_inner).get(&key) {
        if let Some(rev) = acct.devices.cached_revocation_list.as_ref() {
            if is_revocation_list_fresh(rev, acct.devices.revocation_rev, now_ms) {
                return Ok(Some(build_state_snapshot(acct, rev.clone(), primary_label, now_ms)?));
            }
        }
    }
    with_account_mut_opt(dir, owner_user_id, store, create, |acct| {
        let rev = ensure_revocation_list(acct, now_ms)?;
        build_state_snapshot(acct, rev, primary_label, now_ms)
    })
}

pub(crate) fn get_existing_state_in(
    dir: &Path, owner_user_id: &str, primary_label: Option<&str>, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<Option<OwnerStateSnapshot>, String> {
    get_state_impl(dir, owner_user_id, primary_label, store, now_ms, false)
}

pub(crate) fn get_state_in(
    dir: &Path, owner_user_id: &str, primary_label: Option<&str>, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<OwnerStateSnapshot, String> {
    Ok(get_state_impl(dir, owner_user_id, primary_label, store, now_ms, true)?.expect("create=true"))
}

fn is_primary_account(devices: &StoredDevicesState) -> bool {
    devices.is_primary || devices.revocation_rev > 0 || !devices.trusted_devices.is_empty()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn sign_in(
    dir: &Path, owner_user_id: &str, scope: &str, machine_id: Option<&str>, payload: &Value,
    requested_min_rev: Option<u64>, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<OwnerAuthEnvelope, String> {
    if matches!(scope, "owner:rebind" | "owner:inventory" | "bot:message") {
        return Err(format!("[sign_failed] {scope} is not allowed via direct sign_in"));
    }
    let Some((id, floor, primary)) = read_account(dir, owner_user_id, store, false, |a| {
        (Arc::clone(&a.identity), a.devices.revocation_rev, is_primary_account(&a.devices))
    })? else {
        return Err("[sign_failed] device protection is not enabled on this computer".into());
    };
    if !primary {
        return Err("[sign_failed] this computer is not your main computer".into());
    }
    let min_rev = match (requested_min_rev, floor) {
        (Some(a), b) => Some(a.max(b)),
        (None, b) if b > 0 => Some(b),
        _ => None,
    };
    sign_envelope(&id.key_pair, &id.key_id, &id.pub_key, &id.owner_user_id, scope, machine_id, payload, min_rev, now_ms)
        .map_err(|e| tag_err("sign_failed", e))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn start_pairing_in(
    dir: &Path, owner_user_id: &str, request_id: &str, device_label: &str,
    requested_scopes: &DeviceAllowedScopes, desktop_label: Option<&str>,
    store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<Value, String> {
    let req_id = validate_req_id(request_id)?;
    let label = validate_device_label(device_label)?;
    let scopes = validate_cert_scopes(requested_scopes)?;

    with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
        if !is_primary_account(&acct.devices) {
            return Err("this computer is not your main computer".into());
        }
        while acct.challenge_timestamps.front().is_some_and(|&ts| now_ms.saturating_sub(ts) >= 60_000) {
            acct.challenge_timestamps.pop_front();
        }
        if acct.challenge_timestamps.len() >= MAX_CHALLENGES_PER_MIN {
            return Err("too many pairing requests; wait a minute before trying again".into());
        }
        acct.pake_sessions.retain(|_, s| s.expires_at > now_ms && s.attempts_left > 0);
        if acct.pake_sessions.len() >= MAX_ACTIVE_PAKE_SESSIONS && !acct.pake_sessions.contains_key(req_id) {
            if let Some(oldest) = acct.pake_sessions.iter().min_by_key(|(_, s)| s.expires_at).map(|(k, _)| k.clone()) {
                acct.pake_sessions.remove(&oldest);
            }
        }
        let code = generate_six_digit_code()?;
        let w = derive_spake2_password_scalar(&code, req_id, &acct.identity.owner_user_id);
        let (x, p_a) = spake2_start_a(&w, None)?;
        let exp = now_ms.saturating_add(OWNER_PAIR_SESSION_TTL_MS);
        acct.challenge_timestamps.push_back(now_ms);
        acct.pake_sessions.insert(req_id.into(), PakeSession {
            x, w, p_a, device_label: label, requested_scopes: scopes,
            attempts_left: MAX_PAKE_ATTEMPTS, expires_at: exp,
        });
        let mut out = json!({
            "status": "started",
            "requestId": req_id,
            "code": code,
            "pakeA": URL_SAFE_NO_PAD.encode(p_a),
            "ownerRootPubKey": acct.identity.pub_key,
            "rootKeyId": acct.identity.key_id,
        });
        if let Some(dl) = desktop_label.map(sanitize_dialog_label).filter(|s| !s.is_empty()) {
            out.as_object_mut().expect("object").insert("desktopLabel".into(), Value::String(dl));
        }
        Ok(out)
    })?.ok_or_else(|| "device protection is not enabled on this computer".to_string())
}

pub(crate) fn cancel_challenge_in(dir: &Path, owner_user_id: &str, request_id: &str) -> bool {
    let req_id = request_id.trim();
    if req_id.is_empty() { return false; }
    let mut accounts = runtime().write().unwrap_or_else(std::sync::PoisonError::into_inner);
    let Some(acct) = accounts.get_mut(&(dir.to_path_buf(), owner_user_id.to_string())) else { return false };
    acct.pake_sessions.remove(req_id).is_some()
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn finish_pairing_in(
    dir: &Path, owner_user_id: &str, request_id: &str, device_pub_key: &str, device_label: &str,
    pake_b_b64: &str, confirm_b: &str, ttl_ms: Option<u64>, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<Value, String> {
    let req_id = validate_req_id(request_id)?;
    let (_, device_key_id) = decode_ed25519_pubkey(device_pub_key)?;
    let clean_label = validate_device_label(device_label)?;
    let p_b = URL_SAFE_NO_PAD.decode(pake_b_b64.trim().as_bytes()).map_err(|_| "invalid pakeB".to_string())?;
    if p_b.len() != 65 { return Err("invalid pakeB length".into()); }

    with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
        if !is_primary_account(&acct.devices) {
            return Err("this computer is not your main computer".into());
        }
        acct.pake_sessions.retain(|_, s| s.expires_at > now_ms && s.attempts_left > 0);
        let Some(sess) = acct.pake_sessions.get_mut(req_id) else {
            return Err("no active pairing session".into());
        };
        if sess.expires_at <= now_ms || sess.attempts_left == 0 {
            acct.pake_sessions.remove(req_id);
            return Err("pairing session expired".into());
        }
        sess.attempts_left -= 1;
        let attempts_left = sess.attempts_left;
        let (x, w, p_a, scopes, orig_label) = (
            sess.x, sess.w, sess.p_a, sess.requested_scopes.clone(), sess.device_label.clone(),
        );
        let (id_a, id_b, aad) = build_pairing_context(&acct.identity.owner_user_id, &acct.identity.key_id, req_id);
        let keys = match spake2_finish_a(&x, &w, &p_a, &p_b, &id_a, &id_b, &aad) {
            Ok(k) => k,
            Err(err) => {
                if attempts_left == 0 { acct.pake_sessions.remove(req_id); }
                return Err(err);
            }
        };
        let confirm_b_in = signing_input(OWNER_PAIR_CONFIRM_B_DOMAIN, &json!({
            "requestId": req_id, "devicePubKey": device_pub_key.trim(), "deviceLabel": orig_label,
        }))?;
        let label_matches = !orig_label.is_empty() && clean_label == orig_label;
        if !label_matches || !verify_confirm_tag_ct(&keys.kc_b, &confirm_b_in, confirm_b.trim()) {
            if attempts_left == 0 {
                acct.pake_sessions.remove(req_id);
                return Ok(json!({ "status": "too_many_attempts", "attemptsLeft": 0 }));
            }
            return Ok(json!({ "status": "wrong_code", "attemptsLeft": attempts_left }));
        }
        acct.pake_sessions.remove(req_id);
        if acct.devices.revoked_entries.iter().any(|r| r.key == device_key_id) {
            return Err("cannot approve a previously revoked device key".into());
        }
        let clamped_ttl = Some(
            ttl_ms.unwrap_or(OWNER_DEVICE_CERT_ISSUE_TTL_MS).clamp(1, OWNER_DEVICE_CERT_ISSUE_TTL_MS),
        );
        let cert = sign_device_cert(
            &acct.identity.key_pair, &acct.identity.key_id, &acct.identity.owner_user_id,
            device_pub_key.trim(), &orig_label, &scopes,
            now_ms, now_ms.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS), clamped_ttl, now_ms,
        )?;
        enforce_device_capacity(&mut acct.devices, Some(&cert.device_key_id), now_ms)?;
        acct.devices.is_primary = true;
        acct.devices.trusted_devices.push(TrustedDeviceRecord::from_cert(&cert, now_ms, now_ms, 0));
        acct.save_devices()?;
        let confirm_a_in = signing_input(OWNER_PAIR_CONFIRM_A_DOMAIN, &json!({
            "requestId": req_id, "devicePubKey": device_pub_key.trim(), "rootKeyId": acct.identity.key_id,
        }))?;
        let confirm_a = compute_confirm_tag_b64url(&keys.kc_a, &confirm_a_in);
        Ok(json!({
            "status": "approved",
            "cert": cert,
            "minRevocationRev": acct.devices.revocation_rev,
            "confirmA": confirm_a,
        }))
    })?.ok_or_else(|| "device protection is not enabled on this computer".to_string())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn renew_device_in(
    dir: &Path, owner_user_id: &str, current_cert: &OwnerDeviceCert, renew_pop_sig: &str,
    iat: u64, nonce: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<(OwnerDeviceCert, u64), String> {
    let run = || -> Result<(OwnerDeviceCert, u64), String> {
        if current_cert.v != 1 || current_cert.owner_user_id != owner_user_id {
            return Err("device cert account mismatch".into());
        }
        if current_cert.expires_at <= now_ms { return Err("device cert has expired".into()); }
        if current_cert.expires_at.saturating_sub(now_ms) >= OWNER_DEVICE_RENEW_WINDOW_MS {
            return Err("device cert not yet within 7-day renewal window".into());
        }
        if iat.abs_diff(now_ms) > OWNER_AUTH_CLOCK_SKEW_MS {
            return Err("renew PoP iat outside +-5m clock skew window".into());
        }
        if !is_valid_b64url(nonce, 16, 128) { return Err("invalid renew nonce".into()); }
        let (raw_dev_pub, computed_id) = decode_ed25519_pubkey(&current_cert.device_pub_key)?;
        if computed_id != current_cert.device_key_id { return Err("device cert keyId mismatch".into()); }
        let scopes = validate_cert_scopes(&current_cert.allowed_scopes)?;

        with_account_mut(dir, owner_user_id, store, |acct| {
            if current_cert.issuer_key_id != acct.identity.key_id { return Err("device cert issuer mismatch".into()); }
            verify_ed25519_b64(
                acct.identity.key_pair.public_key().as_ref(),
                signing_input(OWNER_AUTH_CERT_DOMAIN, &cert_signing_value(current_cert))?.as_bytes(),
                &current_cert.issuer_sig,
            )?;
            let pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &json!({
                "v": 1, "ownerUserId": owner_user_id, "deviceKeyId": current_cert.device_key_id,
                "iat": iat, "nonce": nonce,
            }))?;
            verify_ed25519_b64(&raw_dev_pub, pop_in.as_bytes(), renew_pop_sig)?;
            if acct.devices.revoked_entries.iter().any(|r| r.key == current_cert.device_key_id) {
                return Err("[device_revoked] device key has been revoked".into());
            }
            acct.devices.recent_renew_nonces.retain(|e| e.expires_at > now_ms);
            let nonce_key = format!("{}:{nonce}", current_cert.device_key_id);
            if acct.devices.recent_renew_nonces.iter().any(|e| e.key == nonce_key) {
                return Err("renew PoP nonce already used".into());
            }
            let fresh = sign_device_cert(
                &acct.identity.key_pair, &acct.identity.key_id, owner_user_id, &current_cert.device_pub_key,
                &current_cert.device_label, &scopes, now_ms, now_ms.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS),
                Some(OWNER_DEVICE_CERT_ISSUE_TTL_MS), now_ms,
            )?;
            if let Some(ex) = acct.devices.trusted_devices.iter_mut().find(|d| d.device_key_id == fresh.device_key_id) {
                ex.issued_at = fresh.issued_at;
                ex.enrolled_at = fresh.enrolled_at;
                ex.max_lifetime_exp = fresh.max_lifetime_exp;
                ex.expires_at = fresh.expires_at;
                ex.last_renewed_at = now_ms;
                ex.last_active_at = now_ms;
                ex.renew_counter = ex.renew_counter.saturating_add(1);
            } else {
                enforce_device_capacity(&mut acct.devices, None, now_ms)?;
                let rec = TrustedDeviceRecord::from_cert(&fresh, current_cert.issued_at, now_ms, 1);
                acct.devices.trusted_devices.push(rec);
            }
            if acct.devices.recent_renew_nonces.len() >= MAX_RECENT_RENEW_NONCES {
                acct.devices.recent_renew_nonces.remove(0);
            }
            acct.devices.is_primary = true;
            acct.devices.recent_renew_nonces.push(TimedKey {
                key: nonce_key, expires_at: now_ms.saturating_add(OWNER_AUTH_CLOCK_SKEW_MS * 2),
            });
            acct.save_devices()?;
            Ok((fresh, acct.devices.revocation_rev))
        })
    };
    run().map_err(|e| tag_err("renew_failed", e))
}

pub(crate) fn lookup_device_label_in(
    dir: &Path, owner_user_id: &str, device_key_id: &str, store: &dyn OwnerKeyStore,
) -> Result<Option<String>, String> {
    let key_id = device_key_id.trim();
    if !is_valid_b64url(key_id, KEY_ID_B64_LEN, KEY_ID_B64_LEN) { return Err("invalid deviceKeyId".into()); }
    Ok(read_account(dir, owner_user_id, store, true, |a| {
        a.devices.trusted_devices.iter().find(|d| d.device_key_id == key_id).map(|d| d.device_label.clone())
    })?.flatten())
}

pub(crate) fn revoke_device_in(
    dir: &Path, owner_user_id: &str, device_key_id: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<(OwnerRevocationList, Vec<TrustedDeviceRecord>, u64), String> {
    let key_id = device_key_id.trim();
    if !is_valid_b64url(key_id, KEY_ID_B64_LEN, KEY_ID_B64_LEN) { return Err("invalid deviceKeyId".into()); }
    with_account_mut(dir, owner_user_id, store, |acct| {
        let removed_exp = acct.devices.trusted_devices.iter().find(|d| d.device_key_id == key_id)
            .map(|d| d.expires_at).unwrap_or_else(|| now_ms.saturating_add(OWNER_DEVICE_CERT_MAX_TTL_MS));
        acct.devices.trusted_devices.retain(|d| d.device_key_id != key_id);
        acct.devices.revoked_entries.retain(|r| r.expires_at.saturating_add(OWNER_AUTH_CLOCK_SKEW_MS) >= now_ms);
        if !acct.devices.revoked_entries.iter().any(|r| r.key == key_id) {
            if acct.devices.revoked_entries.len() >= MAX_REVOKED_KEYS {
                return Err("revokedKeyIds capacity exceeded".into());
            }
            acct.devices.revoked_entries.push(TimedKey { key: key_id.into(), expires_at: removed_exp });
        }
        acct.devices.revocation_rev = acct.devices.revocation_rev.checked_add(1).ok_or("revocationRev overflow")?;
        let ids: Vec<String> = acct.devices.revoked_entries.iter().map(|r| r.key.clone()).collect();
        let list = sign_revocation_list(
            &acct.identity.key_pair, &acct.identity.key_id, owner_user_id, acct.devices.revocation_rev, &ids, now_ms,
        ).map_err(|e| tag_err("crl_refresh_failed", e))?;
        acct.devices.is_primary = true;
        acct.devices.cached_revocation_list = Some(list.clone());
        acct.save_devices().map_err(|e| tag_err("crl_refresh_failed", e))?;
        Ok((list, acct.devices.trusted_devices.clone(), acct.devices.revocation_rev))
    })
}

pub(crate) fn issue_local_machine_bot_cert_in(
    dir: &Path, owner_user_id: &str, machine_pub_key: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<OwnerDeviceCert, String> {
    let id = read_account(dir, owner_user_id, store, true, |a| Arc::clone(&a.identity))?.expect("create=true");
    let scopes = DeviceAllowedScopes::List(vec![OWNER_BOT_MESSAGE_SCOPE.into()]);
    sign_device_cert(
        &id.key_pair, &id.key_id, &id.owner_user_id, machine_pub_key, "Machine Bot Signer",
        &scopes, now_ms, now_ms.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS), None, now_ms,
    )
}

pub(crate) fn mark_primary_in(
    dir: &Path, owner_user_id: &str, pending_local_rebind: Option<bool>, store: &dyn OwnerKeyStore,
) -> Result<(), String> {
    with_account_mut(dir, owner_user_id, store, |acct| {
        let mut dirty = false;
        if !acct.devices.is_primary {
            acct.devices.is_primary = true;
            dirty = true;
        }
        if let Some(flag) = pending_local_rebind {
            if acct.devices.pending_local_rebind != flag {
                acct.devices.pending_local_rebind = flag;
                dirty = true;
            }
        }
        if dirty { acct.save_devices()?; }
        Ok(())
    })
}

fn is_pending_local_rebind_in(dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore) -> Result<bool, String> {
    Ok(read_account(dir, owner_user_id, store, false, |a| a.devices.pending_local_rebind)?.unwrap_or(false))
}

struct CmdCtx<'a> {
    window: &'a WebviewWindow,
    owner_id: String,
    dir: PathBuf,
    auth_gen: u64,
}

impl<'a> CmdCtx<'a> {
    fn guard(window: &'a WebviewWindow) -> Result<Self, String> {
        crate::native_command_guard::guard(window)?;
        let (owner_id, auth_gen) = crate::local_bridge::require_active_account_snapshot()?;
        let dir = window.app_handle().path().app_data_dir().map_err(|e| format!("app data dir unavailable: {e}"))?;
        Ok(Self { window, owner_id, dir, auth_gen })
    }

    async fn run_blocking<T: Send + 'static>(
        &self, f: impl FnOnce(PathBuf, String) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (d, oid) = (self.dir.clone(), self.owner_id.clone());
        let out = tokio::task::spawn_blocking(move || f(d, oid)).await.map_err(|e| format!("task join error: {e}"))??;
        crate::local_bridge::ensure_active_account_unchanged(&self.owner_id, self.auth_gen)?;
        Ok(out)
    }

    async fn confirm(&self, title: &str, msg: String, ok_label: &str) -> Result<bool, String> {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.window.app_handle().dialog().message(msg).title(title).kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(ok_label.into(), "Cancel".into()))
            .parent(self.window).show(move |confirmed| { let _ = tx.send(confirmed); });
        if !rx.await.unwrap_or(false) { return Ok(false); }
        crate::native_command_guard::guard(self.window)?;
        crate::local_bridge::ensure_active_account_unchanged(&self.owner_id, self.auth_gen)?;
        Ok(true)
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OwnerSignRequest {
    #[serde(rename_all = "camelCase")]
    Control { scope: String, machine_id: Option<String>, payload: Value, min_revocation_rev: Option<u64> },
    #[serde(rename_all = "camelCase")]
    Message { payload: Value },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum OwnerPairingRequest {
    #[serde(rename_all = "camelCase")]
    StartPairing {
        request_id: String, device_label: String,
        requested_scopes: DeviceAllowedScopes, desktop_label: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    FinishPairing {
        request_id: String, device_pub_key: String, device_label: String,
        pake_b: String, confirm_b: String, ttl_ms: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    CancelChallenge { request_id: String },
    #[serde(rename_all = "camelCase")]
    RenewDevice { current_cert: OwnerDeviceCert, renew_pop_sig: String, iat: u64, nonce: String },
    #[serde(rename_all = "camelCase")]
    RevokeDevice { device_key_id: String },
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerSyncDaemonRequest {
    mode: String,
    owner_handle: Option<String>,
    primary_device_label: Option<String>,
}

fn map_owner_auth_error(
    err: String,
    default_code: &'static str,
) -> crate::ipc_error::TauriCommandError {
    if err == "untrusted_caller" {
        return crate::ipc_error::TauriCommandError::new("untrusted_caller", "Caller is not trusted");
    }
    if let Some(rest) = err.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            let tag = &rest[..end];
            if !tag.is_empty()
                && tag
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                let code = tag.to_string();
                return crate::ipc_error::TauriCommandError::new(code, err);
            }
        }
    }
    if err.starts_with("invalid deviceKeyId") || err.starts_with("unsupported local daemon sync mode") {
        return crate::ipc_error::TauriCommandError::new("invalid_request", err);
    }
    crate::ipc_error::TauriCommandError::new(default_code, err)
}

#[tauri::command]
pub async fn owner_auth_get_state(
    window: WebviewWindow,
    primary_device_label: Option<String>,
) -> Result<Option<OwnerStateSnapshot>, crate::ipc_error::TauriCommandError> {
    owner_auth_get_state_inner(window, primary_device_label)
        .await
        .map_err(|err| map_owner_auth_error(err, "ipc_failed"))
}

async fn owner_auth_get_state_inner(
    window: WebviewWindow, primary_device_label: Option<String>,
) -> Result<Option<OwnerStateSnapshot>, String> {
    let ctx = CmdCtx::guard(&window)?;
    ctx.run_blocking(move |d, oid| {
        get_existing_state_in(&d, &oid, primary_device_label.as_deref(), default_key_store(), now_unix_ms())
    }).await
}

pub(crate) async fn run_control_sign<CF, CFut, SF, SFut>(
    scope: &str, machine_id: Option<&str>, payload: &Value, confirm: CF, sign: SF,
) -> Result<Option<OwnerAuthEnvelope>, String>
where
    CF: FnOnce(String, String, &'static str) -> CFut,
    CFut: std::future::Future<Output = Result<bool, String>>,
    SF: FnOnce() -> SFut,
    SFut: std::future::Future<Output = Result<OwnerAuthEnvelope, String>>,
{
    if matches!(scope, "owner:rebind" | "owner:inventory" | "bot:message" | "message:send")
        || !is_valid_scope(scope)
    {
        return Err(format!("[sign_failed] unsupported owner auth scope: {scope}"));
    }
    if control_requires_native_confirm(scope, payload) {
        let (title, msg, ok) = format_control_confirm_dialog(scope, machine_id, payload);
        if !confirm(title, msg, ok).await? { return Ok(None); }
    }
    Ok(Some(sign().await?))
}

#[tauri::command]
pub async fn owner_auth_sign(
    window: WebviewWindow,
    request: OwnerSignRequest,
) -> Result<Option<OwnerAuthEnvelope>, crate::ipc_error::TauriCommandError> {
    owner_auth_sign_inner(window, request)
        .await
        .map_err(|err| map_owner_auth_error(err, "sign_failed"))
}

async fn owner_auth_sign_inner(
    window: WebviewWindow, request: OwnerSignRequest,
) -> Result<Option<OwnerAuthEnvelope>, String> {
    let ctx = CmdCtx::guard(&window)?;
    match request {
        OwnerSignRequest::Message { payload } => Ok(Some(ctx.run_blocking(move |d, oid| {
            sign_in(&d, &oid, "message:send", None, &payload, None, default_key_store(), now_unix_ms())
        }).await?)),
        OwnerSignRequest::Control { scope, machine_id, payload, min_revocation_rev } => {
            let ctx = &ctx;
            run_control_sign(
                &scope,
                machine_id.as_deref(),
                &payload,
                |title, msg, ok| async move { ctx.confirm(&title, msg, ok).await },
                || {
                    let scope = scope.clone();
                    let machine_id = machine_id.clone();
                    let payload = payload.clone();
                    async move {
                        ctx.run_blocking(move |d, oid| {
                            sign_in(
                                &d, &oid, &scope, machine_id.as_deref(), &payload,
                                min_revocation_rev, default_key_store(), now_unix_ms(),
                            )
                        }).await
                    }
                },
            ).await
        }
    }
}

#[tauri::command]
pub async fn owner_auth_pairing(
    window: WebviewWindow,
    request: OwnerPairingRequest,
) -> Result<Value, crate::ipc_error::TauriCommandError> {
    owner_auth_pairing_inner(window, request)
        .await
        .map_err(|err| map_owner_auth_error(err, "ipc_failed"))
}

async fn owner_auth_pairing_inner(
    window: WebviewWindow, request: OwnerPairingRequest,
) -> Result<Value, String> {
    let ctx = CmdCtx::guard(&window)?;
    match request {
        OwnerPairingRequest::StartPairing {
            request_id, device_label, requested_scopes, desktop_label,
        } => {
            let clean_label = validate_device_label(&device_label)?;
            let scopes = validate_cert_scopes(&requested_scopes)?;
            let is_bot_signer = is_bot_message_scopes(&scopes);
            let (title, msg) = if is_bot_signer {
                ("Allow Remote Computer", format!(
                    "Allow bots on \"{clean_label}\" to coordinate with your other bots?\n\n\
                    You'll see a 6-digit code to enter on \"{clean_label}\".",
                ))
            } else {
                ("Allow Sign-In", format!(
                    "Allow \"{clean_label}\" to sign in?\n\n\
                    You'll see a 6-digit code to enter on \"{clean_label}\".",
                ))
            };
            if !ctx.confirm(title, msg, "Allow").await? {
                return Ok(json!({ "status": "cancelled" }));
            }
            ctx.run_blocking(move |d, oid| {
                start_pairing_in(
                    &d, &oid, &request_id, &clean_label, &scopes, desktop_label.as_deref(),
                    default_key_store(), now_unix_ms(),
                )
            }).await
        }
        OwnerPairingRequest::FinishPairing {
            request_id, device_pub_key, device_label, pake_b, confirm_b, ttl_ms,
        } => ctx.run_blocking(move |d, oid| {
            finish_pairing_in(
                &d, &oid, &request_id, &device_pub_key, &device_label, &pake_b, &confirm_b,
                ttl_ms, default_key_store(), now_unix_ms(),
            )
        }).await,
        OwnerPairingRequest::CancelChallenge { request_id } => {
            let cleared = ctx.run_blocking(move |d, oid| Ok(cancel_challenge_in(&d, &oid, &request_id))).await?;
            Ok(json!({ "status": "cancelled", "cleared": cleared }))
        }
        OwnerPairingRequest::RenewDevice { current_cert, renew_pop_sig, iat, nonce } => {
            let (cert, min_rev) = ctx.run_blocking(move |d, oid| {
                renew_device_in(
                    &d, &oid, &current_cert, &renew_pop_sig, iat, &nonce, default_key_store(), now_unix_ms(),
                )
            }).await?;
            Ok(json!({ "cert": cert, "minRevocationRev": min_rev }))
        }
        OwnerPairingRequest::RevokeDevice { device_key_id } => {
            let clean_id = device_key_id.trim().to_string();
            if !is_valid_b64url(&clean_id, KEY_ID_B64_LEN, KEY_ID_B64_LEN) { return Err("invalid deviceKeyId".into()); }
            let lookup_id = clean_id.clone();
            let label = ctx.run_blocking(move |d, oid| {
                lookup_device_label_in(&d, &oid, &lookup_id, default_key_store())
            }).await?;
            let subject = label.map(|l| sanitize_dialog_label(&l)).filter(|l| !l.is_empty())
                .map(|l| format!("trusted device \"{l}\"")).unwrap_or_else(|| "this trusted device".into());
            let msg = format!(
                "Remove {subject}?\n\n\
                It will immediately lose access to chat with your bots or manage your machines.",
            );
            if !ctx.confirm("Remove Trusted Device", msg, "Remove Device").await? {
                return Ok(json!({ "status": "cancelled" }));
            }
            let (list, devices, rev) = ctx.run_blocking(move |d, oid| {
                revoke_device_in(&d, &oid, &clean_id, default_key_store(), now_unix_ms())
            }).await?;
            let daemon_synced = match crate::local_bridge::resolve_bridge_target(Some(&ctx.owner_id)) {
                Some(t) => send_bridge_request(
                    &t, "POST", "/v1/owner-trust/revoke", Some(&json!({ "revocationList": list })), &[],
                ).await.is_ok_and(|(s, _)| s == 200),
                None => false,
            };
            Ok(json!({
                "status": "revoked", "revocationList": list, "trustedDevices": devices,
                "revocationRev": rev, "daemonSynced": daemon_synced,
            }))
        }
    }
}

fn bridge_result(
    status: &str, snap: Option<OwnerStateSnapshot>, daemon_synced: Option<bool>,
) -> OwnerTrustBridgeResult {
    let pub_key = snap.as_ref().map(|s| s.root_pub_key.clone());
    let key_id = snap.as_ref().map(|s| s.root_key_id.clone());
    OwnerTrustBridgeResult { status: status.into(), pub_key, key_id, state: snap, daemon_synced }
}

async fn sync_daemon_for_ctx(
    ctx: &CmdCtx<'_>,
    target: &crate::local_bridge::ResolvedBridgeTarget,
    snap: &OwnerStateSnapshot,
    rebind: bool,
    owner_handle: Option<&str>,
) -> Result<OwnerTrustBridgeResult, String> {
    let store: Arc<dyn OwnerKeyStore> = Arc::new(owner_auth_keystore::OsKeyStore);
    let res = post_bridge_sync(
        target, &ctx.owner_id, snap, rebind, owner_handle, Some((ctx.dir.clone(), store, now_unix_ms())),
    ).await;
    crate::local_bridge::ensure_active_account_unchanged(&ctx.owner_id, ctx.auth_gen)?;
    res
}

#[tauri::command]
pub async fn owner_auth_sync_local_daemon(
    window: WebviewWindow,
    request: OwnerSyncDaemonRequest,
) -> Result<OwnerTrustBridgeResult, crate::ipc_error::TauriCommandError> {
    owner_auth_sync_local_daemon_inner(window, request)
        .await
        .map_err(|err| map_owner_auth_error(err, "bridge_bootstrap_failed"))
}

async fn owner_auth_sync_local_daemon_inner(
    window: WebviewWindow, request: OwnerSyncDaemonRequest,
) -> Result<OwnerTrustBridgeResult, String> {
    let ctx = CmdCtx::guard(&window)?;
    let mode = request.mode.as_str();
    if !matches!(mode, "bootstrap" | "enable" | "rebind" | "commit_primary") {
        return Err(format!("unsupported local daemon sync mode: {mode}"));
    }
    if matches!(mode, "enable" | "rebind") {
        let is_rebind = mode == "rebind";
        let (title, msg) = if is_rebind {
            (
                "Replace your main computer?",
                "Only do this if your previous main computer is permanently lost or replaced. \
                Your paired devices and other computers will need to reconnect.",
            )
        } else {
            (
                "Turn on device protection",
                "Make this your main computer?\n\n\
                Only devices you approve will be able to chat with your bots and manage your machines.",
            )
        };
        if !ctx.confirm(title, msg.into(), "Make this my main computer").await? {
            return Ok(bridge_result("cancelled", None, None));
        }
        let label = request.primary_device_label.clone();
        let snap = ctx.run_blocking(move |d, oid| {
            get_state_in(&d, &oid, label.as_deref(), default_key_store(), now_unix_ms())
        }).await?;
        pending_primary_confirm()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(ctx.owner_id.clone(), (is_rebind, std::time::Instant::now()));
        return Ok(bridge_result("ready", Some(snap), None));
    }
    if mode == "commit_primary" {
        let confirmed = pending_primary_confirm()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&ctx.owner_id)
            .filter(|(_, at)| at.elapsed().as_secs() <= 60);
        let Some((is_rebind, _)) = confirmed else {
            return Err("[sign_failed] main computer confirmation expired; please try again".into());
        };
        let status = if is_rebind { "rebound" } else { "bootstrapped" };
        ctx.run_blocking(move |d, oid| {
            mark_primary_in(&d, &oid, is_rebind.then_some(true), default_key_store())
        }).await?;
        let Some(snap) = ctx.run_blocking(move |d, oid| {
            get_existing_state_in(&d, &oid, None, default_key_store(), now_unix_ms())
        }).await? else { return Err("[sign_failed] main computer root key missing".into()); };
        let Some(target) = crate::local_bridge::resolve_bridge_target(Some(&ctx.owner_id)) else {
            return Ok(bridge_result(status, Some(snap), Some(false)));
        };
        return match sync_daemon_for_ctx(&ctx, &target, &snap, is_rebind, request.owner_handle.as_deref()).await {
            Ok(mut out) => { out.state = Some(snap); out.daemon_synced = Some(true); Ok(out) }
            Err(e) if e.starts_with("[account_switched]") => Err(e),
            Err(_) => Ok(bridge_result(status, Some(snap), Some(false))),
        };
    }
    let Some(snap) = ctx.run_blocking(move |d, oid| {
        get_existing_state_in(&d, &oid, None, default_key_store(), now_unix_ms())
    }).await? else { return Err("[sign_failed] device protection is not enabled on this computer".into()); };
    if !snap.is_primary { return Err("[sign_failed] this computer is not your main computer".into()); }
    let pending_rebind = ctx.run_blocking(move |d, oid| {
        is_pending_local_rebind_in(&d, &oid, default_key_store())
    }).await?;
    let Some(target) = crate::local_bridge::resolve_bridge_target(Some(&ctx.owner_id)) else {
        return Err("[bridge_unavailable] local daemon bridge target unavailable".to_string());
    };
    sync_daemon_for_ctx(&ctx, &target, &snap, pending_rebind, request.owner_handle.as_deref()).await
}

#[cfg(test)]
#[path = "owner_auth_tests.rs"]
mod tests;
