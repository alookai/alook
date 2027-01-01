fn is_valid_apple_team_id(value: &str) -> bool {
    value.len() == 10
        && value
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
}

fn configure_apple_team_id() {
    println!("cargo:rerun-if-env-changed=APPLE_TEAM_ID");
    println!("cargo:rerun-if-env-changed=ALOOK_REQUIRE_APPLE_TEAM_ID");

    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let require_team_id = std::env::var("ALOOK_REQUIRE_APPLE_TEAM_ID")
        .ok()
        .is_some_and(|raw| raw.trim() == "1");
    let raw_team_id = std::env::var("APPLE_TEAM_ID").unwrap_or_default();
    let team_id = raw_team_id.trim();

    if target_os == "macos" {
        if require_team_id && !is_valid_apple_team_id(team_id) {
            panic!(
                "APPLE_TEAM_ID must be a valid 10-character uppercase alphanumeric ID when ALOOK_REQUIRE_APPLE_TEAM_ID=1"
            );
        }
        if !team_id.is_empty() && !is_valid_apple_team_id(team_id) {
            panic!("APPLE_TEAM_ID must be a valid 10-character uppercase alphanumeric ID");
        }
        println!("cargo:rustc-env=ALOOK_APPLE_TEAM_ID={team_id}");
    } else {
        println!("cargo:rustc-env=ALOOK_APPLE_TEAM_ID=");
    }
}

const LOCAL_RECOVERY_CAPABILITY_ALLOWLIST: &[&str] = &[
    "native-caption",
    "native-geometry",
    "native-geometry-windows",
];

fn validate_manifest_contracts() {
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=capabilities");

    let config_raw =
        std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json must be readable");
    let config: serde_json::Value =
        serde_json::from_str(&config_raw).expect("tauri.conf.json must be valid JSON");

    assert_eq!(
        config.get("identifier").and_then(|v| v.as_str()),
        Some("ai.alook.desktop"),
        "tauri.conf.json identifier must remain ai.alook.desktop"
    );
    assert_eq!(
        config
            .get("build")
            .and_then(|b| b.get("frontendDist"))
            .and_then(|v| v.as_str()),
        Some("alook-recovery://localhost/bootstrap"),
        "tauri.conf.json frontendDist must remain alook-recovery://localhost/bootstrap"
    );

    let app = config
        .get("app")
        .expect("tauri.conf.json must define app configuration");
    assert_eq!(
        app.get("macOSPrivateApi").and_then(|v| v.as_bool()),
        Some(false),
        "tauri.conf.json must set app.macOSPrivateApi = false"
    );

    let main_window = app
        .get("windows")
        .and_then(|w| w.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|w| w.get("label").and_then(|l| l.as_str()) == Some("main"))
        })
        .expect("tauri.conf.json must define main window");
    assert_eq!(
        main_window
            .get("dragDropEnabled")
            .and_then(|v| v.as_bool()),
        Some(false),
        "main window must set dragDropEnabled = false"
    );
    assert_eq!(
        main_window.get("visible").and_then(|v| v.as_bool()),
        Some(false),
        "main window must start with visible = false"
    );

    let security = app
        .get("security")
        .expect("tauri.conf.json must define app.security");
    let csp = security
        .get("csp")
        .and_then(|v| v.as_str())
        .expect("tauri.conf.json must define non-null app.security.csp");
    for required in [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
    ] {
        assert!(
            csp.contains(required),
            "app.security.csp missing required directive: {required}"
        );
    }
    for forbidden in ["'unsafe-inline'", "'unsafe-eval'", "*"] {
        assert!(
            !csp.contains(forbidden),
            "app.security.csp must not contain {forbidden}"
        );
    }

    let mut caps_by_id = std::collections::HashMap::<String, (String, serde_json::Value)>::new();
    for entry in std::fs::read_dir("capabilities").expect("capabilities dir must be readable") {
        let entry = entry.expect("capability entry must be readable");
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.ends_with(".json") {
            continue;
        }
        println!("cargo:rerun-if-changed=capabilities/{name}");
        if name.ends_with("-dev.json") {
            continue;
        }
        let raw = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("failed reading capability {name}: {e}"));
        let parsed: serde_json::Value = serde_json::from_str(&raw)
            .unwrap_or_else(|e| panic!("invalid JSON in capability {name}: {e}"));
        let id = parsed
            .get("identifier")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| panic!("capability {name} missing identifier"))
            .to_owned();
        caps_by_id.insert(id, (name.to_owned(), parsed));
    }

    let prod_caps = security
        .get("capabilities")
        .and_then(|c| c.as_array())
        .expect("app.security.capabilities must be an array");
    for cap_id_val in prod_caps {
        let cap_id = cap_id_val
            .as_str()
            .expect("production capabilities must be identifier strings");
        let (file_name, cap) = caps_by_id
            .get(cap_id)
            .unwrap_or_else(|| panic!("production capability {cap_id} not found in capabilities/"));
        let local = cap.get("local").and_then(|v| v.as_bool()).unwrap_or(true);
        if local {
            assert!(
                LOCAL_RECOVERY_CAPABILITY_ALLOWLIST.contains(&cap_id),
                "production capability {cap_id} ({file_name}) must set local = false"
            );
        }
        let serialized = serde_json::to_string(cap).unwrap();
        for forbidden in [
            "http://localhost",
            "http://127.0.0.1",
            "shell:",
            "opener:default",
            "opener:allow-default-urls",
            "opener:allow-open-path",
            "opener:allow-reveal-item-in-dir",
            "file:",
            "javascript:",
        ] {
            assert!(
                !serialized.contains(forbidden),
                "production capability {cap_id} ({file_name}) must not contain {forbidden}"
            );
        }
    }
}

fn read_macos_minimum_system_version() -> String {
    println!("cargo:rerun-if-changed=tauri.macos.conf.json");
    let raw = std::fs::read_to_string("tauri.macos.conf.json")
        .expect("tauri.macos.conf.json must be readable");
    let config: serde_json::Value =
        serde_json::from_str(&raw).expect("tauri.macos.conf.json must be valid JSON");
    let version = config
        .get("bundle")
        .and_then(|b| b.get("macOS"))
        .and_then(|m| m.get("minimumSystemVersion"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .expect("tauri.macos.conf.json must define bundle.macOS.minimumSystemVersion");
    assert!(
        version.bytes().all(|b| b.is_ascii_digit() || b == b'.') && version.contains('.'),
        "tauri.macos.conf.json bundle.macOS.minimumSystemVersion must be a numeric version, got: {version}"
    );
    version.to_owned()
}

fn main() {
    configure_apple_team_id();
    validate_manifest_contracts();
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("ios") {
        println!("cargo:rerun-if-changed=src/startup_log_ios.c");
        let ios_minimum =
            std::env::var("IPHONEOS_DEPLOYMENT_TARGET").unwrap_or_else(|_| "15.0".to_owned());
        cc::Build::new()
            .env("IPHONEOS_DEPLOYMENT_TARGET", ios_minimum)
            .file("src/startup_log_ios.c")
            .compile("alook_startup_log_ios");
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
        println!("cargo:rerun-if-changed=src/network_monitor_macos.m");
        println!("cargo:rerun-if-changed=src/autostart_macos.m");
        println!("cargo:rerun-if-changed=macos/ai.alook.desktop.autostart.plist");
        println!("cargo:rustc-link-lib=framework=Network");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        let configured_minimum = read_macos_minimum_system_version();
        let macos_minimum = std::env::var("MACOSX_DEPLOYMENT_TARGET")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty())
            .unwrap_or(configured_minimum);
        cc::Build::new()
            .env("MACOSX_DEPLOYMENT_TARGET", &macos_minimum)
            .file("src/network_monitor_macos.m")
            .flag("-fobjc-arc")
            .flag("-Werror=unguarded-availability-new")
            .compile("alook_network_monitor_macos");
        cc::Build::new()
            .env("MACOSX_DEPLOYMENT_TARGET", &macos_minimum)
            .file("src/autostart_macos.m")
            .flag("-fobjc-arc")
            .flag("-Werror=unguarded-availability-new")
            .compile("alook_autostart_macos");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "file_save_begin",
            "file_save_write_chunk",
            "file_save_commit",
            "file_save_commit_action",
            "file_save_cancel",
            "mobile_transfer_capabilities",
            "mobile_share_out_text",
            "mobile_share_in_listen",
            "mobile_share_in_unlisten",
            "mobile_share_in_peek",
            "mobile_share_in_read_chunk",
            "mobile_share_in_ack",
            "mobile_share_in_discard",
            "mobile_share_in_discard_all",
            "mobile_handoff_listen",
            "mobile_handoff_unlisten",
            "mobile_handoff_take_token",
            "daemon_runtime_capability",
            "daemon_local_machines",
            "daemon_start_local",
            "daemon_cleanup_deleted_local_machine",
            "daemon_pair",
            "ssh_discover_hosts",
            "ssh_remote_pair_prepare",
            "ssh_remote_pair_activate",
            "desktop_set_active_account",
            "daemon_auto_pair_eligibility",
            "desktop_runtime_boot_listen",
            "desktop_runtime_boot_unlisten",
            "desktop_runtime_boot_status",
            "desktop_runtime_boot_retry",
            "daemon_local_bridge_status",
            "daemon_local_bridge_push_wakes",
            "daemon_local_bridge_reprobe_runtimes",
            "owner_security_blocks_list",
            "owner_security_blocks_clear",
            "owner_auth_get_state",
            "owner_auth_sign",
            "owner_auth_pairing",
            "owner_auth_stage_qr_device",
            "owner_auth_commit_qr_device",
            "owner_auth_discard_qr_device",
            "owner_auth_sync_local_daemon",
            "local_preview_open",
            "local_preview_close",
            "set_window_theme",
            "set_unread_badge",
            "close_splashscreen",
            "desktop_autostart_status",
            "desktop_autostart_set_enabled",
            "desktop_autostart_open_settings",
            "desktop_clipboard_write_image",
            "desktop_system_idle_snapshot",
            "computer_permissions_status",
            "computer_permissions_open_settings",
            "computer_permissions_reset",
            "desktop_tab_close_listen",
            "desktop_tab_close_unlisten",
            "desktop_window_set_maximize_rect",
            "desktop_zoom_shortcut",
            "native_geometry_snapshot",
            "desktop_system_notification_show",
            "desktop_system_notification_listen",
            "desktop_system_notification_peek_activation",
            "desktop_system_notification_ack_activation",
            "desktop_system_notification_dismiss",
            "desktop_system_notification_dismiss_conversation",
            "desktop_system_notification_clear_viewer",
            "desktop_system_notification_unlisten",
            "mobile_share_image_copy",
            "mobile_share_image_save",
            "mobile_system_notification_check_permission",
            "mobile_system_notification_request_permission",
            "mobile_system_notification_snapshot",
            "mobile_system_notification_acknowledge_registration",
            "mobile_system_notification_peek_activation",
            "mobile_system_notification_ack_activation",
            "mobile_system_notification_dismiss",
            "mobile_system_notification_dismiss_conversation",
            "mobile_system_notification_clear_viewer",
            "mobile_system_notification_listen",
            "mobile_system_notification_unlisten",
            "trigger_mobile_haptic",
            "window_lifecycle_listen",
            "window_lifecycle_unlisten",
            "native_oauth_snapshot",
            "native_oauth_listen",
            "native_oauth_unlisten",
            "native_oauth_prepare",
            "native_oauth_open_start",
            "native_oauth_pending_exchange",
            "native_oauth_reject_candidate",
            "native_oauth_finish",
            "native_oauth_cancel",
        ]),
    ))
    .expect("failed to build application permissions");
}
