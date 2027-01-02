use super::*;

fn test_staged(version: &str, path: PathBuf) -> StagedUpdate {
    StagedUpdate {
        version: version.to_string(),
        path,
        update: None,
    }
}

#[test]
fn schedule_and_timeout_constants_match_silent_updater_policy() {
    assert_eq!(AUTO_CHECK_INITIAL_DELAY, Duration::from_secs(30));
    assert_eq!(AUTO_CHECK_INTERVAL, Duration::from_secs(60 * 60));
    assert_eq!(WAKE_RECONNECT_DEBOUNCE, Duration::from_secs(15 * 60));
    assert_eq!(UPDATE_CHECK_TIMEOUT, Duration::from_secs(15));
    assert_eq!(UPDATE_DOWNLOAD_TIMEOUT, Duration::from_secs(10 * 60));
}

#[test]
fn wake_or_reconnect_check_honors_debounce_staged_and_in_progress_guards() {
    let t0 = Instant::now();
    assert!(should_trigger_wake_or_reconnect(
        None,
        t0,
        WAKE_RECONNECT_DEBOUNCE,
        false,
        false
    ));
    assert!(!should_trigger_wake_or_reconnect(
        Some(t0),
        t0 + Duration::from_secs(60),
        WAKE_RECONNECT_DEBOUNCE,
        false,
        false
    ));
    assert!(should_trigger_wake_or_reconnect(
        Some(t0),
        t0 + WAKE_RECONNECT_DEBOUNCE,
        WAKE_RECONNECT_DEBOUNCE,
        false,
        false
    ));
    assert!(!should_trigger_wake_or_reconnect(
        None,
        t0,
        WAKE_RECONNECT_DEBOUNCE,
        true,
        false
    ));
    assert!(!should_trigger_wake_or_reconnect(
        None,
        t0,
        WAKE_RECONNECT_DEBOUNCE,
        false,
        true
    ));
}

#[test]
fn staged_update_state_skips_same_version_and_prevents_double_take() {
    let dir = tempfile::tempdir().unwrap();
    let (path, tmp_path) = staged_artifact_paths_in(dir.path());
    write_staged_artifact(&path, &tmp_path, b"signed-archive-bytes").unwrap();

    let state = UpdaterState::default();
    assert!(!state.has_staged());
    assert!(!state.is_same_version_staged("2.0.0"));

    state.stage(test_staged("2.0.0", path.clone()));
    assert!(state.has_staged());
    assert!(state.is_same_version_staged("2.0.0"));
    assert!(!state.is_same_version_staged("2.1.0"));

    // Taking once clears the slot so restart cannot double-install on Exit.
    let taken = state.take_staged().unwrap();
    assert_eq!(taken.version, "2.0.0");
    assert!(!state.has_staged());
    assert!(state.take_staged().is_none());

    // Restoring on recoverable failure keeps staged state intact.
    state.restore_if_empty(taken);
    assert!(state.has_staged());

    // Missing file on disk invalidates staged skip check.
    fs::remove_file(&path).unwrap();
    assert!(!state.has_staged());
    assert!(!state.is_same_version_staged("2.0.0"));
}

#[test]
fn should_skip_download_requires_matching_version_and_existing_artifact() {
    assert!(!should_skip_download_for_staged(None, "2.0.0", true));
    assert!(!should_skip_download_for_staged(Some("1.9.0"), "2.0.0", true));
    assert!(!should_skip_download_for_staged(Some("2.0.0"), "2.0.0", false));
    assert!(should_skip_download_for_staged(Some("2.0.0"), "2.0.0", true));
}

#[test]
fn updater_state_wake_check_respects_mark_check_started_and_staged_slot() {
    let dir = tempfile::tempdir().unwrap();
    let (path, tmp_path) = staged_artifact_paths_in(dir.path());
    write_staged_artifact(&path, &tmp_path, b"payload").unwrap();

    let state = UpdaterState::default();
    let t0 = Instant::now();
    assert!(state.should_trigger_wake_check(t0, false));
    assert!(!state.should_trigger_wake_check(t0, true));

    state.mark_check_started(t0);
    assert!(!state.should_trigger_wake_check(t0 + Duration::from_secs(60), false));
    assert!(state.should_trigger_wake_check(t0 + WAKE_RECONNECT_DEBOUNCE, false));

    state.stage(test_staged("2.0.0", path));
    assert!(!state.should_trigger_wake_check(t0 + WAKE_RECONNECT_DEBOUNCE, false));
}

#[test]
fn updater_state_stage_replaces_older_version_and_restore_does_not_clobber() {
    let dir = tempfile::tempdir().unwrap();
    let (path, tmp_path) = staged_artifact_paths_in(dir.path());
    write_staged_artifact(&path, &tmp_path, b"payload").unwrap();

    let state = UpdaterState::default();
    state.stage(test_staged("2.0.0", path.clone()));
    state.stage(test_staged("2.1.0", path.clone()));
    assert!(state.is_same_version_staged("2.1.0"));
    assert!(!state.is_same_version_staged("2.0.0"));

    state.restore_if_empty(test_staged("1.9.0", path));
    assert!(state.is_same_version_staged("2.1.0"));
}

#[test]
fn write_staged_artifact_is_atomic_restrictive_and_cleaned_up() {
    let dir = tempfile::tempdir().unwrap();
    let (path, tmp_path) = staged_artifact_paths_in(dir.path());

    write_staged_artifact(&path, &tmp_path, b"first-payload").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"first-payload");
    assert!(!tmp_path.exists());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Overwriting replaces atomically with the newer payload.
    write_staged_artifact(&path, &tmp_path, b"second-payload").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"second-payload");
    assert!(!tmp_path.exists());

    cleanup_staged_artifacts_in(dir.path());
    assert!(!path.exists());
    assert!(!tmp_path.exists());
}

#[test]
fn write_staged_artifact_creates_nested_cache_dir_and_cleanup_removes_temp_files() {
    let dir = tempfile::tempdir().unwrap();
    let nested = dir.path().join("nested").join("cache");
    let (path, tmp_path) = staged_artifact_paths_in(&nested);
    assert_eq!(path, nested.join(STAGED_UPDATE_FILE));
    assert_eq!(tmp_path, nested.join(STAGED_UPDATE_TMP_FILE));

    write_staged_artifact(&path, &tmp_path, b"nested-bytes").unwrap();
    fs::write(&tmp_path, b"stale-temp").unwrap();
    assert!(path.is_file());
    assert!(tmp_path.is_file());

    cleanup_staged_artifacts_in(&nested);
    assert!(!path.exists());
    assert!(!tmp_path.exists());
}

#[test]
fn silent_quit_install_policy_avoids_interactive_auth_prompts() {
    assert!(can_install_silently_on_quit("windows", true, false, false));
    assert!(!can_install_silently_on_quit("windows", false, false, false));
    assert!(can_install_silently_on_quit("macos", false, true, false));
    assert!(!can_install_silently_on_quit("macos", false, false, false));
    assert!(can_install_silently_on_quit("linux", false, false, true));
    assert!(!can_install_silently_on_quit("linux", false, false, false));
    assert!(!can_install_silently_on_quit("freebsd", true, true, true));
}

#[test]
fn macos_bundle_path_and_writability_probe_validate_bundle_layout() {
    assert_eq!(
        macos_app_bundle_path(Path::new("/Applications/Alook.app/Contents/MacOS/Alook")),
        Some(PathBuf::from("/Applications/Alook.app"))
    );
    assert_eq!(
        macos_app_bundle_path(Path::new("/usr/local/bin/alook")),
        None
    );

    let dir = tempfile::tempdir().unwrap();
    let bundle = dir.path().join("Alook.app");
    fs::create_dir_all(&bundle).unwrap();
    assert!(is_macos_bundle_writable(&bundle));
}

#[test]
fn macos_bundle_path_rejects_non_app_and_missing_directories_are_not_writable() {
    assert_eq!(
        macos_app_bundle_path(Path::new("/Applications/Alook.dir/Contents/MacOS/Alook")),
        None
    );
    assert_eq!(
        macos_app_bundle_path(Path::new("/Applications/Alook.app/Contents/Helpers/Alook")),
        None
    );
    assert_eq!(macos_app_bundle_path(Path::new("/Alook")), None);

    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("Missing.app");
    assert!(!is_macos_bundle_writable(&missing));
}

#[test]
fn update_lock_releases_on_every_scope_exit() {
    let flag = AtomicBool::new(false);
    let guard = UpdateInProgressGuard::acquire(&flag).unwrap();
    assert!(flag.load(Ordering::SeqCst));
    assert!(UpdateInProgressGuard::acquire(&flag).is_none());
    drop(guard);
    assert!(!flag.load(Ordering::SeqCst));
    assert!(UpdateInProgressGuard::acquire(&flag).is_some());
}

#[test]
fn progress_is_stable_for_unknown_zero_and_oversized_totals() {
    assert_eq!(normalized_progress(10, None), 0.0);
    assert_eq!(normalized_progress(10, Some(0)), 0.0);
    assert_eq!(normalized_progress(50, Some(100)), 50.0);
    assert_eq!(normalized_progress(120, Some(100)), 100.0);
}

#[test]
fn menu_routes_checks_and_repository_through_the_app_handler() {
    assert_eq!(
        menu_action(CHECK_FOR_UPDATES_MENU_ID),
        Some(UpdateMenuAction::Check)
    );
    assert_eq!(
        menu_action(GITHUB_REPOSITORY_MENU_ID),
        Some(UpdateMenuAction::OpenRepository)
    );
    assert_eq!(menu_action("update"), None);
    assert_eq!(menu_action("unknown"), None);
}

#[cfg(debug_assertions)]
#[test]
fn debug_simulator_menu_actions_route_distinctly() {
    assert_eq!(
        menu_action(SIMULATE_AVAILABLE_MENU_ID),
        Some(UpdateMenuAction::SimulateAvailable)
    );
    assert_eq!(
        menu_action(SIMULATE_PROGRESS_MENU_ID),
        Some(UpdateMenuAction::SimulateProgress)
    );
    assert_eq!(
        menu_action(SIMULATE_COMPLETE_MENU_ID),
        Some(UpdateMenuAction::SimulateComplete)
    );
    assert_eq!(
        menu_action(SIMULATE_FAILURE_MENU_ID),
        Some(UpdateMenuAction::SimulateFailure)
    );
}

#[test]
fn labels_and_failure_copy_match_each_desktop_platform() {
    assert_eq!(DEFAULT_UPDATE_LABEL, "Check for Updates…");
    assert_eq!(RESTART_TO_UPDATE_LABEL, "Restart to Update");
    assert_eq!(
        update_install_failed_message("windows"),
        "Alook couldn’t install the update. Try again from the system tray."
    );
    assert_eq!(
        update_install_failed_message("macos"),
        "Alook couldn’t install the update. Try again from the Alook menu."
    );
    assert_eq!(
        update_install_failed_message("linux"),
        "Alook couldn’t install the update. Try again from the Help menu or system tray."
    );
}

#[test]
fn native_update_menu_uses_each_platform_convention() {
    assert_eq!(
        update_menu_layout("macos"),
        UpdateMenuLayout {
            location: UpdateMenuLocation::Application,
            repository_position: 1,
            check_position: 3,
            separator_position: 4,
            simulator_position: 5,
        }
    );
    for target_os in ["windows", "linux"] {
        assert_eq!(
            update_menu_layout(target_os),
            UpdateMenuLayout {
                location: UpdateMenuLocation::Help,
                repository_position: 1,
                check_position: 0,
                separator_position: 1,
                simulator_position: 1,
            }
        );
    }
}

#[test]
fn tauri_config_hardens_updater_and_windows_nsis_bundle() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    assert_eq!(
        config["plugins"]["updater"]["windows"]["installMode"].as_str(),
        Some("passive")
    );
    assert_eq!(
        config["plugins"]["updater"]["allowDowngrades"].as_bool(),
        Some(false)
    );
    assert_eq!(
        config["plugins"]["updater"]["requireSignedVersion"].as_bool(),
        Some(true)
    );
    let win_config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
    assert_eq!(win_config["bundle"]["targets"], serde_json::json!(["nsis"]));
    assert_eq!(
        win_config["bundle"]["windows"]["allowDowngrades"].as_bool(),
        Some(false)
    );
    assert_eq!(
        win_config["bundle"]["windows"]["nsis"]["installerHooks"].as_str(),
        Some("windows/hooks.nsh")
    );
}

#[test]
fn desktop_lifecycle_wires_quit_install_and_wake_reconnect_checks() {
    let lib_source = include_str!("lib.rs");
    let lifecycle_source = include_str!("window_lifecycle.rs");
    assert!(lib_source.contains("updater::UpdaterState::default()"));
    assert!(lib_source.contains("updater::install_staged_on_quit(app)"));
    assert_eq!(lib_source.matches("updater::handle_menu_event").count(), 1);
    assert!(
        lifecycle_source
            .matches("updater::trigger_wake_or_reconnect_check")
            .count()
            >= 2
    );
}

#[test]
fn background_updater_is_async_and_non_interruptive() {
    let full = include_str!("updater.rs");
    let prod = full.split("#[cfg(test)]").next().unwrap();
    assert!(prod.contains("tokio::time::sleep(AUTO_CHECK_INITIAL_DELAY).await"));
    assert!(prod.contains("tokio::time::sleep(AUTO_CHECK_INTERVAL).await"));
    assert!(prod.contains("update.restart_after_install(true)"));
    assert!(prod.contains("update.restart_after_install(false)"));
    assert!(!prod.contains("show_main_window"));
    assert!(!prod.contains("NotificationExt"));
    assert!(!prod.contains("download_and_install"));
}

#[test]
fn write_staged_artifact_removes_temp_file_when_rename_fails() {
    let dir = tempfile::tempdir().unwrap();
    let (path, tmp_path) = staged_artifact_paths_in(dir.path());
    fs::create_dir_all(path.join("nested")).unwrap();

    let err = write_staged_artifact(&path, &tmp_path, b"signed-bytes");
    assert!(err.is_err());
    assert!(!tmp_path.exists());
}

#[test]
fn manual_restart_and_quit_paths_use_explicit_timeout_deadlines() {
    let full = include_str!("updater.rs");
    let prod = full.split("#[cfg(test)]").next().unwrap();
    assert!(prod.matches(".timeout(UPDATE_CHECK_TIMEOUT)").count() >= 2);
    assert!(prod.contains("update.timeout = Some(UPDATE_DOWNLOAD_TIMEOUT)"));
    assert!(prod.contains("write_staged_artifact"));
    assert!(prod.contains("cleanup_stale_staged_artifacts"));
}
