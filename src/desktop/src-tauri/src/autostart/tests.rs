use super::*;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

fn env_from<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
    move |key| {
        pairs
            .iter()
            .find(|(name, _)| *name == key)
            .map(|(_, value)| OsString::from(value))
    }
}

#[test]
fn launch_arg_and_second_instance_classification() {
    assert!(!should_boot_silently_from_args(["alook-desktop"]));
    assert!(should_boot_silently_from_args([
        "alook-desktop",
        AUTOSTART_ARG
    ]));
    assert!(should_boot_silently_from_args([
        "alook-desktop",
        AUTOSTART_AGENT_ARG
    ]));
    assert!(!should_boot_silently_from_args([
        "alook-desktop",
        AUTOSTART_ARG,
        "ai.alook.desktop://notification/open?id=123",
    ]));
    assert!(!should_boot_silently_from_args([
        "alook-desktop",
        "AI.ALOOK.DESKTOP://auth/return",
        AUTOSTART_ARG,
    ]));

    assert!(is_agent_trampoline_args([
        "alook-desktop",
        AUTOSTART_AGENT_ARG
    ]));
    assert!(!is_agent_trampoline_args(["alook-desktop", AUTOSTART_ARG]));
    assert!(!is_agent_trampoline_args([AUTOSTART_AGENT_ARG]));

    let transformed = build_detached_child_args([
        "Contents/MacOS/alook-desktop",
        AUTOSTART_AGENT_ARG,
        "--extra",
        AUTOSTART_ARG,
    ]);
    assert_eq!(
        transformed,
        vec![OsString::from(AUTOSTART_ARG), OsString::from("--extra")]
    );
    assert!(!transformed
        .iter()
        .any(|arg| arg == OsStr::new(AUTOSTART_AGENT_ARG)));

    let normal_2nd = vec!["alook-desktop".to_string()];
    assert!(should_reveal_on_second_instance(&normal_2nd));

    let silent_2nd = vec!["alook-desktop".to_string(), AUTOSTART_ARG.to_string()];
    assert!(!should_reveal_on_second_instance(&silent_2nd));

    let agent_2nd = vec!["alook-desktop".to_string(), AUTOSTART_AGENT_ARG.to_string()];
    assert!(!should_reveal_on_second_instance(&agent_2nd));

    let deeplink_2nd = vec![
        "alook-desktop".to_string(),
        AUTOSTART_ARG.to_string(),
        "ai.alook.desktop://notification/open?id=abc".to_string(),
    ];
    assert!(should_reveal_on_second_instance(&deeplink_2nd));
}

#[test]
fn silent_boot_state_machine_tracks_first_reveal_and_abort_once() {
    let state = SilentBootState::new();
    state.init(true);
    assert!(state.is_requested());
    assert!(state.is_active());
    assert!(!state.has_main_ever_been_shown());

    assert!(state.mark_main_shown_first_time());
    assert!(!state.is_active());
    assert!(state.has_main_ever_been_shown());
    assert!(!state.mark_main_shown_first_time());

    state.init(true);
    state.abort();
    assert!(state.is_requested());
    assert!(!state.is_active());
    assert!(!state.has_main_ever_been_shown());
    assert!(state.mark_main_shown_first_time());
}

#[test]
fn macos_sm_status_mapping_and_bundled_plist_contract() {
    let not_reg = map_macos_sm_status(0).unwrap();
    assert!(not_reg.supported);
    assert!(!not_reg.enabled);
    assert!(!not_reg.requires_approval);
    assert!(!not_reg.disabled_by_system);
    assert!(not_reg.can_open_os_settings);

    let enabled = map_macos_sm_status(1).unwrap();
    assert!(enabled.supported && enabled.enabled && !enabled.requires_approval);

    let approval = map_macos_sm_status(2).unwrap();
    assert!(approval.supported);
    assert!(!approval.enabled);
    assert!(approval.requires_approval);
    assert!(approval.disabled_by_system);
    assert!(approval.can_open_os_settings);

    let not_found = map_macos_sm_status(3).unwrap();
    assert!(!not_found.supported);
    assert_eq!(
        not_found.unsupported_reason.as_deref(),
        Some("agent_plist_missing")
    );
    assert!(map_macos_sm_status(-1).is_none());

    assert_eq!(MACOS_AGENT_PLIST_NAME, "ai.alook.desktop.autostart.plist");
    let bundled_plist = include_str!("../../macos/ai.alook.desktop.autostart.plist");
    for required in [
        "<key>Label</key>",
        "<string>ai.alook.desktop.autostart</string>",
        "<key>BundleProgram</key>",
        "<string>Contents/MacOS/alook-desktop</string>",
        "<string>--autostart-agent</string>",
        "<key>RunAtLoad</key>",
        "<true/>",
        "<key>KeepAlive</key>",
        "<false/>",
        "<key>AbandonProcessGroup</key>",
        "<key>ProcessType</key>",
        "<string>Interactive</string>",
        "<key>LimitLoadToSessionType</key>",
        "<string>Aqua</string>",
    ] {
        assert!(
            bundled_plist.contains(required),
            "bundled plist missing {required}"
        );
    }

    let legacy = format_macos_legacy_launch_agent_plist(Path::new(
        "/Applications/Alook & Co.app/Contents/MacOS/alook-desktop",
    ))
    .unwrap();
    assert!(legacy.contains("/Applications/Alook &amp; Co.app/Contents/MacOS/alook-desktop"));
    assert!(legacy.contains("<string>--autostart-agent</string>"));
    assert!(legacy.contains("<key>AbandonProcessGroup</key>"));
    assert!(format_macos_legacy_launch_agent_plist(Path::new("")).is_err());
    assert!(format_macos_legacy_launch_agent_plist(Path::new("/bad\npath")).is_err());

    use crate::macos_app_install_core::LaunchLocation;
    let home = Path::new("/Home/alice");
    assert!(is_macos_bundle_location_allowed(
        &LaunchLocation::Applications,
        Path::new("/Applications/Alook.app"),
        Some(home),
    ));
    assert!(is_macos_bundle_location_allowed(
        &LaunchLocation::UserApplications,
        Path::new("/Home/alice/Applications/Alook.app"),
        Some(home),
    ));
    assert!(!is_macos_bundle_location_allowed(
        &LaunchLocation::Other,
        Path::new("/Home/alice/Downloads/Alook.app"),
        Some(home),
    ));
    assert!(!is_macos_bundle_location_allowed(
        &LaunchLocation::Translocated,
        Path::new("/private/var/folders/x/AppTranslocation/Alook.app"),
        Some(home),
    ));
    assert!(!is_macos_bundle_location_allowed(
        &LaunchLocation::MountedVolume {
            volume_root: PathBuf::from("/Volumes/Alook"),
        },
        Path::new("/Volumes/Alook/Alook.app"),
        Some(home),
    ));
}

#[test]
fn windows_run_command_and_startup_approved_decoding_and_refresh() {
    assert_eq!(
        WINDOWS_RUN_SUBKEY,
        r"Software\Microsoft\Windows\CurrentVersion\Run"
    );
    assert_eq!(
        WINDOWS_STARTUP_APPROVED_RUN_SUBKEY,
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
    );
    assert_eq!(WINDOWS_RUN_VALUE_NAME, "Alook");
    let cmd = format_windows_run_command(Path::new(
        r"\\?\C:\Users\Alice\AppData\Local\Programs\Alook\alook-desktop.exe",
    ))
    .unwrap();
    assert_eq!(
        cmd,
        r#""C:\Users\Alice\AppData\Local\Programs\Alook\alook-desktop.exe" --autostart"#
    );
    assert_eq!(
        parse_windows_run_executable(&cmd).as_deref(),
        Some(r"C:\Users\Alice\AppData\Local\Programs\Alook\alook-desktop.exe")
    );
    assert!(format_windows_run_command(Path::new("")).is_err());
    assert!(format_windows_run_command(Path::new(r#"C:\bad"quote\alook.exe"#)).is_err());

    assert_eq!(
        decode_windows_startup_approved(None),
        WindowsStartupApproval::NotPresent
    );
    assert_eq!(
        decode_windows_startup_approved(Some(&[0x03; 11])),
        WindowsStartupApproval::NotPresent
    );
    assert_eq!(
        decode_windows_startup_approved(Some(&WINDOWS_STARTUP_APPROVED_ENABLED_BYTES)),
        WindowsStartupApproval::Enabled
    );
    assert_eq!(
        decode_windows_startup_approved(Some(&[0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
        WindowsStartupApproval::Enabled
    );
    assert_eq!(
        decode_windows_startup_approved(Some(&[0x03, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8])),
        WindowsStartupApproval::Disabled
    );
    assert_eq!(
        decode_windows_startup_approved(Some(&[0x07, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
        WindowsStartupApproval::Disabled
    );

    let enabled_status = resolve_windows_autostart_status(
        true,
        Some(&cmd),
        WindowsStartupApproval::NotPresent,
        None,
    );
    assert!(enabled_status.supported && enabled_status.enabled && !enabled_status.disabled_by_system);

    let tm_disabled = resolve_windows_autostart_status(
        true,
        Some(&cmd),
        WindowsStartupApproval::Disabled,
        None,
    );
    assert!(tm_disabled.supported && !tm_disabled.enabled && tm_disabled.disabled_by_system);

    let off_status = resolve_windows_autostart_status(
        true,
        None,
        WindowsStartupApproval::Disabled,
        None,
    );
    assert!(off_status.supported && !off_status.enabled && !off_status.disabled_by_system);

    let old_cmd = r#""C:\Program Files\Alook\alook-desktop.exe" --autostart"#;
    assert!(windows_run_needs_path_refresh(
        Some(old_cmd),
        &cmd,
        WindowsStartupApproval::Enabled
    ));
    assert!(!windows_run_needs_path_refresh(
        Some(old_cmd),
        &cmd,
        WindowsStartupApproval::Disabled
    ));
    assert!(!windows_run_needs_path_refresh(
        Some(&cmd),
        &cmd,
        WindowsStartupApproval::Enabled
    ));
}

#[test]
fn linux_xdg_desktop_entry_appimage_escaping_and_de_toggle_sync() {
    assert_eq!(LINUX_DESKTOP_FILE_NAME, "ai.alook.desktop.desktop");
    let dir = resolve_linux_autostart_dir(&env_from(&[
        ("XDG_CONFIG_HOME", "/tmp/xdg-cfg"),
        ("HOME", "/home/alice"),
    ]));
    assert_eq!(dir, Some(PathBuf::from("/tmp/xdg-cfg/autostart")));

    let fallback = resolve_linux_autostart_dir(&env_from(&[
        ("XDG_CONFIG_HOME", "relative"),
        ("HOME", "/home/alice"),
    ]));
    assert_eq!(fallback, Some(PathBuf::from("/home/alice/.config/autostart")));
    assert_eq!(resolve_linux_autostart_dir(&env_from(&[])), None);

    assert!(is_ephemeral_appimage_mount(Path::new(
        "/tmp/.mount_AlookX123/usr/bin/alook-desktop"
    )));
    assert!(!is_ephemeral_appimage_mount(Path::new(
        "/usr/bin/alook-desktop"
    )));

    let appimage_path = PathBuf::from("/home/alice/Apps/Alook.AppImage");
    let resolved = resolve_linux_exec_path(
        Some(appimage_path.as_os_str()),
        Some(Path::new("/tmp/.mount_AlookX123/usr/bin/alook-desktop")),
        &|p| p == appimage_path,
    )
    .unwrap();
    assert_eq!(resolved, appimage_path);

    assert!(resolve_linux_exec_path(
        None,
        Some(Path::new("/tmp/.mount_AlookX123/usr/bin/alook-desktop")),
        &|_| true,
    )
    .is_err());

    let entry = format_linux_desktop_entry(Path::new(
        "/home/alice/My $Apps/Alook%1/alook-desktop",
    ))
    .unwrap();
    assert!(entry.contains(
        r#"Exec="/home/alice/My \$Apps/Alook%%1/alook-desktop" --autostart"#
    ));
    assert!(entry.contains("Hidden=false"));
    assert!(entry.contains("X-GNOME-Autostart-enabled=true"));

    let parsed_on = parse_linux_desktop_entry(&entry);
    assert!(parsed_on.enabled && !parsed_on.disabled_by_system);

    let hidden_entry = entry.replace("Hidden=false", "Hidden=true");
    let parsed_hidden = parse_linux_desktop_entry(&hidden_entry);
    assert!(!parsed_hidden.enabled && parsed_hidden.disabled_by_system);

    let gnome_off = entry.replace(
        "X-GNOME-Autostart-enabled=true",
        "X-GNOME-Autostart-enabled=false",
    );
    let parsed_gnome_off = parse_linux_desktop_entry(&gnome_off);
    assert!(!parsed_gnome_off.enabled && parsed_gnome_off.disabled_by_system);

    assert_eq!(
        decide_linux_tray_watchdog_step(true, false, false),
        LinuxTrayWatchdogDecision::KeepWaiting
    );
    assert_eq!(
        decide_linux_tray_watchdog_step(true, true, false),
        LinuxTrayWatchdogDecision::StaySilent
    );
    assert_eq!(
        decide_linux_tray_watchdog_step(false, false, true),
        LinuxTrayWatchdogDecision::StaySilent
    );
    assert_eq!(
        decide_linux_tray_watchdog_step(true, false, true),
        LinuxTrayWatchdogDecision::RevealMain
    );
}

#[cfg(unix)]
#[test]
fn atomic_0600_write_creates_and_replaces_securely() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("sub").join("entry.desktop");
    write_file_atomic_0600(&target, b"first").unwrap();
    let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    assert_eq!(std::fs::read(&target).unwrap(), b"first");

    write_file_atomic_0600(&target, b"second").unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"second");
}

#[cfg(target_os = "macos")]
#[test]
fn macos_detached_trampoline_survives_parent_group_sigterm() {
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    extern "C" {
        fn getpgid(pid: i32) -> i32;
        fn kill(pid: i32, sig: i32) -> i32;
        fn setpgid(pid: i32, pgid: i32) -> i32;
    }

    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-alook.sh");
    let receipt = dir.path().join("receipt.txt");
    let body = format!(
        "#!/bin/sh\nprintf '%s:%s\\n' \"$$\" \"$*\" > \"{}\"\nsleep 5\n",
        receipt.display()
    );
    std::fs::write(&script, body).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();

    // Simulate a launchd-owned agent process group that gets SIGTERM on unregister.
    let mut agent_stub = Command::new("/bin/sleep");
    agent_stub
        .arg("5")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        agent_stub.pre_exec(|| {
            if setpgid(0, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let mut agent_child = agent_stub.spawn().unwrap();
    let agent_pid = agent_child.id() as i32;

    let raw_args = vec![
        OsString::from("fake-alook"),
        OsString::from(AUTOSTART_AGENT_ARG),
    ];
    let child_pid = macos::spawn_detached_trampoline(&script, &raw_args).unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut contents = String::new();
    while Instant::now() < deadline {
        if let Ok(text) = std::fs::read_to_string(&receipt) {
            if !text.trim().is_empty() {
                contents = text;
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(
        contents.contains(AUTOSTART_ARG) && !contents.contains(AUTOSTART_AGENT_ARG),
        "detached child received unexpected args: {contents:?}"
    );

    let parent_pgid = unsafe { getpgid(std::process::id() as i32) };
    let child_pgid = unsafe { getpgid(child_pid as i32) };
    assert!(child_pgid > 0);
    assert_ne!(child_pgid, parent_pgid);
    assert_ne!(child_pgid, agent_pid);

    // Send SIGTERM to the simulated launchd agent process group and wait for it to exit.
    if agent_pid > 1 {
        unsafe {
            let _ = kill(-agent_pid, 15);
        }
    }
    let _ = agent_child.wait();

    // Detached GUI child must remain alive after agent process-group teardown.
    let alive = unsafe { kill(child_pid as i32, 0) };
    assert_eq!(alive, 0, "detached child exited unexpectedly");

    // Clean up our spawned test child.
    if child_pid > 1 {
        unsafe {
            let _ = kill(child_pid as i32, 15);
        }
    }
}

#[cfg(target_os = "macos")]
#[test]
#[allow(clippy::disallowed_methods)]
fn macos_objc_objects_link_under_nodefaultlibs_at_minimum_system_version() {
    use std::ffi::{c_char, c_void, CString};
    use std::process::Command;

    extern "C" {
        fn alook_macos_sm_agent_status(plist_name: *const c_char) -> i32;
        fn alook_macos_begin_silent_boot_activity() -> *mut c_void;
        fn alook_macos_end_silent_boot_activity(token: *mut c_void);
    }

    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let macos_conf_raw = std::fs::read_to_string(manifest_dir.join("tauri.macos.conf.json"))
        .expect("tauri.macos.conf.json must be readable");
    let macos_conf: serde_json::Value =
        serde_json::from_str(&macos_conf_raw).expect("tauri.macos.conf.json must be valid JSON");
    let min_version = macos_conf
        .get("bundle")
        .and_then(|b| b.get("macOS"))
        .and_then(|m| m.get("minimumSystemVersion"))
        .and_then(|v| v.as_str())
        .expect("bundle.macOS.minimumSystemVersion must be configured");
    let min_major: u32 = min_version
        .split('.')
        .next()
        .and_then(|part| part.parse().ok())
        .expect("bundle.macOS.minimumSystemVersion must start with a numeric major version");

    let mut objc_files: Vec<PathBuf> = std::fs::read_dir(manifest_dir.join("src"))
        .expect("src dir must be readable")
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            let ext = path.extension().and_then(|e| e.to_str())?;
            matches!(ext, "m" | "mm").then_some(path)
        })
        .collect();
    objc_files.sort();
    assert!(
        objc_files
            .iter()
            .any(|p| p.file_name() == Some(OsStr::new("autostart_macos.m"))),
        "expected autostart_macos.m in src/"
    );
    assert!(
        objc_files
            .iter()
            .any(|p| p.file_name() == Some(OsStr::new("network_monitor_macos.m"))),
        "expected network_monitor_macos.m in src/"
    );

    let cc = std::env::var_os("CC").unwrap_or_else(|| OsString::from("/usr/bin/cc"));
    let temp = tempfile::tempdir().expect("tempdir must be created");
    let mut obj_paths = Vec::with_capacity(objc_files.len());
    let min_flag = format!("-mmacosx-version-min={min_version}");

    for src in &objc_files {
        let stem = src.file_stem().and_then(|s| s.to_str()).unwrap();
        let obj = temp.path().join(format!("{stem}.o"));
        let compile = Command::new(&cc)
            .args([
                "-c",
                "-fobjc-arc",
                &min_flag,
                "-Werror=unguarded-availability-new",
            ])
            .arg(src)
            .arg("-o")
            .arg(&obj)
            .output()
            .expect("cc must execute");
        assert!(
            compile.status.success(),
            "failed compiling {} at {min_flag}:\n{}",
            src.display(),
            String::from_utf8_lossy(&compile.stderr)
        );

        let nm = Command::new("/usr/bin/nm")
            .arg("-m")
            .arg(&obj)
            .output()
            .expect("nm must execute");
        assert!(
            nm.status.success(),
            "nm failed for {}:\n{}",
            obj.display(),
            String::from_utf8_lossy(&nm.stderr)
        );
        let symbols = String::from_utf8_lossy(&nm.stdout);
        for forbidden in ["___isPlatformVersionAtLeast", "___isOSVersionAtLeast"] {
            assert!(
                !symbols.contains(forbidden),
                "{} emitted forbidden compiler-rt availability symbol {forbidden} at {min_flag}:\n{symbols}",
                src.display()
            );
        }
        if src.file_name() == Some(OsStr::new("autostart_macos.m")) {
            let sm_lines: Vec<&str> = symbols
                .lines()
                .filter(|line| line.contains("_OBJC_CLASS_$_SMAppService"))
                .collect();
            for line in sm_lines {
                if min_major < 13 {
                    assert!(
                        line.contains("weak external"),
                        "SMAppService class symbol must be weak external at {min_flag}, got: {line}"
                    );
                } else {
                    assert!(
                        line.contains("external") && !line.contains("weak external"),
                        "SMAppService class symbol must be external at {min_flag}, got: {line}"
                    );
                }
            }
        }
        obj_paths.push(obj);
    }

    let dylib = temp.path().join("objc_nodefaultlibs_probe.dylib");
    let link = Command::new(&cc)
        .args(["-dynamiclib", &min_flag, "-nodefaultlibs"])
        .args(&obj_paths)
        .args([
            "-framework",
            "Foundation",
            "-framework",
            "ServiceManagement",
            "-framework",
            "Network",
            "-framework",
            "CoreFoundation",
            "-lobjc",
            "-lSystem",
        ])
        .arg("-o")
        .arg(&dylib)
        .output()
        .expect("cc linker probe must execute");
    assert!(
        link.status.success(),
        "macOS ObjC objects failed -nodefaultlibs link at {min_flag}:\n{}",
        String::from_utf8_lossy(&link.stderr)
    );

    let empty = CString::new("").unwrap();
    assert_eq!(unsafe { alook_macos_sm_agent_status(empty.as_ptr()) }, 3);
    let plist = CString::new(MACOS_AGENT_PLIST_NAME).unwrap();
    let status = unsafe { alook_macos_sm_agent_status(plist.as_ptr()) };
    assert!(
        matches!(status, -1..=3),
        "unexpected SMAppService status code: {status}"
    );
    let token = unsafe { alook_macos_begin_silent_boot_activity() };
    assert!(!token.is_null(), "silent boot activity token must be non-null");
    unsafe {
        alook_macos_end_silent_boot_activity(token);
        alook_macos_end_silent_boot_activity(std::ptr::null_mut());
    }
}

#[test]
fn desktop_command_manifest_and_permissions_stay_in_sync() {
    let build_rs = include_str!("../../build.rs");
    let perms = include_str!("../../permissions/desktop-commands.toml");
    let lib_rs = include_str!("../lib.rs");
    for cmd in [
        "desktop_autostart_status",
        "desktop_autostart_set_enabled",
        "desktop_autostart_open_settings",
    ] {
        assert!(build_rs.contains(cmd), "build.rs missing {cmd}");
        assert!(perms.contains(cmd), "desktop-commands.toml missing {cmd}");
        assert!(lib_rs.contains(cmd), "lib.rs missing {cmd}");
    }
}
