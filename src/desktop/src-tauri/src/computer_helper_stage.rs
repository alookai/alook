use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

const STAGED_HELPER_DIR_NAME: &str = "Alook";
const STAGED_HELPER_APP_NAME: &str = "Alook Computer Use.app";
const STAGED_HELPER_BIN_NAME: &str = "Alook Computer Use";
const STAGED_HELPER_STAMP_NAME: &str = "Alook Computer Use.app.stamp";
const STAGED_HELPER_LOCK_NAME: &str = ".stage.lock";
const STAGE_LOCK_WAIT_MS: u64 = 5_000;
const STAGE_LOCK_STALE_SECS: u64 = 30;
const STAGE_LOCK_RETRY_MS: u64 = 25;

fn helper_stage_lock() -> &'static std::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
}

fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    unsafe { geteuid() }
}

fn read_regular_file(path: &Path, optional: bool, allow_root: bool) -> Option<Vec<u8>> {
    let euid = current_euid();
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            let uid = meta.uid();
            if meta.file_type().is_symlink()
                || !meta.file_type().is_file()
                || (uid != euid && (!allow_root || uid != 0))
            {
                return None;
            }
            std::fs::read(path).ok()
        }
        Err(err) if optional && err.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
        Err(_) => None,
    }
}

fn compute_helper_bundle_stamp(bundle_dir: &Path, allow_root: bool) -> Option<String> {
    let contents = bundle_dir.join("Contents");
    let plist = read_regular_file(&contents.join("Info.plist"), false, allow_root)?;
    let binary = read_regular_file(
        &contents.join("MacOS").join(STAGED_HELPER_BIN_NAME),
        false,
        allow_root,
    )?;
    let code_res = read_regular_file(
        &contents.join("_CodeSignature").join("CodeResources"),
        true,
        allow_root,
    )?;
    let icon = read_regular_file(
        &contents.join("Resources").join("icon.icns"),
        true,
        allow_root,
    )?;
    let mut hasher = Sha256::new();
    hasher.update(&plist);
    hasher.update([0u8]);
    hasher.update(&binary);
    hasher.update([0u8]);
    hasher.update(&code_res);
    hasher.update([0u8]);
    hasher.update(&icon);
    Some(
        hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    )
}

fn verify_staged_helper_bundle(bundle_dir: &Path) -> Option<PathBuf> {
    crate::daemon_commands::verify_no_symlink_segments(
        bundle_dir,
        &["Contents", "Info.plist"],
        false,
        false,
    )?;
    crate::daemon_commands::verify_no_symlink_segments(
        bundle_dir,
        &["Contents", "MacOS", STAGED_HELPER_BIN_NAME],
        true,
        false,
    )
}

fn staged_helper_matches(
    staged_app: &Path,
    stamp_path: &Path,
    expected_stamp: &str,
) -> Option<PathBuf> {
    let saved_bytes = read_regular_file(stamp_path, false, false)?;
    if std::str::from_utf8(&saved_bytes).ok()?.trim() != expected_stamp {
        return None;
    }
    let staged_bin = verify_staged_helper_bundle(staged_app)?;
    if compute_helper_bundle_stamp(staged_app, false).as_deref() != Some(expected_stamp) {
        return None;
    }
    Some(staged_bin)
}

struct StageDirLock {
    path: PathBuf,
    ino: u64,
}

impl Drop for StageDirLock {
    fn drop(&mut self) {
        if let Ok(meta) = std::fs::symlink_metadata(&self.path) {
            if meta.file_type().is_dir()
                && !meta.file_type().is_symlink()
                && meta.ino() == self.ino
            {
                let _ = std::fs::remove_dir(&self.path);
            }
        }
    }
}

fn acquire_stage_lock_with_timeouts(
    stage_root: &Path,
    wait_ms: u64,
    stale_secs: u64,
) -> Option<StageDirLock> {
    let lock_path = stage_root.join(STAGED_HELPER_LOCK_NAME);
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    loop {
        match std::fs::DirBuilder::new().mode(0o700).create(&lock_path) {
            Ok(()) => {
                let meta = std::fs::symlink_metadata(&lock_path).ok()?;
                return Some(StageDirLock {
                    path: lock_path,
                    ino: meta.ino(),
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                let mut reclaimed = false;
                if let Ok(meta) = std::fs::symlink_metadata(&lock_path) {
                    let stale = meta
                        .modified()
                        .ok()
                        .and_then(|m| m.elapsed().ok())
                        .is_some_and(|age| age >= Duration::from_secs(stale_secs));
                    if stale {
                        let nonce = crate::managed_runtime::random_hex(8).ok()?;
                        let stale_dest = stage_root.join(format!(
                            "{STAGED_HELPER_LOCK_NAME}.stale-{}-{nonce}",
                            std::process::id()
                        ));
                        if std::fs::rename(&lock_path, &stale_dest).is_ok() {
                            if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
                                let _ = std::fs::remove_dir_all(&stale_dest);
                            } else {
                                let _ = std::fs::remove_file(&stale_dest);
                            }
                            reclaimed = true;
                        }
                    }
                }
                if Instant::now() >= deadline {
                    return None;
                }
                if !reclaimed {
                    std::thread::sleep(Duration::from_millis(STAGE_LOCK_RETRY_MS));
                }
            }
            Err(_) => return None,
        }
    }
}

fn write_stamp_atomically(stamp_path: &Path, tmp_stamp: &Path, expected_stamp: &str) -> bool {
    let Ok(mut f) = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(tmp_stamp)
    else {
        return false;
    };
    if writeln!(f, "{expected_stamp}").is_err() {
        return false;
    }
    drop(f);
    if let Ok(meta) = std::fs::symlink_metadata(stamp_path) {
        if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
            if std::fs::remove_dir_all(stamp_path).is_err() {
                return false;
            }
        } else if meta.file_type().is_symlink() && std::fs::remove_file(stamp_path).is_err() {
            return false;
        }
    }
    std::fs::rename(tmp_stamp, stamp_path).is_ok()
}

#[allow(clippy::disallowed_methods)]
fn stage_macos_computer_helper(bundled_bin: &Path, stage_root: &Path) -> Option<PathBuf> {
    let src_bundle = bundled_bin.parent()?.parent()?.parent()?;
    let expected_stamp = compute_helper_bundle_stamp(src_bundle, true)?;
    let _guard = helper_stage_lock().lock().unwrap_or_else(|e| e.into_inner());
    let euid = current_euid();

    if let Some(parent) = stage_root.parent() {
        std::fs::create_dir_all(parent).ok()?;
    }
    match std::fs::DirBuilder::new().mode(0o700).create(stage_root) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return None,
    }
    let root_meta = std::fs::symlink_metadata(stage_root).ok()?;
    if root_meta.file_type().is_symlink()
        || !root_meta.file_type().is_dir()
        || root_meta.uid() != euid
        || (root_meta.permissions().mode() & 0o022) != 0
    {
        return None;
    }

    let staged_app = stage_root.join(STAGED_HELPER_APP_NAME);
    let stamp_path = stage_root.join(STAGED_HELPER_STAMP_NAME);
    if let Some(staged_bin) = staged_helper_matches(&staged_app, &stamp_path, &expected_stamp) {
        return Some(staged_bin);
    }

    let _dir_lock =
        acquire_stage_lock_with_timeouts(stage_root, STAGE_LOCK_WAIT_MS, STAGE_LOCK_STALE_SECS)?;
    if let Some(staged_bin) = staged_helper_matches(&staged_app, &stamp_path, &expected_stamp) {
        return Some(staged_bin);
    }

    let nonce = crate::managed_runtime::random_hex(8).ok()?;
    let pid = std::process::id();
    let tmp_dir = stage_root.join(format!(".stage-{pid}-{nonce}"));
    let old_app = stage_root.join(format!(".old-{pid}-{nonce}"));
    let tmp_app = tmp_dir.join(STAGED_HELPER_APP_NAME);
    let tmp_stamp = stage_root.join(format!(".stamp-{pid}-{nonce}"));

    struct StageCleanup {
        tmp_dir: PathBuf,
        tmp_stamp: PathBuf,
        old_app: PathBuf,
    }
    impl Drop for StageCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.tmp_dir);
            let _ = std::fs::remove_file(&self.tmp_stamp);
            let _ = std::fs::remove_dir_all(&self.old_app);
        }
    }
    let _cleanup = StageCleanup {
        tmp_dir: tmp_dir.clone(),
        tmp_stamp: tmp_stamp.clone(),
        old_app: old_app.clone(),
    };

    std::fs::DirBuilder::new().mode(0o700).create(&tmp_dir).ok()?;
    let mut ditto = std::process::Command::new("/usr/bin/ditto");
    ditto.arg(src_bundle).arg(&tmp_app);
    let (status, _) = crate::computer_permissions::run_command_with_timeout(
        &mut ditto,
        Duration::from_secs(10),
        false,
    )?;
    if !status.success() {
        return None;
    }
    if compute_helper_bundle_stamp(&tmp_app, false).as_deref() != Some(&expected_stamp) {
        return None;
    }

    let mut moved_old = false;
    match std::fs::symlink_metadata(&staged_app) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                std::fs::remove_file(&staged_app).ok()?;
            } else {
                std::fs::rename(&staged_app, &old_app).ok()?;
                moved_old = true;
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return None,
    }
    if std::fs::rename(&tmp_app, &staged_app).is_err() {
        if moved_old {
            let _ = std::fs::rename(&old_app, &staged_app);
        }
        return None;
    }
    if !write_stamp_atomically(&stamp_path, &tmp_stamp, &expected_stamp) {
        return None;
    }
    verify_staged_helper_bundle(&staged_app)
}

fn default_macos_helper_stage_root_for_home(home: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let home_path = PathBuf::from(home?);
    if !home_path.is_absolute() {
        return None;
    }
    Some(
        home_path
            .join("Library")
            .join("Application Support")
            .join(STAGED_HELPER_DIR_NAME),
    )
}

static STAGE_FALLBACK_REPORTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn should_report_stage_fallback(reported: &std::sync::atomic::AtomicBool, staged: bool) -> bool {
    if staged {
        reported.store(false, std::sync::atomic::Ordering::Relaxed);
        return false;
    }
    !reported.swap(true, std::sync::atomic::Ordering::Relaxed)
}

fn select_verified_staged_helper(
    staged: PathBuf,
    verify_app: impl FnOnce(&Path) -> bool,
) -> Option<PathBuf> {
    let app_bundle = staged.parent()?.parent()?.parent()?;
    if verify_app(app_bundle) {
        Some(staged)
    } else {
        None
    }
}

pub(crate) fn resolve_computer_helper() -> Option<PathBuf> {
    let bundled = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(crate::daemon_commands::resolve_bundled_computer_helper)?;
    if crate::app_origin::is_dev_mode() {
        return Some(bundled);
    }
    let started = Instant::now();
    let home = std::env::var_os("HOME");
    let Some(stage_root) = default_macos_helper_stage_root_for_home(home.as_deref()) else {
        if should_report_stage_fallback(&STAGE_FALLBACK_REPORTED, false) {
            crate::native_telemetry::report_analytics_event(
                "operation",
                "native.permissions",
                "computer_use",
                "stage_fallback",
                "error",
                Some("invalid_home"),
                None,
            );
        }
        return Some(bundled);
    };
    if let Some(staged) = stage_macos_computer_helper(&bundled, &stage_root) {
        if let Some(verified) = select_verified_staged_helper(
            staged,
            crate::daemon_commands::verify_macos_helper_app_if_required,
        ) {
            should_report_stage_fallback(&STAGE_FALLBACK_REPORTED, true);
            return Some(verified);
        }
        if should_report_stage_fallback(&STAGE_FALLBACK_REPORTED, false) {
            crate::native_telemetry::report_analytics_event(
                "operation",
                "native.permissions",
                "computer_use",
                "stage_fallback",
                "error",
                Some("stage_codesign_failed"),
                Some(started.elapsed().as_millis() as u64),
            );
        }
        return None;
    }
    if should_report_stage_fallback(&STAGE_FALLBACK_REPORTED, false) {
        crate::native_telemetry::report_analytics_event(
            "operation",
            "native.permissions",
            "computer_use",
            "stage_fallback",
            "error",
            Some("stage_failed"),
            Some(started.elapsed().as_millis() as u64),
        );
    }
    Some(bundled)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOLDEN_STAMP: &str = "c9f0c87ed70e89dd8e4b2f5b203e8f9b78203dcfde70b6ba7702d9fd101fa2b7";

    fn make_bundle(root: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let app = root.join("Alook.app/Contents/Helpers/Alook Computer Use.app");
        let bin = app.join("Contents/MacOS/Alook Computer Use");
        let code_res = app.join("Contents/_CodeSignature/CodeResources");
        let icon = app.join("Contents/Resources/icon.icns");
        std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(code_res.parent().unwrap()).unwrap();
        std::fs::create_dir_all(icon.parent().unwrap()).unwrap();
        std::fs::write(app.join("Contents/Info.plist"), b"<plist>golden-v1</plist>").unwrap();
        std::fs::write(&bin, b"#!/bin/sh\necho golden-v1\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&code_res, b"<code-resources-v1/>").unwrap();
        std::fs::write(&icon, b"icns-golden-v1").unwrap();
        (app, bin, icon)
    }

    #[test]
    fn golden_stamp_parity_staging_resync_and_security_guards() {
        let tmp = tempfile::tempdir().unwrap();
        let (src_app, src_bin, src_icon) = make_bundle(tmp.path());
        assert_eq!(
            compute_helper_bundle_stamp(&src_app, true).as_deref(),
            Some(GOLDEN_STAMP)
        );
        assert_eq!(
            default_macos_helper_stage_root_for_home(Some(std::ffi::OsStr::new("relative/home"))),
            None
        );
        assert_eq!(
            default_macos_helper_stage_root_for_home(Some(std::ffi::OsStr::new("/abs/home"))),
            Some(PathBuf::from("/abs/home/Library/Application Support/Alook"))
        );

        let fallback_flag = std::sync::atomic::AtomicBool::new(false);
        assert!(should_report_stage_fallback(&fallback_flag, false));
        assert!(!should_report_stage_fallback(&fallback_flag, false));
        assert!(!should_report_stage_fallback(&fallback_flag, true));
        assert!(should_report_stage_fallback(&fallback_flag, false));

        let stage_root = tmp.path().join("AppSupport/Alook");
        let staged_bin = stage_macos_computer_helper(&src_bin, &stage_root).unwrap();
        let staged_app = stage_root.join(STAGED_HELPER_APP_NAME);
        let stamp_path = stage_root.join(STAGED_HELPER_STAMP_NAME);
        assert_eq!(staged_bin, staged_app.join("Contents/MacOS/Alook Computer Use"));
        assert_eq!(
            select_verified_staged_helper(staged_bin.clone(), |app| app == staged_app.as_path()),
            Some(staged_bin.clone())
        );
        assert!(select_verified_staged_helper(staged_bin.clone(), |_| false).is_none());
        assert_eq!(std::fs::read_to_string(&stamp_path).unwrap().trim(), GOLDEN_STAMP);
        assert_eq!(
            std::fs::symlink_metadata(&stamp_path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        // Tampering staged binary forces automatic re-sync.
        std::fs::write(&staged_bin, b"tampered").unwrap();
        let resynced = stage_macos_computer_helper(&src_bin, &stage_root).unwrap();
        assert_eq!(std::fs::read(&resynced).unwrap(), b"#!/bin/sh\necho golden-v1\n");

        // Stray directory at stamp_path is replaced cleanly instead of silently failing.
        std::fs::remove_file(&stamp_path).unwrap();
        std::fs::create_dir(&stamp_path).unwrap();
        assert_eq!(stage_macos_computer_helper(&src_bin, &stage_root), Some(staged_bin.clone()));
        assert_eq!(std::fs::read_to_string(&stamp_path).unwrap().trim(), GOLDEN_STAMP);

        // Updating source icon refreshes stamp and staged icon.
        std::fs::write(&src_icon, b"icns-v2").unwrap();
        assert_eq!(stage_macos_computer_helper(&src_bin, &stage_root), Some(staged_bin.clone()));
        assert_eq!(std::fs::read(staged_app.join("Contents/Resources/icon.icns")).unwrap(), b"icns-v2");
        assert_ne!(std::fs::read_to_string(&stamp_path).unwrap().trim(), GOLDEN_STAMP);

        // Symlink stage_root and group-writable stage_root are rejected fail-closed.
        let sym_root = tmp.path().join("sym-root");
        std::os::unix::fs::symlink(&stage_root, &sym_root).unwrap();
        assert!(stage_macos_computer_helper(&src_bin, &sym_root).is_none());

        let gw_root = tmp.path().join("gw-root");
        std::fs::create_dir(&gw_root).unwrap();
        std::fs::set_permissions(&gw_root, std::fs::Permissions::from_mode(0o770)).unwrap();
        assert!(stage_macos_computer_helper(&src_bin, &gw_root).is_none());
    }

    #[test]
    fn lock_handles_non_empty_stale_reclaim_inode_check_bounded_wait_and_concurrency() {
        let tmp = tempfile::tempdir().unwrap();
        let (_src_app, src_bin, _src_icon) = make_bundle(tmp.path());

        // Non-empty stale .stage.lock (e.g. .DS_Store inside) is reclaimed atomically via rename.
        let stale_root = tmp.path().join("StaleLock/Alook");
        std::fs::DirBuilder::new().mode(0o700).recursive(true).create(&stale_root).unwrap();
        let lock_dir = stale_root.join(STAGED_HELPER_LOCK_NAME);
        std::fs::create_dir(&lock_dir).unwrap();
        std::fs::write(lock_dir.join(".DS_Store"), b"finder").unwrap();
        assert!(std::process::Command::new("/usr/bin/touch")
            .args(["-t", "202001010000"])
            .arg(&lock_dir)
            .status()
            .unwrap()
            .success());
        std::fs::write(stale_root.join(STAGED_HELPER_APP_NAME), b"stray-file").unwrap();
        let reclaimed = stage_macos_computer_helper(&src_bin, &stale_root).unwrap();
        assert_eq!(
            reclaimed,
            stale_root.join(STAGED_HELPER_APP_NAME).join("Contents/MacOS/Alook Computer Use")
        );
        assert!(!lock_dir.exists());

        // Inode mismatch on Drop must NOT unlink a replacement lock dir held by another process.
        let ino_root = tmp.path().join("InoLock");
        std::fs::DirBuilder::new().mode(0o700).create(&ino_root).unwrap();
        let guard = acquire_stage_lock_with_timeouts(&ino_root, 500, 30).unwrap();
        let lock_path = ino_root.join(STAGED_HELPER_LOCK_NAME);
        std::fs::remove_dir(&lock_path).unwrap();
        std::fs::create_dir(&lock_path).unwrap();
        let replacement_ino = std::fs::symlink_metadata(&lock_path).unwrap().ino();
        drop(guard);
        assert!(lock_path.exists());
        assert_eq!(std::fs::symlink_metadata(&lock_path).unwrap().ino(), replacement_ino);

        // Unremovable/fresh lock respects bounded deadline without spinning forever.
        let started = Instant::now();
        assert!(acquire_stage_lock_with_timeouts(&ino_root, 80, 30).is_none());
        assert!(started.elapsed() >= Duration::from_millis(70));
        assert!(started.elapsed() < Duration::from_secs(2));

        // Concurrent staging calls serialize cleanly.
        let race_root = tmp.path().join("RaceStage/Alook");
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let bin = src_bin.clone();
                let root = race_root.clone();
                std::thread::spawn(move || stage_macos_computer_helper(&bin, &root))
            })
            .collect();
        let expected = race_root
            .join(STAGED_HELPER_APP_NAME)
            .join("Contents/MacOS/Alook Computer Use");
        for h in handles {
            assert_eq!(h.join().unwrap().as_deref(), Some(expected.as_path()));
        }
        assert!(!race_root.join(STAGED_HELPER_LOCK_NAME).exists());
    }
}
