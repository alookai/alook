use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::owner_auth_crypto::{OwnerStateSnapshot, OwnerTrustBridgeResult, OWNER_DEVICE_RENEW_WINDOW_MS};
use super::owner_auth_keystore::OwnerKeyStore;
use super::{issue_local_machine_bot_cert_in, mark_primary_in, native_rebind_secret, NATIVE_REBIND_SECRET_HEADER};

const BRIDGE_TRUST_TIMEOUT: Duration = Duration::from_millis(2_500);
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

pub(super) fn read_regular_file_nofollow(path: &Path, max_bytes: u64) -> Result<Option<Vec<u8>>, String> {
    let err = |m: &str| format!("[devices_store_corrupt] {m}");
    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        const O_NOFOLLOW: i32 = 0x0100;
        #[cfg(all(any(target_os = "android", target_os = "linux"), any(target_arch = "aarch64", target_arch = "arm")))]
        const O_NOFOLLOW: i32 = 0o0100000;
        #[cfg(all(
            any(target_os = "android", target_os = "linux"),
            not(any(target_arch = "aarch64", target_arch = "arm"))
        ))]
        const O_NOFOLLOW: i32 = 0o0400000;
        match std::fs::OpenOptions::new().read(true).custom_flags(O_NOFOLLOW).open(path) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(err(&format!("failed opening devices store: {e}"))),
        }
    };
    #[cfg(not(unix))]
    let file = {
        match std::fs::symlink_metadata(path) {
            Ok(m) if m.file_type().is_file() => {}
            Ok(_) => return Err(err("invalid owner devices store")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(err(&format!("failed inspecting devices store: {e}"))),
        }
        std::fs::File::open(path).map_err(|e| err(&format!("failed opening devices store: {e}")))?
    };
    let meta = file.metadata().map_err(|e| err(&format!("failed stat on devices store: {e}")))?;
    if !meta.file_type().is_file() || meta.len() > max_bytes { return Err(err("invalid owner devices store")); }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes + 1).read_to_end(&mut bytes).map_err(|e| err(&format!("failed reading devices store: {e}")))?;
    if bytes.len() as u64 > max_bytes { return Err(err("owner devices store exceeds size limit")); }
    Ok(Some(bytes))
}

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

#[allow(clippy::too_many_arguments)]
pub(crate) async fn post_bridge_sync(
    target: &crate::local_bridge::ResolvedBridgeTarget,
    owner_user_id: &str,
    snap: &OwnerStateSnapshot,
    rebind: bool,
    owner_handle: Option<&str>,
    auto_cert: Option<(PathBuf, Arc<dyn OwnerKeyStore>, u64)>,
) -> Result<OwnerTrustBridgeResult, String> {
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
    let result = match (rebind, status) {
        (_, 200) => OwnerTrustBridgeResult {
            status: if rebind { "rebound" } else { "bootstrapped" }.into(),
            pub_key: Some(snap.root_pub_key.clone()),
            key_id: Some(snap.root_key_id.clone()),
            state: None,
            daemon_synced: Some(true),
        },
        (false, 409) => OwnerTrustBridgeResult {
            status: "already_pinned".into(),
            pub_key: None,
            key_id: None,
            state: None,
            daemon_synced: Some(true),
        },
        _ => return Err(format!("[bridge_rejected] owner trust sync rejected with HTTP {status}")),
    };
    if let Some((dir, store, now_ms)) = auto_cert {
        let info = if status == 409 {
            send_bridge_request(target, "GET", "/v1/owner-trust/status", None, &[])
                .await
                .ok()
                .map(|(_, v)| v)
        } else {
            Some(resp_json)
        };
        let matches_self_root = status == 200
            || info.as_ref().and_then(|v| v.pointer("/trust/ownerRootPubKey").and_then(Value::as_str))
                == Some(snap.root_pub_key.as_str());
        if matches_self_root {
            let (d, oid, st) = (dir.clone(), owner_user_id.to_string(), Arc::clone(&store));
            let clear_pending = rebind && status == 200;
            let _ = tokio::task::spawn_blocking(move || {
                mark_primary_in(&d, &oid, if clear_pending { Some(false) } else { None }, st.as_ref())
            }).await;
        }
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
    Ok(result)
}
