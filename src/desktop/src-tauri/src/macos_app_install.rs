use crate::macos_app_install_core::{
    classify_launch_location, install_bundle_atomically, is_auto_eject_eligible_location,
    is_prompt_eligible_location, parse_hdiutil_info_plist, parse_info_plist_xml,
    read_bundle_info_from_dir, resolve_app_bundle, resolve_install_target,
    select_verified_alook_dmg_targets, should_retry_detach, should_run_install_lifecycle,
    verify_replaceable_dest_bundle, verify_staged_bundle, BundleInfo, DiskImageInfo,
    InstallTarget, APP_BUNDLE_NAME, DETACH_RETRY_DELAYS,
};
use objc2::{
    msg_send,
    rc::{autoreleasepool, Retained},
    sel, MainThreadMarker,
};
use objc2_app_kit::{
    NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSApplication, NSApplicationActivationPolicy,
    NSRunningApplication,
};
use objc2_foundation::{
    NSData, NSDictionary, NSPropertyListMutabilityOptions, NSPropertyListSerialization, NSString,
};
use std::{
    ffi::OsStr,
    fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    thread,
    time::{Duration, Instant},
};
use tauri::{plugin::TauriPlugin, AppHandle, Runtime};

const HDIUTIL_PATH: &str = "/usr/bin/hdiutil";
const DITTO_PATH: &str = "/usr/bin/ditto";
const XATTR_PATH: &str = "/usr/bin/xattr";
const OPEN_PATH: &str = "/usr/bin/open";

const HDIUTIL_INFO_TIMEOUT: Duration = Duration::from_secs(5);
const HDIUTIL_DETACH_TIMEOUT: Duration = Duration::from_secs(10);
const DITTO_TIMEOUT: Duration = Duration::from_secs(60);
const XATTR_TIMEOUT: Duration = Duration::from_secs(10);
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const TERMINATE_WAIT_TIMEOUT: Duration = Duration::from_secs(3);
const TERMINATE_POLL_INTERVAL: Duration = Duration::from_millis(50);

struct CommandOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

pub(crate) fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::new("macos-app-install")
        .setup(|app, _| {
            maybe_prompt_move_to_applications(app);
            Ok(())
        })
        .build()
}

pub(crate) fn schedule_dmg_auto_eject(app: &AppHandle) {
    if !should_run_install_lifecycle(cfg!(debug_assertions), crate::app_origin::is_dev_mode()) {
        return;
    }
    let expected_bundle_id = app.config().identifier.clone();
    let Some((exe_path, bundle_path)) = current_verified_bundle(&expected_bundle_id) else {
        return;
    };
    let home_dir = home_dir_from_env();
    let location = classify_launch_location(&bundle_path, home_dir.as_deref());
    if !is_auto_eject_eligible_location(&location) {
        return;
    }

    let _ = thread::Builder::new()
        .name("alook-dmg-eject".into())
        .spawn(move || {
            eject_verified_alook_dmgs(&exe_path, &expected_bundle_id);
        });
}

fn maybe_prompt_move_to_applications<R: Runtime>(app: &AppHandle<R>) {
    if crate::autostart::is_silent_boot_requested() {
        return;
    }
    if !should_run_install_lifecycle(cfg!(debug_assertions), crate::app_origin::is_dev_mode()) {
        return;
    }
    let expected_bundle_id = app.config().identifier.clone();
    let Some((_exe_path, bundle_path)) = current_verified_bundle(&expected_bundle_id) else {
        return;
    };
    let home_dir = home_dir_from_env();
    let location = classify_launch_location(&bundle_path, home_dir.as_deref());

    let images = match &location {
        crate::macos_app_install_core::LaunchLocation::MountedVolume { .. } => {
            match query_hdiutil_images() {
                Ok(images) => images,
                Err(_) => return,
            }
        }
        _ => Vec::new(),
    };
    if !is_prompt_eligible_location(&location, &images) {
        return;
    }

    let user_apps = home_dir.as_deref().map(|home| home.join("Applications"));
    let Some(target) = resolve_install_target(Path::new("/Applications"), user_apps.as_deref())
    else {
        let _ = present_alert(
            NSAlertStyle::Informational,
            "Move Alook to Applications manually",
            "Alook cannot write to /Applications or ~/Applications. Drag Alook into your Applications folder to install it.",
            "Continue",
            None,
        );
        return;
    };

    let dest_exists = fs::symlink_metadata(&target.dest_bundle).is_ok();
    let (title, body) = move_prompt_copy(&target, dest_exists);
    let confirmed = present_alert(
        NSAlertStyle::Informational,
        title,
        &body,
        "Move to Applications",
        Some("Do Not Move"),
    )
    .unwrap_or(false);
    if !confirmed {
        return;
    }

    match perform_move_and_relaunch(&bundle_path, &target, &expected_bundle_id) {
        Ok(RelaunchOutcome::Relaunched) => std::process::exit(0),
        Ok(RelaunchOutcome::MovedButOpenFailed) => {
            let dest_display = if target.is_user_fallback {
                "~/Applications"
            } else {
                "Applications"
            };
            let _ = present_alert(
                NSAlertStyle::Warning,
                "Alook was moved, but could not relaunch",
                &format!("Open Alook from {dest_display} to use the installed app."),
                "OK",
                None,
            );
        }
        Err(error) => {
            let _ = present_alert(
                NSAlertStyle::Warning,
                "Could not move Alook to Applications",
                &format!("{error}\n\nYou can drag Alook to your Applications folder manually."),
                "OK",
                None,
            );
        }
    }
}

enum RelaunchOutcome {
    Relaunched,
    MovedButOpenFailed,
}

fn move_prompt_copy(target: &InstallTarget, dest_exists: bool) -> (&'static str, String) {
    let (title, dest_label) = if target.is_user_fallback {
        (
            "Move to ~/Applications?",
            "your user Applications folder (~/Applications)",
        )
    } else {
        ("Move to Applications folder?", "your Applications folder")
    };
    let body = if dest_exists {
        format!(
            "Alook can move itself to {dest_label}, replacing the existing copy, and relaunch so updates work reliably."
        )
    } else {
        format!(
            "Alook can move itself to {dest_label} and relaunch so updates and launches work reliably."
        )
    };
    (title, body)
}

fn perform_move_and_relaunch(
    source_bundle: &Path,
    target: &InstallTarget,
    expected_bundle_id: &str,
) -> Result<RelaunchOutcome, String> {
    if fs::symlink_metadata(&target.dest_bundle).is_ok() {
        verify_replaceable_dest_bundle(
            &target.dest_bundle,
            expected_bundle_id,
            parse_bundle_info_bytes,
        )?;
        terminate_running_target_instances(&target.dest_bundle, expected_bundle_id)?;
    }

    let installed_dest = install_bundle_atomically(
        source_bundle,
        &target.target_dir,
        APP_BUNDLE_NAME,
        copy_bundle_with_ditto,
        |stage| {
            verify_staged_bundle(stage, expected_bundle_id, parse_bundle_info_bytes)?;
            clear_quarantine_best_effort(stage);
            Ok(())
        },
        |existing| {
            verify_replaceable_dest_bundle(existing, expected_bundle_id, parse_bundle_info_bytes)
                .map(|_| ())
        },
    )?;

    match launch_installed_bundle(&installed_dest) {
        Ok(()) => Ok(RelaunchOutcome::Relaunched),
        Err(error) => {
            eprintln!("macos_app_install: relaunch failed after move: {error}");
            Ok(RelaunchOutcome::MovedButOpenFailed)
        }
    }
}

fn current_verified_bundle(expected_bundle_id: &str) -> Option<(PathBuf, PathBuf)> {
    let raw_exe = std::env::current_exe().ok()?;
    let exe_path = fs::canonicalize(&raw_exe).unwrap_or(raw_exe);
    let raw_bundle = resolve_app_bundle(&exe_path)?;
    let bundle_path = fs::canonicalize(&raw_bundle).unwrap_or(raw_bundle);
    let info = read_bundle_info_from_dir(&bundle_path, parse_bundle_info_bytes).ok()?;
    if info.bundle_identifier != expected_bundle_id {
        return None;
    }
    Some((exe_path, bundle_path))
}

fn home_dir_from_env() -> Option<PathBuf> {
    normalize_home_dir(std::env::var_os("HOME"))
}

fn normalize_home_dir(raw: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let home = raw?;
    if home.is_empty() {
        return None;
    }
    let path = PathBuf::from(home);
    if !path.is_absolute() {
        return None;
    }
    Some(fs::canonicalize(&path).unwrap_or(path))
}

fn copy_bundle_with_ditto(source_bundle: &Path, stage_dir: &Path) -> Result<(), String> {
    let output = run_command_with_timeout(
        DITTO_PATH,
        &[
            OsStr::new("--"),
            source_bundle.as_os_str(),
            stage_dir.as_os_str(),
        ],
        DITTO_TIMEOUT,
    )?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "ditto failed with status {}: {}",
            output.status,
            stderr.trim()
        ));
    }
    Ok(())
}

fn clear_quarantine_best_effort(stage_dir: &Path) {
    let _ = run_command_with_timeout(
        XATTR_PATH,
        &[
            OsStr::new("-dr"),
            OsStr::new("com.apple.quarantine"),
            stage_dir.as_os_str(),
        ],
        XATTR_TIMEOUT,
    );
}

fn launch_installed_bundle(dest_bundle: &Path) -> Result<(), String> {
    let output = run_command_with_timeout(
        OPEN_PATH,
        &[OsStr::new("-n"), dest_bundle.as_os_str()],
        OPEN_TIMEOUT,
    )?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "open failed with status {}: {}",
            output.status,
            stderr.trim()
        ));
    }
    Ok(())
}

fn terminate_running_target_instances(
    dest_bundle: &Path,
    expected_bundle_id: &str,
) -> Result<(), String> {
    let canonical_dest = fs::canonicalize(dest_bundle).unwrap_or_else(|_| dest_bundle.to_path_buf());
    let current_pid = std::process::id() as i32;
    let bundle_id = NSString::from_str(expected_bundle_id);
    let running = NSRunningApplication::runningApplicationsWithBundleIdentifier(&bundle_id);

    let mut matching: Vec<Retained<NSRunningApplication>> = Vec::new();
    for app in running.iter() {
        if app.processIdentifier() == current_pid || app.isTerminated() {
            continue;
        }
        let Some(url) = app.bundleURL() else {
            continue;
        };
        let Some(url_path) = url.path() else {
            continue;
        };
        let app_bundle = PathBuf::from(url_path.to_string());
        let canonical_app = fs::canonicalize(&app_bundle).unwrap_or(app_bundle);
        if canonical_app == canonical_dest {
            matching.push(app);
        }
    }

    if matching.is_empty() {
        return Ok(());
    }

    for app in &matching {
        let _ = app.terminate();
    }

    let deadline = Instant::now() + TERMINATE_WAIT_TIMEOUT;
    while Instant::now() < deadline {
        if matching.iter().all(|app| app.isTerminated()) {
            return Ok(());
        }
        thread::sleep(TERMINATE_POLL_INTERVAL);
    }

    if matching.iter().all(|app| app.isTerminated()) {
        Ok(())
    } else {
        Err("Alook is currently running from Applications. Quit the running app first, then try moving again.".into())
    }
}

fn present_alert(
    style: NSAlertStyle,
    title: &str,
    body: &str,
    primary_button: &str,
    secondary_button: Option<&str>,
) -> Result<bool, String> {
    let mtm = MainThreadMarker::new().ok_or_else(|| "NSAlert requires the main thread".to_string())?;
    let ns_app = NSApplication::sharedApplication(mtm);
    ns_app.setActivationPolicy(NSApplicationActivationPolicy::Regular);
    activate_application_foreground(&ns_app);

    let alert = NSAlert::new(mtm);
    alert.setAlertStyle(style);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(body));
    alert.addButtonWithTitle(&NSString::from_str(primary_button));
    if let Some(secondary) = secondary_button {
        alert.addButtonWithTitle(&NSString::from_str(secondary));
    }
    Ok(alert.runModal() == NSAlertFirstButtonReturn)
}

fn activate_application_foreground(ns_app: &NSApplication) {
    unsafe {
        let responds: bool = msg_send![ns_app, respondsToSelector: sel!(activate)];
        if responds {
            ns_app.activate();
        } else {
            let _: () = msg_send![ns_app, activateIgnoringOtherApps: true];
        }
    }
}

fn query_hdiutil_images() -> Result<Vec<DiskImageInfo>, String> {
    let output = run_command_with_timeout(
        HDIUTIL_PATH,
        &[OsStr::new("info"), OsStr::new("-plist")],
        HDIUTIL_INFO_TIMEOUT,
    )?;
    if !output.status.success() {
        return Err(format!("hdiutil info exited with {}", output.status));
    }
    let xml = String::from_utf8(output.stdout)
        .map_err(|_| "hdiutil info output was not valid UTF-8".to_string())?;
    parse_hdiutil_info_plist(&xml)
}

fn eject_verified_alook_dmgs(current_exe: &Path, expected_bundle_id: &str) {
    let Ok(images) = query_hdiutil_images() else {
        return;
    };
    let targets = select_verified_alook_dmg_targets(
        &images,
        current_exe,
        expected_bundle_id,
        parse_bundle_info_bytes,
    );
    for target in targets {
        detach_device_with_retry(&target.detach_device);
    }
}

fn detach_device_with_retry(detach_device: &str) -> bool {
    for attempt in 0..=DETACH_RETRY_DELAYS.len() {
        match run_command_with_timeout(
            HDIUTIL_PATH,
            &[OsStr::new("detach"), OsStr::new(detach_device)],
            HDIUTIL_DETACH_TIMEOUT,
        ) {
            Ok(output) if output.status.success() => return true,
            Ok(output) => {
                let stderr = String::from_utf8_lossy(&output.stderr);
                let stdout = String::from_utf8_lossy(&output.stdout);
                if !should_retry_detach(output.status.code(), &stderr, &stdout) {
                    return false;
                }
            }
            Err(_) => return false,
        }
        if let Some(delay) = DETACH_RETRY_DELAYS.get(attempt) {
            thread::sleep(*delay);
        }
    }
    false
}

pub(crate) fn parse_bundle_info_bytes(bytes: &[u8]) -> Result<BundleInfo, String> {
    if !bytes.starts_with(b"bplist") {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if let Ok(info) = parse_info_plist_xml(text) {
                return Ok(info);
            }
        }
    }
    parse_bundle_info_nspropertylist(bytes)
}

fn parse_bundle_info_nspropertylist(bytes: &[u8]) -> Result<BundleInfo, String> {
    autoreleasepool(|_| {
        let data = NSData::with_bytes(bytes);
        let plist_obj = unsafe {
            NSPropertyListSerialization::propertyListWithData_options_format_error(
                &data,
                NSPropertyListMutabilityOptions::Immutable,
                std::ptr::null_mut(),
            )
        }
        .map_err(|error| format!("NSPropertyListSerialization failed: {error:?}"))?;

        let dict = plist_obj
            .downcast_ref::<NSDictionary>()
            .ok_or_else(|| "Info.plist root is not a dictionary".to_string())?;

        let bundle_identifier = ns_dict_string(dict, "CFBundleIdentifier")
            .filter(|value| !value.is_empty())
            .ok_or_else(|| "Info.plist missing CFBundleIdentifier".to_string())?;
        let executable = ns_dict_string(dict, "CFBundleExecutable");
        let short_version = ns_dict_string(dict, "CFBundleShortVersionString");

        Ok(BundleInfo {
            bundle_identifier,
            executable,
            short_version,
        })
    })
}

fn ns_dict_string(dict: &NSDictionary, key: &str) -> Option<String> {
    let ns_key = NSString::from_str(key);
    let value = dict.objectForKey(&ns_key)?;
    let ns_str = value.downcast_ref::<NSString>()?;
    Some(ns_str.to_string())
}

#[allow(clippy::disallowed_methods)]
fn run_command_with_timeout(
    program: &str,
    args: &[&OsStr],
    timeout: Duration,
) -> Result<CommandOutput, String> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir("/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("failed to spawn {program}: {error}"))?;

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| format!("missing stdout pipe for {program}"))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| format!("missing stderr pipe for {program}"))?;

    let stdout_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout_pipe.read_to_end(&mut buf);
        buf
    });
    let stderr_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(format!("{program} timed out after {}s", timeout.as_secs()));
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(format!("failed waiting on {program}: {error}"));
            }
        }
    };

    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(CommandOutput {
        status,
        stdout,
        stderr,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2_foundation::NSPropertyListFormat;
    use std::collections::BTreeSet;

    #[test]
    fn parses_binary_info_plist_via_nspropertylistserialization() {
        let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>ai.alook.desktop</string>
  <key>CFBundleExecutable</key>
  <string>Alook</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.96</string>
</dict>
</plist>"#;
        let xml_data = NSData::with_bytes(xml);
        let plist_obj = unsafe {
            NSPropertyListSerialization::propertyListWithData_options_format_error(
                &xml_data,
                NSPropertyListMutabilityOptions::Immutable,
                std::ptr::null_mut(),
            )
        }
        .unwrap();
        let binary_data = unsafe {
            NSPropertyListSerialization::dataWithPropertyList_format_options_error(
                &plist_obj,
                NSPropertyListFormat::BinaryFormat_v1_0,
                0,
            )
        }
        .unwrap();
        let binary_bytes = binary_data.to_vec();
        assert!(binary_bytes.starts_with(b"bplist"));

        let parsed = parse_bundle_info_bytes(&binary_bytes).unwrap();
        assert_eq!(parsed.bundle_identifier, "ai.alook.desktop");
        assert_eq!(parsed.executable.as_deref(), Some("Alook"));
        assert_eq!(parsed.short_version.as_deref(), Some("0.1.96"));

        let temp = tempfile::tempdir().unwrap();
        let target_dir = temp.path().join("Applications");
        let source = temp.path().join("Source.app");
        let dest = target_dir.join(APP_BUNDLE_NAME);
        fs::create_dir_all(source.join("Contents/MacOS")).unwrap();
        fs::write(source.join("Contents/Info.plist"), &binary_bytes).unwrap();
        fs::write(source.join("Contents/MacOS/Alook"), b"new-bin").unwrap();

        let foreign_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.other.alook</string>
  <key>CFBundleExecutable</key><string>Other</string>
</dict></plist>"#;
        let foreign_obj = unsafe {
            NSPropertyListSerialization::propertyListWithData_options_format_error(
                &NSData::with_bytes(foreign_xml),
                NSPropertyListMutabilityOptions::Immutable,
                std::ptr::null_mut(),
            )
        }
        .unwrap();
        let foreign_bplist = unsafe {
            NSPropertyListSerialization::dataWithPropertyList_format_options_error(
                &foreign_obj,
                NSPropertyListFormat::BinaryFormat_v1_0,
                0,
            )
        }
        .unwrap()
        .to_vec();
        assert!(foreign_bplist.starts_with(b"bplist"));
        fs::create_dir_all(dest.join("Contents/MacOS")).unwrap();
        fs::write(dest.join("Contents/Info.plist"), &foreign_bplist).unwrap();
        fs::write(dest.join("Contents/MacOS/Other"), b"keep-me").unwrap();

        let rejected = install_bundle_atomically(
            &source,
            &target_dir,
            APP_BUNDLE_NAME,
            copy_bundle_with_ditto,
            |stage| {
                verify_staged_bundle(stage, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
        );
        assert!(rejected.is_err());
        assert_eq!(fs::read(dest.join("Contents/MacOS/Other")).unwrap(), b"keep-me");

        fs::write(dest.join("Contents/Info.plist"), &binary_bytes).unwrap();
        let replaced = install_bundle_atomically(
            &source,
            &target_dir,
            APP_BUNDLE_NAME,
            copy_bundle_with_ditto,
            |stage| {
                verify_staged_bundle(stage, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
        );
        assert!(replaced.is_ok());
        assert_eq!(fs::read(dest.join("Contents/MacOS/Alook")).unwrap(), b"new-bin");
    }

    #[test]
    fn command_runner_drains_large_stdout_and_enforces_timeout() {
        let large = run_command_with_timeout(
            "/bin/dd",
            &[
                OsStr::new("if=/dev/zero"),
                OsStr::new("bs=200000"),
                OsStr::new("count=1"),
            ],
            Duration::from_secs(10),
        )
        .unwrap();
        assert!(large.status.success());
        assert!(large.stdout.len() >= 200_000);
        assert!(!large.stderr.is_empty());

        let timed_out = run_command_with_timeout(
            "/bin/sleep",
            &[OsStr::new("5")],
            Duration::from_millis(100),
        );
        assert!(timed_out.is_err());
    }

    #[test]
    fn move_prompt_copy_reflects_actual_destination_and_replace_state() {
        let sys_target = InstallTarget {
            target_dir: PathBuf::from("/Applications"),
            dest_bundle: PathBuf::from("/Applications/Alook.app"),
            is_user_fallback: false,
        };
        let (title, body) = move_prompt_copy(&sys_target, false);
        assert_eq!(title, "Move to Applications folder?");
        assert!(body.contains("your Applications folder"));
        assert!(!body.contains("replacing"));

        let (_title, replace_body) = move_prompt_copy(&sys_target, true);
        assert!(replace_body.contains("replacing the existing copy"));

        let user_target = InstallTarget {
            target_dir: PathBuf::from("/Users/alice/Applications"),
            dest_bundle: PathBuf::from("/Users/alice/Applications/Alook.app"),
            is_user_fallback: true,
        };
        let (fallback_title, fallback_body) = move_prompt_copy(&user_target, false);
        assert_eq!(fallback_title, "Move to ~/Applications?");
        assert!(fallback_body.contains("~/Applications"));

        assert_eq!(normalize_home_dir(None), None);
        assert_eq!(normalize_home_dir(Some(std::ffi::OsString::from(""))), None);
        assert_eq!(
            normalize_home_dir(Some(std::ffi::OsString::from("relative/home"))),
            None
        );
        assert!(normalize_home_dir(Some(std::ffi::OsString::from("/tmp"))).is_some());
    }

    #[test]
    fn ditto_atomic_install_preserves_symlinks_clears_quarantine_and_passes_codesign_verify() {
        let root = std::env::temp_dir().join(format!(
            "alook-ditto-codesign-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let src_app = root.join("Source/Alook.app");
        let target_dir = root.join("Applications");
        fs::create_dir_all(src_app.join("Contents/MacOS")).unwrap();
        fs::create_dir_all(src_app.join("Contents/Resources")).unwrap();
        fs::create_dir_all(&target_dir).unwrap();

        fs::write(
            src_app.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>ai.alook.desktop</string>
  <key>CFBundleExecutable</key>
  <string>Alook</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.96</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
</dict>
</plist>"#,
        )
        .unwrap();
        fs::copy("/usr/bin/true", src_app.join("Contents/MacOS/Alook")).unwrap();
        fs::write(src_app.join("Contents/Resources/asset.txt"), "alook-asset").unwrap();
        std::os::unix::fs::symlink(
            "asset.txt",
            src_app.join("Contents/Resources/asset-link.txt"),
        )
        .unwrap();

        let sign = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&src_app)
            .output()
            .unwrap();
        assert!(sign.status.success(), "codesign failed: {sign:?}");

        let quarantine = Command::new(XATTR_PATH)
            .args(["-w", "com.apple.quarantine", "0081;00000000;Safari;"])
            .arg(&src_app)
            .output()
            .unwrap();
        assert!(quarantine.status.success());

        let installed = install_bundle_atomically(
            &src_app,
            &target_dir,
            APP_BUNDLE_NAME,
            copy_bundle_with_ditto,
            |stage| {
                verify_staged_bundle(stage, "ai.alook.desktop", parse_bundle_info_bytes)?;
                clear_quarantine_best_effort(stage);
                Ok(())
            },
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
        )
        .unwrap();

        let link_path = installed.join("Contents/Resources/asset-link.txt");
        let link_meta = fs::symlink_metadata(&link_path).unwrap();
        assert!(link_meta.file_type().is_symlink());
        assert_eq!(
            fs::read_link(&link_path).unwrap(),
            PathBuf::from("asset.txt")
        );

        let xattr_check = Command::new(XATTR_PATH)
            .args(["-p", "com.apple.quarantine"])
            .arg(&installed)
            .output()
            .unwrap();
        assert!(!xattr_check.status.success());

        let verify = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(&installed)
            .output()
            .unwrap();
        assert!(verify.status.success(), "codesign verify failed: {verify:?}");

        let _ = fs::remove_dir_all(&root);
    }

    fn attach_udzo_dmg_with_retry(dmg_path: &Path, mount_point: &Path) {
        const ATTACH_RETRY_DELAYS: [Duration; 3] = [
            Duration::from_millis(200),
            Duration::from_millis(500),
            Duration::from_millis(1000),
        ];
        let dmg_str = dmg_path.to_str().unwrap();
        let mut attempts = Vec::new();
        for attempt in 0..=ATTACH_RETRY_DELAYS.len() {
            let output = Command::new(HDIUTIL_PATH)
                .args([
                    "attach",
                    dmg_str,
                    "-nobrowse",
                    "-readonly",
                    "-noautoopen",
                    "-noverify",
                ])
                .output()
                .unwrap();
            if output.status.success() {
                return;
            }
            attempts.push(format!(
                "attempt {}: status={}, stdout={:?}, stderr={:?}",
                attempt + 1,
                output.status,
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            ));
            if let Some(delay) = ATTACH_RETRY_DELAYS.get(attempt) {
                thread::sleep(*delay);
            }
        }
        panic!(
            "hdiutil attach failed for {} (mount_point={}) after {} attempts:\n{}",
            dmg_path.display(),
            mount_point.display(),
            attempts.len(),
            attempts.join("\n"),
        );
    }

    fn wait_for_udzo_dmg_detach_settle(
        detach_device: &str,
        tracked_dev_entries: &BTreeSet<String>,
        mount_point: &Path,
        mount_str: &str,
    ) {
        const DETACH_SETTLE_TIMEOUT: Duration = Duration::from_secs(5);
        const DETACH_SETTLE_POLL_INTERVAL: Duration = Duration::from_millis(100);

        let started = Instant::now();
        let deadline = started + DETACH_SETTLE_TIMEOUT;
        loop {
            let images_after = query_hdiutil_images().unwrap();
            let remaining: Vec<DiskImageInfo> = images_after
                .into_iter()
                .filter(|image| {
                    image.entities.iter().any(|entity| {
                        entity.mount_point.as_deref() == Some(mount_str)
                            || entity
                                .dev_entry
                                .as_deref()
                                .is_some_and(|dev| tracked_dev_entries.contains(dev))
                    })
                })
                .collect();
            let mount_exists = mount_point.exists();
            if remaining.is_empty() && !mount_exists {
                return;
            }
            let now = Instant::now();
            if now >= deadline {
                panic!(
                    "hdiutil info still contains leftover entries for detached UDZO DMG \
                     (detach_device={detach_device}, \
                     tracked_dev_entries={tracked_dev_entries:?}, \
                     mount_point={mount_str}, mount_point_exists={mount_exists}, \
                     elapsed_ms={}, remaining={remaining:?})",
                    started.elapsed().as_millis(),
                );
            }
            let sleep_for = deadline
                .saturating_duration_since(now)
                .min(DETACH_SETTLE_POLL_INTERVAL);
            thread::sleep(sleep_for);
        }
    }

    #[test]
    fn udzo_dmg_end_to_end_detect_install_codesign_and_whole_disk_detach() {
        struct SmokeCleanup {
            root: PathBuf,
            mount_point: PathBuf,
            detach_device: Option<String>,
        }

        impl Drop for SmokeCleanup {
            fn drop(&mut self) {
                if let Some(dev) = self.detach_device.as_deref() {
                    let _ = Command::new(HDIUTIL_PATH)
                        .args(["detach", "-quiet", dev])
                        .output();
                }
                if self.mount_point.exists() {
                    let _ = Command::new(HDIUTIL_PATH)
                        .args(["detach", "-quiet"])
                        .arg(&self.mount_point)
                        .output();
                }
                let _ = fs::remove_dir_all(&self.root);
            }
        }

        let pid = std::process::id();
        let vol_name = format!("AlookSmokeTest{pid}");
        let root = PathBuf::from(format!("/tmp/alook-660-smoke-{pid}"));
        let _ = fs::remove_dir_all(&root);
        let src_dir = root.join("dmg-src");
        let src_app = src_dir.join(APP_BUNDLE_NAME);
        let dest_dir = root.join("Applications");
        let dmg_path = root.join("Alook_0.1.96_aarch64.dmg");
        let mount_point = PathBuf::from("/Volumes").join(&vol_name);

        let mut cleanup = SmokeCleanup {
            root: root.clone(),
            mount_point: mount_point.clone(),
            detach_device: None,
        };

        fs::create_dir_all(src_app.join("Contents/MacOS")).unwrap();
        fs::create_dir_all(src_app.join("Contents/Resources")).unwrap();
        fs::create_dir_all(&dest_dir).unwrap();
        fs::write(
            src_app.join("Contents/Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>ai.alook.desktop</string>
  <key>CFBundleExecutable</key>
  <string>Alook</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.96</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
</dict>
</plist>"#,
        )
        .unwrap();
        fs::copy("/usr/bin/true", src_app.join("Contents/MacOS/Alook")).unwrap();
        fs::write(src_app.join("Contents/Resources/asset.txt"), "alook-dmg-asset").unwrap();
        std::os::unix::fs::symlink(
            "asset.txt",
            src_app.join("Contents/Resources/asset-link.txt"),
        )
        .unwrap();

        let sign = Command::new("/usr/bin/codesign")
            .args(["--force", "--deep", "--sign", "-"])
            .arg(&src_app)
            .output()
            .unwrap();
        assert!(sign.status.success(), "codesign failed: {sign:?}");

        std::os::unix::fs::symlink("/Applications", src_dir.join("Applications")).unwrap();

        let create = Command::new(HDIUTIL_PATH)
            .args([
                "create",
                "-volname",
                &vol_name,
                "-srcfolder",
                src_dir.to_str().unwrap(),
                "-ov",
                "-format",
                "UDZO",
                "-quiet",
                dmg_path.to_str().unwrap(),
            ])
            .output()
            .unwrap();
        assert!(create.status.success(), "hdiutil create failed: {create:?}");

        let quarantine = Command::new(XATTR_PATH)
            .args(["-w", "com.apple.quarantine", "0081;00000000;Safari;"])
            .arg(&dmg_path)
            .output()
            .unwrap();
        assert!(quarantine.status.success());

        let dmg_bytes_before = fs::read(&dmg_path).unwrap();
        let dmg_mtime_before = fs::symlink_metadata(&dmg_path).unwrap().modified().unwrap();

        attach_udzo_dmg_with_retry(&dmg_path, &mount_point);
        assert!(mount_point.join(APP_BUNDLE_NAME).is_dir());

        let images = query_hdiutil_images().unwrap();
        let mounted_app = mount_point.join(APP_BUNDLE_NAME);
        let location = classify_launch_location(&mounted_app, None);
        assert!(is_prompt_eligible_location(&location, &images));

        let targets = select_verified_alook_dmg_targets(
            &images,
            Path::new("/Applications/Alook.app/Contents/MacOS/Alook"),
            "ai.alook.desktop",
            parse_bundle_info_bytes,
        );
        let target = targets
            .into_iter()
            .find(|candidate| candidate.mount_point == mount_point)
            .expect("expected verified UDZO DMG target");
        assert!(
            crate::macos_app_install_core::is_whole_disk_dev_entry(&target.detach_device),
            "expected whole-disk device, got {}",
            target.detach_device
        );
        cleanup.detach_device = Some(target.detach_device.clone());
        let mount_str = mount_point.to_str().unwrap();
        let mut tracked_dev_entries: BTreeSet<String> = images
            .iter()
            .filter(|image| {
                image
                    .entities
                    .iter()
                    .any(|entity| entity.mount_point.as_deref() == Some(mount_str))
            })
            .flat_map(|image| image.entities.iter())
            .filter_map(|entity| entity.dev_entry.clone())
            .collect();
        assert!(
            !tracked_dev_entries.is_empty(),
            "expected tracked dev_entries from hdiutil info for {mount_str}"
        );
        tracked_dev_entries.insert(target.detach_device.clone());

        let installed = install_bundle_atomically(
            &mounted_app,
            &dest_dir,
            APP_BUNDLE_NAME,
            copy_bundle_with_ditto,
            |stage| {
                verify_staged_bundle(stage, "ai.alook.desktop", parse_bundle_info_bytes)?;
                clear_quarantine_best_effort(stage);
                Ok(())
            },
            |existing| {
                verify_replaceable_dest_bundle(existing, "ai.alook.desktop", parse_bundle_info_bytes)
                    .map(|_| ())
            },
        )
        .unwrap();

        let link_path = installed.join("Contents/Resources/asset-link.txt");
        assert!(fs::symlink_metadata(&link_path)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(
            fs::read_link(&link_path).unwrap(),
            PathBuf::from("asset.txt")
        );
        let xattr_check = Command::new(XATTR_PATH)
            .args(["-p", "com.apple.quarantine"])
            .arg(&installed)
            .output()
            .unwrap();
        assert!(!xattr_check.status.success());

        let verify = Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(&installed)
            .output()
            .unwrap();
        assert!(verify.status.success(), "codesign verify failed: {verify:?}");

        let (hold_ready_tx, hold_ready_rx) = std::sync::mpsc::channel();
        let held_file_path = mount_point.join("Alook.app/Contents/Info.plist");
        let holder = thread::spawn(move || {
            let file = fs::File::open(&held_file_path).unwrap();
            hold_ready_tx.send(()).unwrap();
            thread::sleep(Duration::from_millis(300));
            let released_at = Instant::now();
            drop(file);
            released_at
        });
        hold_ready_rx.recv().unwrap();

        assert!(detach_device_with_retry(&target.detach_device));
        let detach_finished = Instant::now();
        let released_at = holder.join().unwrap();
        assert!(
            detach_finished >= released_at,
            "expected busy retry to wait for open DMG handle release, finished={detach_finished:?}, released={released_at:?}"
        );

        wait_for_udzo_dmg_detach_settle(
            &target.detach_device,
            &tracked_dev_entries,
            &mount_point,
            mount_str,
        );
        cleanup.detach_device = None;

        assert_eq!(fs::read(&dmg_path).unwrap(), dmg_bytes_before);
        assert_eq!(
            fs::symlink_metadata(&dmg_path).unwrap().modified().unwrap(),
            dmg_mtime_before
        );
    }
}
