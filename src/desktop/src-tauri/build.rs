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

fn main() {
    configure_apple_team_id();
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
        println!("cargo:rerun-if-changed=src/network_monitor_macos.m");
        println!("cargo:rustc-link-lib=framework=Network");
        cc::Build::new()
            .file("src/network_monitor_macos.m")
            .flag("-fobjc-arc")
            .compile("alook_network_monitor_macos");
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
            "desktop_set_active_account",
            "daemon_auto_pair_eligibility",
            "desktop_runtime_boot_listen",
            "desktop_runtime_boot_unlisten",
            "desktop_runtime_boot_status",
            "desktop_runtime_boot_retry",
            "daemon_local_bridge_status",
            "daemon_local_bridge_push_wakes",
            "daemon_local_bridge_reprobe_runtimes",
            "local_preview_open",
            "local_preview_close",
            "set_window_theme",
            "close_splashscreen",
            "desktop_clipboard_write_image",
            "desktop_system_idle_snapshot",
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
