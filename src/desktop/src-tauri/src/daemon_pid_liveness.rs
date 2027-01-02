use std::path::Path;

use crate::daemon_commands::valid_machine_id;
use crate::daemon_local_machines::{
    lockfile_liveness_with, malformed_pid_hint, parse_pid_from_json, read_bounded_regular_file,
    try_acquire_cleanup_launch_lock_with, ProcessLiveness, MAX_METADATA_FILE_BYTES,
    STALE_CLEANUP_LOCK_AGE, STALE_CORRUPT_PIDFILE_AGE,
};

/// Classifies a Windows `ERROR_ACCESS_DENIED` PID using ToolHelp32's unprivileged
/// `szExeFile`. Fail-closed on snapshot errors or expected executables (`node.exe`,
/// `alook.exe`, `alook-desktop.exe`, `alook-cli-shim.exe`); missing or unrelated OS
/// executables prove PID reuse (`Dead`).
#[cfg(any(windows, test))]
pub(crate) fn classify_windows_access_denied_snapshot(
    snapshot_exe: Result<Option<&str>, ()>,
) -> ProcessLiveness {
    match snapshot_exe {
        Err(()) => ProcessLiveness::AccessDenied,
        Ok(None) => ProcessLiveness::Dead,
        Ok(Some(exe)) => {
            let base = exe.rsplit(['\\', '/']).next().unwrap_or(exe).trim();
            let keep_denied = base.is_empty()
                || base.eq_ignore_ascii_case("node.exe")
                || base.eq_ignore_ascii_case("alook.exe")
                || base.eq_ignore_ascii_case("alook-desktop.exe")
                || base.eq_ignore_ascii_case("alook-cli-shim.exe");
            if keep_denied { ProcessLiveness::AccessDenied } else { ProcessLiveness::Dead }
        }
    }
}

#[cfg(unix)]
pub(crate) fn raw_process_liveness(pid: u32) -> ProcessLiveness {
    let Ok(raw_pid) = i32::try_from(pid) else { return ProcessLiveness::Dead };
    if raw_pid <= 1 { return ProcessLiveness::Dead; }
    extern "C" { fn kill(pid: i32, sig: i32) -> i32; }
    if unsafe { kill(raw_pid, 0) == 0 } { return ProcessLiveness::Alive; }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(3) => ProcessLiveness::Dead,
        Some(1) => ProcessLiveness::AccessDenied,
        _ => ProcessLiveness::Unknown,
    }
}

#[cfg(unix)]
pub(crate) fn process_liveness(pid: u32) -> ProcessLiveness { raw_process_liveness(pid) }

#[cfg(windows)]
fn lookup_windows_process_exe_name(pid: u32) -> Result<Option<String>, ()> {
    use windows::Win32::Foundation::{CloseHandle, ERROR_NO_MORE_FILES, HANDLE};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    struct Guard(HANDLE);
    impl Drop for Guard {
        fn drop(&mut self) { let _ = unsafe { CloseHandle(self.0) }; }
    }

    let h = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(|_| ())?;
    if h.is_invalid() { return Err(()); }
    let _guard = Guard(h);
    let mut pe = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut res = unsafe { Process32FirstW(h, &mut pe) };
    loop {
        match res {
            Ok(()) => {
                if pe.th32ProcessID == pid {
                    let len = pe.szExeFile.iter().position(|&c| c == 0).unwrap_or(pe.szExeFile.len());
                    return Ok(Some(String::from_utf16_lossy(&pe.szExeFile[..len])));
                }
                pe.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                res = unsafe { Process32NextW(h, &mut pe) };
            }
            Err(e) if e.code() == ERROR_NO_MORE_FILES.to_hresult() => return Ok(None),
            Err(_) => return Err(()),
        }
    }
}

#[cfg(windows)]
pub(crate) fn raw_process_liveness(pid: u32) -> ProcessLiveness {
    use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid <= 1 { return ProcessLiveness::Dead; }
    match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(h) => {
            let mut code = 0u32;
            let ok = unsafe { GetExitCodeProcess(h, &mut code) }.is_ok();
            let _ = unsafe { CloseHandle(h) };
            if !ok {
                ProcessLiveness::Unknown
            } else if code == 259 {
                ProcessLiveness::Alive
            } else {
                ProcessLiveness::Dead
            }
        }
        Err(e) if e.code() == ERROR_ACCESS_DENIED.to_hresult() => ProcessLiveness::AccessDenied,
        Err(e) if e.code() == ERROR_INVALID_PARAMETER.to_hresult() => ProcessLiveness::Dead,
        Err(_) => ProcessLiveness::Unknown,
    }
}

#[cfg(windows)]
pub(crate) fn process_liveness(pid: u32) -> ProcessLiveness {
    match raw_process_liveness(pid) {
        ProcessLiveness::AccessDenied => {
            let exe = lookup_windows_process_exe_name(pid);
            classify_windows_access_denied_snapshot(
                exe.as_ref().map(|o| o.as_deref()).map_err(|_| ()),
            )
        }
        other => other,
    }
}

pub(crate) fn is_process_alive(pid: u32) -> bool { process_liveness(pid) != ProcessLiveness::Dead }

pub(crate) fn with_evict_file_lock<F>(evict_lock_path: &Path, action: F) -> Result<bool, String>
where
    F: FnOnce() -> Result<bool, String>,
{
    if std::fs::symlink_metadata(evict_lock_path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("symlink_rejected: {}", evict_lock_path.display()));
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let evict_file = opts
        .open(evict_lock_path)
        .map_err(|e| format!("failed opening {}: {e}", evict_lock_path.display()))?;
    let outcome = match evict_file.try_lock() {
        Ok(()) => action(),
        Err(std::fs::TryLockError::WouldBlock) => Ok(false),
        Err(std::fs::TryLockError::Error(e)) => {
            Err(format!("failed locking {}: {e}", evict_lock_path.display()))
        }
    };
    drop(evict_file);
    outcome
}

fn inspect_recycled_ownership_file<R, P>(
    path: &Path,
    min_malformed_age: std::time::Duration,
    raw_probe: &mut R,
    resolved_probe: &mut P,
) -> Option<String>
where
    R: FnMut(u32) -> ProcessLiveness,
    P: FnMut(u32) -> ProcessLiveness,
{
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_METADATA_FILE_BYTES {
        return None;
    }
    let raw = read_bounded_regular_file(path)?;
    let (pid, is_valid_json) = match parse_pid_from_json(&raw) {
        Some(v) => (v, true),
        None => (malformed_pid_hint(&raw)?, false),
    };
    if !is_valid_json {
        let aged = meta.modified().ok().and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= min_malformed_age);
        if !aged {
            return None;
        }
    }
    let recycled = raw_probe(pid) == ProcessLiveness::AccessDenied
        && resolved_probe(pid) == ProcessLiveness::Dead;
    recycled.then_some(raw)
}

fn evict_recycled_regular_file<R, P>(
    dir: &Path,
    path: &Path,
    expected_raw: &str,
    min_malformed_age: std::time::Duration,
    raw_probe: &mut R,
    resolved_probe: &mut P,
) -> Result<bool, String>
where
    R: FnMut(u32) -> ProcessLiveness,
    P: FnMut(u32) -> ProcessLiveness,
{
    let Some(cur_raw) =
        inspect_recycled_ownership_file(path, min_malformed_age, raw_probe, resolved_probe)
    else {
        return Ok(false);
    };
    if cur_raw != expected_raw {
        return Ok(false);
    }
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("lock");
    let tmp = dir.join(format!(
        ".{name}.evict.{}.{}", std::process::id(), crate::managed_runtime::random_hex(12)?
    ));
    match std::fs::rename(path, &tmp) {
        Ok(()) => { let _ = std::fs::remove_file(&tmp); Ok(true) }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("failed evicting recycled {name}: {e}")),
    }
}

/// Evicts provably recycled ownership files (`.start.lock`, `daemon.launch.lock`,
/// `daemon.replace.lock`, `daemon.pid`) where `raw_probe == AccessDenied` while
/// `resolved_probe == Dead`, before spawning `alook daemon start` whose Node
/// `process.kill(pid, 0)` would otherwise fail with `EPERM`.
pub(crate) fn evict_recycled_ownership_files_with<R, P>(
    base_dir: &Path, machine_id: Option<&str>, mut raw_probe: R, mut resolved_probe: P,
) -> Result<bool, String>
where
    R: FnMut(u32) -> ProcessLiveness,
    P: FnMut(u32) -> ProcessLiveness,
{
    if let Some(id) = machine_id {
        if !valid_machine_id(id) { return Err("invalid Community machine identity".into()); }
    }
    let daemons_dir = base_dir.join("daemons");
    match std::fs::symlink_metadata(&daemons_dir) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_dir() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Ok(_) => return Err("unsafe daemons directory".into()),
        Err(e) => return Err(format!("failed inspecting daemons directory: {e}")),
    }
    let coarse_path = daemons_dir.join(".start.lock");
    let mut evicted = if let Some(coarse_raw) = inspect_recycled_ownership_file(
        &coarse_path, STALE_CLEANUP_LOCK_AGE, &mut raw_probe, &mut resolved_probe,
    ) {
        with_evict_file_lock(&daemons_dir.join(".start.evict.lock"), || {
            evict_recycled_regular_file(
                &daemons_dir, &coarse_path, &coarse_raw, STALE_CLEANUP_LOCK_AGE,
                &mut raw_probe, &mut resolved_probe,
            )
        })?
    } else {
        false
    };
    let Some(id) = machine_id else { return Ok(evicted); };
    let machine_dir = daemons_dir.join(id);
    match std::fs::symlink_metadata(&machine_dir) {
        Ok(m) if !m.file_type().is_symlink() && m.file_type().is_dir() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(evicted),
        Ok(_) => return Err("unsafe machine directory".into()),
        Err(e) => return Err(format!("failed inspecting machine directory: {e}")),
    }
    let (launch_path, replace_path, pid_path) = (
        machine_dir.join("daemon.launch.lock"),
        machine_dir.join("daemon.replace.lock"),
        machine_dir.join("daemon.pid"),
    );
    if let Some(launch_raw) = inspect_recycled_ownership_file(
        &launch_path, STALE_CLEANUP_LOCK_AGE, &mut raw_probe, &mut resolved_probe,
    ) {
        if with_evict_file_lock(&machine_dir.join("daemon.launch.evict.lock"), || {
            evict_recycled_regular_file(
                &machine_dir, &launch_path, &launch_raw, STALE_CLEANUP_LOCK_AGE,
                &mut raw_probe, &mut resolved_probe,
            )
        })? {
            evicted = true;
        }
    }
    let replace_recycled = inspect_recycled_ownership_file(
        &replace_path, STALE_CLEANUP_LOCK_AGE, &mut raw_probe, &mut resolved_probe,
    );
    let pid_recycled = inspect_recycled_ownership_file(
        &pid_path, STALE_CORRUPT_PIDFILE_AGE, &mut raw_probe, &mut resolved_probe,
    );
    if replace_recycled.is_none() && pid_recycled.is_none() {
        return Ok(evicted);
    }
    let Some(_lock_guard) = try_acquire_cleanup_launch_lock_with(
        &machine_dir, id, false, STALE_CLEANUP_LOCK_AGE, &mut resolved_probe,
    )? else {
        return Ok(evicted);
    };
    if let Some(ref replace_raw) = replace_recycled {
        if evict_recycled_regular_file(
            &machine_dir, &replace_path, replace_raw, STALE_CLEANUP_LOCK_AGE,
            &mut raw_probe, &mut resolved_probe,
        )? {
            evicted = true;
        }
    }
    if lockfile_liveness_with(&replace_path, STALE_CLEANUP_LOCK_AGE, &mut resolved_probe)
        != ProcessLiveness::Dead
    {
        return Ok(evicted);
    }
    if let Some(ref pid_raw) = pid_recycled {
        if evict_recycled_regular_file(
            &machine_dir, &pid_path, pid_raw, STALE_CORRUPT_PIDFILE_AGE,
            &mut raw_probe, &mut resolved_probe,
        )? {
            evicted = true;
        }
    }
    Ok(evicted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alook-pid-liveness-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("daemons")).unwrap();
        dir
    }

    fn set_file_mtime(path: &Path, time: std::time::SystemTime) {
        let f = std::fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(time).unwrap();
    }

    #[test]
    fn classifies_windows_access_denied_snapshot_fail_closed_and_recovers_recycled_pids() {
        // Verify exact Windows callsite conversion Result<Option<String>, ()> -> Result<Option<&str>, ()>.
        let owned_node: Result<Option<String>, ()> = Ok(Some("node.exe".to_string()));
        assert_eq!(
            classify_windows_access_denied_snapshot(
                owned_node.as_ref().map(|o| o.as_deref()).map_err(|_| ()),
            ),
            ProcessLiveness::AccessDenied
        );
        let owned_ppl: Result<Option<String>, ()> = Ok(Some("MsMpEng.exe".to_string()));
        assert_eq!(
            classify_windows_access_denied_snapshot(
                owned_ppl.as_ref().map(|o| o.as_deref()).map_err(|_| ()),
            ),
            ProcessLiveness::Dead
        );
        let owned_err: Result<Option<String>, ()> = Err(());
        assert_eq!(
            classify_windows_access_denied_snapshot(
                owned_err.as_ref().map(|o| o.as_deref()).map_err(|_| ()),
            ),
            ProcessLiveness::AccessDenied
        );

        // Snapshot error or empty exe name MUST stay fail-closed as AccessDenied.
        assert_eq!(classify_windows_access_denied_snapshot(Err(())), ProcessLiveness::AccessDenied);
        assert_eq!(classify_windows_access_denied_snapshot(Ok(Some(""))), ProcessLiveness::AccessDenied);
        assert_eq!(classify_windows_access_denied_snapshot(Ok(Some("   "))), ProcessLiveness::AccessDenied);

        // Missing PID in process table -> exited -> Dead.
        assert_eq!(classify_windows_access_denied_snapshot(Ok(None)), ProcessLiveness::Dead);

        // Elevated / foreign-session daemon, desktop, and CLI shim exes stay fail-closed as AccessDenied.
        for expected_exe in [
            "node.exe",
            "NODE.EXE",
            r"C:\Program Files\nodejs\node.exe",
            "Alook.exe",
            "ALOOK.EXE",
            "alook-desktop.exe",
            "ALOOK-DESKTOP.EXE",
            r"C:\Program Files\Alook\alook-desktop.exe",
            "alook-cli-shim.exe",
            r"D:\app\bin\alook-cli-shim.exe",
        ] {
            assert_eq!(
                classify_windows_access_denied_snapshot(Ok(Some(expected_exe))),
                ProcessLiveness::AccessDenied,
                "expected {expected_exe} to stay fail-closed as AccessDenied"
            );
        }

        // Unrelated Windows PPL / SYSTEM / service / installer processes prove PID recycling -> Dead.
        for recycled in [
            "MsMpEng.exe",
            "svchost.exe",
            "TiWorker.exe",
            "csrss.exe",
            "SecurityHealthService.exe",
            "msiexec.exe",
            "System",
        ] {
            assert_eq!(
                classify_windows_access_denied_snapshot(Ok(Some(recycled))),
                ProcessLiveness::Dead,
                "expected {recycled} to classify as recycled Dead"
            );
        }
    }

    #[test]
    fn evicts_recycled_pid_and_lockfiles_and_stays_fail_closed_on_symlinks_live_locks_and_elevated_node() {
        let root = make_temp_dir("evict-recycled-pid");
        let id = "cm_recycle01";
        let daemons_dir = root.join("daemons");
        let machine_dir = daemons_dir.join(id);
        std::fs::create_dir_all(&machine_dir).unwrap();
        let pid_path = machine_dir.join("daemon.pid");
        let launch_lock = machine_dir.join("daemon.launch.lock");
        let replace_lock = machine_dir.join("daemon.replace.lock");
        let coarse_lock = daemons_dir.join(".start.lock");
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(60);

        // 1) Invalid machine id rejected.
        assert!(evict_recycled_ownership_files_with(
            &root, Some("../bad"), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
        )
        .is_err());

        // 2) Missing files -> Ok(false).
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            false
        );

        // 3) Elevated node.exe (raw=AccessDenied, resolved=AccessDenied) -> preserved!
        std::fs::write(&pid_path, r#"{"pid":4128,"machineId":"cm_recycle01"}"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::AccessDenied,
            )
            .unwrap(),
            false
        );
        assert!(pid_path.exists());

        // 4) Normal live or dead pid (raw != AccessDenied) -> untouched by recycled evictor.
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::Alive, |_| ProcessLiveness::Alive,
            )
            .unwrap(),
            false
        );
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::Dead, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            false
        );
        assert!(pid_path.exists());

        // 5) Active daemon.launch.lock -> refuses eviction and leaves daemon.pid intact.
        std::fs::write(&launch_lock, r#"{"pid":9999,"machineId":"cm_recycle01"}"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root,
                Some(id),
                |pid| if pid == 4128 { ProcessLiveness::AccessDenied } else { ProcessLiveness::Alive },
                |pid| if pid == 4128 { ProcessLiveness::Dead } else { ProcessLiveness::Alive },
            )
            .unwrap(),
            false
        );
        assert!(pid_path.exists());
        std::fs::remove_file(&launch_lock).unwrap();

        // 6) Active daemon.replace.lock -> refuses eviction and leaves daemon.pid intact.
        std::fs::write(&replace_lock, r#"{"pid":9998,"machineId":"cm_recycle01"}"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root,
                Some(id),
                |pid| if pid == 4128 { ProcessLiveness::AccessDenied } else { ProcessLiveness::Alive },
                |pid| if pid == 4128 { ProcessLiveness::Dead } else { ProcessLiveness::Alive },
            )
            .unwrap(),
            false
        );
        assert!(pid_path.exists());
        std::fs::remove_file(&replace_lock).unwrap();

        // 7) Provably recycled daemon.pid -> evicted cleanly and daemon.launch.lock released.
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            true
        );
        assert!(!pid_path.exists());
        assert!(!launch_lock.exists());

        // 8) Provably recycled .start.lock, daemon.launch.lock, and daemon.replace.lock -> all evicted!
        std::fs::write(&coarse_lock, r#"{"pid":4201,"machineId":"coarse"}"#).unwrap();
        std::fs::write(&launch_lock, r#"{"pid":4202,"machineId":"cm_recycle01"}"#).unwrap();
        std::fs::write(&replace_lock, r#"{"pid":4203,"machineId":"cm_recycle01"}"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            true
        );
        assert!(!coarse_lock.exists());
        assert!(!launch_lock.exists());
        assert!(!replace_lock.exists());

        // 9) Aged malformed recycled daemon.launch.lock -> evicted; young malformed -> stays fail-closed.
        std::fs::write(&launch_lock, r#"{"pid":4205,"truncated"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            false
        );
        assert!(launch_lock.exists());
        set_file_mtime(&launch_lock, past);
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            true
        );
        assert!(!launch_lock.exists());

        // 10) Future-mtime valid JSON recycled daemon.launch.lock -> evicted cleanly!
        std::fs::write(&launch_lock, r#"{"pid":4206,"machineId":"cm_recycle01"}"#).unwrap();
        set_file_mtime(&launch_lock, future);
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            true
        );
        assert!(!launch_lock.exists());

        // 11) First-pair (machine_id=None) also evicts recycled .start.lock without requiring machine_dir.
        std::fs::write(&coarse_lock, r#"{"pid":4204,"machineId":"coarse"}"#).unwrap();
        assert_eq!(
            evict_recycled_ownership_files_with(
                &root, None, |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .unwrap(),
            true
        );
        assert!(!coarse_lock.exists());

        // 12) Symlinked daemon.pid, symlinked machine_dir, and symlinked daemons_dir stay fail-closed.
        #[cfg(unix)]
        {
            let target = root.join("victim.json");
            std::fs::write(&target, r#"{"pid":4128}"#).unwrap();
            std::os::unix::fs::symlink(&target, &pid_path).unwrap();
            assert_eq!(
                evict_recycled_ownership_files_with(
                    &root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
                )
                .unwrap(),
                false
            );
            assert!(target.exists());
            let _ = std::fs::remove_file(&pid_path);

            let real_machine = root.join("real_machine");
            std::fs::create_dir_all(&real_machine).unwrap();
            std::fs::write(real_machine.join("daemon.pid"), r#"{"pid":4128}"#).unwrap();
            let sym_id = "cm_symdir001";
            std::os::unix::fs::symlink(&real_machine, daemons_dir.join(sym_id)).unwrap();
            assert!(evict_recycled_ownership_files_with(
                &root, Some(sym_id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .is_err());
            assert!(real_machine.join("daemon.pid").exists());

            let sym_root = make_temp_dir("evict-sym-daemons");
            let _ = std::fs::remove_dir_all(sym_root.join("daemons"));
            std::os::unix::fs::symlink(&daemons_dir, sym_root.join("daemons")).unwrap();
            assert!(evict_recycled_ownership_files_with(
                &sym_root, Some(id), |_| ProcessLiveness::AccessDenied, |_| ProcessLiveness::Dead,
            )
            .is_err());
            let _ = std::fs::remove_dir_all(&sym_root);
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
