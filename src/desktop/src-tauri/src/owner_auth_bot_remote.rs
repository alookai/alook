use ring::signature::KeyPair;
use serde_json::{json, Value};
use std::path::Path;

use super::owner_auth_bridge::{fetch_daemon_trust_status, send_bridge_request};
use super::owner_auth_crypto::*;
use super::owner_auth_keystore::OwnerKeyStore;
use super::{
    enforce_device_capacity, is_primary_account, validate_device_label, with_account_mut_opt,
    StoredDevicesState, TimedKey, MAX_RECENT_RENEW_NONCES,
};

pub(crate) const OWNER_AUTH_BOT_ATTEST_DOMAIN: &str = "alook-bot-cert-attest-v1\n";
pub(crate) const BOT_CERT_OFFLINE_RENEW_GRACE_MS: u64 = 30 * 86_400_000;

#[allow(clippy::too_many_arguments)]
fn issue_remote_cert(
    prefix: &str, dir: &Path, owner_user_id: &str, store: &dyn OwnerKeyStore, src_cert: &OwnerDeviceCert,
    iat: u64, nonce: &str, nonce_key: String, now_ms: u64, require_primary: bool, mark_primary: bool,
    verify_extra: impl FnOnce(
        &[u8], &DeviceAllowedScopes, &StoredDevicesState,
    ) -> Result<(String, String, DeviceAllowedScopes, u64, u64), String>,
) -> Result<(OwnerDeviceCert, u64), String> {
    (|| {
        if src_cert.v != 1 || src_cert.owner_user_id != owner_user_id { return Err("cert account mismatch".into()); }
        if iat.abs_diff(now_ms) > OWNER_AUTH_CLOCK_SKEW_MS { return Err("iat outside +-5m clock skew window".into()); }
        if !is_valid_b64url(nonce, 16, 128) { return Err("invalid nonce".into()); }
        let scopes = validate_cert_scopes(&src_cert.allowed_scopes)?;
        let (raw_pub, cid) = decode_ed25519_pubkey(&src_cert.device_pub_key)?;
        if cid != src_cert.device_key_id { return Err("device cert keyId mismatch".into()); }
        with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
            if require_primary && !is_primary_account(&acct.devices) {
                return Err("this computer is not your main computer".into());
            }
            if src_cert.issuer_key_id != acct.identity.key_id { return Err("device cert issuer mismatch".into()); }
            let cert_in = signing_input(OWNER_AUTH_CERT_DOMAIN, &cert_signing_value(src_cert))?;
            verify_ed25519_b64(acct.identity.key_pair.public_key().as_ref(), cert_in.as_bytes(), &src_cert.issuer_sig)?;
            if acct.devices.revoked_entries.iter().any(|r| r.key == src_cert.device_key_id) {
                return Err("[device_revoked] device key has been revoked".into());
            }
            acct.devices.recent_renew_nonces.retain(|e| e.expires_at > now_ms);
            if acct.devices.recent_renew_nonces.iter().any(|e| e.key == nonce_key) {
                return Err("nonce already used".into());
            }
            let (pub_key, label, out_scopes, approved_at, init_cnt) = verify_extra(&raw_pub, &scopes, &acct.devices)?;
            let cert = sign_device_cert(
                &acct.identity.key_pair, &acct.identity.key_id, owner_user_id, &pub_key, &label, &out_scopes, now_ms,
                now_ms.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS), Some(OWNER_DEVICE_CERT_ISSUE_TTL_MS), now_ms,
            )?;
            if let Some(ex) = acct.devices.trusted_devices.iter_mut().find(|d| d.device_key_id == cert.device_key_id) {
                *ex = TrustedDeviceRecord::from_cert(&cert, ex.approved_at, now_ms, ex.renew_counter.saturating_add(1));
            } else {
                enforce_device_capacity(&mut acct.devices, Some(&cert.device_key_id), now_ms)?;
                acct.devices.trusted_devices.push(TrustedDeviceRecord::from_cert(&cert, approved_at, now_ms, init_cnt));
            }
            if acct.devices.recent_renew_nonces.len() >= MAX_RECENT_RENEW_NONCES {
                acct.devices.recent_renew_nonces.remove(0);
            }
            acct.devices.recent_renew_nonces.push(TimedKey {
                key: nonce_key, expires_at: now_ms.saturating_add(OWNER_AUTH_CLOCK_SKEW_MS * 2),
            });
            if mark_primary { acct.devices.is_primary = true; }
            acct.save_devices()?;
            Ok((cert, acct.devices.revocation_rev))
        })?.ok_or_else(|| "device protection is not enabled on this computer".to_string())
    })().map_err(|e: String| if e.starts_with('[') { e } else { format!("[{prefix}] {e}") })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn renew_device_in(
    dir: &Path, owner_user_id: &str, current_cert: &OwnerDeviceCert, renew_pop_sig: &str,
    iat: u64, nonce: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<(OwnerDeviceCert, u64), String> {
    let expired = current_cert.expires_at <= now_ms;
    let nk = format!("{}:{nonce}", current_cert.device_key_id);
    issue_remote_cert(
        "renew_failed", dir, owner_user_id, store, current_cert, iat, nonce, nk, now_ms, false, true,
        |raw_pub, scopes, devices| {
            if expired && !is_bot_message_scopes(scopes) { return Err("device cert has expired".into()); }
            if expired && current_cert.expires_at.saturating_add(BOT_CERT_OFFLINE_RENEW_GRACE_MS) <= now_ms {
                return Err("expired bot cert exceeded 30-day offline grace".into());
            }
            if !expired && current_cert.expires_at.saturating_sub(now_ms) >= OWNER_DEVICE_RENEW_WINDOW_MS {
                return Err("device cert not yet within 7-day renewal window".into());
            }
            let pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &json!({
                "v": 1, "ownerUserId": owner_user_id, "deviceKeyId": current_cert.device_key_id,
                "iat": iat, "nonce": nonce,
            }))?;
            verify_ed25519_b64(raw_pub, pop_in.as_bytes(), renew_pop_sig)?;
            if expired && !devices.trusted_devices.iter().any(|d| {
                d.device_key_id == current_cert.device_key_id && d.device_pub_key == current_cert.device_pub_key
            }) { return Err("expired bot cert is not in trusted devices; pair again".into()); }
            Ok((current_cert.device_pub_key.clone(), current_cert.device_label.clone(),
                scopes.clone(), current_cert.issued_at, 1))
        },
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn attest_remote_bot_in(
    dir: &Path, owner_user_id: &str, attest_cert: &OwnerDeviceCert, attest_sig: &str,
    machine_id: &str, bot_pub_key: &str, device_label: &str, iat: u64, nonce: &str,
    store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<(OwnerDeviceCert, u64), String> {
    let mid = machine_id.trim();
    let ok_mid = !mid.is_empty() && mid.len() <= 128 && mid.as_bytes()[0].is_ascii_alphanumeric()
        && mid.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if !ok_mid { return Err("[attest_failed] invalid machineId".into()); }
    let label = validate_device_label(device_label).map_err(|e| format!("[attest_failed] {e}"))?;
    if attest_cert.expires_at <= now_ms { return Err("[attest_failed] attesting cert has expired".into()); }
    let (_, bot_key_id) = decode_ed25519_pubkey(bot_pub_key).map_err(|e| format!("[attest_failed] {e}"))?;
    let nk = format!("attest:{}:{nonce}", attest_cert.device_key_id);
    issue_remote_cert(
        "attest_failed", dir, owner_user_id, store, attest_cert, iat, nonce, nk, now_ms, true, false,
        |raw_pub, scopes, devices| {
            if !matches!(scopes, DeviceAllowedScopes::Preset(ref s) if s == "all_delegatable") {
                return Err("attesting cert requires all_delegatable scope".into());
            }
            if devices.revoked_entries.iter().any(|r| r.key == bot_key_id) {
                return Err("[device_revoked] target machine bot key has been revoked".into());
            }
            let attest_in = signing_input(OWNER_AUTH_BOT_ATTEST_DOMAIN, &json!({
                "v": 1, "ownerUserId": owner_user_id, "machineId": mid, "machineBotKeyId": bot_key_id,
                "machineBotPubKey": bot_pub_key.trim(), "deviceLabel": label,
                "deviceKeyId": attest_cert.device_key_id, "iat": iat, "nonce": nonce,
            }))?;
            verify_ed25519_b64(raw_pub, attest_in.as_bytes(), attest_sig)?;
            Ok((bot_pub_key.trim().to_string(), label.clone(),
                DeviceAllowedScopes::List(vec![OWNER_BOT_MESSAGE_SCOPE.into()]), now_ms, 0))
        },
    )
}

fn ptr_str(v: &Value, p: &str) -> Option<String> { v.pointer(p).and_then(Value::as_str).map(str::to_string) }

pub(crate) async fn read_local_daemon_bot_key(
    target: &crate::local_bridge::ResolvedBridgeTarget, owner_user_id: &str,
) -> Result<OwnerTrustBridgeResult, String> {
    let body = fetch_daemon_trust_status(target).await?;
    if body.get("pinned").and_then(Value::as_bool) != Some(true) {
        return Ok(OwnerTrustBridgeResult { status: "unpinned".into(), ..Default::default() });
    }
    let root = ptr_str(&body, "/trust/ownerRootPubKey");
    if body.pointer("/trust/ownerUserId").and_then(Value::as_str) != Some(owner_user_id.trim()) || root.is_none() {
        return Err("[bridge_rejected] local daemon is pinned to a different owner".into());
    }
    let ma = body.get("machineAuth").or_else(|| body.pointer("/trust/machineAuth"));
    let exp = ma.and_then(|v| v.get("certExpiresAt").or_else(|| v.pointer("/cert/expiresAt"))).and_then(Value::as_u64);
    Ok(OwnerTrustBridgeResult {
        status: "ready".into(), pub_key: root, daemon_synced: Some(true), key_id: ptr_str(&body, "/trust/rootKeyId"),
        machine_id: ptr_str(&body, "/trust/machineId").or_else(|| ptr_str(&body, "/machineId")),
        bot_pub_key: ma.and_then(|v| ptr_str(v, "/pubKey")), bot_key_id: ma.and_then(|v| ptr_str(v, "/keyId")),
        bot_cert_expires_at: exp, ..Default::default()
    })
}

pub(crate) async fn install_local_daemon_bot_cert(
    target: &crate::local_bridge::ResolvedBridgeTarget, cert: &OwnerDeviceCert,
) -> Result<OwnerTrustBridgeResult, String> {
    let (code, body) = send_bridge_request(
        target, "POST", "/v1/owner-trust/machine-cert", Some(&json!({ "cert": cert })), &[],
    ).await?;
    if code != 200 { return Err(format!("[bridge_rejected] daemon rejected machine bot cert with HTTP {code}")); }
    Ok(OwnerTrustBridgeResult {
        status: "installed".into(),
        daemon_synced: Some(true),
        machine_id: ptr_str(&body, "/trust/machineId").or_else(|| ptr_str(&body, "/machineId")),
        bot_pub_key: Some(cert.device_pub_key.clone()),
        bot_key_id: Some(cert.device_key_id.clone()),
        bot_cert_expires_at: Some(cert.expires_at),
        ..Default::default()
    })
}
