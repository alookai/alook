use super::*;
use ring::signature::{UnparsedPublicKey, ED25519};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use zeroize::Zeroizing;

struct InMemoryKeyStore {
    entries: Mutex<HashMap<String, Vec<u8>>>,
}

impl InMemoryKeyStore {
    fn new() -> Self {
        Self { entries: Mutex::new(HashMap::new()) }
    }
}

impl OwnerKeyStore for InMemoryKeyStore {
    fn load_pkcs8(&self, _dir: &Path, account: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let guard = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        Ok(guard.get(account).map(|v| Zeroizing::new(v.clone())))
    }
    fn store_pkcs8(&self, _dir: &Path, account: &str, pkcs8: &[u8]) -> Result<(), String> {
        let mut guard = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.insert(account.to_string(), pkcs8.to_vec());
        Ok(())
    }
    fn delete_pkcs8(&self, _dir: &Path, account: &str) -> Result<(), String> {
        self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(account);
        Ok(())
    }
}

fn derive_party_b(
    code: &str, req_id: &str, owner_uid: &str, root_key_id: &str,
    pake_a_b64: &str, dev_pub: &str, label: &str, y_byte: u8,
) -> (String, String, owner_auth_pake::Spake2Keys) {
    let pa: [u8; 65] = URL_SAFE_NO_PAD.decode(pake_a_b64).unwrap().try_into().unwrap();
    let w = owner_auth_pake::derive_spake2_password_scalar(code, req_id, owner_uid);
    let (id_a, id_b, aad) = owner_auth_pake::build_pairing_context(owner_uid, root_key_id, req_id);
    let (pb, keys) = owner_auth_pake::spake2_finish_b_for_test(&w, &pa, &id_a, &id_b, &aad, [y_byte; 32]).unwrap();
    let tag_b = owner_auth_pake::compute_confirm_tag_b64url(
        &keys.kc_b,
        &signing_input(owner_auth_pake::OWNER_PAIR_CONFIRM_B_DOMAIN, &serde_json::json!({
            "requestId": req_id, "devicePubKey": dev_pub, "deviceLabel": label,
        })).unwrap(),
    );
    (URL_SAFE_NO_PAD.encode(pb), tag_b, keys)
}

static OWNER_TEST_LOCK: Mutex<()> = Mutex::new(());

fn make_temp_dir(label: &str) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("alook-owner-r4-{label}-{}-{seq}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn kp_from_byte(b: u8) -> (Ed25519KeyPair, String, String) {
    let kp = Ed25519KeyPair::from_seed_unchecked(&[b; 32]).unwrap();
    let pub_b64 = URL_SAFE_NO_PAD.encode(kp.public_key().as_ref());
    let key_id = compute_key_id(kp.public_key().as_ref()).unwrap();
    (kp, pub_b64, key_id)
}

#[test]
fn keystore_7d_crl_3_5d_auto_renew_and_signed_devices_tamper_rejection() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("keystore");
    let ks = InMemoryKeyStore::new();
    let now = 1_750_000_000_000u64;

    let s1 = get_state_in(&dir, "u_alice", Some("MacBook Pro"), &ks, now).unwrap();
    assert_eq!(s1.root_pub_key.len(), 43);
    assert_eq!(s1.root_key_id.len(), 22);
    assert!(s1.signed_inventory.is_some());
    assert_eq!(s1.revocation_list.expires_at, now + OWNER_REVOCATION_ISSUE_TTL_MS);

    for entry in std::fs::read_dir(&dir).unwrap() {
        let name = entry.unwrap().file_name().to_string_lossy().to_string();
        assert!(!name.contains("owner-identity"), "unexpected plaintext identity file: {name}");
    }

    // Fast path keeps exact cached CRL while remaining TTL >= 3.5d.
    let first_sig = s1.revocation_list.issuer_sig.clone();
    let s_fast = get_state_in(&dir, "u_alice", None, &ks, now + 86_400_000).unwrap();
    assert_eq!(s_fast.revocation_list.issuer_sig, first_sig);

    // Remaining TTL < 3.5d triggers automatic root re-sign with fresh 7d expiresAt!
    let t_renew = now + 4 * 86_400_000;
    let s_renewed = get_state_in(&dir, "u_alice", None, &ks, t_renew).unwrap();
    assert_eq!(s_renewed.revocation_list.rev, 0);
    assert_eq!(s_renewed.revocation_list.expires_at, t_renew + OWNER_REVOCATION_ISSUE_TTL_MS);
    assert_ne!(s_renewed.revocation_list.issuer_sig, first_sig);

    // RED-P1-4: tampering owner-devices-<account>.json fails closed with structured [devices_store_corrupt]!
    let devices_file = dir.join("owner-devices-u_alice.json");
    let mut parsed: Value = serde_json::from_slice(&std::fs::read(&devices_file).unwrap()).unwrap();
    parsed["state"]["revocationRev"] = Value::from(99u64);
    std::fs::write(&devices_file, serde_json::to_vec(&parsed).unwrap()).unwrap();
    clear_identity_cache_for_account_switch();
    let err = get_state_in(&dir, "u_alice", None, &ks, t_renew + 1_000).unwrap_err();
    assert!(err.starts_with("[devices_store_corrupt]"));

    // SEC-P2-3: Unix O_NOFOLLOW rejects symlinked devices store fail-closed!
    #[cfg(unix)]
    {
        let real_copy = dir.join("real-copy.json");
        std::fs::write(&real_copy, b"{}").unwrap();
        let sym_path = dir.join("owner-devices-u_sym.json");
        std::os::unix::fs::symlink(&real_copy, &sym_path).unwrap();
        assert!(get_state_in(&dir, "u_sym", None, &ks, now).unwrap_err().starts_with("[devices_store_corrupt]"));
    }

    let bob = get_state_in(&dir, "u_bob", None, &ks, now).unwrap();
    assert_ne!(bob.root_pub_key, s1.root_pub_key);
    ks.store_pkcs8(&dir, "u_bob", b"corrupt-key-bytes").unwrap();
    clear_identity_cache_for_account_switch();
    assert!(get_state_in(&dir, "u_bob", None, &ks, now).unwrap_err().starts_with("[keychain_unavailable]"));

    let _ = ks.delete_pkcs8(&dir, "u_alice");
    let _ = ks.delete_pkcs8(&dir, "u_bob");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn canonical_json_handles_utf16_floats_and_rejects_unsafe_integers() {
    let a = serde_json::json!({ "z": 1, "a": { "d": true, "b": [3, { "y": "hi", "x": null }], "c": "ok" } });
    let b = serde_json::json!({ "a": { "c": "ok", "b": [3, { "x": null, "y": "hi" }], "d": true }, "z": 1 });
    assert_eq!(canonical_json(&a).unwrap(), canonical_json(&b).unwrap());

    let floats = serde_json::json!({ "zero": 0.0, "negZero": -0.0, "whole": 1.0, "negWhole": -42.0 });
    assert_eq!(canonical_json(&floats).unwrap(), r#"{"negWhole":-42,"negZero":0,"whole":1,"zero":0}"#);
    assert!(canonical_json(&serde_json::json!({ "frac": 1.5 })).is_err());
    assert!(canonical_json(&serde_json::json!({ "big": 9_007_199_254_740_992i64 })).is_err());
    assert!(canonical_json(&serde_json::json!({ "bigNeg": -9_007_199_254_740_992i64 })).is_err());
    assert!(canonical_json(&serde_json::json!({ "safe": 9_007_199_254_740_991i64 })).is_ok());
}

#[test]
fn dialogs_show_all_control_fields_truncation_counts_and_zero_jargon_or_raw_ids() {
    let hostile = "My\nFake\rCode: 123 456\x00\u{202E}evil\u{2066}\u{200F}Phone";
    assert_eq!(sanitize_dialog_label(hostile), "MyFakeCode: 123 456evilPhone");

    let long_text = "x".repeat(80);
    let long_name = "y".repeat(72);
    for &(raw, _, _) in SCOPES {
        let (title, msg, _) = format_control_confirm_dialog(
            raw,
            Some("cm_prod_1"),
            &serde_json::json!({
                "name": long_name, "description": long_text, "instruction": long_text, "seedMemoryMd": long_text,
                "provider": "gmail", "senderId": "s@example.com", "folderOrLabel": "INBOX",
                "triggerId": "tr_1", "digest": "abc123", "approvalId": "ap_1", "poolId": "pl_1",
                "accountId": "ac_1", "label": "Work", "botId": "bot_1", "ruleId": "r_1",
                "targetVersion": "26.12.30", "operation": { "type": "upsert_pool", "enabled": true },
                "allowedSenders": ["a@example.com", "b@example.com"],
            }),
        );
        assert!(!title.contains(raw) && !msg.contains(raw));
        assert!(msg.contains(&format!("Name: {}…", "y".repeat(64))));
        assert!(msg.contains("Operation: upsert_pool"));
        assert!(msg.contains("Instruction: ") && msg.contains("… (80 chars total)"));
        assert!(msg.contains("Folder: INBOX"));
        assert!(msg.contains("Label: Work"));
        assert!(msg.contains("Version: 26.12.30"));
        assert!(msg.contains("Enabled: Yes"));
        for raw_id in ["cm_prod_1", "bot_1", "tr_1", "abc123", "ap_1", "pl_1", "ac_1", "r_1"] {
            assert!(!msg.contains(raw_id), "raw internal ID leaked into OS dialog: {raw_id}");
        }
    }

    assert!(validate_cert_scopes(&DeviceAllowedScopes::List(vec!["bot:message".into()])).is_ok());
    assert!(validate_cert_scopes(&DeviceAllowedScopes::List(vec![
        "message:send".into(), "bot:message".into(),
    ])).is_err());
    assert!(!is_valid_scope("remote:policy") && !is_valid_scope("owner:policy"));
}

#[test]
fn unified_sign_blocks_privileged_scopes_and_enforces_rev_floor() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("sign");
    let ks = InMemoryKeyStore::new();
    let now = 1_750_000_000_000u64;
    // Read-only get_existing_state_in & sign_in MUST NOT generate a Keychain key when uninitialized!
    assert!(get_existing_state_in(&dir, "u_alice", None, &ks, now).unwrap().is_none());
    assert!(
        sign_in(&dir, "u_alice", "message:send", None, &serde_json::json!({}), None, &ks, now)
            .unwrap_err()
            .starts_with("[sign_failed]"),
    );
    let state = get_state_in(&dir, "u_alice", None, &ks, now).unwrap();
    // Track A P2-1: sign_in MUST reject an unpromoted (is_primary == false) Keychain key!
    assert!(
        sign_in(&dir, "u_alice", "message:send", None, &serde_json::json!({}), None, &ks, now)
            .unwrap_err()
            .starts_with("[sign_failed]"),
    );
    mark_primary_in(&dir, "u_alice", None, &ks).unwrap();
    let (raw_pub, _) = decode_ed25519_pubkey(&state.root_pub_key).unwrap();

    for (scope, mid) in [
        ("pii:manage", Some("cm_1")), ("diagnostics:collect", Some("cm_1")),
        ("machine:update", Some("cm_1")), ("message:send", None),
    ] {
        let payload = serde_json::json!({ "scope": scope, "ok": true });
        let env = sign_in(&dir, "u_alice", scope, mid, &payload, None, &ks, now).unwrap();
        assert_eq!(env.payload_hash, compute_payload_hash(&payload).unwrap());
        let domain = if scope == "message:send" { OWNER_AUTH_MSG_DOMAIN } else { OWNER_AUTH_CTRL_DOMAIN };
        let mut obj = serde_json::json!({
            "v": 1, "keyId": env.key_id, "ownerUserId": "u_alice", "scope": scope,
            "nonce": env.nonce, "iat": env.iat, "payloadHash": env.payload_hash,
        });
        if let Some(m) = obj.as_object_mut() {
            if let Some(x) = &env.machine_id { m.insert("machineId".into(), Value::String(x.clone())); }
            if let Some(e) = env.exp { m.insert("exp".into(), Value::from(e)); }
        }
        let raw_sig = URL_SAFE_NO_PAD.decode(env.sig.as_bytes()).unwrap();
        UnparsedPublicKey::new(&ED25519, &raw_pub)
            .verify(signing_input(domain, &obj).unwrap().as_bytes(), &raw_sig)
            .unwrap();
    }

    for blocked in ["owner:rebind", "owner:inventory", "bot:message", "remote:policy", "owner:policy"] {
        assert!(
            sign_in(&dir, "u_alice", blocked, None, &serde_json::json!({}), None, &ks, now)
                .unwrap_err()
                .starts_with("[sign_failed]"),
        );
    }

    let (_, _, dev_id) = kp_from_byte(0x33);
    revoke_device_in(&dir, "u_alice", &dev_id, &ks, now + 1000).unwrap();
    let floored = sign_in(&dir, "u_alice", "pii:manage", Some("cm_1"), &serde_json::json!({}), None, &ks, now + 2000)
        .unwrap();
    assert_eq!(floored.min_revocation_rev, Some(1));
    let _ = std::fs::remove_dir_all(&dir);
}

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len()).step_by(2).map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap()).collect()
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn spake2_rfc9382_vectors_and_apple_2fa_pairing_lifecycle() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();

    // 1. Exact RFC 9382 Appendix B/C SPAKE2-P256-SHA256-HKDF-HMAC test vector
    let rfc_w: [u8; 32] = hex_to_bytes("2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5f")
        .try_into().unwrap();
    let rfc_x: [u8; 32] = hex_to_bytes("43dd0fd7215bdcb482879fca3220c6a968e66d70b1356cac18bb26c84a78d729")
        .try_into().unwrap();
    let rfc_y: [u8; 32] = hex_to_bytes("dcb60106f276b02606d8ef0a328c02e4b629f84f89786af5befb0bc75b6e66be")
        .try_into().unwrap();
    let (_, p_a) = owner_auth_pake::spake2_start_a(&rfc_w, Some(rfc_x)).unwrap();
    assert_eq!(
        bytes_to_hex(&p_a),
        "04a56fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470f9\
         010153ac33d0d5f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c",
    );
    let (p_b, keys_b) = owner_auth_pake::spake2_finish_b_for_test(
        &rfc_w, &p_a, b"server", b"client", &[], rfc_y,
    ).unwrap();
    assert_eq!(
        bytes_to_hex(&p_b),
        "0406557e482bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676d0\
         9857ccbc522686c83d1852abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b7",
    );
    let keys_a = owner_auth_pake::spake2_finish_a(
        &rfc_x, &rfc_w, &p_a, &p_b, b"server", b"client", &[],
    ).unwrap();
    assert_eq!(keys_a.kc_a, keys_b.kc_a);
    assert_eq!(keys_a.kc_b, keys_b.kc_b);
    assert_eq!(bytes_to_hex(&keys_a.kc_a), "00c12546835755c86d8c0db7851ae86f");
    assert_eq!(bytes_to_hex(&keys_a.kc_b), "a9fa3406c3b781b93d804485430ca27a");

    // 2. Full Apple 2FA 6-digit SPAKE2 pairing: wrong code retry, lockout, tampered pubkey, off-curve, valid cert
    let dir = make_temp_dir("pairing");
    let ks = InMemoryKeyStore::new();
    let t0 = 1_750_000_000_000u64;
    let owner_uid = format!("u_alice_{t0}");
    let state = get_state_in(&dir, &owner_uid, None, &ks, t0).unwrap();
    let scopes = DeviceAllowedScopes::Preset("all_delegatable".into());

    // Must be primary to start pairing
    let unprim_req = format!("req_unprim_{t0}");
    assert!(start_pairing_in(&dir, &owner_uid, &unprim_req, "iPhone", &scopes, None, &ks, t0).is_err());
    mark_primary_in(&dir, &owner_uid, Some(true), &ks).unwrap();
    assert!(is_pending_local_rebind_in(&dir, &owner_uid, &ks).unwrap());
    mark_primary_in(&dir, &owner_uid, Some(false), &ks).unwrap();
    assert!(!is_pending_local_rebind_in(&dir, &owner_uid, &ks).unwrap());

    let (dev_kp, dev_pub, dev_key_id) = kp_from_byte(0x21);
    let req_id = format!("req_pair_{t0}");
    let started = start_pairing_in(
        &dir, &owner_uid, &req_id, "Gus iPhone", &scopes, Some("MacBook Pro"), &ks, t0,
    ).unwrap();
    let code = started["code"].as_str().unwrap().to_string();
    assert_eq!(code.len(), 6);
    assert!(code.chars().all(|c| c.is_ascii_digit()));
    let pake_a_b64 = started["pakeA"].as_str().unwrap();

    // Attempt 1: wrong code -> wrong_code with attemptsLeft: 2
    let wrong_code = if code == "000000" { "000001" } else { "000000" };
    let (pb_wrong, bad_tag_b, _) = derive_party_b(
        wrong_code, &req_id, &owner_uid, &state.root_key_id, pake_a_b64, &dev_pub, "Gus iPhone", 0x11,
    );
    let r1 = finish_pairing_in(
        &dir, &owner_uid, &req_id, &dev_pub, "Gus iPhone", &pb_wrong, &bad_tag_b, None, &ks, t0 + 1_000,
    ).unwrap();
    assert_eq!(r1["status"], "wrong_code");
    assert_eq!(r1["attemptsLeft"], 2);

    // Attempt 2: tampered devicePubKey fails confirmB -> wrong_code with attemptsLeft: 1
    let (pb_good, tag_b_good, kb_good) = derive_party_b(
        &code, &req_id, &owner_uid, &state.root_key_id, pake_a_b64, &dev_pub, "Gus iPhone", 0x22,
    );
    let (_, evil_pub, _) = kp_from_byte(0x99);
    let r2 = finish_pairing_in(
        &dir, &owner_uid, &req_id, &evil_pub, "Gus iPhone", &pb_good, &tag_b_good, None, &ks, t0 + 2_000,
    ).unwrap();
    assert_eq!(r2["status"], "wrong_code");
    assert_eq!(r2["attemptsLeft"], 1);

    // Attempt 3: valid code & matching devicePubKey -> approved + verifiable confirmA!
    let r3 = finish_pairing_in(
        &dir, &owner_uid, &req_id, &dev_pub, "Gus iPhone", &pb_good, &tag_b_good, None, &ks, t0 + 3_000,
    ).unwrap();
    assert_eq!(r3["status"], "approved");

    // Own P1-1: MITM deviceLabel substitution between StartPairing (OS prompt) and FinishPairing is rejected!
    let lbl_req = format!("req_lbl_spoof_{t0}");
    let lbl_s = start_pairing_in(&dir, &owner_uid, &lbl_req, "Work MacBook", &scopes, None, &ks, t0 + 3_500).unwrap();
    let (lbl_pb, spoofed_tag_b, _) = derive_party_b(
        lbl_s["code"].as_str().unwrap(), &lbl_req, &owner_uid, &state.root_key_id,
        lbl_s["pakeA"].as_str().unwrap(), &dev_pub, "Chrome on Linux", 0x29,
    );
    let lbl_res = finish_pairing_in(
        &dir, &owner_uid, &lbl_req, &dev_pub, "Chrome on Linux", &lbl_pb, &spoofed_tag_b, None, &ks, t0 + 3_600,
    ).unwrap();
    assert_eq!(lbl_res["status"], "wrong_code");
    let cert: OwnerDeviceCert = serde_json::from_value(r3["cert"].clone()).unwrap();
    assert_eq!(cert.allowed_scopes, scopes);
    let expected_confirm_a = owner_auth_pake::compute_confirm_tag_b64url(
        &kb_good.kc_a,
        &signing_input(owner_auth_pake::OWNER_PAIR_CONFIRM_A_DOMAIN, &serde_json::json!({
            "requestId": req_id, "devicePubKey": dev_pub, "rootKeyId": state.root_key_id,
        })).unwrap(),
    );
    assert_eq!(r3["confirmA"].as_str(), Some(expected_confirm_a.as_str()));

    // Lockout after 3 wrong attempts + off-curve rejection
    let lock_req = format!("req_lock_{t0}");
    let lock_s = start_pairing_in(&dir, &owner_uid, &lock_req, "iPad", &scopes, None, &ks, t0 + 4_000).unwrap();
    let mut off_curve = [0u8; 65];
    off_curve[0] = 0x04;
    off_curve[64] = 1;
    assert!(finish_pairing_in(
        &dir, &owner_uid, &lock_req, &dev_pub, "iPad",
        &URL_SAFE_NO_PAD.encode(off_curve), &tag_b_good, None, &ks, t0 + 4_500,
    ).is_err());
    let (lpb, _, _) = derive_party_b(
        wrong_code, &lock_req, &owner_uid, &state.root_key_id,
        lock_s["pakeA"].as_str().unwrap(), &dev_pub, "iPad", 0x33,
    );
    let _ = finish_pairing_in(
        &dir, &owner_uid, &lock_req, &dev_pub, "iPad", &lpb, &bad_tag_b, None, &ks, t0 + 4_600,
    ).unwrap();
    let locked = finish_pairing_in(
        &dir, &owner_uid, &lock_req, &dev_pub, "iPad", &lpb, &bad_tag_b, None, &ks, t0 + 4_700,
    ).unwrap();
    assert_eq!(locked["status"], "too_many_attempts");
    assert!(finish_pairing_in(
        &dir, &owner_uid, &lock_req, &dev_pub, "iPad", &lpb, &bad_tag_b, None, &ks, t0 + 4_800,
    ).is_err());

    // bot:message scope pairing + silent renew + 7d CRL on revoke
    let (_, vps_pub, vps_key_id) = kp_from_byte(0x55);
    let bot_scopes = DeviceAllowedScopes::List(vec!["bot:message".into()]);
    let vps_req = format!("req_vps_{t0}");
    let vps_s = start_pairing_in(&dir, &owner_uid, &vps_req, "VPS Worker", &bot_scopes, None, &ks, t0 + 5_000).unwrap();
    let (vps_pb, vps_tag, _) = derive_party_b(
        vps_s["code"].as_str().unwrap(), &vps_req, &owner_uid, &state.root_key_id,
        vps_s["pakeA"].as_str().unwrap(), &vps_pub, "VPS Worker", 0x44,
    );
    let vps_res = finish_pairing_in(
        &dir, &owner_uid, &vps_req, &vps_pub, "VPS Worker", &vps_pb, &vps_tag, None, &ks, t0 + 5_100,
    ).unwrap();
    let vps_cert: OwnerDeviceCert = serde_json::from_value(vps_res["cert"].clone()).unwrap();
    assert_eq!(vps_cert.allowed_scopes, bot_scopes);
    assert_eq!(lookup_device_label_in(&dir, &owner_uid, &vps_key_id, &ks).unwrap().as_deref(), Some("VPS Worker"));
    assert!(lookup_device_label_in(&dir, &owner_uid, "🚀🔥invalid-key-id", &ks).is_err());

    let t_renew = t0 + 13_000 + 8 * 86_400_000;
    let r_nonce = format!("renew_nonce_persist_{t_renew}");
    let pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner_uid, "deviceKeyId": dev_key_id, "iat": t_renew, "nonce": r_nonce,
    })).unwrap();
    let pop_sig = URL_SAFE_NO_PAD.encode(dev_kp.sign(pop_in.as_bytes()).as_ref());
    let (renewed, _) = renew_device_in(&dir, &owner_uid, &cert, &pop_sig, t_renew, &r_nonce, &ks, t_renew).unwrap();
    assert!(renewed.expires_at > cert.expires_at);
    clear_identity_cache_for_account_switch();
    assert!(
        renew_device_in(&dir, &owner_uid, &cert, &pop_sig, t_renew, &r_nonce, &ks, t_renew)
            .unwrap_err()
            .starts_with("[renew_failed]"),
    );

    let (crl, devs, rev) = revoke_device_in(&dir, &owner_uid, &dev_key_id, &ks, t_renew + 1000).unwrap();
    assert_eq!(rev, 1);
    assert_eq!(devs.len(), 1);
    assert_eq!(crl.expires_at, t_renew + 1000 + OWNER_REVOCATION_ISSUE_TTL_MS);

    clear_identity_cache_for_account_switch();
    let reloaded = get_state_in(&dir, &owner_uid, None, &ks, t_renew + 2000).unwrap();
    assert!(reloaded.is_primary);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn commands_enforce_4_command_acl_and_zero_raw_key_id_or_jargon_in_dialogs() {
    use tauri::ipc::Origin;

    let src = include_str!("owner_auth.rs");
    let qr_src = include_str!("owner_auth_qr.rs");
    assert_eq!(src.matches("CmdCtx::guard(&window)?").count(), 4);
    assert_eq!(qr_src.matches("CmdCtx::guard(&window)?").count(), 3);
    assert_eq!(src.matches("ctx.confirm(").count(), 4);
    assert_eq!(qr_src.matches("ctx.confirm_with_cancel(").count(), 1);
    assert!(qr_src.contains("\"Trust This Device?\""));
    assert!(qr_src.contains("\"Trust Device\""));
    assert!(qr_src.contains("\"Sign In Only\""));
    for combined in [src, qr_src] {
        assert!(!combined.contains("(ID:"));
        assert!(!combined.contains("Device ID:"));
        assert!(!combined.contains("sign actions"));
        assert!(!combined.contains("send signed actions"));
        assert!(!combined.contains("X-Alook-Native-Rebind-Confirmed"));
        assert!(!combined.contains("\"Approve Device\""));
        assert!(!combined.contains("\"Authorize\""));
        assert!(!combined.contains("verified messages"));
        assert!(!combined.contains("verified bot-to-bot"));
        assert!(!combined.contains("primary computer"));
        assert!(!combined.contains("Primary Computer"));
    }

    let mut context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    let authority = context.runtime_authority_mut();
    let prod = Origin::Remote { url: url::Url::parse(crate::app_origin::PRODUCTION_APP_TARGET).unwrap() };
    let evil = Origin::Remote { url: url::Url::parse("https://evil.example/c").unwrap() };
    for cmd in [
        "owner_auth_get_state", "owner_auth_sign", "owner_auth_pairing",
        "owner_auth_stage_qr_device", "owner_auth_commit_qr_device", "owner_auth_discard_qr_device",
        "owner_auth_sync_local_daemon",
    ] {
        assert!(authority.resolve_access(cmd, "main", "main", &prod).is_some());
        assert!(authority.resolve_access(cmd, "other", "other", &prod).is_none());
        assert!(authority.resolve_access(cmd, "main", "main", &evil).is_none());
    }
}

#[cfg(unix)]
async fn spawn_mock_bridge(
    dir: &Path,
    owner_user_id: &str,
    responses: Vec<(u16, String)>,
) -> (
    crate::local_bridge::ResolvedBridgeTarget,
    Arc<Mutex<Vec<String>>>,
    tokio::task::JoinHandle<()>,
) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::UnixListener;

    let sock_path = dir.join("b.sock");
    let tok_path = dir.join("b.tok");
    std::fs::write(&tok_path, "secret_bridge_token").unwrap();
    let listener = UnixListener::bind(&sock_path).unwrap();
    let captured = Arc::new(Mutex::new(Vec::<String>::new()));
    let cap_bg = Arc::clone(&captured);

    let server = tokio::spawn(async move {
        for (status, body) in responses {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = s.read(&mut buf).await.unwrap();
            cap_bg.lock().unwrap().push(String::from_utf8_lossy(&buf[..n]).into_owned());
            let resp = format!(
                "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len(),
            );
            s.write_all(resp.as_bytes()).await.unwrap();
        }
    });

    let target = crate::local_bridge::ResolvedBridgeTarget {
        endpoint: sock_path.to_string_lossy().into_owned(),
        token_path: Some(tok_path),
        expected_owner: Some(owner_user_id.into()),
    };
    (target, captured, server)
}

#[cfg(unix)]
#[tokio::test]
async fn bridge_sync_sends_rev0_7d_crl_and_ephemeral_rebind_secret_header() {
    let dir = make_temp_dir("bridge");
    let ks: Arc<dyn OwnerKeyStore> = Arc::new(InMemoryKeyStore::new());
    let now = 1_750_000_000_000u64;
    let snap = get_state_in(&dir, "u_alice", None, ks.as_ref(), now).unwrap();
    let (_, m_pub, m_id) = kp_from_byte(0x77);
    let root_pub = snap.root_pub_key.clone();

    let (target, captured, server) = spawn_mock_bridge(
        &dir,
        "u_alice",
        vec![
            // Call 1 (unpinned): GET /status -> POST /bootstrap -> POST /machine-cert
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (200, format!(r#"{{"ok":true,"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}"}}}}"#)),
            (200, r#"{"ok":true}"#.into()),
            // Call 2 (pinned same-root): GET /status only (0 POST /bootstrap) -> POST /machine-cert
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_alice","ownerRootPubKey":"{root_pub}"}},"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}"}}}}"#
                ),
            ),
            (200, r#"{"ok":true}"#.into()),
            // Call 3 (rebind == true): POST /rebind directly with ephemeral secret header
            (200, r#"{"ok":true}"#.into()),
        ],
    )
    .await;

    let r1 = post_bridge_sync(
        &target, "u_alice", &snap, false, Some("@gus#1813"), Some((dir.clone(), Arc::clone(&ks), now)),
    )
    .await
    .unwrap();
    assert_eq!(r1.status, "bootstrapped");
    assert_eq!(r1.daemon_synced, Some(true));

    let r2 = post_bridge_sync(
        &target, "u_alice", &snap, false, None, Some((dir.clone(), Arc::clone(&ks), now)),
    )
    .await
    .unwrap();
    assert_eq!(r2.status, "already_pinned");
    assert_eq!(r2.daemon_synced, Some(true));

    let r3 = post_bridge_sync(&target, "u_alice", &snap, true, Some("@gus#1813"), None).await.unwrap();
    assert_eq!(r3.status, "rebound");
    assert_eq!(r3.daemon_synced, Some(true));
    server.await.unwrap();

    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 6);
    assert!(reqs[0].starts_with("GET /v1/owner-trust/status HTTP/1.1\r\n"));
    assert!(reqs[1].starts_with("POST /v1/owner-trust/bootstrap HTTP/1.1\r\n"));
    assert!(reqs[1].contains("\"revocationList\"") && reqs[1].contains("\"expiresAt\""));
    assert!(reqs[2].starts_with("POST /v1/owner-trust/machine-cert HTTP/1.1\r\n"));
    assert!(reqs[3].starts_with("GET /v1/owner-trust/status HTTP/1.1\r\n"));
    assert!(reqs[4].starts_with("POST /v1/owner-trust/machine-cert HTTP/1.1\r\n"));
    assert!(reqs[5].starts_with("POST /v1/owner-trust/rebind HTTP/1.1\r\n"));
    assert!(reqs[5].contains(&format!("{NATIVE_REBIND_SECRET_HEADER}: {}\r\n", native_rebind_secret())));
    assert_eq!(reqs.iter().filter(|r| r.starts_with("POST /v1/owner-trust/bootstrap")).count(), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn bridge_sync_preflight_same_root_marks_primary_and_renews_expiring_cert() {
    let dir = make_temp_dir("bridge-same-root");
    let ks: Arc<dyn OwnerKeyStore> = Arc::new(InMemoryKeyStore::new());
    let now = 1_750_000_000_000u64;
    let snap = get_state_in(&dir, "u_same", None, ks.as_ref(), now).unwrap();
    assert!(!snap.is_primary);
    let (_, m_pub, m_id) = kp_from_byte(0x78);
    let expiring_soon = now + OWNER_DEVICE_RENEW_WINDOW_MS - 60_000;
    let root_pub = snap.root_pub_key.clone();

    let (target, captured, server) = spawn_mock_bridge(
        &dir,
        "u_same",
        vec![
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_same","ownerRootPubKey":"{root_pub}"}},"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}","certExpiresAt":{expiring_soon}}}}}"#
                ),
            ),
            (200, r#"{"ok":true}"#.into()),
        ],
    )
    .await;

    let res = post_bridge_sync(
        &target, "u_same", &snap, false, None, Some((dir.clone(), Arc::clone(&ks), now)),
    )
    .await
    .unwrap();
    server.await.unwrap();

    assert_eq!(res.status, "already_pinned");
    assert_eq!(res.daemon_synced, Some(true));
    assert!(get_state_in(&dir, "u_same", None, ks.as_ref(), now).unwrap().is_primary);
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 2);
    assert!(reqs[0].starts_with("GET /v1/owner-trust/status HTTP/1.1\r\n"));
    assert!(reqs[1].starts_with("POST /v1/owner-trust/machine-cert HTTP/1.1\r\n"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn bridge_sync_fails_closed_on_preflight_diff_root_diff_owner_and_corrupt_status() {
    let dir = make_temp_dir("bridge-fail-closed");
    let ks: Arc<dyn OwnerKeyStore> = Arc::new(InMemoryKeyStore::new());
    let now = 1_750_000_000_000u64;
    let snap = get_state_in(&dir, "u_fc", None, ks.as_ref(), now).unwrap();
    let (_, other_root_pub, _) = kp_from_byte(0x88);
    let (_, m_pub, m_id) = kp_from_byte(0x79);
    let own_root = snap.root_pub_key.clone();

    let (target, captured, server) = spawn_mock_bridge(
        &dir,
        "u_fc",
        vec![
            // 1. Pinned to different ownerRootPubKey
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_fc","ownerRootPubKey":"{other_root_pub}"}},"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}"}}}}"#
                ),
            ),
            // 2. Pinned to different ownerUserId
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_other","ownerRootPubKey":"{own_root}"}},"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}"}}}}"#
                ),
            ),
            // 3. Corrupt trust store
            (200, r#"{"pinned":true,"trust":null,"corrupt":true,"machineAuth":null}"#.into()),
        ],
    )
    .await;

    for expected_msg in [
        "local daemon is pinned to a different owner key",
        "local daemon is pinned to a different owner key",
        "corrupt",
    ] {
        let err = post_bridge_sync(
            &target, "u_fc", &snap, false, None, Some((dir.clone(), Arc::clone(&ks), now)),
        )
        .await
        .unwrap_err();
        assert!(err.starts_with("[bridge_rejected]"), "unexpected error: {err}");
        assert!(err.contains(expected_msg), "unexpected error: {err}");
    }
    server.await.unwrap();

    // Must never promote to primary or issue bootstrap/machine-cert requests on rejection.
    assert!(!get_state_in(&dir, "u_fc", None, ks.as_ref(), now).unwrap().is_primary);
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 3);
    assert!(reqs.iter().all(|r| r.starts_with("GET /v1/owner-trust/status HTTP/1.1\r\n")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[tokio::test]
async fn bridge_sync_toctou_409_same_root_succeeds_and_diff_root_or_corrupt_fails_closed() {
    let dir = make_temp_dir("bridge-toctou");
    let ks: Arc<dyn OwnerKeyStore> = Arc::new(InMemoryKeyStore::new());
    let now = 1_750_000_000_000u64;
    let snap = get_state_in(&dir, "u_race", None, ks.as_ref(), now).unwrap();
    let (_, other_root_pub, _) = kp_from_byte(0x91);
    let (_, m_pub, m_id) = kp_from_byte(0x92);
    let own_root = snap.root_pub_key.clone();

    let (target, captured, server) = spawn_mock_bridge(
        &dir,
        "u_race",
        vec![
            // Case 1: New daemon TOCTOU 409 with alreadyPinnedSameRoot: true (auto_cert fetches status + posts cert)
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (409, r#"{"ok":false,"code":"OWNER_TRUST_ALREADY_PINNED","alreadyPinnedSameRoot":true}"#.into()),
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_race","ownerRootPubKey":"{own_root}"}},"machineAuth":{{"keyId":"{m_id}","pubKey":"{m_pub}"}}}}"#
                ),
            ),
            (200, r#"{"ok":true}"#.into()),
            // Case 2: N-1 old daemon TOCTOU 409 without alreadyPinnedSameRoot -> GET /status confirms same root
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (409, r#"{"ok":false,"code":"OWNER_TRUST_ALREADY_PINNED"}"#.into()),
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_race","ownerRootPubKey":"{own_root}"}},"machineAuth":null}}"#
                ),
            ),
            // Case 3: New daemon TOCTOU 409 with alreadyPinnedSameRoot: false -> immediate fail-closed
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (409, r#"{"ok":false,"code":"OWNER_TRUST_ALREADY_PINNED","alreadyPinnedSameRoot":false}"#.into()),
            // Case 4: N-1 old daemon TOCTOU 409 without alreadyPinnedSameRoot -> GET /status shows diff root
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (409, r#"{"ok":false,"code":"OWNER_TRUST_ALREADY_PINNED"}"#.into()),
            (
                200,
                format!(
                    r#"{{"pinned":true,"trust":{{"ownerUserId":"u_race","ownerRootPubKey":"{other_root_pub}"}},"machineAuth":null}}"#
                ),
            ),
            // Case 5: N-1 old daemon TOCTOU 409 without alreadyPinnedSameRoot -> GET /status shows corrupt
            (200, r#"{"pinned":false,"trust":null,"machineAuth":null}"#.into()),
            (409, r#"{"ok":false,"code":"OWNER_TRUST_ALREADY_PINNED"}"#.into()),
            (200, r#"{"pinned":true,"trust":null,"corrupt":true,"machineAuth":null}"#.into()),
        ],
    )
    .await;

    let ok1 = post_bridge_sync(
        &target, "u_race", &snap, false, None, Some((dir.clone(), Arc::clone(&ks), now)),
    )
    .await
    .unwrap();
    assert_eq!(ok1.status, "already_pinned");
    assert_eq!(ok1.daemon_synced, Some(true));

    let ok2 = post_bridge_sync(&target, "u_race", &snap, false, None, None).await.unwrap();
    assert_eq!(ok2.status, "already_pinned");
    assert_eq!(ok2.daemon_synced, Some(true));

    let err3 = post_bridge_sync(&target, "u_race", &snap, false, None, None).await.unwrap_err();
    assert!(err3.starts_with("[bridge_rejected]"));
    assert!(err3.contains("different owner key"));

    let err4 = post_bridge_sync(&target, "u_race", &snap, false, None, None).await.unwrap_err();
    assert!(err4.starts_with("[bridge_rejected]"));
    assert!(err4.contains("different owner key"));

    let err5 = post_bridge_sync(&target, "u_race", &snap, false, None, None).await.unwrap_err();
    assert!(err5.starts_with("[bridge_rejected]"));
    assert!(err5.contains("corrupt"));

    server.await.unwrap();
    let reqs = captured.lock().unwrap();
    assert_eq!(reqs.len(), 15);
    assert!(reqs[3].starts_with("POST /v1/owner-trust/machine-cert HTTP/1.1\r\n"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cross_language_r6_vector_signs_all_domains_including_initial_reply_and_7d_crl() {
    let (root, root_pub, root_key_id) = kp_from_byte(0x42);
    let (dev, dev_pub, dev_key_id) = kp_from_byte(0x24);
    let now = 1_750_000_000_000u64;
    let scopes = DeviceAllowedScopes::Preset("all_delegatable".into());
    let bot_scopes = DeviceAllowedScopes::List(vec!["bot:message".into()]);
    let payload = serde_json::json!({
        "type": "pii:manage", "botId": "bot_1",
        "operation": { "action": "remove", "pluginId": "email", "expectedRevision": 1 },
    });
    let env = sign_envelope(
        &root, &root_key_id, &root_pub, "u_interop", "pii:manage", Some("cm_1"), &payload, Some(1), now,
    ).unwrap();
    let msg_payload = serde_json::json!({
        "type": "message:send", "conversationRef": "/.dm/gus#1813/#583",
        "dmRecipientHandle": "maia#6751", "senderUserId": "u_interop", "clientMsgId": "cmsg_1",
        "textHash": sha256_hex(b"hi"), "attachmentIds": [], "replyToRef": null,
    });
    let msg_env = sign_envelope(
        &root, &root_key_id, &root_pub, "u_interop", "message:send", None, &msg_payload, Some(1), now,
    ).unwrap();
    let fwd_payload = serde_json::json!({
        "type": "message:forward", "conversationRef": "/Alook#5620/general",
        "senderUserId": "u_interop", "clientMsgId": "cfwd_1", "commentHash": sha256_hex(b"FYI"),
        "sourceMessageIds": ["m1", "m2"],
    });
    let fwd_env = sign_envelope(
        &root, &root_key_id, &root_pub, "u_interop", "message:send", None, &fwd_payload, Some(1), now,
    ).unwrap();
    let bot_msg_payload = serde_json::json!({
        "type": "bot:message", "conversationRef": "/alook#5620/general",
        "senderHandle": "maia#6751", "clientMsgId": "bmsg_1", "textHash": sha256_hex(b"bot hi"),
        "attachmentIds": [], "replyToRef": null,
    });
    let bot_msg_env = sign_envelope(
        &dev, &dev_key_id, &dev_pub, "u_interop", "bot:message", None, &bot_msg_payload, Some(1), now,
    ).unwrap();
    let inv_payload = serde_json::json!({
        "type": "owner:inventory", "ownerUserId": "u_interop",
        "primaryDeviceLabel": "MacBook Pro", "trustedDevices": [],
    });
    let inv_env = sign_envelope(
        &root, &root_key_id, &root_pub, "u_interop", "owner:inventory", None, &inv_payload, Some(1), now,
    ).unwrap();
    let max_exp = now + OWNER_DEVICE_MAX_LIFETIME_MS;
    let cert = sign_device_cert(
        &root, &root_key_id, "u_interop", &dev_pub, "Phone", &scopes, now, max_exp, None, now,
    ).unwrap();
    let bot_cert = sign_device_cert(
        &root, &root_key_id, "u_interop", &dev_pub, "VPS Worker", &bot_scopes, now, max_exp, None, now,
    ).unwrap();
    let crl = sign_revocation_list(
        &root, &root_key_id, "u_interop", 1, std::slice::from_ref(&dev_key_id), now,
    ).unwrap();
    let renew_sig = sign_domain_json(&dev, OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": "u_interop", "deviceKeyId": dev_key_id, "iat": now, "nonce": "renew_nonce_12345678",
    })).unwrap();
    if std::env::var("ALOOK_DUMP_OWNER_VECTOR").is_ok() {
        let vec_json = serde_json::json!({
            "now": now, "rootPubKey": root_pub, "rootKeyId": root_key_id,
            "devPubKey": dev_pub, "devKeyId": dev_key_id, "scopes": scopes, "botScopes": bot_scopes,
            "ctrlPayload": payload, "ctrlEnv": env, "msgPayload": msg_payload, "msgEnv": msg_env,
            "fwdPayload": fwd_payload, "fwdEnv": fwd_env, "botMsgPayload": bot_msg_payload, "botMsgEnv": bot_msg_env,
            "invPayload": inv_payload, "invEnv": inv_env, "cert": cert, "botCert": bot_cert,
            "crl": crl, "renewSig": renew_sig,
        });
        println!("OWNER_VECTOR_JSON={vec_json}");
    }
    assert_eq!(crl.expires_at, now + OWNER_REVOCATION_ISSUE_TTL_MS);
    assert_eq!(bot_cert.allowed_scopes, bot_scopes);
}

#[test]
fn renew_device_rolls_lifetime_past_90_days_and_step1_keeps_n_daemon_ttls() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("renew-rolling");
    let ks = InMemoryKeyStore::new();
    let day = 86_400_000u64;
    let t0 = 1_750_000_000_000u64;
    let owner_uid = format!("u_roll_{t0}");

    assert_eq!(OWNER_AUTH_CLOCK_SKEW_MS, 5 * 60_000);
    assert_eq!(OWNER_DEVICE_CERT_MAX_TTL_MS, 30 * day);
    assert_eq!(OWNER_DEVICE_CERT_ISSUE_TTL_MS, 14 * day);
    assert_eq!(OWNER_REVOCATION_ISSUE_TTL_MS, 7 * day);

    let state = get_state_in(&dir, &owner_uid, None, &ks, t0).unwrap();
    assert_eq!(state.revocation_list.expires_at - state.revocation_list.issued_at, 7 * day);
    mark_primary_in(&dir, &owner_uid, None, &ks).unwrap();

    // Step 1 Desktop clamps issuance to <= 14d even if caller asks for 30d (N Daemon safe).
    let (dev_kp, dev_pub, dev_key_id) = kp_from_byte(0x61);
    let scopes = DeviceAllowedScopes::Preset("all_delegatable".into());
    let req_id = format!("req_roll_{t0}");
    let started = start_pairing_in(&dir, &owner_uid, &req_id, "Gus iPhone", &scopes, None, &ks, t0).unwrap();
    let (pb, tag_b, _) = derive_party_b(
        started["code"].as_str().unwrap(), &req_id, &owner_uid, &state.root_key_id,
        started["pakeA"].as_str().unwrap(), &dev_pub, "Gus iPhone", 0x62,
    );
    let approved_at = t0 + 1_000;
    let res = finish_pairing_in(
        &dir, &owner_uid, &req_id, &dev_pub, "Gus iPhone", &pb, &tag_b, Some(30 * day), &ks, approved_at,
    ).unwrap();
    let mut cert: OwnerDeviceCert = serde_json::from_value(res["cert"].clone()).unwrap();
    assert_eq!(cert.expires_at - cert.issued_at, 14 * day);

    // Local machine-bot cert issuance stays at 14d in Step 1.
    let (_, m_pub, _) = kp_from_byte(0x63);
    let m_cert = issue_local_machine_bot_cert_in(&dir, &owner_uid, &m_pub, &ks, t0).unwrap();
    assert_eq!(m_cert.expires_at - m_cert.issued_at, 14 * day);

    let sign_pop = |iat: u64, nonce: &str| {
        let input = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
            "v": 1, "ownerUserId": owner_uid, "deviceKeyId": dev_key_id, "iat": iat, "nonce": nonce,
        })).unwrap();
        URL_SAFE_NO_PAD.encode(dev_kp.sign(input.as_bytes()).as_ref())
    };

    // Renew every 10 days past 100 days (exceeding old 90-day hard cap).
    let mut now = approved_at;
    for step in 1..=10u64 {
        now += 10 * day;
        let nonce = format!("roll_nonce_step_{step:02}_{now}");
        let iat = if step == 10 { now + 270_000 } else { now }; // step 10 proves +4m30s skew passes
        let pop = sign_pop(iat, &nonce);
        let (fresh, _) = renew_device_in(&dir, &owner_uid, &cert, &pop, iat, &nonce, &ks, now).unwrap();
        assert_eq!(fresh.issued_at, now);
        assert_eq!(fresh.enrolled_at, now);
        assert_eq!(fresh.max_lifetime_exp, now + OWNER_DEVICE_MAX_LIFETIME_MS);
        assert_eq!(fresh.expires_at, now + 14 * day);
        cert = fresh;
    }

    // Legacy cert enrolled 95 days ago whose max_lifetime_exp <= now_ms but expires_at > now_ms still renews cleanly.
    let id = load_identity(&dir, &owner_uid, &ks, false).unwrap().unwrap();
    let legacy_now = now + 10 * day;
    let mut legacy_cert = OwnerDeviceCert {
        v: 1, owner_user_id: owner_uid.clone(), device_key_id: dev_key_id.clone(),
        device_pub_key: dev_pub.clone(), device_label: "Gus iPhone".into(), allowed_scopes: scopes,
        issued_at: legacy_now - 13 * day, expires_at: legacy_now + day,
        enrolled_at: legacy_now - 95 * day, max_lifetime_exp: legacy_now - 5 * day,
        issuer_key_id: id.key_id.clone(), issuer_sig: String::new(),
    };
    legacy_cert.issuer_sig = sign_domain_json(
        &id.key_pair, OWNER_AUTH_CERT_DOMAIN, &cert_signing_value(&legacy_cert),
    ).unwrap();
    let leg_nonce = format!("legacy_roll_nonce_{legacy_now}");
    let leg_pop = sign_pop(legacy_now - 270_000, &leg_nonce);
    let (rolled, _) = renew_device_in(
        &dir, &owner_uid, &legacy_cert, &leg_pop, legacy_now - 270_000, &leg_nonce, &ks, legacy_now,
    ).unwrap();
    assert_eq!(rolled.enrolled_at, legacy_now);
    assert_eq!(rolled.max_lifetime_exp, legacy_now + OWNER_DEVICE_MAX_LIFETIME_MS);
    assert_eq!(rolled.expires_at, legacy_now + 14 * day);

    // Persisted record updates enrolled_at/max_lifetime_exp while preserving original approved_at.
    clear_identity_cache_for_account_switch();
    let reloaded = get_state_in(&dir, &owner_uid, None, &ks, legacy_now).unwrap();
    let rec = reloaded.trusted_devices.iter().find(|d| d.device_key_id == dev_key_id).unwrap();
    assert_eq!(rec.approved_at, approved_at);
    assert_eq!(rec.enrolled_at, legacy_now);
    assert_eq!(rec.max_lifetime_exp, legacy_now + OWNER_DEVICE_MAX_LIFETIME_MS);
    assert_eq!(rec.expires_at, legacy_now + 14 * day);

    // Clock skew > +-5m is still rejected with [renew_failed] (non-revoking).
    let bad_skew_now = legacy_now + 8 * day;
    let bad_skew_nonce = format!("bad_skew_nonce_{bad_skew_now}");
    let bad_skew_pop = sign_pop(bad_skew_now + 301_000, &bad_skew_nonce);
    let bad_skew_err = renew_device_in(
        &dir, &owner_uid, &rolled, &bad_skew_pop, bad_skew_now + 301_000, &bad_skew_nonce, &ks, bad_skew_now,
    ).unwrap_err();
    assert!(bad_skew_err.starts_with("[renew_failed]") && bad_skew_err.contains("+-5m"));

    // Outside 7-day renewal window is still rejected with [renew_failed] (non-revoking).
    let early_now = legacy_now + 2 * day;
    let early_nonce = format!("early_nonce_{early_now}");
    let early_err = renew_device_in(
        &dir, &owner_uid, &rolled, &sign_pop(early_now, &early_nonce), early_now, &early_nonce, &ks, early_now,
    ).unwrap_err();
    assert!(early_err.starts_with("[renew_failed]") && early_err.contains("7-day renewal window"));

    // Locked keychain preserves [keychain_locked] distinct from [device_revoked].
    struct LockedKeyStore;
    impl OwnerKeyStore for LockedKeyStore {
        fn load_pkcs8(&self, _: &Path, _: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
            Err("[keychain_locked] Keychain is locked".into())
        }
        fn store_pkcs8(&self, _: &Path, _: &str, _: &[u8]) -> Result<(), String> { unreachable!() }
        fn delete_pkcs8(&self, _: &Path, _: &str) -> Result<(), String> { unreachable!() }
    }
    clear_identity_cache_for_account_switch();
    let lock_nonce = format!("locked_nonce_{bad_skew_now}");
    let lock_err = renew_device_in(
        &dir, &owner_uid, &rolled, &sign_pop(bad_skew_now, &lock_nonce),
        bad_skew_now, &lock_nonce, &LockedKeyStore, bad_skew_now,
    ).unwrap_err();
    assert!(lock_err.starts_with("[keychain_locked]"));

    // Inactive device (expires_at <= now_ms) is still rejected with [renew_failed].
    let expired_now = rolled.expires_at;
    let exp_nonce = format!("expired_nonce_{expired_now}");
    let exp_err = renew_device_in(
        &dir, &owner_uid, &rolled, &sign_pop(expired_now, &exp_nonce), expired_now, &exp_nonce, &ks, expired_now,
    ).unwrap_err();
    assert!(exp_err.starts_with("[renew_failed]") && exp_err.contains("expired"));

    // Revoked device is rejected specifically with [device_revoked] even when unexpired and inside 7-day window.
    revoke_device_in(&dir, &owner_uid, &dev_key_id, &ks, bad_skew_now).unwrap();
    let rev_nonce = format!("revoked_nonce_{bad_skew_now}");
    let rev_err = renew_device_in(
        &dir, &owner_uid, &rolled, &sign_pop(bad_skew_now, &rev_nonce), bad_skew_now, &rev_nonce, &ks, bad_skew_now,
    ).unwrap_err();
    assert!(rev_err.starts_with("[device_revoked]") && rev_err.contains("revoked"));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn control_signing_confirms_only_high_risk_actions_and_signs_routine_silently() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
    rt.block_on(async {
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("control_confirm_policy");
    let ks = InMemoryKeyStore::new();
    let now = 1_750_000_000_000u64;
    let state = get_state_in(&dir, "u_alice", None, &ks, now).unwrap();
    mark_primary_in(&dir, "u_alice", None, &ks).unwrap();
    let (raw_pub, _) = decode_ed25519_pubkey(&state.root_pub_key).unwrap();

    let verify_ctrl_sig = |env: &OwnerAuthEnvelope, scope: &str, payload: &Value| {
        assert_eq!(env.scope, scope);
        assert_eq!(env.payload_hash, compute_payload_hash(payload).unwrap());
        let mut obj = serde_json::json!({
            "v": 1, "keyId": env.key_id, "ownerUserId": "u_alice", "scope": scope,
            "nonce": env.nonce, "iat": env.iat, "payloadHash": env.payload_hash,
        });
        if let Some(m) = obj.as_object_mut() {
            if let Some(x) = &env.machine_id { m.insert("machineId".into(), Value::String(x.clone())); }
            if let Some(e) = env.exp { m.insert("exp".into(), Value::from(e)); }
        }
        let raw_sig = URL_SAFE_NO_PAD.decode(env.sig.as_bytes()).unwrap();
        UnparsedPublicKey::new(&ED25519, &raw_pub)
            .verify(signing_input(OWNER_AUTH_CTRL_DOMAIN, &obj).unwrap().as_bytes(), &raw_sig)
            .unwrap();
    };

    // High-risk/irreversible actions MUST invoke confirm, abort with Ok(None) on deny, and sign on allow.
    let high_risk: &[(&str, Value)] = &[
        ("bot:delete", serde_json::json!({ "type": "bot:delete", "botId": "bot_1" })),
        ("machine:delete", serde_json::json!({ "type": "machine:delete", "machineId": "cm_1" })),
        ("pii:manage", serde_json::json!({
            "type": "pii:manage", "botId": "bot_1",
            "operation": { "action": "setEnabled", "enabled": false },
        })),
        ("pii:manage", serde_json::json!({
            "type": "pii:manage", "botId": "bot_1",
            "operation": { "action": "remove", "pluginId": "email" },
        })),
        ("accounts:manage", serde_json::json!({
            "type": "accounts:manage",
            "operation": { "type": "remove", "poolId": "claude", "accountId": "acct_1" },
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "wechat",
            "action": "upsert", "accessPolicy": "anyone", "allowedSenders": [],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "wechat",
            "action": "upsert", "enabled": true,
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "auto_send",
            "readScope": "allowed_senders", "allowedSenders": ["a@example.com"],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "readScope": "folder", "allowedSenders": [],
        })),
    ];
    for (scope, payload) in high_risk {
        assert!(control_requires_native_confirm(scope, payload), "expected confirm for {scope}: {payload}");
        let confirm_calls = Arc::new(AtomicU64::new(0));
        let sign_calls = Arc::new(AtomicU64::new(0));
        let cc = Arc::clone(&confirm_calls);
        let sc = Arc::clone(&sign_calls);
        let denied = run_control_sign(
            scope,
            Some("cm_1"),
            payload,
            move |title, msg, ok| async move {
                assert!(!title.is_empty() && !msg.is_empty() && ok == "Allow");
                cc.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            },
            move || async move {
                sc.fetch_add(1, Ordering::SeqCst);
                unreachable!("must not sign when user denies OS confirm")
            },
        ).await.unwrap();
        assert!(denied.is_none());
        assert_eq!(confirm_calls.load(Ordering::SeqCst), 1);
        assert_eq!(sign_calls.load(Ordering::SeqCst), 0);

        let cc2 = Arc::clone(&confirm_calls);
        let allowed = run_control_sign(
            scope,
            Some("cm_1"),
            payload,
            move |_, _, _| async move {
                cc2.fetch_add(1, Ordering::SeqCst);
                Ok(true)
            },
            || async {
                sign_in(&dir, "u_alice", scope, Some("cm_1"), payload, None, &ks, now)
            },
        ).await.unwrap().expect("approved high-risk action must sign");
        assert_eq!(confirm_calls.load(Ordering::SeqCst), 2);
        verify_ctrl_sig(&allowed, scope, payload);
    }

    // Routine daily controls MUST NOT invoke OS confirm and MUST still produce valid Ed25519 signatures.
    let routine: &[(&str, Value)] = &[
        ("bot:bind", serde_json::json!({ "type": "bot:updated", "botId": "bot_1", "name": "Elwira", "description": "Helper" })),
        ("bot:bind", serde_json::json!({ "type": "bot:added", "botId": "bot_2", "name": "Maia" })),
        ("local_clones:teardown_remote", serde_json::json!({ "type": "local_clones:teardown_remote", "agentId": "bot_1" })),
        ("email:approve_send", serde_json::json!({ "type": "email:approve_send", "botId": "bot_1", "approvalId": "ap_1", "decision": "approve", "digest": "d1" })),
        ("email:connect", serde_json::json!({ "type": "email:connect", "botId": "bot_1", "triggerId": "tr_1", "provider": "gmail", "accountEmail": "a@example.com" })),
        ("im:qr_start", serde_json::json!({ "type": "im:qr_start", "botId": "bot_1", "triggerId": "tr_1", "provider": "wechat" })),
        ("machine:update", serde_json::json!({ "type": "machine:update_runtime", "machineId": "cm_1", "runtimeId": "codex" })),
        ("diagnostics:collect", serde_json::json!({ "type": "diagnostics:collect", "agentId": "bot_1", "clientNonce": "n1" })),
        ("local_triggers:manage", serde_json::json!({ "type": "local_triggers:manage", "botId": "bot_1", "operation": { "action": "upsert" } })),
        ("accounts:manage", serde_json::json!({ "type": "accounts:manage", "operation": { "type": "switch", "poolId": "claude" } })),
        ("accounts:manage", serde_json::json!({ "type": "accounts:manage", "operation": { "type": "set_policy", "poolId": "claude" } })),
        ("accounts:manage", serde_json::json!({ "type": "accounts:manage", "operation": { "type": "rename", "poolId": "claude" } })),
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "botId": "bot_1", "provider": "wechat", "action": "allow_sender", "senderId": "wx_1" })),
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "botId": "bot_1", "provider": "gmail", "action": "set_enabled", "enabled": true })),
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "botId": "bot_1", "provider": "gmail", "action": "delete" })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "wechat",
            "action": "upsert", "accessPolicy": "allowlist", "allowedSenders": ["wx_1"],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "readScope": "allowed_senders", "allowedSenders": ["a@example.com"],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "replyMode": "read_only", "readScope": "allowed_senders", "allowedSenders": ["a@example.com"],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "replyMode": "draft_only", "readScope": "allowed_senders", "allowedSenders": ["a@example.com"],
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "botId": "bot_1", "provider": "gmail",
            "action": "upsert", "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "replyMode": "ask_first", "readScope": "allowed_senders", "allowedSenders": ["a@example.com"],
        })),
    ];
    for (scope, payload) in routine {
        assert!(!control_requires_native_confirm(scope, payload), "unexpected confirm for routine {scope}: {payload}");
        let confirm_calls = Arc::new(AtomicU64::new(0));
        let cc = Arc::clone(&confirm_calls);
        let env = run_control_sign(
            scope,
            Some("cm_1"),
            payload,
            move |_, _, _| async move {
                cc.fetch_add(1, Ordering::SeqCst);
                Ok(false)
            },
            || async {
                sign_in(&dir, "u_alice", scope, Some("cm_1"), payload, None, &ks, now)
            },
        ).await.unwrap().expect("routine action must sign silently");
        assert_eq!(confirm_calls.load(Ordering::SeqCst), 0);
        verify_ctrl_sig(&env, scope, payload);
    }

    // Fail-closed: unknown/future scopes, non-object/wrong-type/extra-key/null/omitted im:policy,
    // and destructive/unknown accounts:manage payloads MUST require OS confirm.
    for (scope, payload) in [
        ("owner:disable", serde_json::json!({})),
        ("future:destructive_action", serde_json::json!({ "ok": true })),
        ("accounts:manage", serde_json::json!({ "type": "accounts:manage", "operation": { "type": "unknown_op" } })),
        ("accounts:manage", serde_json::json!({ "type": "wrong_type", "operation": { "type": "switch" } })),
        ("im:policy", serde_json::json!("not-an-object")),
        ("im:policy", serde_json::json!([])),
        ("im:policy", serde_json::json!({
            "type": "wrong_type", "provider": "wechat", "action": "upsert", "accessPolicy": "allowlist",
        })),
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "botId": "bot_1" })),
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "provider": "wechat", "action": "grant_all" })),
        // P0-1: omitted accessPolicy on WeChat/Gmail upsert MUST require confirm (WeChat defaults to "anyone"!).
        ("im:policy", serde_json::json!({ "type": "im:config_sync", "provider": "wechat", "action": "upsert", "enabled": true })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "outboundPolicy": "approval_required", "readScope": "allowed_senders",
        })),
        // P0-1: Gmail upsert missing explicit outboundPolicy or readScope MUST require confirm.
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "readScope": "allowed_senders",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
        })),
        // P0-1: null policy fields MUST NEVER be treated as safe.
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "wechat", "action": "upsert", "accessPolicy": null,
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "readScope": "allowed_senders", "replyMode": null,
        })),
        // P0-1: unknown/missing provider, extra unknown top-level keys, and policy keys on non-upsert actions.
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "slack", "action": "upsert", "accessPolicy": "allowlist",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "action": "upsert", "accessPolicy": "allowlist",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "wechat", "action": "upsert",
            "accessPolicy": "allowlist", "futureWideningFlag": true,
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "wechat", "action": "allow_sender",
            "senderId": "wx_1", "accessPolicy": "allowlist",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "wechat", "action": "upsert", "accessPolicy": "org_wide",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "wechat", "action": "upsert", "accessPolicy": true,
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "scheduled", "readScope": "allowed_senders",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "readScope": "allowed_senders", "replyMode": "auto_reply",
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "approval_required",
            "readScope": "allowed_senders", "replyMode": 123,
        })),
        ("im:policy", serde_json::json!({
            "type": "im:config_sync", "provider": "gmail", "action": "upsert",
            "accessPolicy": "allowlist", "outboundPolicy": "approval_required", "readScope": "all_mail",
        })),
    ] {
        assert!(control_requires_native_confirm(scope, &payload), "expected fail-closed confirm for {scope}: {payload}");
    }

    // Confirm error (e.g. account switched mid-dialog) aborts with Err without signing.
    let err = run_control_sign(
        "bot:delete",
        Some("cm_1"),
        &serde_json::json!({ "type": "bot:delete", "botId": "bot_1" }),
        |_, _, _| async { Err("[account_switched] account changed".to_string()) },
        || async { unreachable!("must not sign after confirm error") },
    ).await.unwrap_err();
    assert!(err.starts_with("[account_switched]"));

    // Disallowed scopes still fail closed before confirm or sign.
    for blocked in ["owner:rebind", "owner:inventory", "bot:message", "message:send", "unknown:scope"] {
        let err = run_control_sign(
            blocked,
            Some("cm_1"),
            &serde_json::json!({}),
            |_, _, _| async { unreachable!("blocked scope must not prompt") },
            || async { unreachable!("blocked scope must not sign") },
        ).await.unwrap_err();
        assert!(err.starts_with("[sign_failed]"), "unexpected error for {blocked}: {err}");
    }

    let _ = std::fs::remove_dir_all(&dir);
    });
}

#[test]
fn linux_secret_service_classifies_all_locked_keyring_paths_as_keychain_locked() {
    use owner_auth_keystore::linux_secret_service::{
        classify_dbus_error, classify_empty_search_lock_probe, classify_unlock_dbus_error,
        ensure_non_interactive_unlock, is_locked_dbus_error,
        resolve_default_collection_path, DEFAULT_COLL_ALIAS_PATH,
    };

    let is_locked_err = "MethodError(OwnedErrorName(\"org.freedesktop.Secret.Error.IsLocked\"), Some(\"Cannot create an item in a locked collection\"))";
    assert!(is_locked_dbus_error(is_locked_err));
    let mapped_locked = classify_dbus_error(is_locked_err);
    assert!(mapped_locked.starts_with("[keychain_locked]"), "got: {mapped_locked}");
    assert!(mapped_locked.contains("GNOME Keyring") || mapped_locked.contains("KWallet"));

    let unavailable_err = "MethodError(OwnedErrorName(\"org.freedesktop.DBus.Error.ServiceUnknown\"), None)";
    assert!(!is_locked_dbus_error(unavailable_err));
    let mapped_unavail = classify_dbus_error(unavailable_err);
    assert!(mapped_unavail.starts_with("[keychain_unavailable]"), "got: {mapped_unavail}");

    // Bounded D-Bus method_timeout error maps to [keychain_unavailable] initially and preserves
    // [keychain_locked] once the keyring is known to be locked.
    let timeout_err = "Input/output error: timed out";
    assert!(classify_dbus_error(timeout_err).starts_with("[keychain_unavailable]"));
    assert!(classify_unlock_dbus_error(timeout_err, false).starts_with("[keychain_unavailable]"));
    assert!(classify_unlock_dbus_error(timeout_err, true).starts_with("[keychain_locked]"));

    // ReadAlias("default") canonical resolution with fallback to alias path.
    assert_eq!(
        resolve_default_collection_path(Ok("/org/freedesktop/secrets/collection/login")),
        "/org/freedesktop/secrets/collection/login",
    );
    assert_eq!(resolve_default_collection_path(Ok("/")), DEFAULT_COLL_ALIAS_PATH);
    assert_eq!(resolve_default_collection_path(Ok("")), DEFAULT_COLL_ALIAS_PATH);
    assert_eq!(resolve_default_collection_path(Err("unsupported")), DEFAULT_COLL_ALIAS_PATH);

    // Once keyring is known locked, preserve [keychain_locked] even on generic Unlock DBus failures.
    assert!(classify_unlock_dbus_error(unavailable_err, true).starts_with("[keychain_locked]"));
    assert!(classify_unlock_dbus_error(unavailable_err, false).starts_with("[keychain_unavailable]"));
    assert!(classify_unlock_dbus_error(is_locked_err, false).starts_with("[keychain_locked]"));

    // Unlock / CreateItem returning a prompt path OR zero unlocked items MUST map to [keychain_locked].
    assert!(ensure_non_interactive_unlock(1, "/org/freedesktop/secrets/prompt/p1").unwrap_err().starts_with("[keychain_locked]"));
    assert!(ensure_non_interactive_unlock(0, "/").unwrap_err().starts_with("[keychain_locked]"));
    assert!(ensure_non_interactive_unlock(1, "/").is_ok());

    // KWallet/KeePassXC empty SearchItems probe: Locked=true requests unlock+retry; Locked=false or
    // missing default collection (NoSuchObject) returns false (Ok(None)); IsLocked fails closed.
    assert_eq!(classify_empty_search_lock_probe(Ok(true)).unwrap(), true);
    assert_eq!(classify_empty_search_lock_probe(Ok(false)).unwrap(), false);
    assert_eq!(
        classify_empty_search_lock_probe(Err("MethodError(OwnedErrorName(\"org.freedesktop.Secret.Error.NoSuchObject\"), None)")).unwrap(),
        false,
    );
    assert!(
        classify_empty_search_lock_probe(Err(is_locked_err))
            .unwrap_err()
            .starts_with("[keychain_locked]"),
    );
}

#[test]
fn qr_device_stage_commit_and_discard_prevent_ghost_devices() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let dir = tempfile::tempdir().unwrap();
    let store = InMemoryKeyStore::new();
    let now = 1_790_000_000_000_u64;
    let owner = "u_qr_stage";
    let dev_doc = Ed25519KeyPair::generate_pkcs8(&ring::rand::SystemRandom::new()).unwrap();
    let dev_kp = Ed25519KeyPair::from_pkcs8(dev_doc.as_ref()).unwrap();
    let dev_pub = URL_SAFE_NO_PAD.encode(dev_kp.public_key().as_ref());

    // Fails before primary is enabled
    assert!(stage_qr_device_in(dir.path(), owner, &dev_pub, "Safari on iPhone", &store, now).is_err());

    let _ = get_state_in(dir.path(), owner, Some("Mac"), &store, now).unwrap();
    // Fails when not marked primary
    assert!(stage_qr_device_in(dir.path(), owner, &dev_pub, "Safari on iPhone", &store, now).is_err());
    mark_primary_in(dir.path(), owner, None, &store).unwrap();

    // Stage immediately persists TrustedDeviceRecord to disk BEFORE returning the signed cert
    let staged = stage_qr_device_in(dir.path(), owner, &dev_pub, "Safari on iPhone", &store, now).unwrap();
    assert_eq!(staged["status"], "staged");
    let stage_id = staged["stageId"].as_str().unwrap().to_string();
    let after_stage = get_existing_state_in(dir.path(), owner, None, &store, now).unwrap().unwrap();
    assert_eq!(after_stage.trusted_devices.len(), 1);
    assert_eq!(after_stage.trusted_devices[0].device_pub_key, dev_pub);

    // Discard atomically revokes the staged device key, bumps revocation_rev, and persists to disk
    let revoked_crl = discard_qr_device_in(dir.path(), owner, &stage_id, &store, now).unwrap();
    assert!(revoked_crl.is_some());
    assert!(discard_qr_device_in(dir.path(), owner, &stage_id, &store, now).unwrap().is_none());
    assert!(!commit_qr_device_in(dir.path(), owner, &stage_id, &store, now).unwrap());
    let after_discard = get_existing_state_in(dir.path(), owner, None, &store, now).unwrap().unwrap();
    assert_eq!(after_discard.trusted_devices.len(), 0);
    assert_eq!(after_discard.revocation_rev, 1);
    assert_eq!(after_discard.revocation_list.revoked_key_ids.len(), 1);
    // Re-staging the discarded (now revoked) device key is rejected
    assert!(stage_qr_device_in(dir.path(), owner, &dev_pub, "Safari on iPhone", &store, now).is_err());

    // Stage a fresh key -> expired stage returns false on commit, while device stays visible on disk
    let (_, dev_pub2, dev_id2) = kp_from_byte(210);
    let staged2 = stage_qr_device_in(dir.path(), owner, &dev_pub2, "Safari 2", &store, now).unwrap();
    let stage_id2 = staged2["stageId"].as_str().unwrap().to_string();
    assert!(!commit_qr_device_in(dir.path(), owner, &stage_id2, &store, now + 120_001).unwrap());
    let after_exp = get_existing_state_in(dir.path(), owner, None, &store, now + 120_001).unwrap().unwrap();
    assert_eq!(after_exp.trusted_devices.len(), 1);
    assert_eq!(after_exp.trusted_devices[0].device_key_id, dev_id2);

    // Stage a third key -> commit clears staging and preserves the single persisted record (no duplicate)
    let (_, dev_pub3, dev_id3) = kp_from_byte(211);
    let staged3 = stage_qr_device_in(dir.path(), owner, &dev_pub3, "Safari 3", &store, now).unwrap();
    let stage_id3 = staged3["stageId"].as_str().unwrap().to_string();
    assert!(commit_qr_device_in(dir.path(), owner, &stage_id3, &store, now + 1_000).unwrap());
    let after = get_existing_state_in(dir.path(), owner, None, &store, now + 1_000).unwrap().unwrap();
    assert_eq!(after.trusted_devices.len(), 2);
    assert_eq!(after.trusted_devices.iter().filter(|d| d.device_key_id == dev_id3).count(), 1);
    assert_eq!(after.trusted_devices[1].device_pub_key, dev_pub3);

    // Revoked device key is rejected by stage
    revoke_device_in(dir.path(), owner, &dev_id3, &store, now + 2_000).unwrap();
    assert!(stage_qr_device_in(dir.path(), owner, &dev_pub3, "Safari 3", &store, now + 3_000).is_err());

    // P1-1: Capacity check (max 64 active devices) rejects BEFORE signing any cert
    let cap_owner = "u_qr_capacity";
    let _ = get_state_in(dir.path(), cap_owner, Some("Mac"), &store, now).unwrap();
    mark_primary_in(dir.path(), cap_owner, None, &store).unwrap();
    for i in 0..MAX_TRUSTED_DEVICES {
        let (_, pk, _) = kp_from_byte((i as u8).wrapping_add(1));
        let st = stage_qr_device_in(dir.path(), cap_owner, &pk, &format!("Dev {i}"), &store, now).unwrap();
        let sid = st["stageId"].as_str().unwrap();
        assert!(commit_qr_device_in(dir.path(), cap_owner, sid, &store, now).unwrap());
    }
    let (_, extra_pk, _) = kp_from_byte(200);
    let cap_err = stage_qr_device_in(dir.path(), cap_owner, &extra_pk, "Dev 65", &store, now + 1_000).unwrap_err();
    assert!(cap_err.contains("capacity exceeded"));
    // Re-staging an already-registered active device_key_id is still allowed (replaces same key)
    let (_, existing_pk, _) = kp_from_byte(1);
    assert!(stage_qr_device_in(dir.path(), cap_owner, &existing_pk, "Dev 0", &store, now + 1_000).is_ok());
    let cap_state = get_existing_state_in(dir.path(), cap_owner, None, &store, now + 1_000).unwrap().unwrap();
    assert_eq!(cap_state.trusted_devices.len(), MAX_TRUSTED_DEVICES);
}

#[test]
fn qr_staged_device_persists_before_commit_and_revokes_on_discard() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = tempfile::tempdir().unwrap();
    let store = InMemoryKeyStore::new();
    let now = 1_790_000_000_000_u64;
    let owner = "u_qr_ghost_regression";
    let _ = get_state_in(dir.path(), owner, Some("Mac"), &store, now).unwrap();
    mark_primary_in(dir.path(), owner, None, &store).unwrap();

    // 1. Stage persists TrustedDeviceRecord on disk BEFORE commit (survives simulated crash/reload).
    let (_, dev1_pub, dev1_id) = kp_from_byte(41);
    let staged1 = stage_qr_device_in(dir.path(), owner, &dev1_pub, "Crash iPhone", &store, now).unwrap();
    let cert1: OwnerDeviceCert = serde_json::from_value(staged1["cert"].clone()).unwrap();
    assert_eq!(cert1.device_key_id, dev1_id);
    clear_identity_cache_for_account_switch();
    let reloaded = get_existing_state_in(dir.path(), owner, None, &store, now + 500).unwrap().unwrap();
    assert_eq!(reloaded.trusted_devices.len(), 1);
    assert_eq!(reloaded.trusted_devices[0].device_key_id, dev1_id);

    // 2. Commit clears staging and keeps a single persisted TrustedDeviceRecord (no duplicate).
    let (_, dev_ok_pub, dev_ok_id) = kp_from_byte(43);
    let staged_ok = stage_qr_device_in(dir.path(), owner, &dev_ok_pub, "Committed iPhone", &store, now + 600).unwrap();
    let stage_ok_id = staged_ok["stageId"].as_str().unwrap().to_string();
    assert!(commit_qr_device_in(dir.path(), owner, &stage_ok_id, &store, now + 700).unwrap());
    assert!(!commit_qr_device_in(dir.path(), owner, &stage_ok_id, &store, now + 700).unwrap());
    let after_commit = get_existing_state_in(dir.path(), owner, None, &store, now + 700).unwrap().unwrap();
    assert_eq!(after_commit.trusted_devices.iter().filter(|d| d.device_key_id == dev_ok_id).count(), 1);

    // 3. Discard revokes staged cert (even past stage TTL), bumps revocation_rev, persists to disk,
    //    and blocks renew_device_in with [device_revoked].
    let (dev2_kp, dev2_pub, dev2_id) = kp_from_byte(42);
    let staged2 = stage_qr_device_in(dir.path(), owner, &dev2_pub, "Discarded iPhone", &store, now + 1_000).unwrap();
    let stage2_id = staged2["stageId"].as_str().unwrap().to_string();
    let cert2: OwnerDeviceCert = serde_json::from_value(staged2["cert"].clone()).unwrap();
    let crl = discard_qr_device_in(dir.path(), owner, &stage2_id, &store, now + 200_000)
        .unwrap()
        .expect("discard must emit signed CRL");
    assert_eq!(crl.rev, 1);
    assert!(crl.revoked_key_ids.contains(&dev2_id));
    assert!(discard_qr_device_in(dir.path(), owner, "", &store, now + 200_000).unwrap().is_none());

    clear_identity_cache_for_account_switch();
    let after_discard = get_existing_state_in(dir.path(), owner, None, &store, now + 201_000).unwrap().unwrap();
    assert!(!after_discard.trusted_devices.iter().any(|d| d.device_key_id == dev2_id));
    assert_eq!(after_discard.revocation_rev, 1);
    assert!(after_discard.revocation_list.revoked_key_ids.contains(&dev2_id));

    let renew_at = now + 8 * 86_400_000;
    let nonce = owner_auth_crypto::random_b64url(16).unwrap();
    let pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner, "deviceKeyId": dev2_id, "iat": renew_at, "nonce": nonce,
    })).unwrap();
    let pop_sig = URL_SAFE_NO_PAD.encode(dev2_kp.sign(pop_in.as_bytes()).as_ref());
    let renew_err = renew_device_in(dir.path(), owner, &cert2, &pop_sig, renew_at, &nonce, &store, renew_at)
        .unwrap_err();
    assert!(renew_err.starts_with("[device_revoked]"), "expected [device_revoked], got: {renew_err}");
}

#[test]
fn qr_devices_transactional_rollback_on_save_io_and_revoked_capacity_errors() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = tempfile::tempdir().unwrap();
    let store = InMemoryKeyStore::new();
    let now = 1_790_000_000_000_u64;
    let owner = "u_qr_tx_rollback";
    let init = get_state_in(dir.path(), owner, Some("Mac"), &store, now).unwrap();
    mark_primary_in(dir.path(), owner, None, &store).unwrap();
    let devices_file = dir.path().join(format!("owner-devices-{owner}.json"));
    let cache_key = (dir.path().to_path_buf(), owner.to_string());

    // Baseline: 1 committed device, revocation_rev == 0, cached CRL rev == 0.
    let (_, dev0_pub, dev0_id) = kp_from_byte(60);
    let st0 = stage_qr_device_in(dir.path(), owner, &dev0_pub, "Base iPhone", &store, now).unwrap();
    assert!(commit_qr_device_in(dir.path(), owner, st0["stageId"].as_str().unwrap(), &store, now).unwrap());
    let base_crl_sig = init.revocation_list.issuer_sig.clone();

    // (a1) save_devices() I/O failure in stage_qr_device_in rolls back RAM state completely.
    let (_, dev1_pub, dev1_id) = kp_from_byte(61);
    std::fs::remove_file(&devices_file).unwrap();
    std::fs::create_dir(&devices_file).unwrap();
    assert!(stage_qr_device_in(dir.path(), owner, &dev1_pub, "Fail Stage", &store, now + 1_000).is_err());
    {
        let accounts = runtime().read().unwrap_or_else(std::sync::PoisonError::into_inner);
        let acct = accounts.get(&cache_key).unwrap();
        assert_eq!(acct.devices.trusted_devices.len(), 1);
        assert_eq!(acct.devices.trusted_devices[0].device_key_id, dev0_id);
        assert!(!acct.devices.trusted_devices.iter().any(|d| d.device_key_id == dev1_id));
        assert!(acct.devices.revoked_entries.is_empty());
        assert_eq!(acct.devices.revocation_rev, 0);
        assert_eq!(acct.devices.cached_revocation_list.as_ref().unwrap().issuer_sig, base_crl_sig);
    }
    std::fs::remove_dir(&devices_file).unwrap();

    // (a2) save_devices() I/O failure in discard_qr_device_in / revoke_device_in_acct rolls back RAM state.
    let (_, dev2_pub, dev2_id) = kp_from_byte(62);
    let st2 = stage_qr_device_in(dir.path(), owner, &dev2_pub, "Discard IO Fail", &store, now + 2_000).unwrap();
    let stage2_id = st2["stageId"].as_str().unwrap().to_string();
    std::fs::remove_file(&devices_file).unwrap();
    std::fs::create_dir(&devices_file).unwrap();
    assert!(discard_qr_device_in(dir.path(), owner, &stage2_id, &store, now + 3_000).is_err());
    {
        let accounts = runtime().read().unwrap_or_else(std::sync::PoisonError::into_inner);
        let acct = accounts.get(&cache_key).unwrap();
        assert_eq!(acct.devices.trusted_devices.len(), 2);
        assert!(acct.devices.trusted_devices.iter().any(|d| d.device_key_id == dev2_id));
        assert!(acct.devices.revoked_entries.is_empty());
        assert_eq!(acct.devices.revocation_rev, 0);
        assert_eq!(acct.devices.cached_revocation_list.as_ref().unwrap().rev, 0);
        assert_eq!(acct.devices.cached_revocation_list.as_ref().unwrap().issuer_sig, base_crl_sig);
    }
    std::fs::remove_dir(&devices_file).unwrap();
    // Retry succeeds cleanly once disk recovers.
    assert!(discard_qr_device_in(dir.path(), owner, &stage2_id, &store, now + 4_000).unwrap().is_some());

    // (b) MAX_REVOKED_KEYS capacity error in revoke_device_in_acct does NOT drop dev0 from trusted_devices.
    {
        let mut accounts = runtime().write().unwrap_or_else(std::sync::PoisonError::into_inner);
        let acct = accounts.get_mut(&cache_key).unwrap();
        while acct.devices.revoked_entries.len() < MAX_REVOKED_KEYS {
            let idx = acct.devices.revoked_entries.len();
            acct.devices.revoked_entries.push(TimedKey {
                key: format!("revoked_filler_{idx:07}"),
                expires_at: now + OWNER_DEVICE_CERT_MAX_TTL_MS,
            });
        }
    }
    let rev_before = get_existing_state_in(dir.path(), owner, None, &store, now + 5_000).unwrap().unwrap().revocation_rev;
    let cap_err = revoke_device_in(dir.path(), owner, &dev0_id, &store, now + 5_000).unwrap_err();
    assert!(cap_err.contains("revokedKeyIds capacity exceeded"));
    {
        let accounts = runtime().read().unwrap_or_else(std::sync::PoisonError::into_inner);
        let acct = accounts.get(&cache_key).unwrap();
        assert!(acct.devices.trusted_devices.iter().any(|d| d.device_key_id == dev0_id));
        assert_eq!(acct.devices.revoked_entries.len(), MAX_REVOKED_KEYS);
        assert_eq!(acct.devices.revocation_rev, rev_before);
    }
}

#[test]
fn attest_remote_bot_verifies_secondary_cert_and_rejects_escalation_revocation_or_tamper() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("attest_remote_bot");
    let ks = InMemoryKeyStore::new();
    let owner_uid = "u_alice";
    let now = 1_750_000_000_000u64;

    let state = get_state_in(&dir, owner_uid, Some("Mac Studio"), &ks, now).unwrap();
    mark_primary_in(&dir, owner_uid, None, &ks).unwrap();
    let (raw_root_pub, _) = decode_ed25519_pubkey(&state.root_pub_key).unwrap();

    // Generate a Secondary Desktop device keypair and a remote machine bot keypair.
    let rng = ring::rand::SystemRandom::new();
    let sec_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let sec_kp = Ed25519KeyPair::from_pkcs8(sec_pkcs8.as_ref()).unwrap();
    let sec_pub_b64 = URL_SAFE_NO_PAD.encode(sec_kp.public_key().as_ref());
    let (_, sec_key_id) = decode_ed25519_pubkey(&sec_pub_b64).unwrap();

    let bot_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let bot_kp = Ed25519KeyPair::from_pkcs8(bot_pkcs8.as_ref()).unwrap();
    let bot_pub_b64 = URL_SAFE_NO_PAD.encode(bot_kp.public_key().as_ref());
    let (_, bot_key_id) = decode_ed25519_pubkey(&bot_pub_b64).unwrap();

    let attacker_pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let attacker_kp = Ed25519KeyPair::from_pkcs8(attacker_pkcs8.as_ref()).unwrap();
    let attacker_pub_b64 = URL_SAFE_NO_PAD.encode(attacker_kp.public_key().as_ref());

    // Issue Secondary Desktop cert signed by the Main Computer root key.
    let id = load_identity(&dir, owner_uid, &ks, false).unwrap().unwrap();
    let sec_cert = sign_device_cert(
        &id.key_pair, &id.key_id, owner_uid, &sec_pub_b64, "Secondary MacBook",
        &DeviceAllowedScopes::Preset("all_delegatable".into()), now, now + OWNER_DEVICE_MAX_LIFETIME_MS,
        Some(OWNER_DEVICE_CERT_ISSUE_TTL_MS), now,
    ).unwrap();

    let sign_attest = |kp: &Ed25519KeyPair, dev_key_id: &str, mid: &str, bpub: &str, bkid: &str, label: &str, iat: u64, nonce: &str| {
        let input = signing_input(
            owner_auth_bot_remote::OWNER_AUTH_BOT_ATTEST_DOMAIN,
            &serde_json::json!({
                "v": 1, "ownerUserId": owner_uid, "machineId": mid,
                "machineBotKeyId": bkid, "machineBotPubKey": bpub, "deviceLabel": label,
                "deviceKeyId": dev_key_id, "iat": iat, "nonce": nonce,
            }),
        ).unwrap();
        URL_SAFE_NO_PAD.encode(kp.sign(input.as_bytes()).as_ref())
    };

    // Valid Secondary Desktop attestation issues a root-signed bot:message cert.
    let iat = now + 2000;
    let rng = ring::rand::SystemRandom::new();
    let next_nonce = || {
        use ring::rand::SecureRandom;
        let mut buf = [0u8; 16];
        rng.fill(&mut buf).unwrap();
        URL_SAFE_NO_PAD.encode(buf)
    };
    let nonce1 = next_nonce();
    let sig1 = sign_attest(
        &sec_kp, &sec_key_id, "cm_sec_1", &bot_pub_b64, &bot_key_id, "Secondary MacBook", iat, &nonce1,
    );
    let (bot_cert, _) = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig1, "cm_sec_1", &bot_pub_b64, "Secondary MacBook", iat, &nonce1, &ks, iat,
    ).unwrap();
    assert_eq!(bot_cert.device_pub_key, bot_pub_b64);
    assert_eq!(bot_cert.device_key_id, bot_key_id);
    assert_eq!(bot_cert.allowed_scopes, DeviceAllowedScopes::List(vec!["bot:message".into()]));
    let raw_cert_sig = URL_SAFE_NO_PAD.decode(&bot_cert.issuer_sig).unwrap();
    UnparsedPublicKey::new(&ED25519, &raw_root_pub)
        .verify(signing_input(OWNER_AUTH_CERT_DOMAIN, &cert_signing_value(&bot_cert)).unwrap().as_bytes(), &raw_cert_sig)
        .unwrap();

    // Replayed nonce MUST fail closed.
    let replay_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig1, "cm_sec_1", &bot_pub_b64, "Secondary MacBook", iat, &nonce1, &ks, iat + 100,
    ).unwrap_err();
    assert!(replay_err.contains("already used"), "got: {replay_err}");

    // Compromised Server substituting attacker bot_pub_key, machineId, OR deviceLabel MUST fail verification.
    let nonce2 = next_nonce();
    let sig2 = sign_attest(
        &sec_kp, &sec_key_id, "cm_sec_1", &bot_pub_b64, &bot_key_id, "Secondary MacBook", iat, &nonce2,
    );
    let tamper_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig2, "cm_sec_1", &attacker_pub_b64, "Secondary MacBook", iat, &nonce2, &ks, iat,
    ).unwrap_err();
    assert!(tamper_err.starts_with("[attest_failed]"), "got: {tamper_err}");
    let mid_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig2, "cm_other_9", &bot_pub_b64, "Secondary MacBook", iat, &nonce2, &ks, iat,
    ).unwrap_err();
    assert!(mid_err.starts_with("[attest_failed]"), "got: {mid_err}");
    let label_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig2, "cm_sec_1", &bot_pub_b64, "Spoofed Label", iat, &nonce2, &ks, iat,
    ).unwrap_err();
    assert!(label_err.starts_with("[attest_failed]"), "got: {label_err}");

    // Leading dash machineId MUST be rejected by attest_remote_bot_in.
    for bad_mid in ["-cm_flag", "--ws-url", "cm_1; sh"] {
        let bad_mid_err = owner_auth_bot_remote::attest_remote_bot_in(
            &dir, owner_uid, &sec_cert, &sig2, bad_mid, &bot_pub_b64, "Secondary MacBook", iat, &nonce2, &ks, iat,
        ).unwrap_err();
        assert!(bad_mid_err.contains("invalid machineId"), "got: {bad_mid_err}");
    }

    // start_pairing_in MUST return canonical sanitized deviceLabel matching PakeSession.
    let started = start_pairing_in(
        &dir, owner_uid, "req_canon_label_1", "Mac  \tMini",
        &DeviceAllowedScopes::List(vec!["bot:message".into()]), Some("Mac Studio"), &ks, iat,
    ).unwrap();
    assert_eq!(started["deviceLabel"].as_str(), Some("Mac Mini"));
    assert!(cancel_challenge_in(&dir, owner_uid, "req_canon_label_1"));

    // Restricted message:send-only cert AND bot:message cert MUST NOT attest another machine.
    let msg_only_cert = sign_device_cert(
        &id.key_pair, &id.key_id, owner_uid, &sec_pub_b64, "Phone Msg Only",
        &DeviceAllowedScopes::List(vec!["message:send".into()]), now, now + OWNER_DEVICE_MAX_LIFETIME_MS,
        Some(OWNER_DEVICE_CERT_ISSUE_TTL_MS), now,
    ).unwrap();
    let msg_only_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &msg_only_cert, &sig2, "cm_sec_1", &bot_pub_b64, "Secondary MacBook", iat, &nonce2, &ks, iat,
    ).unwrap_err();
    assert!(msg_only_err.contains("all_delegatable"), "got: {msg_only_err}");

    let nonce3 = next_nonce();
    let (_, attacker_kid) = decode_ed25519_pubkey(&attacker_pub_b64).unwrap();
    let bot_esc_sig = sign_attest(
        &bot_kp, &bot_key_id, "cm_evil", &attacker_pub_b64, &attacker_kid, "Evil", iat, &nonce3,
    );
    let esc_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &bot_cert, &bot_esc_sig, "cm_evil", &attacker_pub_b64, "Evil", iat, &nonce3, &ks, iat,
    ).unwrap_err();
    assert!(esc_err.contains("all_delegatable"), "got: {esc_err}");

    // Expired bot cert past 30-day offline grace MUST be rejected in renew_device_in (P1-3).
    assert_eq!(owner_auth_bot_remote::BOT_CERT_OFFLINE_RENEW_GRACE_MS, 30 * 86_400_000);
    let past_grace_now = bot_cert.expires_at + owner_auth_bot_remote::BOT_CERT_OFFLINE_RENEW_GRACE_MS + 1000;
    let grace_nonce = next_nonce();
    let grace_pop = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner_uid, "deviceKeyId": bot_key_id, "iat": past_grace_now, "nonce": grace_nonce,
    })).unwrap();
    let grace_sig = URL_SAFE_NO_PAD.encode(bot_kp.sign(grace_pop.as_bytes()).as_ref());
    let grace_err = renew_device_in(
        &dir, owner_uid, &bot_cert, &grace_sig, past_grace_now, &grace_nonce, &ks, past_grace_now,
    ).unwrap_err();
    assert!(grace_err.contains("30-day offline grace"), "got: {grace_err}");

    // Non-existent account in renew_device_in MUST NOT create a new root key.
    let ghost_dir = make_temp_dir("renew_no_create");
    let ghost_ks = InMemoryKeyStore::new();
    let ghost_nonce = next_nonce();
    let ghost_err = renew_device_in(
        &ghost_dir, owner_uid, &bot_cert, &grace_sig, bot_cert.expires_at + 1000, &ghost_nonce, &ghost_ks,
        bot_cert.expires_at + 1000,
    ).unwrap_err();
    assert!(ghost_err.contains("not enabled"), "got: {ghost_err}");
    assert!(load_identity(&ghost_dir, owner_uid, &ghost_ks, false).unwrap().is_none());
    let _ = std::fs::remove_dir_all(&ghost_dir);

    // Offline-expired bot:message cert within 30-day grace STILL renews silently while trusted and unrevoked!
    let expired_bot_now = bot_cert.expires_at + 10 * 86_400_000;
    let bot_renew_nonce = next_nonce();
    let bot_pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner_uid, "deviceKeyId": bot_key_id, "iat": expired_bot_now, "nonce": bot_renew_nonce,
    })).unwrap();
    let bot_pop_sig = URL_SAFE_NO_PAD.encode(bot_kp.sign(bot_pop_in.as_bytes()).as_ref());
    let (renewed_bot, _) = renew_device_in(
        &dir, owner_uid, &bot_cert, &bot_pop_sig, expired_bot_now, &bot_renew_nonce, &ks, expired_bot_now,
    ).unwrap();
    assert_eq!(renewed_bot.expires_at, expired_bot_now + OWNER_DEVICE_CERT_ISSUE_TTL_MS);
    assert_eq!(renewed_bot.device_pub_key, bot_pub_b64);

    // Revoking target bot key blocks both renewal AND re-attestation with [device_revoked].
    revoke_device_in(&dir, owner_uid, &bot_key_id, &ks, expired_bot_now + 1000).unwrap();
    let rev_renew_nonce = next_nonce();
    let rev_pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner_uid, "deviceKeyId": bot_key_id,
        "iat": expired_bot_now + 1000, "nonce": rev_renew_nonce,
    })).unwrap();
    let rev_pop_sig = URL_SAFE_NO_PAD.encode(bot_kp.sign(rev_pop_in.as_bytes()).as_ref());
    let rev_renew_err = renew_device_in(
        &dir, owner_uid, &bot_cert, &rev_pop_sig, expired_bot_now + 1000, &rev_renew_nonce, &ks, expired_bot_now + 1000,
    ).unwrap_err();
    assert!(rev_renew_err.starts_with("[device_revoked]"), "got: {rev_renew_err}");

    let nonce4 = next_nonce();
    let sig4 = sign_attest(
        &sec_kp, &sec_key_id, "cm_sec_1", &bot_pub_b64, &bot_key_id, "Secondary MacBook", iat, &nonce4,
    );
    let rev_target_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig4, "cm_sec_1", &bot_pub_b64, "Secondary MacBook", iat, &nonce4, &ks, iat,
    ).unwrap_err();
    assert!(rev_target_err.starts_with("[device_revoked]"), "got: {rev_target_err}");

    // Revoking the attesting Secondary Desktop also fails closed with [device_revoked].
    revoke_device_in(&dir, owner_uid, &sec_key_id, &ks, iat + 5000).unwrap();
    let nonce5 = next_nonce();
    let sig5 = sign_attest(
        &sec_kp, &sec_key_id, "cm_sec_2", &attacker_pub_b64, &attacker_kid, "Secondary MacBook", iat + 5000, &nonce5,
    );
    let rev_att_err = owner_auth_bot_remote::attest_remote_bot_in(
        &dir, owner_uid, &sec_cert, &sig5, "cm_sec_2", &attacker_pub_b64, "Secondary MacBook",
        iat + 5000, &nonce5, &ks, iat + 5000,
    ).unwrap_err();
    assert!(rev_att_err.starts_with("[device_revoked]"), "got: {rev_att_err}");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn renew_device_rejects_non_primary_and_rolls_back_on_save_io_error() {
    let _guard = OWNER_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    clear_identity_cache_for_account_switch();
    let dir = make_temp_dir("renew_primary_and_tx");
    let ks = InMemoryKeyStore::new();
    let owner_uid = "u_renew_primary_guard";
    let now = 1_760_000_000_000u64;

    // 1. Account exists but is NOT promoted to primary (is_primary == false, trusted_devices empty).
    let init = get_state_in(&dir, owner_uid, Some("Secondary Mac"), &ks, now).unwrap();
    assert!(!init.is_primary);
    let (dev_kp, dev_pub, dev_key_id) = kp_from_byte(0x73);
    let id = load_identity(&dir, owner_uid, &ks, false).unwrap().unwrap();
    let scopes = DeviceAllowedScopes::Preset("all_delegatable".into());
    let cert = sign_device_cert(
        &id.key_pair, &id.key_id, owner_uid, &dev_pub, "Phone", &scopes, now,
        now + OWNER_DEVICE_MAX_LIFETIME_MS, Some(OWNER_DEVICE_CERT_ISSUE_TTL_MS), now,
    ).unwrap();
    let renew_at = now + 8 * 86_400_000;
    let nonce = owner_auth_crypto::random_b64url(16).unwrap();
    let pop_in = signing_input(OWNER_AUTH_RENEW_DOMAIN, &serde_json::json!({
        "v": 1, "ownerUserId": owner_uid, "deviceKeyId": dev_key_id, "iat": renew_at, "nonce": nonce,
    })).unwrap();
    let pop_sig = URL_SAFE_NO_PAD.encode(dev_kp.sign(pop_in.as_bytes()).as_ref());

    let non_primary_err = renew_device_in(&dir, owner_uid, &cert, &pop_sig, renew_at, &nonce, &ks, renew_at)
        .unwrap_err();
    assert!(non_primary_err.contains("this computer is not your main computer"), "got: {non_primary_err}");
    let after_reject = get_existing_state_in(&dir, owner_uid, None, &ks, renew_at).unwrap().unwrap();
    assert!(!after_reject.is_primary, "renew_device_in MUST NOT self-promote is_primary");

    // 2. Once promoted to primary, save_devices() I/O failure rolls back trusted_devices & recent_renew_nonces.
    mark_primary_in(&dir, owner_uid, None, &ks).unwrap();
    let devices_file = dir.join(format!("owner-devices-{owner_uid}.json"));
    std::fs::remove_file(&devices_file).unwrap();
    std::fs::create_dir(&devices_file).unwrap();
    assert!(renew_device_in(&dir, owner_uid, &cert, &pop_sig, renew_at, &nonce, &ks, renew_at).is_err());
    std::fs::remove_dir(&devices_file).unwrap();

    // Same nonce succeeds once disk recovers because transact_devices rolled back recent_renew_nonces.
    let (renewed, _) = renew_device_in(&dir, owner_uid, &cert, &pop_sig, renew_at, &nonce, &ks, renew_at).unwrap();
    assert_eq!(renewed.device_key_id, dev_key_id);
    assert_eq!(renewed.expires_at, renew_at + OWNER_DEVICE_CERT_ISSUE_TTL_MS);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn map_owner_auth_error_classifies_active_account_switch_data_dir_and_tagged_codes() {
    let required = map_owner_auth_error("active desktop account is required".into(), "ipc_failed");
    assert_eq!(required.code, "active_account_required");
    assert_eq!(required.message, "active desktop account is required");

    let sign_required = map_owner_auth_error("active desktop account is required".into(), "sign_failed");
    assert_eq!(sign_required.code, "active_account_required");

    let switched = map_owner_auth_error("active desktop account changed".into(), "ipc_failed");
    assert_eq!(switched.code, "account_switched");

    let bracket_switched = map_owner_auth_error("[account_switched] switched mid-flight".into(), "sign_failed");
    assert_eq!(bracket_switched.code, "account_switched");

    let data_dir_tagged = map_owner_auth_error(
        "[data_dir_unavailable] app data dir unavailable: missing".into(),
        "ipc_failed",
    );
    assert_eq!(data_dir_tagged.code, "data_dir_unavailable");

    let data_dir_plain = map_owner_auth_error("app data dir unavailable: missing".into(), "ipc_failed");
    assert_eq!(data_dir_plain.code, "data_dir_unavailable");

    let attest = map_owner_auth_error("[attest_failed] invalid machineId".into(), "ipc_failed");
    assert_eq!(attest.code, "attest_failed");

    let invalid = map_owner_auth_error("invalid deviceKeyId".into(), "ipc_failed");
    assert_eq!(invalid.code, "invalid_request");

    let fallback = map_owner_auth_error("unexpected internal failure".into(), "ipc_failed");
    assert_eq!(fallback.code, "ipc_failed");

    assert_eq!(
        crate::local_bridge::classify_active_account_error("active desktop account is required"),
        Some("active_account_required")
    );
    assert_eq!(
        crate::local_bridge::classify_active_account_error("expected desktop account is required"),
        Some("active_account_required")
    );
    assert_eq!(
        crate::local_bridge::classify_active_account_error("active desktop account changed"),
        Some("account_switched")
    );
    assert_eq!(
        crate::local_bridge::classify_active_account_error("[account_changed] active account changed"),
        Some("account_switched")
    );
    assert_eq!(
        crate::local_bridge::classify_active_account_error("unrelated error"),
        None
    );
}
