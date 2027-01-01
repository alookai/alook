use super::*;
use serde_json::json;

fn parse_req(v: Value) -> MobileOwnerAuthRequest {
    serde_json::from_value(v).expect("valid request json")
}

#[test]
fn mobile_owner_auth_validates_all_four_actions_and_rejects_bad_inputs() {
    // 1. Load action: normalizes @handle and requires deviceLabel when create=true.
    let (pl, is_sign) = validate_and_build_plugin_payload(parse_req(json!({
        "action": "load",
        "ownerUserId": "u_alice",
        "deviceLabel": "  Pixel 9  ",
        "ownerHandle": " @alice#1234 ",
        "create": true,
    })))
    .unwrap();
    assert!(!is_sign);
    assert_eq!(pl["action"], "load");
    assert_eq!(pl["deviceLabel"], "Pixel 9");
    assert_eq!(pl["ownerHandle"], "alice#1234");

    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "load", "ownerUserId": "u_alice", "create": true,
    })))
    .is_err());
    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "load", "ownerUserId": "../evil", "create": false,
    })))
    .is_err());

    // Space-containing handles (matching isSafeAlookHandle) succeed; invalid optional handle degrades to null.
    for (raw, expected) in [
        ("Evan You#6524", "Evan You#6524"),
        (" @John Doe#1234 ", "John Doe#1234"),
    ] {
        let (sp, _) = validate_and_build_plugin_payload(parse_req(json!({
            "action": "load", "ownerUserId": "u_alice", "ownerHandle": raw, "create": false,
        })))
        .unwrap();
        assert_eq!(sp["ownerHandle"], expected);
    }
    for bad_handle in [
        "bad/handle#1234",
        "Evan  You#6524",
        "Evan\tYou#6524",
        "Evan\nYou#6524",
        "Evan\u{00A0}You#6524",
        "Evan\u{3000}You#6524",
        "@ Evan#6524",
        "Evan #6524",
        "a@b#6524",
        "a#b#6524",
        "short#123",
    ] {
        let (degraded, _) = validate_and_build_plugin_payload(parse_req(json!({
            "action": "load", "ownerUserId": "u_alice", "ownerHandle": bad_handle, "create": false,
        })))
        .unwrap();
        assert!(degraded["ownerHandle"].is_null(), "expected {bad_handle:?} to degrade to null");
    }

    // 2. SaveCert action: validates 43-char rootPubKey, object cert, and 8 KiB cap.
    let root = "A".repeat(43);
    let (sc, sc_sign) = validate_and_build_plugin_payload(parse_req(json!({
        "action": "saveCert",
        "ownerUserId": "u_alice",
        "ownerRootPubKey": root,
        "cert": { "v": 1, "ownerUserId": "u_alice" },
        "minRevocationRev": 4,
    })))
    .unwrap();
    assert!(!sc_sign);
    assert_eq!(sc["minRevocationRev"], 4);
    assert!(sc["certJson"].as_str().unwrap().contains("u_alice"));

    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "saveCert", "ownerUserId": "u_alice", "ownerRootPubKey": "short", "cert": {},
    })))
    .is_err());
    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "saveCert", "ownerUserId": "u_alice", "ownerRootPubKey": "A".repeat(43), "cert": "not-obj",
    })))
    .is_err());
    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "saveCert", "ownerUserId": "u_alice", "ownerRootPubKey": "A".repeat(43),
        "cert": { "blob": "x".repeat(9000) },
    })))
    .is_err());

    // 3. Sign action: enforces allowed domain prefixes and 16 KiB input cap.
    for domain in ["alook-owner-msg-v1\n{}", "alook-owner-ctrl-v1\n{}", "alook-owner-renew-v1\n{}"] {
        let (sp, sign_flag) = validate_and_build_plugin_payload(parse_req(json!({
            "action": "sign", "ownerUserId": "u_alice", "signingInput": domain,
        })))
        .unwrap();
        assert!(sign_flag);
        assert_eq!(sp["action"], "sign");
    }
    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "sign", "ownerUserId": "u_alice", "signingInput": "alook-owner-root-v1\n{}",
    })))
    .is_err());
    assert!(validate_and_build_plugin_payload(parse_req(json!({
        "action": "sign", "ownerUserId": "u_alice",
        "signingInput": format!("alook-owner-msg-v1\n{}", "x".repeat(17_000)),
    })))
    .is_err());

    // 4. Clear action & unknown action + signature length helper.
    let (cl, cl_sign) = validate_and_build_plugin_payload(parse_req(json!({
        "action": "clear", "certOnly": true,
    })))
    .unwrap();
    assert!(!cl_sign);
    assert_eq!(cl["certOnly"], true);
    assert!(cl["ownerUserId"].is_null());

    let err = validate_and_build_plugin_payload(parse_req(json!({
        "action": "deleteEverything", "ownerUserId": "u_alice",
    })))
    .unwrap_err();
    assert_eq!(err.code, "invalid_request");
    assert!(is_b64url_len(&"A".repeat(86), 86));
    assert!(!is_b64url_len(&format!("{}=", "A".repeat(85)), 86));
}
