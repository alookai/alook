#![cfg_attr(test, allow(clippy::disallowed_methods))]
mod app_origin;
#[cfg(desktop)]
pub mod autostart;
mod commands;
mod current_listener;
#[cfg(all(desktop, target_os = "macos"))]
mod computer_helper_stage;
#[cfg(desktop)]
mod computer_permissions;
#[cfg(desktop)]
mod daemon_commands;
#[cfg(desktop)]
mod daemon_coordinator;
#[cfg(desktop)]
mod daemon_local_machines;
#[cfg(desktop)]
mod daemon_pid_liveness;
#[cfg(desktop)]
mod daemon_manifest;
#[cfg(desktop)]
mod daemon_pair_guard;
#[cfg(desktop)]
mod external_daemon;
#[cfg(desktop)]
mod managed_runtime;
#[cfg(any(desktop, test))]
mod desktop_chrome;
#[cfg(desktop)]
mod desktop_clipboard;
#[cfg(desktop)]
mod desktop_idle;
#[cfg(desktop)]
mod desktop_network_monitor;
#[cfg(any(target_os = "linux", test))]
mod linux_dbus;
#[cfg(desktop)]
pub mod linux_dmabuf;
#[cfg(desktop)]
mod local_bridge;
#[cfg(desktop)]
mod local_preview_proxy;
#[cfg(desktop)]
mod owner_auth;
mod file_save;
#[cfg(desktop)]
mod file_save_journal;
mod file_save_runtime;
mod ipc_error;
mod ipc_image_payload;

use tauri::Manager;

#[cfg(any(mobile, test))]
mod mobile_handoff_link;
#[cfg(mobile)]
mod mobile_handoff_link_runtime;
#[cfg(any(mobile, test))]
mod mobile_haptics;
#[cfg(any(mobile, test))]
mod mobile_owner_auth_runtime;
#[cfg(any(mobile, test))]
mod mobile_share_image;
#[cfg(mobile)]
mod mobile_share_image_runtime;
#[cfg(any(mobile, test))]
mod mobile_system_notification;
#[cfg(mobile)]
mod mobile_system_notification_runtime;
#[cfg(any(mobile, test))]
mod share_intake;
#[cfg(mobile)]
mod share_intake_runtime;
mod native_command_guard;
mod native_geometry;
mod native_oauth;
mod native_oauth_runtime;
mod native_telemetry;
#[cfg(all(debug_assertions, any(target_os = "macos", target_os = "ios", target_os = "linux")))]
mod public_probe_input;
#[cfg(any(windows, test))]
mod startup_assets;
mod startup_log;
#[cfg(desktop)]
mod ssh_config;
#[cfg(desktop)]
mod ssh_remote_pair;
#[cfg(desktop)]
mod system_notifications;
mod unread_badge;
mod webview_recovery;
mod window_lifecycle;
#[cfg(desktop)]
mod window_state;
#[cfg(windows)]
mod windows_chrome;
#[cfg(any(windows, test))]
mod windows_chrome_core;
#[cfg(windows)]
mod windows_startup;
#[cfg(any(windows, test))]
mod windows_startup_state;

#[cfg(desktop)]
mod updater;
#[cfg(desktop)]
mod updater_error;

#[cfg(desktop)]
mod zoom;

#[cfg(target_os = "macos")]
mod macos_app_install;
#[cfg(any(target_os = "macos", test))]
mod macos_app_install_core;
#[cfg(target_os = "macos")]
mod macos_single_instance;
#[cfg(target_os = "macos")]
mod macos_window;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    startup_log::mark(startup_log::Phase::RustEntry);
    native_telemetry::install_panic_hook();
    #[cfg(desktop)]
    autostart::init_launch_mode();

    let builder = webview_recovery::register_protocol(tauri::Builder::default());
    #[cfg(all(desktop, not(target_os = "macos")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        system_notifications::intake_args(app, &args);
        if autostart::should_reveal_on_second_instance(&args) {
            commands::show_main_window(app);
        }
    }));
    #[cfg(target_os = "macos")]
    let builder = builder
        .plugin(macos_app_install::init())
        .plugin(macos_single_instance::init(|app, args, _cwd| {
            system_notifications::intake_args(app, &args);
            if autostart::should_reveal_on_second_instance(&args) {
                commands::show_main_window(app);
            }
        }));
    let builder = builder
        .manage(file_save_runtime::FileSaveState::default())
        .manage(window_lifecycle::WindowLifecycleState::default())
        .append_invoke_initialization_script(native_command_guard::MAIN_FRAME_IPC_GUARD_SCRIPT)
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(native_geometry::init());

    #[cfg(desktop)]
    {
        let builder = builder
            .manage(zoom::ZoomState::default())
            .manage(desktop_chrome::DesktopChromeState::default())
            .manage(updater::UpdaterState::default())
            .manage(daemon_coordinator::DaemonCoordinatorState::default())
            .manage(ssh_remote_pair::SshRemotePairState::default())
            .manage(local_preview_proxy::LocalPreviewProxyState::new())
            .append_invoke_initialization_script(zoom::shortcut_script(std::env::consts::OS))
            .plugin(tauri_plugin_notification::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_clipboard_manager::init())
            .menu(|handle| {
                let menu = updater::build_app_menu(handle)?;
                zoom::extend_app_menu(handle, &menu)?;
                #[cfg(any(target_os = "macos", target_os = "linux"))]
                desktop_chrome::extend_app_menu(handle, &menu)?;
                Ok(menu)
            })
            .on_menu_event(|app, event| {
                let id = event.id().as_ref();
                match zoom::handle_menu_event(app, id) {
                    Ok(true) => {}
                    Ok(false) => {
                        if !desktop_chrome::handle_menu_event(app, id)
                            && !webview_recovery::handle_menu_event(app, id)
                        {
                            updater::handle_menu_event(app, id);
                        }
                    }
                    Err(error) => eprintln!("desktop zoom failed: {error}"),
                }
            });
        run_desktop(builder);
    }

    #[cfg(not(desktop))]
    run_mobile(builder);
}

#[cfg(not(desktop))]
fn run_mobile(mut builder: tauri::Builder<tauri::Wry>) {
    builder = builder
        .manage(mobile_handoff_link_runtime::MobileHandoffLinkState::default())
        .manage(mobile_share_image::MobileShareImageState::default())
        .manage(share_intake_runtime::ShareInState::default())
        .manage(mobile_system_notification_runtime::MobilePushListenerState::default())
        .plugin(tauri_plugin_file_save::init())
        .plugin(tauri_plugin_mobile_push::init());
    let mobile_handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
        file_save_runtime::file_save_begin,
        file_save_runtime::file_save_write_chunk,
        file_save_runtime::file_save_commit,
        file_save_runtime::file_save_commit_action,
        file_save_runtime::file_save_cancel,
        file_save_runtime::mobile_transfer_capabilities,
        file_save_runtime::mobile_share_out_text,
        share_intake_runtime::mobile_share_in_listen,
        share_intake_runtime::mobile_share_in_unlisten,
        share_intake_runtime::mobile_share_in_peek,
        share_intake_runtime::mobile_share_in_read_chunk,
        share_intake_runtime::mobile_share_in_ack,
        share_intake_runtime::mobile_share_in_discard,
        share_intake_runtime::mobile_share_in_discard_all,
        mobile_handoff_link_runtime::mobile_handoff_listen,
        mobile_handoff_link_runtime::mobile_handoff_unlisten,
        mobile_handoff_link_runtime::mobile_handoff_take_token,
        mobile_share_image_runtime::mobile_share_image_copy,
        mobile_share_image_runtime::mobile_share_image_save,
        mobile_system_notification_runtime::mobile_system_notification_check_permission,
        mobile_system_notification_runtime::mobile_system_notification_request_permission,
        mobile_system_notification_runtime::mobile_system_notification_snapshot,
        mobile_system_notification_runtime::mobile_system_notification_acknowledge_registration,
        mobile_system_notification_runtime::mobile_system_notification_peek_activation,
        mobile_system_notification_runtime::mobile_system_notification_ack_activation,
        mobile_system_notification_runtime::mobile_system_notification_dismiss,
        mobile_system_notification_runtime::mobile_system_notification_dismiss_conversation,
        mobile_system_notification_runtime::mobile_system_notification_clear_viewer,
        mobile_system_notification_runtime::mobile_system_notification_listen,
        mobile_system_notification_runtime::mobile_system_notification_unlisten,
        mobile_system_notification_runtime::mobile_direct_reply_set_token,
        mobile_system_notification_runtime::mobile_direct_reply_clear_token,
        mobile_owner_auth_runtime::mobile_owner_auth,
        mobile_system_notification_runtime::mobile_live_status_sync,
        mobile_system_notification_runtime::mobile_live_status_cache_avatar,
        mobile_system_notification_runtime::mobile_live_status_open_settings,
        unread_badge::set_unread_badge,
        mobile_haptics::trigger_mobile_haptic,
        window_lifecycle::window_lifecycle_listen,
        window_lifecycle::window_lifecycle_unlisten,
        native_oauth_runtime::native_oauth_snapshot,
        native_oauth_runtime::native_oauth_listen,
        native_oauth_runtime::native_oauth_unlisten,
        native_oauth_runtime::native_oauth_prepare,
        native_oauth_runtime::native_oauth_open_start,
        native_oauth_runtime::native_oauth_pending_exchange,
        native_oauth_runtime::native_oauth_reject_candidate,
        native_oauth_runtime::native_oauth_finish,
        native_oauth_runtime::native_oauth_cancel,
    ]);
    builder = builder.invoke_handler(move |invoke| {
        native_command_guard::guard_invoke(invoke, &*mobile_handler)
    });

    builder = builder.setup(|app| {
        startup_log::mark(startup_log::Phase::SetupEnter);
        startup_log::install(app.handle());
        if app.get_webview_window("main").is_none() {
            if let Some(config) = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
            {
                tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                    .build()?;
            }
        }
        window_lifecycle::register_app_handle(app.handle());
        if file_save_runtime::setup(app.handle()).is_err() {
            eprintln!("file save storage unavailable");
        }
        share_intake_runtime::setup(app.handle());
        mobile_system_notification_runtime::setup(app.handle());
        native_telemetry::setup(app.handle());
        if let Some(window) = app.get_webview_window("main") {
            webview_recovery::attach(&window);
            webview_recovery::watch_bootstrap(&window);
            #[cfg(target_os = "ios")]
            webview_recovery::finish_native_creation(&window);
        }
        if native_oauth_runtime::setup(app.handle()).is_err() {
            eprintln!("native OAuth storage unavailable");
        }
        startup_log::mark(startup_log::Phase::SetupReturned);
        startup_log::publish();
        Ok(())
    });

    builder = builder.on_page_load(|webview, payload| {
        webview_recovery::on_page_load(webview, payload);
        if webview.label() == "main" {
            match payload.event() {
                tauri::webview::PageLoadEvent::Started => {
                    native_oauth_runtime::retire_listener(webview.app_handle());
                    mobile_handoff_link_runtime::retire_listener(webview.app_handle());
                    file_save_runtime::retire(webview.app_handle());
                    share_intake_runtime::retire_listener(webview.app_handle());
                    mobile_system_notification_runtime::retire_listener(webview.app_handle());
                    window_lifecycle::retire_listener(webview.app_handle());
                }
                tauri::webview::PageLoadEvent::Finished => {
                    mobile_handoff_link_runtime::maybe_navigate_pending(
                        webview.app_handle(),
                        payload.url(),
                    );
                }
            }
        }
    });

    run_app(builder);
}

#[cfg(desktop)]
fn run_desktop(mut builder: tauri::Builder<tauri::Wry>) {
    #[cfg(all(target_os = "macos", debug_assertions))]
    {
        builder = builder.register_uri_scheme_protocol("splash", |_ctx, _req| {
            let html = commands::splash_html();
            tauri::http::Response::builder()
                .header("content-type", "text/html; charset=utf-8")
                .body(html.into_bytes())
                .unwrap()
        });
    }

    let desktop_handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> =
        Box::new(tauri::generate_handler![
        file_save_runtime::file_save_begin,
        file_save_runtime::file_save_write_chunk,
        file_save_runtime::file_save_commit,
        file_save_runtime::file_save_cancel,
        daemon_commands::daemon_runtime_capability,
        daemon_local_machines::daemon_local_machines,
        daemon_local_machines::daemon_start_local,
        daemon_local_machines::daemon_cleanup_deleted_local_machine,
        daemon_commands::daemon_pair,
        ssh_config::ssh_discover_hosts,
        ssh_remote_pair::ssh_remote_pair_prepare,
        ssh_remote_pair::ssh_remote_pair_activate,
        daemon_coordinator::desktop_set_active_account,
        daemon_coordinator::daemon_auto_pair_eligibility,
        daemon_coordinator::desktop_runtime_boot_listen,
        daemon_coordinator::desktop_runtime_boot_unlisten,
        daemon_coordinator::desktop_runtime_boot_status,
        daemon_coordinator::desktop_runtime_boot_retry,
        local_bridge::daemon_local_bridge_status,
        local_bridge::daemon_local_bridge_push_wakes,
        local_bridge::daemon_local_bridge_reprobe_runtimes,
        local_bridge::owner_security_blocks_list,
        local_bridge::owner_security_blocks_clear,
        owner_auth::owner_auth_get_state,
        owner_auth::owner_auth_sign,
        owner_auth::owner_auth_pairing,
        owner_auth::owner_auth_qr::owner_auth_stage_qr_device,
        owner_auth::owner_auth_qr::owner_auth_commit_qr_device,
        owner_auth::owner_auth_qr::owner_auth_discard_qr_device,
        owner_auth::owner_auth_sync_local_daemon,
        local_preview_proxy::local_preview_open,
        local_preview_proxy::local_preview_close,
        commands::set_window_theme,
        unread_badge::set_unread_badge,
        native_geometry::native_geometry_snapshot,
        commands::close_splashscreen,
        autostart::desktop_autostart_status,
        autostart::desktop_autostart_set_enabled,
        autostart::desktop_autostart_open_settings,
        desktop_clipboard::desktop_clipboard_write_image,
        desktop_idle::desktop_system_idle_snapshot,
        computer_permissions::computer_permissions_status,
        computer_permissions::computer_permissions_open_settings,
        computer_permissions::computer_permissions_reset,
        desktop_chrome::desktop_tab_close_listen,
        desktop_chrome::desktop_tab_close_unlisten,
        desktop_chrome::desktop_window_set_maximize_rect,
        zoom::desktop_zoom_shortcut,
        window_lifecycle::window_lifecycle_listen,
        window_lifecycle::window_lifecycle_unlisten,
        native_oauth_runtime::native_oauth_snapshot,
        native_oauth_runtime::native_oauth_listen,
        native_oauth_runtime::native_oauth_unlisten,
        native_oauth_runtime::native_oauth_prepare,
        native_oauth_runtime::native_oauth_open_start,
        native_oauth_runtime::native_oauth_pending_exchange,
        native_oauth_runtime::native_oauth_reject_candidate,
        native_oauth_runtime::native_oauth_finish,
        native_oauth_runtime::native_oauth_cancel,
        system_notifications::desktop_system_notification_show,
        system_notifications::desktop_system_notification_listen,
        system_notifications::desktop_system_notification_peek_activation,
        system_notifications::desktop_system_notification_ack_activation,
        system_notifications::desktop_system_notification_dismiss,
        system_notifications::desktop_system_notification_dismiss_conversation,
        system_notifications::desktop_system_notification_clear_viewer,
        system_notifications::desktop_system_notification_unlisten,
    ]);
    builder = builder.invoke_handler(move |invoke| {
        native_command_guard::guard_invoke(invoke, &*desktop_handler)
    });

    builder = builder.setup(|app| {
        startup_log::mark(startup_log::Phase::SetupEnter);
        startup_log::install(app.handle());
        window_state::init(app.handle());
        window_lifecycle::register_app_handle(app.handle());
        #[cfg(target_os = "macos")]
        if autostart::is_silent_boot_active() {
            autostart::apply_macos_silent_boot_policy();
        }
        desktop_network_monitor::start();
        #[cfg(target_os = "linux")]
        linux_dbus::start_session_monitor(app.handle().clone());
        #[cfg(windows)]
        windows_startup::begin(app.handle());

        #[cfg(all(target_os = "macos", debug_assertions))]
        {
            commands::create_qa_main_window(app)?;
            if system_notifications::notification_diagnostics_enabled(app.handle()) {
                commands::create_splash_window(app)?;
            }
        }
        #[cfg(all(desktop, not(windows)))]
        if app.get_webview_window("main").is_none() {
            if let Some(config) = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
            {
                #[allow(unused_mut)]
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
                #[cfg(all(target_os = "macos", debug_assertions))]
                if let Some(store) = config.profile_identifier {
                    builder = builder.profile_identifier(store);
                }
                builder.build()?;
            }
        }
        if file_save_runtime::setup(app.handle()).is_err() {
            eprintln!("file save storage unavailable");
        }
        native_telemetry::setup(app.handle());
        if let Some(window) = app.get_webview_window("main") {
            #[cfg(target_os = "macos")]
            macos_window::observe_fullscreen_exit(&window);
            webview_recovery::attach(&window);
            webview_recovery::set_foreground(window.is_focused().unwrap_or(false));
            webview_recovery::watch_bootstrap(&window);
        }
        if native_oauth_runtime::setup(app.handle()).is_err() {
            eprintln!("native OAuth storage unavailable");
        }
        if system_notifications::setup(app.handle()).is_err() {
            eprintln!("desktop system notification storage unavailable");
        }
        zoom::restore(app)?;
        commands::setup_tray(app)?;
        #[cfg(target_os = "linux")]
        if autostart::is_silent_boot_active() {
            if !commands::is_linux_tray_created() {
                autostart::abort_silent_boot();
            } else {
                commands::spawn_linux_silent_tray_watchdog(app.handle().clone());
            }
        }
        autostart::sync_registered_path_on_startup();
        updater::auto_check_updates(app.handle().clone());
        daemon_coordinator::register_resource_dir(app.handle());
        daemon_coordinator::spawn_startup_prewarm(app.handle().clone());
        #[cfg(target_os = "macos")]
        macos_app_install::schedule_dmg_auto_eject(app.handle());

        if let Some(window) = app.get_webview_window("main") {
            match window.theme() {
                Ok(theme) => {
                    commands::apply_window_theme(&window, theme == tauri::Theme::Dark, None, true);
                }
                Err(error) => eprintln!("startup window theme unavailable: {error}"),
            }
        }
        let main = app.get_webview_window("main");
        #[cfg(all(target_os = "macos", debug_assertions))]
        system_notifications::diagnose_qa_startup(
            app.handle(),
            "setup_tail",
            "main",
            serde_json::json!({ "window": if main.is_some() { "present" } else { "absent" } }),
        );
        if let Some(window) = main {
            let restored = window_state::restore_main_window(&window);
            #[cfg(windows)]
            if !restored {
                windows_startup::clamp_main_window_to_work_area(&window);
            }
            #[cfg(not(windows))]
            let _ = restored;
            webview_recovery::finish_native_creation(&window);
        }

        #[cfg(all(desktop, debug_assertions))]
        webview_recovery::cache_reset_smoke::start_controller(app.handle());

        #[cfg(windows)]
        windows_startup::setup_complete(app.handle());
        startup_log::mark(startup_log::Phase::SetupReturned);
        startup_log::publish();
        Ok(())
    });

    builder = builder.on_page_load(|webview, payload| {
        webview_recovery::on_page_load(webview, payload);
        if webview.label() == "main"
            && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
        {
            native_oauth_runtime::retire_listener(webview.app_handle());
            file_save_runtime::retire(webview.app_handle());
            system_notifications::retire_listener(webview.app_handle());
            daemon_coordinator::retire_boot_listener(webview.app_handle());
            desktop_chrome::retire_page_state(webview.app_handle());
            window_lifecycle::retire_listener(webview.app_handle());
            local_preview_proxy::close_all(webview.app_handle());
            ssh_remote_pair::retire(webview.app_handle());
        }
        #[cfg(target_os = "windows")]
        if webview.label() == "main"
            && matches!(payload.event(), tauri::webview::PageLoadEvent::Finished)
        {
            if let Some(window) = webview.app_handle().get_webview_window("main") {
                windows_chrome::ensure_webview_subclass(&window);
            }
        }
        #[cfg(target_os = "windows")]
        if zoom::should_reapply_on_page_load(
            webview.label(),
            payload.event(),
            payload.url(),
            app_origin::is_dev_mode(),
        ) {
            if let Some(window) = webview.app_handle().get_webview_window("main") {
                if let Err(error) = zoom::apply_restored(&window) {
                    eprintln!("desktop startup zoom reapply failed: {error}");
                }
            }
        }
    });

    builder = builder.on_window_event(|window, event| {
        if window.label() == "main" {
            match event {
                tauri::WindowEvent::Focused(true) => {
                    webview_recovery::set_foreground(true);
                    window_lifecycle::record_transition(window.app_handle(), false);
                }
                tauri::WindowEvent::Focused(false) => {
                    webview_recovery::set_foreground(false);
                    if window.is_minimized().unwrap_or(false)
                        || !window.is_visible().unwrap_or(true)
                    {
                        window_lifecycle::record_transition(window.app_handle(), true);
                    }
                }
                tauri::WindowEvent::Moved(_) => {
                    window_state::observe_window(window);
                }
                tauri::WindowEvent::Resized(_) => {
                    if window.is_minimized().unwrap_or(false) {
                        window_lifecycle::record_transition(window.app_handle(), true);
                    }
                    window_state::observe_window(window);
                }
                tauri::WindowEvent::ScaleFactorChanged { .. } => {
                    window_state::observe_window(window);
                }
                _ => {}
            }
        }
        if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
            webview_recovery::stop_bootstrap_watch();
            #[cfg(target_os = "macos")]
            macos_window::retire_fullscreen_exit_observer();
            native_oauth_runtime::retire_listener(window.app_handle());
            file_save_runtime::retire(window.app_handle());
            system_notifications::retire_listener(window.app_handle());
            daemon_coordinator::retire_boot_listener(window.app_handle());
            desktop_chrome::retire_page_state(window.app_handle());
            window_lifecycle::retire_listener(window.app_handle());
            local_preview_proxy::close_all(window.app_handle());
            ssh_remote_pair::retire(window.app_handle());
        }
        if window.label() == "main"
            && matches!(
                event,
                tauri::WindowEvent::Resized(_)
                    | tauri::WindowEvent::ScaleFactorChanged { .. }
                    | tauri::WindowEvent::Focused(true)
            )
        {
            if let Some(webview) = window.app_handle().get_webview_window("main") {
                #[cfg(windows)]
                windows_chrome::refresh_window_metrics(&webview);
                native_geometry::changed(&webview);
            }
        }
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if window.label() == "main" {
                window_state::flush_window(window);
            }
            if commands::should_hide_on_close(window.label()) {
                api.prevent_close();
                let _ = window.hide();
                window_lifecycle::record_transition(window.app_handle(), true);
            }
        }
    });

    run_app(builder);
}

fn run_app(builder: tauri::Builder<tauri::Wry>) {
    startup_log::mark(startup_log::Phase::BuilderBegin);
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(all(desktop, debug_assertions))]
    webview_recovery::cache_reset_smoke::configure_context(context.config_mut());
    #[cfg(all(target_os = "macos", debug_assertions))]
    {
        if context.config().identifier == "ai.alook.desktop.qa.madox.notification208" {
            let main = context
                .config_mut()
                .app
                .windows
                .iter_mut()
                .find(|window| window.label == "main")
                .expect("qa_main_unavailable");
            main.create = false;
            main.profile_identifier = Some(commands::QA_NOTIFICATION_STORE_ID);
        }
    }
    #[cfg(not(windows))]
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
    {
        main.create = false;
    }
    #[cfg(windows)]
    windows_startup::configure(context.config_mut());
    let app = builder
        .build(context)
        .expect("error while building tauri application");

    startup_log::mark(startup_log::Phase::BuilderReturned);

    app.run(|app, event| {
        #[cfg(windows)]
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            windows_startup::cancel();
        }
        if matches!(event, tauri::RunEvent::Exit) {
            #[cfg(desktop)]
            window_state::flush_on_exit();
            #[cfg(desktop)]
            unread_badge::clear_on_exit(app);
            #[cfg(desktop)]
            local_preview_proxy::close_all(app);
            #[cfg(desktop)]
            desktop_network_monitor::stop();
            #[cfg(target_os = "linux")]
            linux_dbus::stop_session_monitor();
            #[cfg(target_os = "linux")]
            linux_dmabuf::mark_boot_healthy();
            #[cfg(target_os = "macos")]
            autostart::release_macos_silent_boot_activity();
            startup_log::mark(startup_log::Phase::ProcessExit);
            startup_log::publish();
            #[cfg(desktop)]
            updater::install_staged_on_quit(app);
        }
        #[cfg(mobile)]
        if let tauri::RunEvent::WindowEvent { label, event, .. } = &event {
            if label == "main" {
                match event {
                    tauri::WindowEvent::Suspended => {
                        webview_recovery::set_foreground(false);
                        #[cfg(target_os = "ios")]
                        webview_recovery::set_ios_background_suspended(true);
                        startup_log::lifecycle(false);
                        window_lifecycle::record_lifecycle(app, true);
                    }
                    tauri::WindowEvent::Resumed => {
                        webview_recovery::set_foreground(true);
                        #[cfg(target_os = "ios")]
                        webview_recovery::flush_deferred_recovery(app);
                        startup_log::lifecycle(true);
                        window_lifecycle::record_lifecycle(app, false);
                        share_intake_runtime::notify_if_pending(app);
                        mobile_system_notification_runtime::notify_if_pending(app);
                        mobile_handoff_link_runtime::notify_if_pending(app);
                    }
                    tauri::WindowEvent::Focused(true) => {
                        #[cfg(target_os = "ios")]
                        webview_recovery::flush_deferred_recovery(app);
                    }
                    _ => {}
                }
            }
        }
        if should_notify_native_oauth(&event) {
            native_oauth_runtime::notify_listener(app);
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } = event
        {
            commands::show_main_window(app);
            updater::on_app_reopen(app, has_visible_windows);
        }
    });
}

#[cfg(windows)]
pub(crate) fn finish_windows_main_creation(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    webview_recovery::attach(window);
    webview_recovery::set_foreground(window.is_focused().unwrap_or(false));
    webview_recovery::watch_bootstrap(window);
    zoom::apply_restored(window)?;
    if !window_state::restore_main_window(window) {
        windows_startup::clamp_main_window_to_work_area(window);
    }
    let dark = window
        .theme()
        .map(|theme| theme == tauri::Theme::Dark)
        .unwrap_or(false);
    windows_chrome::install_chrome(window, dark);
    commands::apply_window_theme(window, dark, None, true);
    webview_recovery::finish_native_creation(window);
    Ok(())
}

#[cfg(windows)]
pub(crate) fn attach_recreated_windows_main(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    webview_recovery::attach(window);
    webview_recovery::set_foreground(window.is_focused().unwrap_or(false));
    zoom::apply_restored(window)?;
    let dark = window
        .theme()
        .map(|theme| theme == tauri::Theme::Dark)
        .unwrap_or(false);
    windows_chrome::install_chrome(window, dark);
    commands::apply_window_theme(window, dark, None, true);
    window_state::observe_window(&window.as_ref().window());
    Ok(())
}

fn should_notify_native_oauth(event: &tauri::RunEvent) -> bool {
    let tauri::RunEvent::WindowEvent { label, event, .. } = event else {
        return false;
    };
    if label != "main" {
        return false;
    }

    #[cfg(mobile)]
    {
        matches!(event, tauri::WindowEvent::Resumed)
    }
    #[cfg(desktop)]
    {
        matches!(event, tauri::WindowEvent::Focused(true))
    }
}
