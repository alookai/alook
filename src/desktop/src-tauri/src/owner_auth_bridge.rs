use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use super::owner_auth_crypto::{OwnerStateSnapshot, OwnerTrustBridgeResult, OWNER_DEVICE_RENEW_WINDOW_MS};
use super::owner_auth_keystore::{OwnerKeyStore, OsKeyStore};
use super::{
    issue_local_machine_bot_cert_in, mark_primary_in, native_rebind_secret, now_unix_ms,
    CmdCtx, NATIVE_REBIND_SECRET_HEADER,
};

const BRIDGE_TRUST_TIMEOUT: Duration = Duration::from_millis(2_500);
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

pub(super) async fn send_bridge_request(
    target: &crate::local_bridge::ResolvedBridgeTarget,
    method: &str,
    path: &str,
    body: Option<&Value>,
    extra_headers: &[(&str, &str)],
) -> Result<(u16, Value), String> {
    let token = crate::local_bridge::read_bridge_token_for_target(target)
        .ok_or_else(|| "[bridge_unavailable] local daemon bridge auth token unavailable".to_string())?;
    let encoded = body.map(|v| serde_json::to_vec(v).map_err(|e| e.to_string())).transpose()?;
    let req = crate::local_bridge::format_http_request_with_headers(
        method, path, encoded.as_deref(), Some(&token), target.expected_owner.as_deref(), extra_headers,
    );
    let resp = match crate::local_bridge::send_ipc_http_bounded_outcome(
        &target.endpoint, req, BRIDGE_TRUST_TIMEOUT, MAX_RESPONSE_BYTES, None,
    )
    .await
    {
        crate::local_bridge::IpcHttpOutcome::Response(r) => r,
        crate::local_bridge::IpcHttpOutcome::Error(_) => {
            return Err("[bridge_unavailable] local daemon bridge request failed or timed out".to_string());
        }
    };
    Ok((resp.status, serde_json::from_slice::<Value>(&resp.body).unwrap_or(Value::Null)))
}

fn extract_machine_auth_needing_cert(resp: &Value, expected_root: &str, now_ms: u64) -> Option<String> {
    if resp.pointer("/trust/ownerRootPubKey").and_then(Value::as_str).is_some_and(|p| p != expected_root) {
        return None;
    }
    let ma = resp.get("machineAuth").or_else(|| resp.pointer("/trust/machineAuth"))?;
    let pub_key = ma.get("pubKey").and_then(Value::as_str)?.trim();
    let exp = ma.get("certExpiresAt").or_else(|| ma.pointer("/cert/expiresAt")).and_then(Value::as_u64);
    (!pub_key.is_empty() && exp.is_none_or(|e| e.saturating_sub(now_ms) < OWNER_DEVICE_RENEW_WINDOW_MS))
        .then(|| pub_key.to_string())
}

fn already_pinned_result() -> OwnerTrustBridgeResult {
    OwnerTrustBridgeResult {
        status: "already_pinned".into(),
        pub_key: None,
        key_id: None,
        state: None,
        daemon_synced: Some(true),
    }
}

fn verify_pinned_status(status_json: &Value, owner_user_id: &str, expected_root: &str) -> Result<(), String> {
    if status_json.get("corrupt").and_then(Value::as_bool) == Some(true) {
        return Err("[bridge_rejected] local daemon owner trust store is corrupt".into());
    }
    let expected_owner = owner_user_id.trim();
    let pinned_owner = status_json.pointer("/trust/ownerUserId").and_then(Value::as_str);
    let pinned_root = status_json.pointer("/trust/ownerRootPubKey").and_then(Value::as_str);
    if status_json.get("pinned").and_then(Value::as_bool) == Some(true)
        && pinned_owner == Some(expected_owner)
        && pinned_root == Some(expected_root)
    {
        return Ok(());
    }
    Err("[bridge_rejected] local daemon is pinned to a different owner key".into())
}

async fn finish_auto_cert(
    target: &crate::local_bridge::ResolvedBridgeTarget,
    owner_user_id: &str,
    snap: &OwnerStateSnapshot,
    clear_pending: bool,
    status_or_resp: Option<Value>,
    auto_cert: Option<(PathBuf, Arc<dyn OwnerKeyStore>, u64)>,
) {
    let Some((dir, store, now_ms)) = auto_cert else {
        return;
    };
    let (d, oid, st) = (dir.clone(), owner_user_id.to_string(), Arc::clone(&store));
    let _ = tokio::task::spawn_blocking(move || {
        mark_primary_in(&d, &oid, if clear_pending { Some(false) } else { None }, st.as_ref())
    })
    .await;
    let info = match status_or_resp {
        Some(v) => Some(v),
        None => send_bridge_request(target, "GET", "/v1/owner-trust/status", None, &[])
            .await
            .ok()
            .filter(|(code, _)| *code == 200)
            .map(|(_, v)| v),
    };
    let need_pub = info.as_ref().and_then(|v| extract_machine_auth_needing_cert(v, &snap.root_pub_key, now_ms));
    if let Some(m_pub) = need_pub {
        let oid = owner_user_id.to_string();
        if let Ok(Ok(cert)) = tokio::task::spawn_blocking(move || {
            issue_local_machine_bot_cert_in(&dir, &oid, &m_pub, store.as_ref(), now_ms)
        })
        .await
        {
            let _ = send_bridge_request(
                target, "POST", "/v1/owner-trust/machine-cert", Some(&json!({ "cert": cert })), &[],
            )
            .await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn post_bridge_sync(
    target: &crate::local_bridge::ResolvedBridgeTarget,
    owner_user_id: &str,
    snap: &OwnerStateSnapshot,
    rebind: bool,
    owner_handle: Option<&str>,
    auto_cert: Option<(PathBuf, Arc<dyn OwnerKeyStore>, u64)>,
) -> Result<OwnerTrustBridgeResult, String> {
    if !rebind {
        let (st_code, st_json) = send_bridge_request(target, "GET", "/v1/owner-trust/status", None, &[]).await?;
        if st_code != 200 {
            return Err(format!("[bridge_rejected] owner trust status check rejected with HTTP {st_code}"));
        }
        if st_json.get("corrupt").and_then(Value::as_bool) == Some(true) {
            return Err("[bridge_rejected] local daemon owner trust store is corrupt".into());
        }
        match st_json.get("pinned").and_then(Value::as_bool) {
            Some(true) => {
                verify_pinned_status(&st_json, owner_user_id, &snap.root_pub_key)?;
                finish_auto_cert(target, owner_user_id, snap, false, Some(st_json), auto_cert).await;
                return Ok(already_pinned_result());
            }
            Some(false) => {}
            None => return Err("[bridge_rejected] malformed local daemon owner trust status".into()),
        }
    }

    let rebind_hdrs = [(NATIVE_REBIND_SECRET_HEADER, native_rebind_secret())];
    let (path, extra): (&str, &[(&str, &str)]) =
        if rebind { ("/v1/owner-trust/rebind", &rebind_hdrs) } else { ("/v1/owner-trust/bootstrap", &[]) };
    let mut body = json!({
        "ownerUserId": owner_user_id,
        (if rebind { "newOwnerRootPubKey" } else { "ownerRootPubKey" }): snap.root_pub_key,
        "revocationList": snap.revocation_list,
    });
    if let Some(h) = owner_handle.map(str::trim).filter(|s| !s.is_empty()) {
        body.as_object_mut().expect("object").insert("ownerHandle".into(), Value::String(h.into()));
    }
    let (status, resp_json) = send_bridge_request(target, "POST", path, Some(&body), extra).await?;
    match (rebind, status) {
        (_, 200) => {
            finish_auto_cert(target, owner_user_id, snap, rebind, Some(resp_json), auto_cert).await;
            Ok(OwnerTrustBridgeResult {
                status: if rebind { "rebound" } else { "bootstrapped" }.into(),
                pub_key: Some(snap.root_pub_key.clone()),
                key_id: Some(snap.root_key_id.clone()),
                state: None,
                daemon_synced: Some(true),
            })
        }
        (false, 409) => {
            let status_for_cert = match resp_json.get("alreadyPinnedSameRoot").and_then(Value::as_bool) {
                Some(true) => None,
                Some(false) => {
                    return Err("[bridge_rejected] local daemon is pinned to a different owner key".into());
                }
                None => {
                    let (st_code, st_json) =
                        send_bridge_request(target, "GET", "/v1/owner-trust/status", None, &[]).await?;
                    if st_code != 200 {
                        return Err(format!("[bridge_rejected] owner trust status check rejected with HTTP {st_code}"));
                    }
                    verify_pinned_status(&st_json, owner_user_id, &snap.root_pub_key)?;
                    Some(st_json)
                }
            };
            finish_auto_cert(target, owner_user_id, snap, false, status_for_cert, auto_cert).await;
            Ok(already_pinned_result())
        }
        _ => Err(format!("[bridge_rejected] owner trust sync rejected with HTTP {status}")),
    }
}

pub(super) fn bridge_result(
    status: &str, snap: Option<OwnerStateSnapshot>, daemon_synced: Option<bool>,
) -> OwnerTrustBridgeResult {
    let pub_key = snap.as_ref().map(|s| s.root_pub_key.clone());
    let key_id = snap.as_ref().map(|s| s.root_key_id.clone());
    OwnerTrustBridgeResult { status: status.into(), pub_key, key_id, state: snap, daemon_synced }
}

pub(super) async fn sync_daemon_for_ctx(
    ctx: &CmdCtx<'_>,
    target: &crate::local_bridge::ResolvedBridgeTarget,
    snap: &OwnerStateSnapshot,
    rebind: bool,
    owner_handle: Option<&str>,
) -> Result<OwnerTrustBridgeResult, String> {
    let store: Arc<dyn OwnerKeyStore> = Arc::new(OsKeyStore);
    let res = post_bridge_sync(
        target, &ctx.owner_id, snap, rebind, owner_handle, Some((ctx.dir.clone(), store, now_unix_ms())),
    ).await;
    crate::local_bridge::ensure_active_account_unchanged(&ctx.owner_id, ctx.auth_gen)?;
    res
}
