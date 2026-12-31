use super::*;
use crate::daemon_manifest::{SignedDaemonManifest, VerifiedTrustedComment};
use crate::ssh_config::parse_ssh_target_input;

fn sample_manifest() -> VerifiedDaemonManifest {
    let (s1, sa) = ("1".repeat(64), "a".repeat(64));
    let raw = format!(
        r#"{{"schemaVersion":1,"channel":"stable","publishedAt":"2026-12-31T0Z",
          "daemon":{{"version":"26.12.3002","minSecurityVersion":"26.12.2801","tag":"daemon-v26.12.3002",
            "url":"https://releases.alook.ai/daemon/releases/d/d.tar.gz",
            "fallbackUrl":"https://github.com/alookai/alook/releases/download/d/d.tar.gz",
            "sigUrl":"https://releases.alook.ai/daemon/releases/d/d.tar.gz.minisig","sha256":"{sa}","sizeBytes":4096}},
          "nodeRuntime":{{"version":"22.24.0","targets":{{"linux-x64":{{
            "url":"https://releases.alook.ai/node/v22.24.0/node-v22.24.0-linux-x64.tar.gz",
            "fallbackUrl":"https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.gz",
            "sha256":"{s1}","sizeBytes":1024}}}}}}}}"#
    );
    VerifiedDaemonManifest {
        manifest: serde_json::from_str::<SignedDaemonManifest>(&raw).unwrap(),
        trusted: VerifiedTrustedComment {
            timestamp: 1798700000,
            file: "manifest.json".into(),
            version: "26.12.3002".into(),
            min_security_version: Some("26.12.2801".into()),
        },
    }
}

#[cfg(unix)]
fn find_test_node() -> Option<&'static str> {
    ["node", "/opt/homebrew/bin/node", "/usr/local/bin/node"]
        .into_iter()
        .find(|p| Command::new(p).arg("--version").output().is_ok_and(|o| o.status.success()))
}

#[cfg(unix)]
fn run_cmd(cmd: Command, stdin: Option<&str>) -> crate::daemon_commands::DaemonOutput {
    crate::daemon_commands::run_process_with_stdin_timeout(
        cmd,
        stdin.map(|s| Zeroizing::new(s.to_string())),
        Duration::from_secs(15),
        "timeout".into(),
        None,
    )
    .unwrap()
}

#[test]
fn builds_hardened_ssh_argv_and_classifies_stderr_with_safe_recovery() {
    let parsed = parse_ssh_target_input("ubuntu@prod-box:2222", None, None).unwrap();
    let args = build_ssh_args(&parsed, "exec sh -s");
    for opt in HARDENED_SSH_OPTIONS.split_whitespace() {
        assert!(args.windows(2).any(|w| w == ["-o", opt]), "missing -o {opt}");
    }
    for pair in [["-p", "2222"], ["-l", "ubuntu"], ["--", "prod-box"]] {
        assert!(args.windows(2).any(|w| w == pair));
    }
    assert!(args.iter().all(|a| !a.to_ascii_lowercase().contains("stricthostkeychecking")));

    let plain = ParsedSshTarget { host: "prod-web".into(), user: None, port: None };
    let with_user = ParsedSshTarget { host: "prod-web".into(), user: Some("ubuntu".into()), port: Some(2222) };
    let cases = [
        (
            "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!",
            &plain,
            2222,
            SshPairErrorCode::HostKeyChanged,
            Some("ssh-keygen -R \"[10.0.0.5]:2222\""),
        ),
        (
            "Host key verification failed.\n",
            &with_user,
            2222,
            SshPairErrorCode::UnknownHostKey,
            Some("ssh -p 2222 -l ubuntu -- prod-web"),
        ),
        ("Permission denied (publickey).", &plain, 22, SshPairErrorCode::AuthRequired, Some("ssh -- prod-web")),
        ("Connection refused", &plain, 22, SshPairErrorCode::ConnectionFailed, None),
    ];
    for (stderr, tgt, port, exp_code, exp_rec) in cases {
        let (code, _, rec) = classify_ssh_stderr(stderr, SshPairErrorCode::InstallFailed, tgt, "10.0.0.5", port);
        assert_eq!((code, rec.as_deref()), (exp_code, exp_rec));
    }
    assert_eq!(format_recovery_keygen_command("10.0.0.5", 22).as_deref(), Some("ssh-keygen -R 10.0.0.5"));
    assert_eq!(format_recovery_keygen_command("evil;rm -rf /", 2222), None);
    assert_eq!(
        format_recovery_ssh_command(&ParsedSshTarget { host: "evil;id".into(), user: None, port: None }),
        None
    );
}

#[test]
fn validates_stage1_stage2_cli_errors_shell_syntax_and_confirmed_run_guards() {
    assert_eq!(
        check_stage2_stdout_for_cli_error(r#"{"error":"expired"}"#),
        Err(SshPairErrorCode::ActivationFailed)
    );
    assert_eq!(
        check_stage2_stdout_for_cli_error("x\n{\"error\":\"bad\"}\n"),
        Err(SshPairErrorCode::ActivationFailed)
    );
    assert_eq!(check_stage2_stdout_for_cli_error(r#"{"success":{"machineId":"cm_12345678"}}"#), Ok(()));

    let mut bad_sha = sample_manifest();
    bad_sha.manifest.daemon.sha256 = "not-hex".into();
    assert!(build_stage1_install_script(&bad_sha).is_err());
    bad_sha.manifest.daemon.sha256 = "A".repeat(64);
    assert!(build_stage1_install_script(&bad_sha).is_err());

    let crlf_norm = normalize_lf("set -eu\r\necho ok\r\n").unwrap();
    assert_eq!(crlf_norm, "set -eu\necho ok\n");
    assert!(normalize_lf("set -eu\recho ok\n").is_err());

    let (script, node_ver, daemon_ver) = build_stage1_install_script(&sample_manifest()).unwrap();
    assert!(!script.contains('\r'), "stage1 script must use LF line endings");
    for needle in [
        "unset NODE_OPTIONS NODE_PATH NODE_INSPECT",
        "NODE_STAGE=\"$TMP_WORK/node-stage\"",
        "SLOT_STAGE=\"$TMP_WORK/slot-stage\"",
        "''|.|*..*|*/*|-*|*[\\*\\?\\[]*)",
        "[ \"${HOME#/}\" != \"$HOME\" ]",
    ] {
        assert!(script.contains(needle), "missing {needle}");
    }
    let (prod, ws) = crate::app_origin::daemon_endpoints(false);
    let (dev, _) = crate::app_origin::daemon_endpoints(true);
    let s2 = build_stage2_remote_command(&node_ver, &daemon_ver, ManagedReleaseChannel::Stable, None, prod, ws)
        .unwrap();
    let s2_r = build_stage2_remote_command(
        &node_ver,
        &daemon_ver,
        ManagedReleaseChannel::Prerelease,
        Some("cm_abcdef123456"),
        prod,
        ws,
    )
    .unwrap();
    assert!(s2.contains("unset NODE_OPTIONS") && s2.contains("ALOOK_DAEMON_SLOT_ID=\"26.12.3002\""));
    assert!(s2_r.contains("daemon reconnect --id \"cm_abcdef123456\""));

    #[cfg(unix)]
    {
        for (sh, body) in [
            ("/bin/sh", crlf_norm.as_str()),
            ("/bin/sh", script.as_str()),
            ("/bin/sh", s2.as_str()),
            ("/bin/zsh", s2.as_str()),
            ("/bin/csh", s2.as_str()),
            ("/bin/sh", s2_r.as_str()),
            ("/bin/zsh", s2_r.as_str()),
            ("/bin/csh", s2_r.as_str()),
        ] {
            if std::path::Path::new(sh).exists() {
                let mut cmd = Command::new(sh);
                cmd.arg("-n");
                let r = run_cmd(cmd, Some(body));
                assert!(r.success, "{sh} -n failed: {}", r.stderr);
            }
        }
    }

    for bad in [
        "https://evil.example".into(),
        prod.replacen("https://", "http://", 1),
        format!("{prod}:8443"),
        format!("{prod}/api"),
        dev.into(),
        String::new(),
    ] {
        assert_eq!(
            resolve_trusted_activation_endpoints(Some(&bad), false),
            Err(SshPairErrorCode::UntrustedServerUrl)
        );
    }
    assert!(resolve_trusted_activation_endpoints(Some(prod), false).is_ok());
    assert!(resolve_trusted_activation_endpoints(Some(dev), true).is_ok());
    assert!(is_valid_cmt_machine_key("cmt_abcdefghijklmnopqrstuvwxyz012345"));
    assert!(!is_valid_cmt_machine_key("cmk_abcdefghijklmnopqrstuvwxyz012345"));

    let store = SshRemotePairState::default();
    let g1 = store.begin_prepare("r0");
    assert!(g1.is_some() && store.begin_prepare("r0").is_none());
    drop(g1);

    let now = Instant::now();
    let mk = |mid: Option<&str>, exp: Instant| ConfirmedSshRun {
        parsed: ParsedSshTarget { host: "box".into(), user: Some("ubuntu".into()), port: Some(22) },
        resolved_hostname: "10.0.0.1".into(),
        resolved_port: 22,
        machine_id: mid.map(str::to_string),
        channel: ManagedReleaseChannel::Stable,
        node_version: "22.24.0".into(),
        daemon_version: "26.12.3002".into(),
        expires_at: exp,
    };
    let gen0 = store.current_generation();
    store.clear_all();
    assert!(!store.insert_if_gen(gen0, "r-stale".into(), mk(None, now + CONFIRMED_RUN_TTL), now));
    assert!(store.take_at("r-stale", now).is_none());

    let gen1 = store.current_generation();
    assert!(store.insert_if_gen(gen1, "r1".into(), mk(Some("cm_abcdef123456"), now + CONFIRMED_RUN_TTL), now));
    assert_eq!(store.take_at("r1", now).unwrap().machine_id.as_deref(), Some("cm_abcdef123456"));
    assert!(store.take_at("r1", now).is_none());
    for i in 0..=MAX_CONFIRMED_RUNS {
        let exp = now + Duration::from_secs(60 + i as u64);
        assert!(store.insert_if_gen(gen1, format!("c-{i}"), mk(None, exp), now));
    }
    assert!(
        store.take_at("c-0", now).is_none() && store.take_at(&format!("c-{MAX_CONFIRMED_RUNS}"), now).is_some()
    );
}

#[cfg(unix)]
#[test]
fn commit_current_json_js_enforces_semver_downgrade_and_lock_eviction_invariants() {
    let Some(node) = find_test_node() else {
        return;
    };
    let script = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scripts/ssh-commit-current.js");
    let root = std::env::temp_dir().join(format!("alook-ssh-commit-r4-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let touch_old = |p: &std::path::Path| {
        assert!(Command::new("touch")
            .args(["-t", "202001010000", p.to_str().unwrap()])
            .status()
            .unwrap()
            .success());
    };
    let run_js = |slot: &str, min_sec: &str, ts: &str, to_ms: Option<&str>| {
        let mut cmd = Command::new(node);
        if let Some(t) = to_ms {
            cmd.env("ALOOK_SSH_LOCK_TIMEOUT_MS", t);
        }
        cmd.args([
            script.to_str().unwrap(),
            root.to_str().unwrap(),
            "22.24.0",
            slot,
            min_sec,
            ts,
            "2026-12-31T0Z",
        ]);
        run_cmd(cmd, None)
    };

    assert!(!run_js("26.012.3002", "26.12.2801", "2000", None).success);
    assert!(!run_js("26.12.3002-01", "26.12.2801", "2000", None).success);
    for bad in ["{corrupt", "null", r#"{"schemaVersion":2,"currentSlot":"26.12.2900"}"#] {
        std::fs::write(root.join("current.json"), bad).unwrap();
        assert!(!run_js("26.12.3002", "26.12.2801", "2500", None).success);
    }
    let prev = concat!(
        r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"26.12.3000","#,
        r#""minSecurityVersion":"26.12.2900","highestManifestTimestamp":2000,"updatedAt":"2026-12-30T0Z"}"#,
    );
    std::fs::write(root.join("current.json"), prev).unwrap();
    for (s, m, t) in [
        ("26.12.3002", "26.12.2900", "1999"),
        ("26.12.3002", "26.12.2899", "2001"),
        ("26.12.2950", "26.12.2900", "2001"),
    ] {
        assert!(!run_js(s, m, t, None).success);
    }
    let lock = root.join("current.lock");
    std::fs::write(
        &lock,
        format!(r#"{{"pid":{},"ownerToken":"live","acquiredAt":"2020-01-01"}}"#, std::process::id()),
    )
    .unwrap();
    touch_old(&lock);
    assert!(!run_js("26.12.3002", "26.12.2900", "2500", Some("200")).success && lock.exists());
    std::fs::remove_file(&lock).unwrap();

    std::fs::write(root.join("decoy"), "{}").unwrap();
    std::os::unix::fs::symlink(root.join("decoy"), &lock).unwrap();
    let t0 = Instant::now();
    assert!(!run_js("26.12.3002", "26.12.2900", "2500", None).success && t0.elapsed() < Duration::from_secs(3));
    std::fs::remove_file(&lock).unwrap();

    std::fs::write(&lock, r#"{"pid":999999,"ownerToken":"dead","acquiredAt":"2020-01-01"}"#).unwrap();
    assert!(!run_js("26.12.3002", "26.12.2900", "2500", Some("150")).success && lock.exists());
    touch_old(&lock);
    assert!(run_js("26.12.3002", "26.12.2900", "2500", None).success && !lock.exists());

    std::fs::write(&lock, "{corrupt-lock").unwrap();
    touch_old(&lock);
    assert!(run_js("26.12.3003", "26.12.2900", "2600", None).success && !lock.exists());
    let w: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(root.join("current.json")).unwrap()).unwrap();
    assert_eq!(w["currentSlot"], "26.12.3003");
    assert_eq!(w["previousSlot"], "26.12.3002");
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn stage1_executes_with_spaced_home_sha_fallback_reuse_and_cleans_staging_on_failure() {
    use std::os::unix::fs::PermissionsExt;
    let Some(real_node) = find_test_node() else {
        return;
    };
    let base = std::env::temp_dir().join(format!("alook-ssh-stage1-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let (home, bin, fix) = (base.join("alook test home"), base.join("bin"), base.join("fixtures"));
    let wf = |p: std::path::PathBuf, body: &str, exec: bool| {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, body).unwrap();
        if exec {
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    };
    let tar_gz = |out: &std::path::Path, dir: &std::path::Path, items: &[&str]| {
        let mut cmd = Command::new("tar");
        cmd.args(["-czf", out.to_str().unwrap(), "-C", dir.to_str().unwrap()]).args(items);
        assert!(cmd.status().unwrap().success());
    };
    std::fs::create_dir_all(&home).unwrap();
    let fake_node = format!(
        "#!/bin/sh\n[ \"${{1:-}}\" = \"--version\" ] && echo v22.24.0 && exit 0\n\
         exec \"{real_node}\" \"$@\"\n"
    );
    wf(fix.join("node-v22.24.0-linux-x64/bin/node"), &fake_node, true);
    let (node_tgz, daemon_tgz) = (fix.join("node.tar.gz"), fix.join("daemon.tar.gz"));
    tar_gz(&node_tgz, &fix, &["node-v22.24.0-linux-x64"]);

    let slot_src = fix.join("slot-src");
    wf(slot_src.join("package.json"), "{}", false);
    wf(slot_src.join("dist/assets/quickjs/package.json"), "{}", false);
    wf(slot_src.join("dist/cli/index.js"), "console.log('26.12.3002');\n", false);
    tar_gz(&daemon_tgz, &slot_src, &["package.json", "dist"]);

    wf(bin.join("uname"), "#!/bin/sh\n[ \"$1\" = \"-s\" ] && echo Linux || echo x86_64\n", true);
    let curl = format!(
        "#!/bin/sh\nout=''; url=''\nwhile [ $# -gt 0 ]; do\n\
         case \"$1\" in -o) out=\"$2\"; shift 2 ;; --) shift ;; *) url=\"$1\"; shift ;; esac\ndone\n\
         case \"$url\" in\n\
           *fail-dl*) exit 22 ;; *bad-sha*) printf x > \"$out\" ;;\n\
           *releases.alook.ai/node/*) printf bad > \"$out\" ;;\n\
           *nodejs.org/*) cp \"{}\" \"$out\" ;; *releases.alook.ai/daemon/*) cp \"{}\" \"$out\" ;;\n\
           *) exit 22 ;;\n\
         esac\n",
        node_tgz.display(),
        daemon_tgz.display(),
    );
    wf(bin.join("curl"), &curl, true);

    let mut verified = sample_manifest();
    verified.manifest.node_runtime.as_mut().unwrap().targets.get_mut("linux-x64").unwrap().sha256 =
        crate::managed_runtime::sha256_file_hex(&node_tgz).unwrap();
    verified.manifest.daemon.sha256 = crate::managed_runtime::sha256_file_hex(&daemon_tgz).unwrap();
    let (script, _, _) = build_stage1_install_script(&verified).unwrap();
    let path_env =
        format!("{}:{}", bin.display(), std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()));
    let run_s1 = |h: &std::path::Path, body: &str| {
        let mut sh = Command::new("/bin/sh");
        sh.arg("-s").env("HOME", h).env("PATH", &path_env);
        run_cmd(sh, Some(body))
    };

    assert!(!run_s1(std::path::Path::new("relative/home"), &script).success);
    let r1 = run_s1(&home, &script);
    assert!(r1.success && parse_stage1_marker(&r1.stdout) == Some(false), "{}", r1.stderr);
    let r2 = run_s1(&home, &script);
    assert!(r2.success && parse_stage1_marker(&r2.stdout) == Some(true), "{}", r2.stderr);

    let _ = std::fs::remove_dir_all(home.join(".alook/runtime/slots"));
    let dl_s = script
        .replace("releases.alook.ai/daemon/", "fail-dl.invalid/daemon/")
        .replace("github.com/alookai/", "fail-dl.invalid/");
    assert!(run_s1(&home, &dl_s).stderr.contains("ALOOK_SSH_ERR:download_failed"));
    let sha_s = script
        .replace("releases.alook.ai/daemon/", "bad-sha.invalid/daemon/")
        .replace("github.com/alookai/", "bad-sha.invalid/");
    assert!(run_s1(&home, &sha_s).stderr.contains("ALOOK_SSH_ERR:install_failed"));
    assert!(std::fs::read_dir(home.join(".alook/runtime/staging")).unwrap().next().is_none());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn all_three_ssh_commands_and_lifecycle_retire_are_wired() {
    let perms = include_str!("../permissions/desktop-commands.toml");
    let build = include_str!("../build.rs");
    let lib = include_str!("lib.rs");
    let coord = include_str!("daemon_coordinator.rs");
    for cmd in ["ssh_discover_hosts", "ssh_remote_pair_prepare", "ssh_remote_pair_activate"] {
        let q = format!("\"{cmd}\"");
        assert!(perms.contains(&q) && build.contains(&q) && lib.contains(cmd), "missing {cmd}");
    }
    assert!(!perms.contains("\"ssh_resolve_host\"") && !build.contains("\"ssh_resolve_host\""));
    assert!(lib.contains("ssh_remote_pair::retire(") && coord.contains("crate::ssh_remote_pair::retire("));
}
