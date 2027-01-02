use crate::owner_auth::{
    enforce_device_capacity, is_primary_account, map_owner_auth_error, now_unix_ms,
    revoke_device_in_acct, validate_device_label, validate_req_id, with_account_mut_opt,
};
use crate::owner_auth::owner_auth_bridge::send_bridge_request;
use crate::owner_auth::owner_auth_crypto::{
    decode_ed25519_pubkey, random_b64url, sign_device_cert, DeviceAllowedScopes,
    OwnerRevocationList, TrustedDeviceRecord, OWNER_DEVICE_MAX_LIFETIME_MS,
};
use crate::owner_auth::owner_auth_keystore::{default_key_store, OwnerKeyStore};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{Manager, WebviewWindow};

const MAX_STAGED_QR_DEVICES: usize = 8;
const STAGED_QR_DEVICE_TTL_MS: u64 = 120_000;

#[derive(Debug, Clone)]
pub(super) struct StagedQrDevice {
    pub(super) device_key_id: String,
    pub(super) expires_at: u64,
}

pub(super) struct CmdCtx<'a> {
    pub(super) window: &'a WebviewWindow,
    pub(super) owner_id: String,
    pub(super) dir: PathBuf,
    pub(super) auth_gen: u64,
}

impl<'a> CmdCtx<'a> {
    pub(super) fn guard(window: &'a WebviewWindow) -> Result<Self, String> {
        crate::native_command_guard::guard(window)?;
        let (owner_id, auth_gen) = crate::local_bridge::require_active_account_snapshot()?;
        let dir = window
            .app_handle()
            .path()
            .app_data_dir()
            .map_err(|e| format!("[data_dir_unavailable] app data dir unavailable: {e}"))?;
        Ok(Self { window, owner_id, dir, auth_gen })
    }

    pub(super) async fn run_blocking<T: Send + 'static>(
        &self, f: impl FnOnce(PathBuf, String) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let (d, oid) = (self.dir.clone(), self.owner_id.clone());
        let out = tokio::task::spawn_blocking(move || f(d, oid)).await.map_err(|e| format!("task join error: {e}"))??;
        crate::local_bridge::ensure_active_account_unchanged(&self.owner_id, self.auth_gen)?;
        Ok(out)
    }

    pub(super) async fn confirm_with_cancel(
        &self, title: &str, msg: String, ok_label: &str, cancel_label: &str,
    ) -> Result<bool, String> {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.window.app_handle().dialog().message(msg).title(title).kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(ok_label.into(), cancel_label.into()))
            .parent(self.window).show(move |confirmed| { let _ = tx.send(confirmed); });
        if !rx.await.unwrap_or(false) { return Ok(false); }
        crate::native_command_guard::guard(self.window)?;
        crate::local_bridge::ensure_active_account_unchanged(&self.owner_id, self.auth_gen)?;
        Ok(true)
    }

    pub(super) async fn confirm(&self, title: &str, msg: String, ok_label: &str) -> Result<bool, String> {
        self.confirm_with_cancel(title, msg, ok_label, "Cancel").await
    }
}

pub(crate) fn stage_qr_device_in(
    dir: &Path, owner_user_id: &str, device_pub_key: &str, device_label: &str,
    store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<Value, String> {
    let (_, device_key_id) = decode_ed25519_pubkey(device_pub_key)?;
    let clean_label = validate_device_label(device_label)?;
    let scopes = DeviceAllowedScopes::Preset("all_delegatable".into());
    with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
        if !is_primary_account(&acct.devices) {
            return Err("this computer is not your main computer".into());
        }
        if acct.devices.revoked_entries.iter().any(|r| r.key == device_key_id) {
            return Err("cannot approve a previously revoked device key".into());
        }
        // Cryptographic signing is the point of no return: persist the device to disk before
        // returning the signed cert so crashes or missed commits can never create a ghost device.
        let (cert, stage_id) = acct.transact_devices(|acct| {
            enforce_device_capacity(&mut acct.devices, Some(&device_key_id), now_ms)?;
            let cert = sign_device_cert(
                &acct.identity.key_pair, &acct.identity.key_id, &acct.identity.owner_user_id,
                device_pub_key.trim(), &clean_label, &scopes,
                now_ms, now_ms.saturating_add(OWNER_DEVICE_MAX_LIFETIME_MS), None, now_ms,
            )?;
            let stage_id = random_b64url(16)?;
            acct.devices.is_primary = true;
            acct.devices.trusted_devices.push(TrustedDeviceRecord::from_cert(&cert, now_ms, now_ms, 0));
            acct.save_devices()?;
            Ok((cert, stage_id))
        })?;
        acct.staged_qr_devices.retain(|_, s| s.expires_at > now_ms);
        if acct.staged_qr_devices.len() >= MAX_STAGED_QR_DEVICES {
            if let Some(oldest) = acct.staged_qr_devices.iter()
                .min_by_key(|(_, s)| s.expires_at)
                .map(|(k, _)| k.clone())
            {
                acct.staged_qr_devices.remove(&oldest);
            }
        }
        acct.staged_qr_devices.insert(stage_id.clone(), StagedQrDevice {
            device_key_id: cert.device_key_id.clone(),
            expires_at: now_ms.saturating_add(STAGED_QR_DEVICE_TTL_MS),
        });
        Ok(json!({
            "status": "staged", "stageId": stage_id, "cert": cert,
            "ownerRootPubKey": acct.identity.pub_key, "rootKeyId": acct.identity.key_id,
            "minRevocationRev": acct.devices.revocation_rev,
        }))
    })?.ok_or_else(|| "device protection is not enabled on this computer".to_string())
}

pub(crate) fn commit_qr_device_in(
    dir: &Path, owner_user_id: &str, stage_id: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<bool, String> {
    let id = validate_req_id(stage_id)?;
    with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
        acct.staged_qr_devices.retain(|_, s| s.expires_at > now_ms);
        let Some(staged) = acct.staged_qr_devices.remove(id) else { return Ok(false); };
        if !is_primary_account(&acct.devices)
            || acct.devices.revoked_entries.iter().any(|r| r.key == staged.device_key_id)
        {
            return Ok(false);
        }
        Ok(acct.devices.trusted_devices.iter().any(|d| d.device_key_id == staged.device_key_id))
    })?.ok_or_else(|| "device protection is not enabled on this computer".to_string())
}

pub(crate) fn discard_qr_device_in(
    dir: &Path, owner_user_id: &str, stage_id: &str, store: &dyn OwnerKeyStore, now_ms: u64,
) -> Result<Option<OwnerRevocationList>, String> {
    let id = stage_id.trim();
    if id.is_empty() || id.len() > 128 { return Ok(None); }
    let Some(res) = with_account_mut_opt(dir, owner_user_id, store, false, |acct| {
        let Some(device_key_id) = acct.staged_qr_devices.get(id).map(|s| s.device_key_id.clone()) else {
            acct.staged_qr_devices.retain(|_, s| s.expires_at > now_ms);
            return Ok(None);
        };
        if !is_primary_account(&acct.devices) {
            acct.staged_qr_devices.remove(id);
            acct.staged_qr_devices.retain(|_, s| s.expires_at > now_ms);
            return Ok(None);
        }
        // A root-signed cert was already emitted during stage: atomically revoke and persist it
        // so an intercepted or server-retained cert can never remain an invisible ghost device.
        let list = revoke_device_in_acct(acct, &device_key_id, now_ms)?;
        acct.staged_qr_devices.remove(id);
        acct.staged_qr_devices.retain(|_, s| s.expires_at > now_ms);
        Ok(Some(list))
    })? else {
        return Ok(None);
    };
    Ok(res)
}

#[tauri::command]
pub async fn owner_auth_stage_qr_device(
    window: WebviewWindow, device_pub_key: String, device_label: String,
) -> Result<Value, crate::ipc_error::TauriCommandError> {
    owner_auth_stage_qr_device_inner(window, device_pub_key, device_label)
        .await
        .map_err(|err| map_owner_auth_error(err, "ipc_failed"))
}

async fn owner_auth_stage_qr_device_inner(
    window: WebviewWindow, device_pub_key: String, device_label: String,
) -> Result<Value, String> {
    let ctx = CmdCtx::guard(&window)?;
    decode_ed25519_pubkey(&device_pub_key)?;
    let clean = validate_device_label(&device_label)?;
    let msg = format!(
        "Also trust \"{clean}\" to message your bots and manage machines without entering a 6-digit code?\n\n\
         Choosing \"Sign In Only\" signs it in without trusted-device access."
    );
    if !ctx.confirm_with_cancel("Trust This Device?", msg, "Trust Device", "Sign In Only").await? {
        return Ok(json!({ "status": "cancelled" }));
    }
    ctx.run_blocking(move |d, o| {
        stage_qr_device_in(&d, &o, &device_pub_key, &clean, default_key_store(), now_unix_ms())
    }).await
}

#[tauri::command]
pub async fn owner_auth_commit_qr_device(
    window: WebviewWindow, stage_id: String,
) -> Result<Value, crate::ipc_error::TauriCommandError> {
    owner_auth_commit_qr_device_inner(window, stage_id)
        .await
        .map_err(|err| map_owner_auth_error(err, "ipc_failed"))
}

async fn owner_auth_commit_qr_device_inner(window: WebviewWindow, stage_id: String) -> Result<Value, String> {
    let ctx = CmdCtx::guard(&window)?;
    let ok = ctx.run_blocking(move |d, o| {
        commit_qr_device_in(&d, &o, &stage_id, default_key_store(), now_unix_ms())
    }).await?;
    Ok(json!({ "committed": ok }))
}

#[tauri::command]
pub async fn owner_auth_discard_qr_device(
    window: WebviewWindow, stage_id: String,
) -> Result<Value, crate::ipc_error::TauriCommandError> {
    owner_auth_discard_qr_device_inner(window, stage_id)
        .await
        .map_err(|err| map_owner_auth_error(err, "ipc_failed"))
}

async fn owner_auth_discard_qr_device_inner(window: WebviewWindow, stage_id: String) -> Result<Value, String> {
    let ctx = CmdCtx::guard(&window)?;
    let revoked_crl = ctx.run_blocking(move |d, o| {
        discard_qr_device_in(&d, &o, &stage_id, default_key_store(), now_unix_ms())
    }).await?;
    if let Some(list) = revoked_crl {
        if let Some(t) = crate::local_bridge::resolve_bridge_target(Some(&ctx.owner_id)) {
            let _ = send_bridge_request(
                &t, "POST", "/v1/owner-trust/revoke", Some(&json!({ "revocationList": list })), &[],
            ).await;
        }
        return Ok(json!({ "discarded": true }));
    }
    Ok(json!({ "discarded": false }))
}
