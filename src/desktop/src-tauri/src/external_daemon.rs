use crate::daemon_commands::{parse_semver, spawn_detached_managed_process, DaemonRuntimeCapability};
use crate::daemon_coordinator::ManagedLaunchPaths;
use crate::daemon_manifest::parse_managed_semver;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const EXTERNAL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_EXTERNAL_NODE: (u64, u64, u64) = (22, 12, 0);

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VerifiedExternalLaunch {
    pub(crate) node_bin: PathBuf, pub(crate) node_version: String, pub(crate) cli_entry: PathBuf, pub(crate) daemon_version: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExternalDaemonProbeOutcome { Verified(VerifiedExternalLaunch), Absent, Unavailable { reason: String } }
#[derive(Clone, Debug)]
pub(crate) enum DaemonRuntimeResolution {
    VerifiedExternal(VerifiedExternalLaunch), VerifiedManaged(ManagedLaunchPaths), NeedsInstall, Unavailable { reason: String },
}
impl DaemonRuntimeResolution {
    pub(crate) fn to_capability(&self) -> DaemonRuntimeCapability {
        match self {
            Self::VerifiedExternal(e) => DaemonRuntimeCapability { available: true, reason: None, node_version: Some(format!("v{}", e.node_version)) },
            Self::VerifiedManaged(m) => DaemonRuntimeCapability { available: true, reason: None, node_version: Some(format!("v{}", m.node_version)) },
            Self::NeedsInstall => DaemonRuntimeCapability { available: false, reason: Some("Alook local connector runtime is not installed yet. Retry setup to install it.".into()), node_version: None },
            Self::Unavailable { reason } => DaemonRuntimeCapability { available: false, reason: Some(reason.clone()), node_version: None },
        }
    }
}
fn path_env_value(env: &[(String, String)]) -> Option<&str> {
    env.iter().find(|(k, _)| if cfg!(windows) { k.eq_ignore_ascii_case("PATH") } else { k == "PATH" }).map(|(_, v)| v.as_str())
}
fn is_inside_dir(candidate: &Path, root: &Path) -> bool {
    candidate.starts_with(root)
        || fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf())
            .starts_with(fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()))
}
fn is_trusted_absolute_path(path: &Path, managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> bool {
    if !path.is_absolute() || managed_root.is_some_and(|root| is_inside_dir(path, root)) { return false; }
    if allow_temp { return true; }
    let mut temps = vec![std::env::temp_dir()];
    #[cfg(not(windows))]
    temps.extend(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"].into_iter().map(PathBuf::from));
    for key in ["TMPDIR", "TEMP", "TMP"] {
        if let Some((_, v)) = env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).filter(|(_, v)| !v.trim().is_empty()) { temps.push(PathBuf::from(v.trim())); }
    }
    !temps.into_iter().any(|r| is_inside_dir(path, &r))
}
fn is_executable_file(path: &Path) -> bool {
    let Ok(m) = fs::metadata(path) else { return false };
    if !m.is_file() { return false; }
    #[cfg(unix)]
    { use std::os::unix::fs::PermissionsExt; m.permissions().mode() & 0o111 != 0 }
    #[cfg(not(unix))]
    { true }
}
fn has_js_ext(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "js" | "mjs" | "cjs"))
}
fn verify_daemon_package_entry(entry: &Path, managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> Option<PathBuf> {
    let canon = fs::canonicalize(entry).ok()?;
    if !has_js_ext(&canon) || !fs::metadata(&canon).ok()?.is_file() || !is_trusted_absolute_path(&canon, managed_root, env, allow_temp) { return None; }
    let mut cur = canon.parent();
    for _ in 0..4 {
        let dir = cur?;
        let pkg_path = dir.join("package.json");
        if fs::symlink_metadata(&pkg_path).is_ok_and(|m| !m.file_type().is_symlink() && m.is_file() && m.len() <= 65536) {
            let pkg: serde_json::Value = serde_json::from_str(&fs::read_to_string(&pkg_path).ok()?).ok()?;
            if pkg.get("name").and_then(|v| v.as_str()) != Some("@alook/daemon") { return None; }
            return (fs::canonicalize(dir.join(pkg.get("bin")?.get("alook-daemon")?.as_str()?)).ok()? == canon).then_some(canon);
        }
        cur = dir.parent();
    }
    None
}
fn extract_npm_shim_entry(shim: &Path) -> Option<PathBuf> {
    let m = fs::metadata(shim).ok()?;
    if !m.is_file() || m.len() == 0 || m.len() > 8192 { return None; }
    let text = fs::read_to_string(shim).ok()?;
    if text.contains("ALOOK_MANAGED_ROOT") || text.contains("current.json") { return None; }
    let dir = shim.parent()?;
    for tok in text.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'')) {
        let norm = tok.replace('\\', "/");
        if let Some(rel) = norm.find("node_modules/@alook/daemon/").map(|i| &norm[i..]).filter(|r| has_js_ext(Path::new(r))) {
            for cand in [Some(dir.join(rel)), dir.parent().map(|p| p.join("lib").join(rel))].into_iter().flatten() {
                if cand.is_file() { return Some(cand); }
            }
        }
    }
    None
}
fn resolve_external_cli_entry(cand: &Path, managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> Option<PathBuf> {
    let name = cand.file_name()?.to_str()?;
    let valid = if cfg!(windows) { name.eq_ignore_ascii_case("alook-daemon.cmd") || name.eq_ignore_ascii_case("alook-daemon") } else { name == "alook-daemon" };
    if !valid || !is_trusted_absolute_path(cand, managed_root, env, allow_temp) { return None; }
    let canon = fs::canonicalize(cand).ok()?;
    if !is_trusted_absolute_path(&canon, managed_root, env, allow_temp) { return None; }
    if has_js_ext(&canon) { verify_daemon_package_entry(&canon, managed_root, env, allow_temp) } else { extract_npm_shim_entry(&canon).and_then(|e| verify_daemon_package_entry(&e, managed_root, env, allow_temp)) }
}
fn resolve_external_node_bin(shim_dir: &Path, managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> Option<PathBuf> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut dirs = vec![shim_dir.to_path_buf()];
    if let Some(p) = path_env_value(env) { dirs.extend(std::env::split_paths(p)); }
    dirs.into_iter().filter(|d| is_trusted_absolute_path(d, managed_root, env, allow_temp)).find_map(|d| {
        let c = fs::canonicalize(d.join(node_name)).ok()?;
        (is_trusted_absolute_path(&c, managed_root, env, allow_temp) && is_executable_file(&c)).then_some(c)
    })
}

fn minimal_probe_env(env: &[(String, String)]) -> Vec<(String, String)> {
    const ALLOWED: &[&str] = if cfg!(windows) { &["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] } else { &["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"] };
    env.iter().filter(|(k, _)| ALLOWED.iter().any(|a| if cfg!(windows) { k.eq_ignore_ascii_case(a) } else { k == a })).cloned().collect()
}
fn probe_external_candidate(node_bin: &Path, cli_entry: &Path, env: &[(String, String)]) -> Option<VerifiedExternalLaunch> {
    let probe_env = minimal_probe_env(env);
    let run = |args: &[OsString]| spawn_detached_managed_process(node_bin, args, &probe_env, None, EXTERNAL_PROBE_TIMEOUT, "probe timed out".into()).ok().filter(|o| o.success);
    let node_out = run(&["--version".into()])?;
    if !parse_semver(&node_out.stdout)?.meets_floor(MIN_EXTERNAL_NODE) { return None; }
    let entry_os = cli_entry.as_os_str().to_os_string();
    let daemon_version = run(&[entry_os.clone(), "--version".into()])?.stdout.trim().trim_start_matches('v').to_string();
    parse_managed_semver(&daemon_version)?;
    let help = run(&[entry_os, "daemon".into(), "start".into(), "--help".into()])?;
    let combined = format!("{}\n{}", help.stdout, help.stderr);
    if !["--credential-stdin", "--startup-receipt", "--install-source"].iter().all(|f| combined.contains(f)) { return None; }
    Some(VerifiedExternalLaunch { node_bin: node_bin.to_path_buf(), node_version: node_out.stdout.trim().trim_start_matches('v').to_string(), cli_entry: cli_entry.to_path_buf(), daemon_version })
}
pub(crate) fn resolve_external_daemon_outcome_in(managed_root: Option<&Path>, env: &[(String, String)]) -> ExternalDaemonProbeOutcome {
    resolve_external_daemon_outcome_internal(managed_root, env, false)
}
pub(crate) fn resolve_verified_external_daemon_in(managed_root: Option<&Path>, env: &[(String, String)]) -> Option<VerifiedExternalLaunch> {
    match resolve_external_daemon_outcome_internal(managed_root, env, false) { ExternalDaemonProbeOutcome::Verified(v) => Some(v), _ => None }
}
fn is_managed_or_desktop_shim(cand: &Path, managed_root: Option<&Path>) -> bool {
    if managed_root.is_some_and(|r| is_inside_dir(cand, r)) { return true; }
    fs::metadata(cand).ok().is_some_and(|m| m.is_file() && m.len() <= 8192)
        && fs::read_to_string(cand).ok().is_some_and(|t| t.contains("ALOOK_MANAGED_ROOT") || t.contains("current.json"))
}
fn resolve_external_daemon_outcome_internal(managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> ExternalDaemonProbeOutcome {
    let Some(path_val) = path_env_value(env).filter(|v| !v.trim().is_empty()) else {
        return ExternalDaemonProbeOutcome::Unavailable { reason: "Shell PATH is unavailable for external Alook CLI lookup.".into() };
    };
    let bin_names: &[&str] = if cfg!(windows) { &["alook-daemon.cmd", "alook-daemon"] } else { &["alook-daemon"] };
    let (mut seen, mut found_candidate) = (Vec::<(PathBuf, PathBuf)>::new(), false);
    for dir in std::env::split_paths(path_val).filter(|d| is_trusted_absolute_path(d, managed_root, env, allow_temp)) {
        for name in bin_names {
            let cand = dir.join(name);
            match fs::symlink_metadata(&cand) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => { found_candidate = true; continue; }
                Ok(_) if is_managed_or_desktop_shim(&cand, managed_root) => continue,
                Ok(_) => found_candidate = true,
            }
            let Some(entry) = resolve_external_cli_entry(&cand, managed_root, env, allow_temp) else { continue };
            let Some(node) = resolve_external_node_bin(&dir, managed_root, env, allow_temp) else { continue };
            if seen.iter().any(|(n, e)| n == &node && e == &entry) { continue; }
            seen.push((node.clone(), entry.clone()));
            if let Some(v) = probe_external_candidate(&node, &entry, env) { return ExternalDaemonProbeOutcome::Verified(v); }
        }
    }
    if found_candidate { ExternalDaemonProbeOutcome::Unavailable { reason: "Installed external Alook CLI could not be verified or timed out.".into() } } else { ExternalDaemonProbeOutcome::Absent }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("alook-ext-daemon-{label}-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    fn write_mock_pkg(root: &Path, name: &str, bin_name: &str, entry_rel: &str, script: &str) -> PathBuf {
        let entry = root.join(entry_rel);
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, script).unwrap();
        fs::write(root.join("package.json"), serde_json::json!({ "name": name, "version": "0.1.114", "bin": { bin_name: entry_rel } }).to_string()).unwrap();
        entry
    }

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn rejects_arbitrary_alook_binary_managed_root_symlinks_and_temp_paths() {
        let root = make_temp_dir("rejections");
        let managed = root.join("managed");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();

        let fake_alook = bin_dir.join("alook");
        fs::write(&fake_alook, "#!/bin/sh\necho bad\n").unwrap();
        let env = vec![("PATH".to_string(), bin_dir.to_string_lossy().into_owned())];
        assert!(resolve_external_cli_entry(&fake_alook, Some(&managed), &env, true).is_none());

        let copied_shim = bin_dir.join("alook-daemon");
        fs::write(&copied_shim, "#!/bin/sh\nROOT=\"$ALOOK_MANAGED_ROOT\"\nPTR=\"$ROOT/current.json\"\n").unwrap();
        assert!(resolve_external_cli_entry(&copied_shim, Some(&managed), &env, true).is_none());
        let _ = fs::remove_file(&copied_shim);

        #[cfg(unix)]
        {
            let managed_entry = write_mock_pkg(&managed.join("slots/0.1.114"), "@alook/daemon", "alook-daemon", "dist/cli/index.js", "console.log('0.1.114')\n");
            std::os::unix::fs::symlink(&managed_entry, &copied_shim).unwrap();
            assert!(resolve_external_cli_entry(&copied_shim, Some(&managed), &env, true).is_none());
            let _ = fs::remove_file(&copied_shim);

            let spoof_entry = write_mock_pkg(&root.join("spoof"), "@evil/not-alook", "alook-daemon", "dist/cli/index.js", "console.log('0.1.114')\n");
            std::os::unix::fs::symlink(&spoof_entry, &copied_shim).unwrap();
            assert!(resolve_external_cli_entry(&copied_shim, Some(&managed), &env, true).is_none());
            let _ = fs::remove_file(&copied_shim);

            let valid_entry = write_mock_pkg(&root.join("node_modules/@alook/daemon"), "@alook/daemon", "alook-daemon", "dist/cli/index.js", "console.log('0.1.114')\n");
            std::os::unix::fs::symlink(&valid_entry, &copied_shim).unwrap();
            assert!(resolve_external_cli_entry(&copied_shim, Some(&managed), &env, false).is_none());
            assert_eq!(resolve_external_cli_entry(&copied_shim, Some(&managed), &env, true), Some(fs::canonicalize(&valid_entry).unwrap()));
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn resolves_and_probes_valid_external_cli_with_zero_secrets_and_rejects_old_or_incomplete_cli() {
        let root = make_temp_dir("probe");
        let managed = root.join("managed");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();

        let fake_node = bin_dir.join("node");
        fs::write(&fake_node, "#!/bin/sh\nif [ -n \"$SECRET_API_KEY\" ]; then exit 99; fi\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nif [ \"$2\" = \"--version\" ]; then echo 0.1.118; exit 0; fi\nif [ \"$2\" = \"daemon\" ] && [ \"$3\" = \"start\" ] && [ \"$4\" = \"--help\" ]; then echo \"--credential-stdin --startup-receipt --install-source\"; exit 0; fi\nexit 1\n").unwrap();
        make_executable(&fake_node);

        let entry = write_mock_pkg(&root.join("lib/node_modules/@alook/daemon"), "@alook/daemon", "alook-daemon", "dist/cli/index.js", "// entry\n");
        std::os::unix::fs::symlink(&entry, bin_dir.join("alook-daemon")).unwrap();

        let env = vec![
            ("PATH".to_string(), bin_dir.to_string_lossy().into_owned()),
            ("SECRET_API_KEY".to_string(), "sk_live_must_not_leak".to_string()),
        ];
        let verified = match resolve_external_daemon_outcome_internal(Some(&managed), &env, true) {
            ExternalDaemonProbeOutcome::Verified(v) => v,
            other => panic!("expected Verified, got {other:?}"),
        };
        assert_eq!(verified.node_version, "22.14.0");
        assert_eq!(verified.daemon_version, "0.1.118");
        assert_eq!(verified.cli_entry, fs::canonicalize(&entry).unwrap());

        // Missing --install-source fails probe -> Unavailable (NOT Absent!).
        fs::write(&fake_node, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nif [ \"$2\" = \"--version\" ]; then echo 0.1.118; exit 0; fi\nif [ \"$2\" = \"daemon\" ]; then echo \"--credential-stdin --startup-receipt\"; exit 0; fi\nexit 1\n").unwrap();
        assert!(matches!(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), ExternalDaemonProbeOutcome::Unavailable { .. }));

        // Old Node version -> Unavailable (installed external CLI exists, must not be confused with Absent).
        fs::write(&fake_node, "#!/bin/sh\necho v20.19.0\n").unwrap();
        assert!(matches!(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), ExternalDaemonProbeOutcome::Unavailable { .. }));

        // Missing or empty PATH -> Unavailable (never false-positive Absent).
        assert!(matches!(resolve_external_daemon_outcome_internal(Some(&managed), &[], true), ExternalDaemonProbeOutcome::Unavailable { .. }));

        // Broken/unreadable alook-daemon binary on PATH -> Unavailable (never false-positive Absent).
        let _ = fs::remove_file(bin_dir.join("alook-daemon"));
        std::os::unix::fs::symlink(root.join("missing-target.js"), bin_dir.join("alook-daemon")).unwrap();
        assert!(matches!(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), ExternalDaemonProbeOutcome::Unavailable { .. }));

        // Removing the external shim cleanly with valid PATH -> Absent.
        let _ = fs::remove_file(bin_dir.join("alook-daemon"));
        assert_eq!(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), ExternalDaemonProbeOutcome::Absent);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn capability_from_resolution_never_fabricates_default_node_version_on_needs_install() {
        let cap = DaemonRuntimeResolution::NeedsInstall.to_capability();
        assert!(!cap.available);
        assert_eq!(cap.node_version, None);
        assert!(cap.reason.is_some());

        let unavail = DaemonRuntimeResolution::Unavailable { reason: "no runtime root".into() }.to_capability();
        assert!(!unavail.available);
        assert_eq!(unavail.node_version, None);
    }
}
