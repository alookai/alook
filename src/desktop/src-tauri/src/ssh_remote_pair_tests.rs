use super::*;
use crate::daemon_manifest::{SignedDaemonManifest, VerifiedTrustedComment};
use crate::ssh_config::parse_ssh_target_input;
#[cfg(unix)]
use std::process::Command;

fn sample_manifest() -> VerifiedDaemonManifest {
    let (s1, sa) = ("1".repeat(64), "a".repeat(64));
    let raw = format!(
        r#"{{"schemaVersion":1,"channel":"stable","publishedAt":"2026-12-31T0Z","daemon":{{"version":"26.12.3002",
          "minSecurityVersion":"26.12.2801","tag":"daemon-v26.12.3002","url":"https://releases.alook.ai/d.tar.gz",
          "fallbackUrl":"https://github.com/alookai/alook/releases/download/d/d.tar.gz",
          "sigUrl":"https://releases.alook.ai/d.tar.gz.minisig","sha256":"{sa}","sizeBytes":4096}},
          "nodeRuntime":{{"version":"22.24.0","targets":{{"linux-x64":{{
            "url":"https://releases.alook.ai/node/n.tar.gz","fallbackUrl":"https://nodejs.org/dist/n.tar.gz",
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
    for (stderr, tgt, port, code, rec) in [
        (
            "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!",
            &plain,
            2222,
            E::HostKeyChanged,
            Some("ssh-keygen -R \"[10.0.0.5]:2222\""),
        ),
        (
            "Host key verification failed.\n",
            &with_user,
            2222,
            E::UnknownHostKey,
            Some("ssh -p 2222 -l ubuntu -- prod-web"),
        ),
        ("Permission denied (publickey).", &plain, 22, E::AuthRequired, Some("ssh -- prod-web")),
        ("Connection refused", &plain, 22, E::ConnectionFailed, None),
    ] {
        let (c, r) = classify_ssh_stderr(stderr, E::InstallFailed, tgt, "10.0.0.5", port);
        assert_eq!((c, r.as_deref()), (code, rec));
    }
    assert_eq!(format_recovery_keygen_command("10.0.0.5", 22).as_deref(), Some("ssh-keygen -R 10.0.0.5"));
    assert_eq!(format_recovery_keygen_command("evil;rm -rf /", 2222), None);
    let bad_t = ParsedSshTarget { host: "evil;id".into(), user: None, port: None };
    assert_eq!(format_recovery_ssh_command(&bad_t), None);
}

#[test]
fn validates_stage1_stage2_cli_errors_shell_syntax_and_confirmed_run_guards() {
    assert!(extract_cli_stdout_error(r#"{"error":"expired"}"#).is_some());
    assert!(extract_cli_stdout_error("x\n{\"error\":\"bad\"}\n").is_some());
    assert!(extract_cli_stdout_error(r#"{"success":{"machineId":"cm_12345678"}}"#).is_none());
    let mut bad_sha = sample_manifest();
    for sha in ["not-hex".into(), "A".repeat(64)] {
        bad_sha.manifest.daemon.sha256 = sha;
        assert!(build_stage1_install_script(&bad_sha).is_err());
    }
    let crlf_norm = normalize_lf("set -eu\r\necho ok\r\n").unwrap();
    assert_eq!(crlf_norm, "set -eu\necho ok\n");
    assert!(normalize_lf("set -eu\recho ok\n").is_err());
    let (script, nv, dv) = build_stage1_install_script(&sample_manifest()).unwrap();
    assert!(!script.contains('\r'));
    for needle in [
        "unset NODE_OPTIONS NODE_PATH NODE_INSPECT",
        "NODE_STAGE=\"$TMP_WORK/node-stage\"",
        "SLOT_STAGE=\"$TMP_WORK/slot-stage\"",
        "''|.|*..*|*/*|-*|*[\\*\\?\\[]*)",
        "[ \"${HOME#/}\" != \"$HOME\" ]",
        "[ ! -L \"$NODE_DIR/bin\" ]",
    ] {
        assert!(script.contains(needle), "missing {needle}");
    }
    let ((prod, ws), (dev, _)) =
        (crate::app_origin::daemon_endpoints(false), crate::app_origin::daemon_endpoints(true));
    let s2 = build_stage2_remote_command(&nv, &dv, ManagedReleaseChannel::Stable, None, prod, ws).unwrap();
    let s2_r = build_stage2_remote_command(
        &nv,
        &dv,
        ManagedReleaseChannel::Prerelease,
        Some("cm_abcdef123456"),
        prod,
        ws,
    )
    .unwrap();
    assert!(s2.contains("unset NODE_OPTIONS") && s2.contains("ALOOK_DAEMON_SLOT_ID=\"26.12.3002\""));
    assert!(s2_r.contains("daemon reconnect --id \"cm_abcdef123456\""));
    #[cfg(unix)]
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
    for bad in [
        "https://evil.example".into(),
        prod.replacen("https://", "http://", 1),
        format!("{prod}:8443"),
        format!("{prod}/api"),
        dev.into(),
        String::new(),
    ] {
        assert_eq!(resolve_trusted_activation_endpoints(Some(&bad), false), Err(E::UntrustedServerUrl));
    }
    assert!(resolve_trusted_activation_endpoints(Some(prod), false).is_ok());
    assert!(resolve_trusted_activation_endpoints(Some(dev), true).is_ok());

    let store = SshRemotePairState::default();
    let g1 = store.begin_busy(Some("r0"));
    assert!(g1.is_some() && store.begin_busy(None).is_none() && store.begin_busy(Some("r1")).is_none());
    drop(g1);
    let g2 = store.begin_busy(None);
    assert!(g2.is_some() && store.begin_busy(Some("r0")).is_none());
    drop(g2);

    let now = Instant::now();
    let mk = |mid: Option<&str>, exp: Instant| ConfirmedSshRun {
        parsed: ParsedSshTarget { host: "box".into(), user: Some("ubuntu".into()), port: Some(22) },
        resolved: ("10.0.0.1".into(), 22),
        machine_id: mid.map(str::to_string),
        channel: ManagedReleaseChannel::Stable,
        node_version: "22.24.0".into(),
        daemon_version: "26.12.3002".into(),
        expires_at: exp,
    };
    let gen0 = store.0.lock().unwrap().generation;
    store.clear_all();
    assert!(!store.insert_if_gen(gen0, "r-stale".into(), mk(None, now + CONFIRMED_RUN_TTL), now));
    assert_eq!(store.take_verified("r-stale", None, now).unwrap_err(), E::RunNotFound);
    let (gen1, m1) = (store.0.lock().unwrap().generation, Some("cm_abcdef123456"));
    assert!(store.insert_if_gen(gen1, "r1".into(), mk(m1, now + CONFIRMED_RUN_TTL), now));
    assert_eq!(store.take_verified("r1", m1, now).unwrap().machine_id.as_deref(), m1);
    assert_eq!(store.take_verified("r1", m1, now).unwrap_err(), E::RunNotFound);
    for (idx, (cm, rm)) in [
        (Some("cm_aaaaaaaaaaaa"), Some("cm_bbbbbbbbbbbb")),
        (Some("cm_aaaaaaaaaaaa"), None),
        (None, Some("cm_aaaaaaaaaaaa")),
    ]
    .into_iter()
    .enumerate()
    {
        let rid = format!("mm-{idx}");
        assert!(store.insert_if_gen(gen1, rid.clone(), mk(cm, now + CONFIRMED_RUN_TTL), now));
        assert_eq!(store.take_verified(&rid, rm, now).unwrap_err(), E::RunNotFound);
        assert_eq!(store.take_verified(&rid, cm, now).unwrap_err(), E::RunNotFound);
    }
    for i in 0..=MAX_CONFIRMED_RUNS {
        let exp = now + Duration::from_secs(60 + i as u64);
        assert!(store.insert_if_gen(gen1, format!("c-{i}"), mk(None, exp), now));
    }
    assert!(store.take_verified("c-0", None, now).is_err());
    assert!(store.take_verified(&format!("c-{MAX_CONFIRMED_RUNS}"), None, now).is_ok());
}

#[cfg(unix)]
#[test]
fn commit_current_json_js_enforces_semver_downgrade_and_lock_eviction_invariants() {
    let Some(node) = find_test_node() else { return };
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
    let run_js = |slot: &str, ms: &str, ts: &str, to: Option<&str>| {
        let mut c = Command::new(node);
        if let Some(t) = to {
            c.env("ALOOK_SSH_LOCK_TIMEOUT_MS", t);
        }
        c.args([script.to_str().unwrap(), root.to_str().unwrap(), "22.24.0", slot, ms, ts, "2026-12-31T0Z"]);
        run_cmd(c, None)
    };
    for bad_v in ["26.012.3002", "26.12.3002-01"] {
        assert!(!run_js(bad_v, "26.12.2801", "2000", None).success);
    }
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
    assert_eq!((w["currentSlot"].as_str(), w["previousSlot"].as_str()), (Some("26.12.3003"), Some("26.12.3002")));
    let _ = std::fs::remove_dir_all(&root);
}

#[cfg(unix)]
#[test]
fn stage1_executes_with_spaced_home_sha_fallback_reuse_and_cleans_staging_on_failure() {
    use std::os::unix::fs::PermissionsExt;
    let Some(real_node) = find_test_node() else { return };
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
        let mut c = Command::new("tar");
        c.args(["-czf", out.to_str().unwrap(), "-C", dir.to_str().unwrap()]).args(items);
        assert!(c.status().unwrap().success());
    };
    std::fs::create_dir_all(&home).unwrap();
    let fake_node = format!(
        "#!/bin/sh\n[ \"${{1:-}}\" = \"--version\" ] && echo v22.24.0 && exit 0\nexec \"{real_node}\" \"$@\"\n"
    );
    wf(fix.join("node-v22.24.0-linux-x64/bin/node"), &fake_node, true);
    let (node_tgz, daemon_tgz, slot_src) =
        (fix.join("node.tar.gz"), fix.join("daemon.tar.gz"), fix.join("slot-src"));
    tar_gz(&node_tgz, &fix, &["node-v22.24.0-linux-x64"]);
    for (rel, body) in [
        ("package.json", "{}"),
        ("dist/assets/quickjs/package.json", "{}"),
        ("dist/cli/index.js", "console.log('26.12.3002');\n"),
    ] {
        wf(slot_src.join(rel), body, false);
    }
    tar_gz(&daemon_tgz, &slot_src, &["package.json", "dist"]);
    wf(bin.join("uname"), "#!/bin/sh\n[ \"$1\" = \"-s\" ] && echo Linux || echo x86_64\n", true);
    let curl = format!(
        "#!/bin/sh\nout=''; url=''\nwhile [ $# -gt 0 ]; do\n\
         case \"$1\" in -o) out=\"$2\"; shift 2 ;; --) shift ;; *) url=\"$1\"; shift ;; esac\ndone\n\
         case \"$url\" in\n  *fail-dl*) exit 22 ;; *bad-sha*) printf x > \"$out\" ;;\n\
           *releases.alook.ai/node/*) printf bad > \"$out\" ;;\n\
           *nodejs.org/*) cp \"{}\" \"$out\" ;; *releases.alook.ai/d.tar.gz*) cp \"{}\" \"$out\" ;; *) exit 22 ;;\n\
         esac\n",
        node_tgz.display(), daemon_tgz.display(),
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
    let (r1, r2) = (run_s1(&home, &script), run_s1(&home, &script));
    assert!(r1.success && r1.stdout.contains(STAGE1_OK_MARKER) && !r1.stdout.contains(STAGE1_REUSED_MARKER));
    assert!(r2.success && r2.stdout.contains(STAGE1_OK_MARKER) && r2.stdout.contains(STAGE1_REUSED_MARKER));
    let _ = std::fs::remove_dir_all(home.join(".alook/runtime/slots"));
    for (host, marker) in
        [("fail-dl.invalid", "ALOOK_SSH_ERR:download_failed"), ("bad-sha.invalid", "ALOOK_SSH_ERR:install_failed")]
    {
        let s = script
            .replace("releases.alook.ai/d.tar.gz", &format!("{host}/d.tar.gz"))
            .replace("github.com/alookai/", &format!("{host}/"));
        assert!(run_s1(&home, &s).stderr.contains(marker));
    }
    assert!(std::fs::read_dir(home.join(".alook/runtime/staging")).unwrap().next().is_none());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn all_three_ssh_commands_and_lifecycle_retire_are_wired() {
    let (perms, build, lib, coord) = (
        include_str!("../permissions/desktop-commands.toml"),
        include_str!("../build.rs"),
        include_str!("lib.rs"),
        include_str!("daemon_coordinator.rs"),
    );
    for cmd in ["ssh_discover_hosts", "ssh_remote_pair_prepare", "ssh_remote_pair_activate"] {
        let q = format!("\"{cmd}\"");
        assert!(perms.contains(&q) && build.contains(&q) && lib.contains(cmd), "missing {cmd}");
    }
    assert!(!perms.contains("\"ssh_resolve_host\"") && !build.contains("\"ssh_resolve_host\""));
    assert!(lib.contains("ssh_remote_pair::retire(") && coord.contains("crate::ssh_remote_pair::retire("));
}
