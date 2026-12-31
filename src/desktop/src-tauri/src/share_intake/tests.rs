use super::*;
use serde_json::json;

fn temp_root(label: &str) -> PathBuf {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).unwrap();
    let suffix = bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let path = std::env::temp_dir().join(format!("alook-share-in-{label}-{suffix}"));
    fs::create_dir_all(&path).unwrap();
    path
}

fn write_staged_batch(
    root: &Path,
    batch_id: &str,
    manifest: serde_json::Value,
    files: &[(&str, &[u8])],
) {
    let dir = root.join(batch_id);
    fs::create_dir_all(&dir).unwrap();
    for (name, bytes) in files {
        fs::write(dir.join(name), bytes).unwrap();
    }
    fs::write(dir.join("manifest.json"), manifest.to_string()).unwrap();
}

#[test]
fn parses_inputs_with_camel_case_and_denies_unknown_fields() {
    let ok_chunk: ReadChunkInput = parse_json_input(&InvokeBody::Json(json!({
        "batchId": "22222222-2222-4222-8222-222222222222",
        "fileId": "item-0",
        "offset": 0,
        "length": 1024
    })))
    .unwrap();
    assert_eq!(ok_chunk.length, 1024);

    assert!(parse_json_input::<ReadChunkInput>(&InvokeBody::Json(json!({
        "batchId": "22222222-2222-4222-8222-222222222222",
        "fileId": "item-0",
        "offset": 0,
        "length": 1024,
        "extra": true
    })))
    .is_err());

    let ok_ack: BatchIdInput = parse_json_input(&InvokeBody::Json(json!({
        "batchId": "22222222-2222-4222-8222-222222222222"
    })))
    .unwrap();
    assert_eq!(ok_ack.batch_id, "22222222-2222-4222-8222-222222222222");

    assert!(parse_json_input::<BatchIdInput>(&InvokeBody::Json(json!({
        "batchId": "22222222-2222-4222-8222-222222222222",
        "unexpected": 1
    })))
    .is_err());

    let ok_unlisten: UnlistenInput =
        parse_json_input(&InvokeBody::Json(json!({ "registrationId": 7 }))).unwrap();
    assert_eq!(ok_unlisten.registration_id, 7);
    assert!(parse_json_input::<UnlistenInput>(&InvokeBody::Raw(vec![1, 2])).is_err());
}

#[test]
fn validates_uuid_v4_staged_names_urls_and_mimes() {
    assert!(valid_uuid_v4("22222222-2222-4222-8222-222222222222"));
    assert!(!valid_uuid_v4("22222222-2222-3222-8222-222222222222"));
    assert!(!valid_uuid_v4("22222222-2222-4222-1222-222222222222"));
    assert!(!valid_uuid_v4("../etc/passwd"));

    assert!(valid_staged_name("item-0.bin"));
    assert!(valid_staged_name("item-9.bin"));
    assert!(!valid_staged_name("item-10.bin"));
    assert!(!valid_staged_name("item-01.bin"));
    assert!(!valid_staged_name("../item-0.bin"));

    assert_eq!(
        normalize_optional_url(Some("https://example.com/c/1".into())).unwrap(),
        Some("https://example.com/c/1".into())
    );
    assert!(normalize_optional_url(Some("javascript:alert(1)".into())).is_err());
    assert!(normalize_optional_url(Some("file:///etc/passwd".into())).is_err());
    assert!(normalize_optional_url(Some("data:text/plain,hi".into())).is_err());

    assert_eq!(normalize_mime("IMAGE/JPEG; quality=90"), "image/jpeg");
    assert_eq!(normalize_mime("*/*"), "application/octet-stream");
}

#[test]
fn peeks_oldest_valid_batch_reads_chunks_and_cleans_up() {
    let root = temp_root("lifecycle");
    let now = 1_700_000_000_000u64;
    let expired_id = "11111111-1111-4111-8111-111111111111";
    let older_id = "22222222-2222-4222-8222-222222222222";
    let newer_id = "33333333-3333-4333-8333-333333333333";

    write_staged_batch(
        &root,
        expired_id,
        json!({
            "batchId": expired_id,
            "receivedAtMs": now - SHARE_IN_TTL_MS - 1,
            "text": "stale"
        }),
        &[],
    );
    write_staged_batch(
        &root,
        older_id,
        json!({
            "batchId": older_id,
            "receivedAtMs": now - 10_000,
            "text": "Hello",
            "url": "https://example.com/docs",
            "files": [{
                "fileId": "item-0",
                "stagedName": "item-0.bin",
                "name": "../../photo.png",
                "mime": "image/png",
                "bytes": 10,
                "width": 320,
                "height": 240
            }],
            "truncatedFileCount": 2
        }),
        &[("item-0.bin", b"0123456789")],
    );
    write_staged_batch(
        &root,
        newer_id,
        json!({
            "batchId": newer_id,
            "receivedAtMs": now - 1_000,
            "text": "Later"
        }),
        &[],
    );

    let batch = peek_oldest_valid_batch(&root, now).unwrap().unwrap();
    assert!(!root.join(expired_id).exists());
    assert_eq!(batch.batch_id, older_id);
    assert_eq!(batch.text.as_deref(), Some("Hello"));
    assert_eq!(batch.url.as_deref(), Some("https://example.com/docs"));
    assert_eq!(batch.truncated_file_count, Some(2));
    assert_eq!(batch.files.len(), 1);
    assert_eq!(batch.files[0].name, "photo.png");

    let chunk1 = read_batch_chunk(
        &root,
        &ReadChunkInput {
            batch_id: older_id.into(),
            file_id: "item-0".into(),
            offset: 0,
            length: 4,
        },
        now,
    )
    .unwrap();
    assert_eq!(chunk1.offset, 0);
    assert_eq!(STANDARD.decode(&chunk1.data).unwrap(), b"0123");
    assert!(!chunk1.eof);

    let chunk2 = read_batch_chunk(
        &root,
        &ReadChunkInput {
            batch_id: older_id.into(),
            file_id: "item-0".into(),
            offset: 4,
            length: 16,
        },
        now,
    )
    .unwrap();
    assert_eq!(chunk2.offset, 4);
    assert_eq!(STANDARD.decode(&chunk2.data).unwrap(), b"456789");
    assert!(chunk2.eof);

    assert!(read_batch_chunk(
        &root,
        &ReadChunkInput {
            batch_id: older_id.into(),
            file_id: "item-0".into(),
            offset: 0,
            length: SHARE_IN_MAX_CHUNK_BYTES + 1,
        },
        now,
    )
    .is_err());

    delete_batch(&root, older_id).unwrap();
    assert!(!root.join(older_id).exists());
    let next = peek_oldest_valid_batch(&root, now).unwrap().unwrap();
    assert_eq!(next.batch_id, newer_id);

    discard_all_batches(&root).unwrap();
    assert!(peek_oldest_valid_batch(&root, now).unwrap().is_none());
    let _ = fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn rejects_symlinked_staged_files_and_purges_malformed_batches() {
    use std::os::unix::fs::symlink;

    let root = temp_root("symlink");
    let now = 1_700_000_000_000u64;
    let secret = root.join("outside.txt");
    fs::write(&secret, b"secret-bytes").unwrap();

    let bad_id = "44444444-4444-4444-8444-444444444444";
    let dir = root.join(bad_id);
    fs::create_dir_all(&dir).unwrap();
    symlink(&secret, dir.join("item-0.bin")).unwrap();
    fs::write(
        dir.join("manifest.json"),
        json!({
            "batchId": bad_id,
            "receivedAtMs": now,
            "files": [{
                "fileId": "item-0",
                "stagedName": "item-0.bin",
                "name": "secret.txt",
                "mime": "text/plain",
                "bytes": 12
            }]
        })
        .to_string(),
    )
    .unwrap();

    assert!(read_batch_chunk(
        &root,
        &ReadChunkInput {
            batch_id: bad_id.into(),
            file_id: "item-0".into(),
            offset: 0,
            length: 12,
        },
        now,
    )
    .is_err());
    assert!(peek_oldest_valid_batch(&root, now).unwrap().is_none());
    assert!(!dir.exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn preserves_fresh_in_flight_staging_dir_and_purges_stale_or_invalid_manifests() {
    let root = temp_root("staging-race");
    let now_ms = 1_700_000_000_000u64;
    let now_sys = SystemTime::now();

    let in_flight_id = "55555555-5555-4555-8555-555555555555";
    let in_flight_dir = root.join(in_flight_id);
    fs::create_dir_all(&in_flight_dir).unwrap();
    fs::write(in_flight_dir.join("item-0.bin"), b"streaming-bytes").unwrap();

    let invalid_id = "66666666-6666-4666-8666-666666666666";
    let invalid_dir = root.join(invalid_id);
    fs::create_dir_all(&invalid_dir).unwrap();
    fs::write(invalid_dir.join("manifest.json"), b"{not-valid-json").unwrap();

    assert!(peek_oldest_valid_batch_at(&root, now_ms, now_sys, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(in_flight_dir.exists());
    assert!(in_flight_dir.join("item-0.bin").exists());
    assert!(!invalid_dir.exists());

    let skewed_now = now_sys - Duration::from_secs(10);
    assert!(peek_oldest_valid_batch_at(&root, now_ms, skewed_now, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(in_flight_dir.exists());

    let stale_now = now_sys + Duration::from_secs(SHARE_IN_STAGING_GRACE_SECS + 1);
    assert!(peek_oldest_valid_batch_at(&root, now_ms, stale_now, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(!in_flight_dir.exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn preserves_fresh_dot_staging_dir_even_with_manifest_and_prunes_stale() {
    let root = temp_root("dot-staging-race");
    let now_ms = 1_700_000_000_000u64;
    let now_sys = SystemTime::now();

    let active_id = "77777777-7777-4777-8777-777777777777";
    let active_dir = root.join(format!(".staging-{active_id}"));
    fs::create_dir_all(&active_dir).unwrap();
    fs::write(active_dir.join("item-0.bin"), b"streaming-bytes").unwrap();

    let pre_rename_id = "88888888-8888-4888-8888-888888888888";
    let pre_rename_dir = root.join(format!(".staging-{pre_rename_id}"));
    fs::create_dir_all(&pre_rename_dir).unwrap();
    fs::write(
        pre_rename_dir.join("manifest.json"),
        json!({
            "batchId": pre_rename_id,
            "receivedAtMs": now_ms,
            "text": "ready to rename",
            "files": []
        })
        .to_string(),
    )
    .unwrap();

    let bogus_staging = root.join(".staging-not-a-uuid");
    fs::create_dir_all(&bogus_staging).unwrap();

    assert!(peek_oldest_valid_batch_at(&root, now_ms, now_sys, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(active_dir.exists());
    assert!(pre_rename_dir.exists());
    assert!(!bogus_staging.exists());

    let skewed_now = now_sys - Duration::from_secs(10);
    assert!(peek_oldest_valid_batch_at(&root, now_ms, skewed_now, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(active_dir.exists());
    assert!(pre_rename_dir.exists());

    let stale_now = now_sys + Duration::from_secs(SHARE_IN_STAGING_GRACE_SECS + 1);
    assert!(peek_oldest_valid_batch_at(&root, now_ms, stale_now, &HashSet::new())
        .unwrap()
        .is_none());
    assert!(!active_dir.exists());
    assert!(!pre_rename_dir.exists());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn matches_only_valid_share_in_deep_links_without_oauth_collision() {
    let valid_id = "22222222-2222-4222-8222-222222222222";
    for raw in [
        format!("ai.alook://share-in?id={valid_id}"),
        "ai.alook://share-in".to_owned(),
        "ai.alook://share-in/".to_owned(),
    ] {
        let parsed = url::Url::parse(&raw).unwrap();
        assert!(is_share_in_deep_link(&parsed), "{raw}");
    }

    for raw in [
        "ai.alook://auth/native/return?attempt=abc&code=def".to_owned(),
        "https://example.com/share-in".to_owned(),
        "ai.alook://share-in/extra".to_owned(),
        "ai.alook://share-in?id=not-a-uuid".to_owned(),
        format!("ai.alook://share-in?id={valid_id}&id={valid_id}"),
        format!("ai.alook://share-in?id={valid_id}&extra=1"),
        format!("ai.alook://share-in?id={valid_id}#frag"),
        "ai.alook://user@share-in".to_owned(),
    ] {
        let parsed = url::Url::parse(&raw).unwrap();
        assert!(!is_share_in_deep_link(&parsed), "{raw}");
    }
}

#[test]
fn accepts_optional_content_fingerprint_and_rejects_malformed_fingerprint() {
    let root = temp_root("fingerprint");
    let now = 1_700_000_000_000u64;
    let valid_fp_id = "99999999-9999-4999-8999-999999999999";
    let legacy_no_fp_id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let bad_fp_id = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    write_staged_batch(
        &root,
        valid_fp_id,
        json!({
            "batchId": valid_fp_id,
            "receivedAtMs": now - 2_000,
            "text": "With fingerprint",
            "contentFingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        }),
        &[],
    );
    write_staged_batch(
        &root,
        legacy_no_fp_id,
        json!({
            "batchId": legacy_no_fp_id,
            "receivedAtMs": now - 1_000,
            "text": "Legacy without fingerprint"
        }),
        &[],
    );
    write_staged_batch(
        &root,
        bad_fp_id,
        json!({
            "batchId": bad_fp_id,
            "receivedAtMs": now - 3_000,
            "text": "Malformed fingerprint",
            "contentFingerprint": "not-valid-hex!!"
        }),
        &[],
    );

    let first = peek_oldest_valid_batch(&root, now).unwrap().unwrap();
    assert_eq!(first.batch_id, valid_fp_id);
    assert!(!root.join(bad_fp_id).exists());

    let excluded = HashSet::from([valid_fp_id.to_owned()]);
    let second = peek_oldest_valid_batch_excluding(&root, now, &excluded)
        .unwrap()
        .unwrap();
    assert_eq!(second.batch_id, legacy_no_fp_id);

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn consumed_batches_excludes_in_flight_deletes_and_evicts_fifo_at_cap() {
    let root = temp_root("consumed-lock");
    let now = 1_700_000_000_000u64;
    let first_id = "11111111-1111-4111-8111-111111111111";
    let second_id = "22222222-2222-4222-8222-222222222222";
    write_staged_batch(
        &root,
        first_id,
        json!({ "batchId": first_id, "receivedAtMs": now, "text": "First" }),
        &[],
    );
    write_staged_batch(
        &root,
        second_id,
        json!({ "batchId": second_id, "receivedAtMs": now + 1_000, "text": "Second" }),
        &[],
    );

    let mut consumed = ConsumedBatches::default();
    let initial = peek_oldest_valid_batch_excluding(&root, now + 5_000, &consumed.snapshot())
        .unwrap()
        .unwrap();
    assert_eq!(initial.batch_id, first_id);

    // Case-insensitive mark hides first_id even before disk delete completes.
    consumed.mark(&first_id.to_ascii_uppercase());
    let next = peek_oldest_valid_batch_excluding(&root, now + 5_000, &consumed.snapshot())
        .unwrap()
        .unwrap();
    assert_eq!(next.batch_id, second_id);

    // Marking second_id yields None while both files remain on disk.
    consumed.mark(second_id);
    assert!(
        peek_oldest_valid_batch_excluding(&root, now + 5_000, &consumed.snapshot())
            .unwrap()
            .is_none()
    );

    // Bounded FIFO eviction at SHARE_IN_MAX_CONSUMED_IDS.
    for idx in 0..(SHARE_IN_MAX_CONSUMED_IDS + 5) {
        consumed.mark(&format!("00000000-0000-4000-8000-{idx:012x}"));
    }
    let snap = consumed.snapshot();
    assert_eq!(snap.len(), SHARE_IN_MAX_CONSUMED_IDS);
    assert!(!snap.contains(first_id));

    let _ = fs::remove_dir_all(&root);
}
