use crate::daemon_commands::{spawn_detached_managed_process, DaemonRuntimeCapability};
use crate::daemon_coordinator::{resolve_bundled_cli_shim_path, ManagedLaunchPaths};
use crate::daemon_manifest::{parse_loose_semver, parse_managed_semver};
use crate::managed_runtime::{sha256_file_hex, DEPLOYED_CLI_SHIM_NAME};
use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[cfg(windows)]
const EXTERNAL_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(not(windows))]
const EXTERNAL_PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MIN_EXTERNAL_NODE: (u64, u64, u64) = (22, 12, 0);
const MAX_EXTERNAL_NODE_CANDIDATES: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExternalProbeFailureReason {
    StatFailed,
    ShimUnrecognized,
    NodeNotFound,
    NodeTooOld,
    NodeProbeFailed,
    DaemonVerFailed,
    DaemonCapsMissing,
}

impl ExternalProbeFailureReason {
    pub(crate) fn as_code(self) -> &'static str {
        match self {
            Self::StatFailed => "ext_stat_failed",
            Self::ShimUnrecognized => "ext_shim_unrecognized",
            Self::NodeNotFound => "ext_node_not_found",
            Self::NodeTooOld => "ext_node_too_old",
            Self::NodeProbeFailed => "ext_node_probe_failed",
            Self::DaemonVerFailed => "ext_daemon_ver_failed",
            Self::DaemonCapsMissing => "ext_daemon_caps_missing",
        }
    }

    fn priority(self) -> u8 {
        match self {
            Self::StatFailed => 1,
            Self::ShimUnrecognized => 2,
            Self::NodeNotFound => 3,
            Self::NodeProbeFailed => 4,
            Self::NodeTooOld => 5,
            Self::DaemonVerFailed => 6,
            Self::DaemonCapsMissing => 7,
        }
    }
}

fn record_external_probe_failure(
    slot: &mut Option<ExternalProbeFailureReason>,
    next: ExternalProbeFailureReason,
) {
    if slot.is_none_or(|prev| next.priority() > prev.priority()) {
        *slot = Some(next);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VerifiedExternalLaunch {
    pub(crate) node_bin: PathBuf, pub(crate) node_version: String, pub(crate) cli_entry: PathBuf, pub(crate) daemon_version: String,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ExternalDaemonProbeOutcome { Verified(VerifiedExternalLaunch), Absent, Unavailable { reason: String } }
#[derive(Clone, Debug)]
pub(crate) enum DaemonRuntimeResolution {
    VerifiedExternal(VerifiedExternalLaunch),
    RunningProtectedExternal,
    VerifiedManaged(ManagedLaunchPaths),
    NeedsInstall,
    Unavailable { reason: String },
}
impl DaemonRuntimeResolution {
    pub(crate) fn to_capability(&self) -> DaemonRuntimeCapability {
        match self {
            Self::VerifiedExternal(e) => DaemonRuntimeCapability { available: true, reason: None, node_version: Some(format!("v{}", e.node_version)) },
            Self::RunningProtectedExternal => DaemonRuntimeCapability { available: true, reason: None, node_version: None },
            Self::VerifiedManaged(m) => DaemonRuntimeCapability { available: true, reason: None, node_version: Some(format!("v{}", m.node_version)) },
            Self::NeedsInstall => DaemonRuntimeCapability { available: false, reason: Some("Alook local connector runtime is not installed yet. Retry setup to install it.".into()), node_version: None },
            Self::Unavailable { reason } => DaemonRuntimeCapability { available: false, reason: Some(reason.clone()), node_version: None },
        }
    }
}
fn path_env_value(env: &[(String, String)]) -> Option<&str> {
    env.iter().find(|(k, _)| if cfg!(windows) { k.eq_ignore_ascii_case("PATH") } else { k == "PATH" }).map(|(_, v)| v.as_str())
}
pub(crate) fn strip_windows_verbatim_prefix_for_platform(path: &Path, is_windows: bool) -> PathBuf {
    if !is_windows {
        return path.to_path_buf();
    }
    let Some(raw) = path.to_str() else {
        return path.to_path_buf();
    };
    let bytes = raw.as_bytes();
    if bytes.get(..8).is_some_and(|h| h.eq_ignore_ascii_case(br"\\?\UNC\")) {
        let rest = &raw[8..];
        if !rest.is_empty() {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        return path.to_path_buf();
    }
    if bytes.get(..4) == Some(br"\\?\")
        && bytes.get(4).is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(5) == Some(&b':')
        && matches!(bytes.get(6), None | Some(b'\\') | Some(b'/'))
    {
        return PathBuf::from(&raw[4..]);
    }
    path.to_path_buf()
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    strip_windows_verbatim_prefix_for_platform(path, cfg!(windows))
}

fn canonicalize_for_launch(path: &Path) -> std::io::Result<PathBuf> {
    fs::canonicalize(path).map(|p| strip_windows_verbatim_prefix(&p))
}

fn resolve_canonical_with_nonexistent_tail(path: &Path) -> PathBuf {
    if let Ok(canon) = fs::canonicalize(path) { return canon; }
    let comps: Vec<_> = path.components().collect();
    let (mut prefix, mut last_canon) = (PathBuf::new(), None::<(PathBuf, usize)>);
    for (idx, comp) in comps.iter().enumerate() {
        prefix.push(comp.as_os_str());
        if let Ok(canon) = fs::canonicalize(&prefix) { last_canon = Some((canon, idx + 1)); }
    }
    match last_canon {
        Some((mut base, next_idx)) => { for c in &comps[next_idx..] { base.push(c.as_os_str()); } base }
        None => path.to_path_buf(),
    }
}

fn normalize_path_for_prefix_check(path: &Path, is_windows: bool) -> String {
    let resolved = resolve_canonical_with_nonexistent_tail(path);
    if !is_windows {
        let mut out = PathBuf::new();
        for comp in resolved.components() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => { out.pop(); }
                other => out.push(other.as_os_str()),
            }
        }
        let s = out.to_string_lossy().into_owned();
        return if s.len() > 1 { s.trim_end_matches('/').to_string() } else { s };
    }
    let normalized = strip_windows_verbatim_prefix_for_platform(&resolved, true);
    let stripped = normalized.to_string_lossy().replace('\\', "/");
    let mut parts = Vec::<&str>::new();
    for seg in stripped.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if seg == ".." { if parts.len() > 1 { parts.pop(); } } else { parts.push(seg); }
    }
    let joined = if stripped.starts_with("//") { format!("//{}", parts.join("/")) } else { parts.join("/") };
    joined.to_lowercase()
}

fn is_inside_dir_for_platform(candidate: &Path, root: &Path, is_windows: bool) -> bool {
    let (cand, base) = (normalize_path_for_prefix_check(candidate, is_windows), normalize_path_for_prefix_check(root, is_windows));
    if base.is_empty() { return false; }
    if base == "/" { return cand.starts_with('/'); }
    cand == base || (cand.starts_with(&base) && cand.as_bytes().get(base.len()) == Some(&b'/'))
}

fn is_inside_dir(candidate: &Path, root: &Path) -> bool {
    is_inside_dir_for_platform(candidate, root, cfg!(windows))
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
pub(crate) fn is_executable_file(path: &Path) -> bool {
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
    let canon = canonicalize_for_launch(entry).ok()?;
    if !has_js_ext(&canon) || !fs::metadata(&canon).ok()?.is_file() || !is_trusted_absolute_path(&canon, managed_root, env, allow_temp) { return None; }
    let mut cur = canon.parent();
    for _ in 0..4 {
        let dir = cur?;
        let pkg_path = dir.join("package.json");
        if fs::symlink_metadata(&pkg_path).is_ok_and(|m| !m.file_type().is_symlink() && m.is_file() && m.len() <= 65536) {
            let pkg: serde_json::Value = serde_json::from_str(&fs::read_to_string(&pkg_path).ok()?).ok()?;
            if pkg.get("name").and_then(|v| v.as_str()) != Some("@alook/daemon") { return None; }
            return (canonicalize_for_launch(&dir.join(pkg.get("bin")?.get("alook-daemon")?.as_str()?)).ok()? == canon).then_some(canon);
        }
        cur = dir.parent();
    }
    None
}
fn tokenize_shim_text(text: &str) -> Vec<String> {
    let (mut tokens, mut cur, mut quote) = (Vec::new(), String::new(), None::<char>);
    for ch in text.chars() {
        match quote {
            Some(q) if ch == q => { if !cur.is_empty() { tokens.push(std::mem::take(&mut cur)); } quote = None; }
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => { if !cur.is_empty() { tokens.push(std::mem::take(&mut cur)); } quote = Some(ch); }
            None if ch.is_whitespace() => { if !cur.is_empty() { tokens.push(std::mem::take(&mut cur)); } }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() { tokens.push(cur); }
    tokens
}

fn strip_shim_dir_prefix(norm: &str) -> &str {
    ["$basedir/", "${basedir}/", "%dp0%/", "%dp0%", "%~dp0/", "%~dp0", "./"]
        .into_iter()
        .find_map(|p| {
            norm.as_bytes()
                .get(..p.len())
                .is_some_and(|h| h.eq_ignore_ascii_case(p.as_bytes()))
                .then(|| &norm[p.len()..])
        })
        .unwrap_or(norm)
}

fn extract_npm_shim_entry(shim: &Path) -> Option<PathBuf> {
    let m = fs::metadata(shim).ok()?;
    if !m.is_file() || m.len() == 0 || m.len() > 8192 { return None; }
    let text = fs::read_to_string(shim).ok()?;
    if text.contains("ALOOK_MANAGED_ROOT") || text.contains("current.json") { return None; }
    let dir = shim.parent()?;
    for tok in tokenize_shim_text(&text) {
        let norm = tok.replace('\\', "/");
        if !norm.contains("node_modules/@alook/daemon/") { continue; }
        let cleaned = strip_shim_dir_prefix(&norm);
        if !has_js_ext(Path::new(cleaned)) { continue; }
        let mut candidates = Vec::<PathBuf>::new();
        let cleaned_path = PathBuf::from(cleaned);
        if cleaned_path.is_absolute() {
            candidates.push(cleaned_path);
        } else {
            candidates.push(dir.join(cleaned));
            if let Some(parent) = dir.parent() { candidates.push(parent.join(cleaned)); }
        }
        if let Some(idx) = norm.find("global/") {
            candidates.push(dir.join(&norm[idx..]));
            if let Some(parent) = dir.parent() { candidates.push(parent.join(&norm[idx..])); }
        }
        if let Some(idx) = norm.find("node_modules/@alook/daemon/") {
            candidates.push(dir.join(&norm[idx..]));
            if let Some(parent) = dir.parent() { candidates.push(parent.join("lib").join(&norm[idx..])); }
        }
        if let Some(found) = candidates.into_iter().find(|c| c.is_file()) { return Some(found); }
    }
    None
}
fn is_safe_relative_subpath(raw: &str) -> Option<PathBuf> {
    let norm = raw.trim().replace('\\', "/");
    let stripped = norm.trim_start_matches("./");
    if stripped.is_empty()
        || stripped.starts_with('/')
        || stripped.bytes().any(|b| b < 0x20 || b == 0x7f)
        || (stripped.len() >= 2
            && stripped.as_bytes()[0].is_ascii_alphabetic()
            && stripped.as_bytes()[1] == b':')
    {
        return None;
    }
    let mut out = PathBuf::new();
    for seg in stripped.split('/').filter(|s| !s.is_empty() && *s != ".") {
        if seg == ".." {
            return None;
        }
        out.push(seg);
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

fn read_small_regular_json(path: &Path) -> Option<serde_json::Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() == 0 || meta.len() > 65536 {
        return None;
    }
    serde_json::from_str(&fs::read_to_string(path).ok()?).ok()
}

fn detect_volta_home_for_bin_dir(bin_dir: &Path) -> Option<PathBuf> {
    let name = bin_dir.file_name()?.to_str()?;
    if !name.eq_ignore_ascii_case("bin") {
        return None;
    }
    let volta_home = bin_dir.parent()?;
    if volta_home.join("tools").join("image").join("node").is_dir()
        || volta_home.join("tools").join("user").join("bins").is_dir()
    {
        return Some(volta_home.to_path_buf());
    }
    None
}

fn volta_node_binary_for_version(
    volta_home: &Path,
    raw_version: &str,
    managed_root: Option<&Path>,
    env: &[(String, String)],
    allow_temp: bool,
) -> Option<PathBuf> {
    let ver = raw_version.trim().trim_start_matches('v');
    if ver.is_empty() || ver.contains('/') || ver.contains('\\') || ver.contains("..") {
        return None;
    }
    if !parse_loose_semver(ver)?.meets_floor(MIN_EXTERNAL_NODE) {
        return None;
    }
    let node_dir = volta_home.join("tools").join("image").join("node").join(ver);
    let candidate = if cfg!(windows) {
        node_dir.join("node.exe")
    } else {
        node_dir.join("bin").join("node")
    };
    let canon = canonicalize_for_launch(&candidate).ok()?;
    (is_trusted_absolute_path(&canon, managed_root, env, allow_temp) && is_executable_file(&canon))
        .then_some(canon)
}

fn resolve_volta_node_binary(
    volta_home: &Path,
    preferred_version: Option<&str>,
    managed_root: Option<&Path>,
    env: &[(String, String)],
    allow_temp: bool,
) -> Option<PathBuf> {
    if let Some(ver) = preferred_version {
        if let Some(bin) = volta_node_binary_for_version(volta_home, ver, managed_root, env, allow_temp) {
            return Some(bin);
        }
    }
    if let Some(platform) = read_small_regular_json(&volta_home.join("tools").join("user").join("platform.json")) {
        if let Some(ver) = platform
            .get("node")
            .and_then(|n| n.as_str().or_else(|| n.get("runtime").and_then(|v| v.as_str())))
        {
            if let Some(bin) = volta_node_binary_for_version(volta_home, ver, managed_root, env, allow_temp) {
                return Some(bin);
            }
        }
    }
    let node_images = volta_home.join("tools").join("image").join("node");
    let mut versions = Vec::<((u64, u64, u64), String)>::new();
    for entry in fs::read_dir(&node_images).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(parsed) = parse_loose_semver(&name) {
            if parsed.meets_floor(MIN_EXTERNAL_NODE) {
                versions.push(((parsed.major, parsed.minor, parsed.patch), name));
            }
        }
    }
    versions.sort_by(|a, b| b.0.cmp(&a.0));
    versions.into_iter().find_map(|(_, ver)| {
        volta_node_binary_for_version(volta_home, &ver, managed_root, env, allow_temp)
    })
}

fn resolve_volta_daemon_target(
    cand: &Path,
    managed_root: Option<&Path>,
    env: &[(String, String)],
    allow_temp: bool,
) -> Option<(PathBuf, Option<PathBuf>)> {
    let bin_dir = cand.parent()?;
    let volta_home = detect_volta_home_for_bin_dir(bin_dir)?;
    if !is_trusted_absolute_path(&volta_home, managed_root, env, allow_temp) {
        return None;
    }
    let bin_cfg = read_small_regular_json(
        &volta_home
            .join("tools")
            .join("user")
            .join("bins")
            .join("alook-daemon.json"),
    )?;
    if bin_cfg.get("package").and_then(|v| v.as_str()) != Some("@alook/daemon") {
        return None;
    }
    let pkg_root = volta_home
        .join("tools")
        .join("image")
        .join("packages")
        .join("@alook")
        .join("daemon");
    let pkg_dirs = [
        pkg_root
            .join("lib")
            .join("node_modules")
            .join("@alook")
            .join("daemon"),
        pkg_root.join("node_modules").join("@alook").join("daemon"),
        pkg_root
            .join("5")
            .join("node_modules")
            .join("@alook")
            .join("daemon"),
        pkg_root,
    ];
    let entry = if let Some(raw_path) = bin_cfg.get("path") {
        let bin_rel = is_safe_relative_subpath(raw_path.as_str()?)?;
        pkg_dirs
            .iter()
            .find_map(|dir| verify_daemon_package_entry(&dir.join(&bin_rel), managed_root, env, allow_temp))?
    } else {
        pkg_dirs.iter().find_map(|dir| {
            let pkg = read_small_regular_json(&dir.join("package.json"))?;
            if pkg.get("name").and_then(|v| v.as_str()) != Some("@alook/daemon") {
                return None;
            }
            let bin_rel = is_safe_relative_subpath(
                pkg.get("bin")?.get("alook-daemon")?.as_str()?,
            )?;
            verify_daemon_package_entry(&dir.join(&bin_rel), managed_root, env, allow_temp)
        })?
    };
    let preferred_node_ver = bin_cfg
        .get("platform")
        .and_then(|p| p.get("node"))
        .and_then(|n| n.as_str().or_else(|| n.get("runtime").and_then(|v| v.as_str())));
    let node_bin = resolve_volta_node_binary(
        &volta_home,
        preferred_node_ver,
        managed_root,
        env,
        allow_temp,
    );
    Some((entry, node_bin))
}

fn resolve_external_cli_target(
    cand: &Path,
    managed_root: Option<&Path>,
    env: &[(String, String)],
    allow_temp: bool,
) -> Option<(PathBuf, Option<PathBuf>)> {
    let name = cand.file_name()?.to_str()?;
    let valid = if cfg!(windows) {
        name.eq_ignore_ascii_case("alook-daemon.cmd")
            || name.eq_ignore_ascii_case("alook-daemon.exe")
            || name.eq_ignore_ascii_case("alook-daemon")
    } else {
        name == "alook-daemon"
    };
    if !valid || !is_trusted_absolute_path(cand, managed_root, env, allow_temp) {
        return None;
    }
    let canon = canonicalize_for_launch(cand).ok()?;
    if !is_trusted_absolute_path(&canon, managed_root, env, allow_temp) {
        return None;
    }
    if has_js_ext(&canon) {
        return verify_daemon_package_entry(&canon, managed_root, env, allow_temp)
            .map(|entry| (entry, None));
    }
    if let Some(entry) = extract_npm_shim_entry(&canon)
        .and_then(|e| verify_daemon_package_entry(&e, managed_root, env, allow_temp))
    {
        return Some((entry, None));
    }
    resolve_volta_daemon_target(cand, managed_root, env, allow_temp)
}

#[cfg(test)]
fn resolve_external_cli_entry(cand: &Path, managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool) -> Option<PathBuf> {
    resolve_external_cli_target(cand, managed_root, env, allow_temp).map(|(entry, _)| entry)
}

fn resolve_external_node_candidates(
    shim_dir: &Path,
    preferred_node: Option<&Path>,
    managed_root: Option<&Path>,
    env: &[(String, String)],
    allow_temp: bool,
) -> Vec<PathBuf> {
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let mut out = Vec::<PathBuf>::new();
    if let Some(pref) = preferred_node {
        if let Ok(c) = canonicalize_for_launch(pref) {
            if is_trusted_absolute_path(&c, managed_root, env, allow_temp) && is_executable_file(&c)
            {
                out.push(c);
            }
        }
    }
    let mut dirs = Vec::<PathBuf>::new();
    if let Some(p) = path_env_value(env) { dirs.extend(std::env::split_paths(p)); }
    dirs.push(shim_dir.to_path_buf());
    for d in dirs.into_iter().filter(|d| is_trusted_absolute_path(d, managed_root, env, allow_temp)) {
        if out.len() >= MAX_EXTERNAL_NODE_CANDIDATES { break; }
        // Never invoke Volta's `bin/node` shim under a stripped probe env; unwrap directly to the
        // offline image binary under `<volta_home>/tools/image/node/<ver>/`.
        if let Some(volta_home) = detect_volta_home_for_bin_dir(&d) {
            if volta_home.join("tools").join("image").join("node").is_dir() {
                if let Some(real_node) =
                    resolve_volta_node_binary(&volta_home, None, managed_root, env, allow_temp)
                {
                    if !out.contains(&real_node) {
                        out.push(real_node);
                    }
                }
                continue;
            }
        }
        let Ok(c) = canonicalize_for_launch(&d.join(node_name)) else { continue };
        if is_trusted_absolute_path(&c, managed_root, env, allow_temp) && is_executable_file(&c) && !out.contains(&c) {
            out.push(c);
        }
    }
    out
}

fn minimal_probe_env(env: &[(String, String)]) -> Vec<(String, String)> {
    const ALLOWED: &[&str] = if cfg!(windows) { &["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"] } else { &["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP"] };
    env.iter().filter(|(k, _)| ALLOWED.iter().any(|a| if cfg!(windows) { k.eq_ignore_ascii_case(a) } else { k == a })).cloned().collect()
}
fn probe_node_version_cached(
    node_bin: &Path, probe_env: &[(String, String)],
    cache: &mut HashMap<PathBuf, Result<String, ExternalProbeFailureReason>>,
) -> Result<String, ExternalProbeFailureReason> {
    if let Some(cached) = cache.get(node_bin) { return cached.clone(); }
    let verified = match spawn_detached_managed_process(
        node_bin, &["--version".into()], probe_env, None, EXTERNAL_PROBE_TIMEOUT, "probe timed out".into(),
    ) {
        Ok(o) if o.success => match parse_loose_semver(&o.stdout) {
            Some(v) if v.meets_floor(MIN_EXTERNAL_NODE) => Ok(o.stdout.trim().trim_start_matches('v').to_string()),
            Some(_) => Err(ExternalProbeFailureReason::NodeTooOld),
            None => Err(ExternalProbeFailureReason::NodeProbeFailed),
        },
        _ => Err(ExternalProbeFailureReason::NodeProbeFailed),
    };
    cache.insert(node_bin.to_path_buf(), verified.clone());
    verified
}
fn probe_external_candidate(
    node_bin: &Path, node_version: &str, cli_entry: &Path, probe_env: &[(String, String)],
) -> Result<VerifiedExternalLaunch, ExternalProbeFailureReason> {
    let run = |args: &[OsString]| {
        spawn_detached_managed_process(node_bin, args, probe_env, None, EXTERNAL_PROBE_TIMEOUT, "probe timed out".into())
            .ok()
            .filter(|o| o.success)
    };
    let entry_os = cli_entry.as_os_str().to_os_string();
    let Some(ver_out) = run(&[entry_os.clone(), "--version".into()]) else {
        return Err(ExternalProbeFailureReason::DaemonVerFailed);
    };
    let daemon_version = ver_out.stdout.trim().trim_start_matches('v').to_string();
    if parse_managed_semver(&daemon_version).is_none() {
        return Err(ExternalProbeFailureReason::DaemonVerFailed);
    }
    let Some(help) = run(&[entry_os, "daemon".into(), "start".into(), "--help".into()]) else {
        return Err(ExternalProbeFailureReason::DaemonCapsMissing);
    };
    let combined = format!("{}\n{}", help.stdout, help.stderr);
    if !["--credential-stdin", "--startup-receipt", "--install-source"].iter().all(|f| combined.contains(f)) {
        return Err(ExternalProbeFailureReason::DaemonCapsMissing);
    }
    Ok(VerifiedExternalLaunch {
        node_bin: node_bin.to_path_buf(),
        node_version: node_version.to_string(),
        cli_entry: cli_entry.to_path_buf(),
        daemon_version,
    })
}
pub(crate) fn resolve_external_daemon_outcome_in(managed_root: Option<&Path>, env: &[(String, String)]) -> ExternalDaemonProbeOutcome {
    resolve_external_daemon_outcome_internal(managed_root, env, false)
}
fn file_matches_reference_binary(cand: &Path, cand_len: u64, reference: &Path) -> bool {
    let Ok(ref_meta) = fs::metadata(reference) else { return false };
    if !ref_meta.is_file() || ref_meta.len() != cand_len {
        return false;
    }
    matches!(
        (sha256_file_hex(cand), sha256_file_hex(reference)),
        (Ok(a), Ok(b)) if a == b
    )
}

fn is_managed_or_desktop_shim(cand: &Path, managed_root: Option<&Path>) -> bool {
    if managed_root.is_some_and(|r| is_inside_dir(cand, r)) {
        return true;
    }
    if let Ok(canon) = canonicalize_for_launch(cand) {
        if managed_root.is_some_and(|r| is_inside_dir(&canon, r)) {
            return true;
        }
    } else if let Ok(link_target) = fs::read_link(cand) {
        let resolved = if link_target.is_absolute() {
            link_target
        } else {
            cand.parent().map_or(link_target.clone(), |p| p.join(&link_target))
        };
        if managed_root.is_some_and(|r| is_inside_dir(&resolved, r)) {
            return true;
        }
    }
    let Ok(meta) = fs::metadata(cand) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if meta.len() <= 8192
        && fs::read_to_string(cand)
            .ok()
            .is_some_and(|t| t.contains("ALOOK_MANAGED_ROOT") || t.contains("current.json"))
    {
        return true;
    }
    if let Some(root) = managed_root {
        let deployed = root.join("bin").join(DEPLOYED_CLI_SHIM_NAME);
        if file_matches_reference_binary(cand, meta.len(), &deployed) {
            return true;
        }
    }
    if let Some(bundled) = resolve_bundled_cli_shim_path() {
        if file_matches_reference_binary(cand, meta.len(), &bundled) {
            return true;
        }
    }
    false
}
fn resolve_external_daemon_outcome_with_stat<F: FnMut(&Path) -> std::io::Result<fs::Metadata>>(
    managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool, mut stat_fn: F,
) -> ExternalDaemonProbeOutcome {
    let Some(path_val) = path_env_value(env).filter(|v| !v.trim().is_empty()) else {
        return ExternalDaemonProbeOutcome::Unavailable {
            reason: "shell_path_missing: Shell PATH is unavailable for external Alook CLI lookup.".into(),
        };
    };
    let bin_names: &[&str] = if cfg!(windows) {
        &["alook-daemon.cmd", "alook-daemon.exe", "alook-daemon"]
    } else {
        &["alook-daemon"]
    };
    let probe_env = minimal_probe_env(env);
    let mut node_cache = HashMap::<PathBuf, Result<String, ExternalProbeFailureReason>>::new();
    let (mut seen, mut failure_reason) = (Vec::<(PathBuf, PathBuf)>::new(), None::<ExternalProbeFailureReason>);
    for dir in std::env::split_paths(path_val).filter(|d| is_trusted_absolute_path(d, managed_root, env, allow_temp)) {
        for name in bin_names {
            let cand = dir.join(name);
            match stat_fn(&cand) {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => {
                    record_external_probe_failure(&mut failure_reason, ExternalProbeFailureReason::StatFailed);
                    continue;
                }
                Ok(_) if is_managed_or_desktop_shim(&cand, managed_root) => continue,
                Ok(_) => {}
            }
            let Some((entry, preferred_node)) = resolve_external_cli_target(&cand, managed_root, env, allow_temp) else {
                record_external_probe_failure(&mut failure_reason, ExternalProbeFailureReason::ShimUnrecognized);
                continue;
            };
            let nodes = resolve_external_node_candidates(&dir, preferred_node.as_deref(), managed_root, env, allow_temp);
            if nodes.is_empty() {
                record_external_probe_failure(&mut failure_reason, ExternalProbeFailureReason::NodeNotFound);
                continue;
            }
            for node in nodes {
                if seen.iter().any(|(n, e)| n == &node && e == &entry) { continue; }
                seen.push((node.clone(), entry.clone()));
                let node_ver = match probe_node_version_cached(&node, &probe_env, &mut node_cache) {
                    Ok(v) => v,
                    Err(reason) => {
                        record_external_probe_failure(&mut failure_reason, reason);
                        continue;
                    }
                };
                match probe_external_candidate(&node, &node_ver, &entry, &probe_env) {
                    Ok(v) => return ExternalDaemonProbeOutcome::Verified(v),
                    Err(reason) => record_external_probe_failure(&mut failure_reason, reason),
                }
            }
        }
    }
    if let Some(reason_code) = failure_reason {
        ExternalDaemonProbeOutcome::Unavailable {
            reason: format!(
                "external_cli_probe_failed: {}: Installed external Alook CLI could not be verified.",
                reason_code.as_code()
            ),
        }
    } else {
        ExternalDaemonProbeOutcome::Absent
    }
}

fn resolve_external_daemon_outcome_internal(
    managed_root: Option<&Path>, env: &[(String, String)], allow_temp: bool,
) -> ExternalDaemonProbeOutcome {
    resolve_external_daemon_outcome_with_stat(managed_root, env, allow_temp, |p| fs::symlink_metadata(p))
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

        let running_ext = DaemonRuntimeResolution::RunningProtectedExternal.to_capability();
        assert!(running_ext.available);
        assert_eq!(running_ext.reason, None);
        assert_eq!(running_ext.node_version, None);
    }

    #[test]
    fn windows_is_inside_dir_normalizes_case_unc_prefix_and_component_boundaries() {
        assert!(is_inside_dir_for_platform(
            Path::new(r"\\?\C:\Users\Alice\AppData\Local\Alook\runtime\bin\alook.exe"),
            Path::new(r"c:\users\alice\appdata\local\alook\runtime"),
            true,
        ));
        assert!(is_inside_dir_for_platform(
            Path::new(r"\\?\UNC\server\share\Alook\runtime\slots\0.1.114"),
            Path::new(r"\\SERVER\SHARE\alook\runtime"),
            true,
        ));
        assert!(!is_inside_dir_for_platform(
            Path::new(r"C:\tmp2\alook-daemon.cmd"),
            Path::new(r"C:\tmp"),
            true,
        ));
    }

    #[test]
    fn extract_npm_shim_entry_supports_pnpm_global_and_quoted_spaced_paths() {
        let root = make_temp_dir("pnpm-spaced");
        let pnpm_home = root.join("My User Folder").join("pnpm");
        let pnpm_pkg = pnpm_home.join("global/5/node_modules/@alook/daemon");
        let pnpm_entry = pnpm_pkg.join("dist/cli/index.js");
        fs::create_dir_all(pnpm_entry.parent().unwrap()).unwrap();
        fs::write(&pnpm_entry, "console.log('ok');\n").unwrap();
        fs::write(
            pnpm_pkg.join("package.json"),
            serde_json::json!({ "name": "@alook/daemon", "version": "0.1.118", "bin": { "alook-daemon": "dist/cli/index.js" } }).to_string(),
        )
        .unwrap();

        let shim = pnpm_home.join("alook-daemon");
        fs::write(
            &shim,
            "#!/bin/sh\nbasedir=$(dirname \"$0\")\nexec node \"$basedir/global/5/node_modules/@alook/daemon/dist/cli/index.js\" \"$@\"\n",
        )
        .unwrap();
        assert_eq!(extract_npm_shim_entry(&shim), Some(pnpm_entry.clone()));

        let quoted_abs_shim = pnpm_home.join("alook-daemon-abs.cmd");
        let abs_str = pnpm_entry.to_string_lossy();
        fs::write(&quoted_abs_shim, format!("@ECHO off\r\nnode \"{abs_str}\" %*\r\n")).unwrap();
        assert_eq!(extract_npm_shim_entry(&quoted_abs_shim), Some(pnpm_entry.clone()));

        // Windows %~dp0\... (without trailing %) and multibyte UTF-8 paths must never panic.
        let win_dp0_shim = pnpm_home.join("alook-daemon-dp0.cmd");
        fs::write(&win_dp0_shim, "@ECHO off\r\nnode \"%~dp0\\global\\5\\node_modules\\@alook\\daemon\\dist\\cli\\index.js\" %*\r\n").unwrap();
        assert_eq!(extract_npm_shim_entry(&win_dp0_shim), Some(pnpm_entry.clone()));
        assert_eq!(strip_shim_dir_prefix("\u{6d4b}\u{8bd5}/node_modules/@alook/daemon/dist/cli/index.js"), "\u{6d4b}\u{8bd5}/node_modules/@alook/daemon/dist/cli/index.js");
        assert_eq!(strip_shim_dir_prefix("%~dp0node_modules/@alook/daemon/dist/cli/index.js"), "node_modules/@alook/daemon/dist/cli/index.js");
        assert_eq!(strip_shim_dir_prefix("%dp0%node_modules/@alook/daemon/dist/cli/index.js"), "node_modules/@alook/daemon/dist/cli/index.js");
        assert!(!is_inside_dir_for_platform(&root.join("missing/../outside/a"), &root.join("missing"), false));
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn emits_all_seven_zero_pii_external_probe_failure_reasons_and_handles_dangling_managed_symlink() {
        let root = make_temp_dir("ext-reasons");
        let managed = root.join("managed");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let env = vec![("PATH".to_string(), bin_dir.to_string_lossy().into_owned())];
        let assert_reason = |outcome: ExternalDaemonProbeOutcome, expected: &str| {
            let ExternalDaemonProbeOutcome::Unavailable { reason } = outcome else {
                panic!("expected Unavailable({expected}), got {outcome:?}");
            };
            assert!(reason.starts_with(&format!("external_cli_probe_failed: {expected}:")), "got: {reason}");
            assert!(expected.len() <= 24);
            assert_eq!(crate::native_telemetry::sanitize_analytics_slug(expected), expected);
            assert!(!reason.contains(&root.to_string_lossy().into_owned()), "path leaked: {reason}");
        };

        // 1) ext_stat_failed
        let stat_out = resolve_external_daemon_outcome_with_stat(Some(&managed), &env, true, |_| {
            Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"))
        });
        assert_reason(stat_out, "ext_stat_failed");

        // 2) ext_shim_unrecognized
        let shim_path = bin_dir.join("alook-daemon");
        fs::write(&shim_path, "#!/bin/sh\necho custom\n").unwrap();
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_shim_unrecognized");
        fs::remove_file(&shim_path).unwrap();

        // Dangling symlink pointing inside managed_root is treated as managed -> Absent.
        std::os::unix::fs::symlink(managed.join("slots/0.1.999/dist/cli/index.js"), &shim_path).unwrap();
        assert_eq!(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), ExternalDaemonProbeOutcome::Absent);
        fs::remove_file(&shim_path).unwrap();

        // 3) ext_node_not_found
        let entry = write_mock_pkg(&root.join("lib/node_modules/@alook/daemon"), "@alook/daemon", "alook-daemon", "dist/cli/index.js", "// ok\n");
        std::os::unix::fs::symlink(&entry, &shim_path).unwrap();
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_node_not_found");

        // 4) ext_node_probe_failed
        let fake_node = bin_dir.join("node");
        fs::write(&fake_node, "#!/bin/sh\nexit 1\n").unwrap();
        make_executable(&fake_node);
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_node_probe_failed");

        // 5) ext_node_too_old
        fs::write(&fake_node, "#!/bin/sh\necho v20.19.0\n").unwrap();
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_node_too_old");

        // 6) ext_daemon_ver_failed
        fs::write(&fake_node, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nexit 1\n").unwrap();
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_daemon_ver_failed");

        // 7) ext_daemon_caps_missing
        fs::write(&fake_node, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nif [ \"$2\" = \"--version\" ]; then echo 0.1.124; exit 0; fi\necho '--credential-stdin'\n").unwrap();
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &env, true), "ext_daemon_caps_missing");

        // Priority: higher-stage NodeTooOld overrides earlier ShimUnrecognized across PATH dirs.
        let bad_dir = root.join("bad-bin");
        fs::create_dir_all(&bad_dir).unwrap();
        fs::write(bad_dir.join("alook-daemon"), "broken").unwrap();
        fs::write(&fake_node, "#!/bin/sh\necho v20.19.0\n").unwrap();
        let multi_env = vec![("PATH".to_string(), format!("{}:{}", bad_dir.display(), bin_dir.display()))];
        assert_reason(resolve_external_daemon_outcome_internal(Some(&managed), &multi_env, true), "ext_node_too_old");

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn path_node22_beats_older_shim_dir_node_and_iterates_all_candidates() {
        let root = make_temp_dir("multi-node");
        let managed = root.join("managed");
        let shim_dir = root.join("sys-bin");
        let nvm_dir = root.join("nvm-bin");
        fs::create_dir_all(&shim_dir).unwrap();
        fs::create_dir_all(&nvm_dir).unwrap();

        let old_node = shim_dir.join("node");
        fs::write(&old_node, "#!/bin/sh\necho v18.20.0\n").unwrap();
        make_executable(&old_node);

        let good_node = nvm_dir.join("node");
        fs::write(
            &good_node,
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nif [ \"$2\" = \"--version\" ]; then echo 0.1.118; exit 0; fi\nif [ \"$2\" = \"daemon\" ] && [ \"$3\" = \"start\" ] && [ \"$4\" = \"--help\" ]; then echo \"--credential-stdin --startup-receipt --install-source\"; exit 0; fi\nexit 1\n",
        )
        .unwrap();
        make_executable(&good_node);

        let entry = write_mock_pkg(&root.join("lib/node_modules/@alook/daemon"), "@alook/daemon", "alook-daemon", "dist/cli/index.js", "// ok\n");
        std::os::unix::fs::symlink(&entry, shim_dir.join("alook-daemon")).unwrap();

        // Even when shim_dir appears BEFORE nvm_dir on PATH and has node v18,
        // candidate iteration continues to nvm_dir's node v22 and succeeds!
        let path_val = format!("{}:{}", shim_dir.display(), nvm_dir.display());
        let env = vec![("PATH".to_string(), path_val)];
        match resolve_external_daemon_outcome_internal(Some(&managed), &env, true) {
            ExternalDaemonProbeOutcome::Verified(v) => {
                assert_eq!(v.node_version, "22.14.0");
                assert_eq!(v.node_bin, fs::canonicalize(&good_node).unwrap());
            }
            other => panic!("expected Verified via nvm node 22, got {other:?}"),
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn strips_windows_verbatim_prefixes_safely_and_preserves_special_device_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\C:\Users\Alice\index.js"), true),
            PathBuf::from(r"C:\Users\Alice\index.js")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\c:\Users\Alice\index.js"), true),
            PathBuf::from(r"c:\Users\Alice\index.js")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\C:"), true),
            PathBuf::from("C:")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\C:/Users/Alice/index.js"), true),
            PathBuf::from("C:/Users/Alice/index.js")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\UNC\server\share\node.exe"), true),
            PathBuf::from(r"\\server\share\node.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\unc\server\share\node.exe"), true),
            PathBuf::from(r"\\server\share\node.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new("\\\\?\\C:\\Users\\Alice\\\u{4e2d}\u{6587}\\index.js"), true),
            PathBuf::from("C:\\Users\\Alice\\\u{4e2d}\u{6587}\\index.js")
        );
        // Preserve special device paths, empty UNC prefix, normal paths, and POSIX paths untouched.
        for preserved in [
            r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\foo",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\foo",
            r"\\?\UNC\",
            r"C:\foo\bar.js",
            "\\\\?\\\u{4e2d}\u{6587}\\foo",
        ] {
            assert_eq!(
                strip_windows_verbatim_prefix_for_platform(Path::new(preserved), true),
                PathBuf::from(preserved)
            );
        }
        assert_eq!(
            strip_windows_verbatim_prefix_for_platform(Path::new(r"\\?\C:\Users\Alice\index.js"), false),
            PathBuf::from(r"\\?\C:\Users\Alice\index.js")
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_external_resolution_strips_verbatim_prefix_for_node_and_cli_entry() {
        let root = make_temp_dir("win-verbatim");
        let managed = root.join("managed");
        let npm_dir = root.join("npm");
        let node_dir = root.join("node");
        fs::create_dir_all(&npm_dir).unwrap();
        fs::create_dir_all(&node_dir).unwrap();

        let _entry = write_mock_pkg(
            &npm_dir.join("node_modules/@alook/daemon"),
            "@alook/daemon",
            "alook-daemon",
            "dist/cli/index.js",
            "console.log('0.1.118');\n",
        );
        let cmd_shim = npm_dir.join("alook-daemon.cmd");
        fs::write(
            &cmd_shim,
            "@ECHO off\r\nnode \"%~dp0\\node_modules\\@alook\\daemon\\dist\\cli\\index.js\" %*\r\n",
        )
        .unwrap();
        let node_exe = node_dir.join("node.exe");
        fs::write(&node_exe, b"MZ").unwrap();

        let path_val = format!("{};{}", node_dir.display(), npm_dir.display());
        let env = vec![("PATH".to_string(), path_val)];

        let cli_entry = resolve_external_cli_entry(&cmd_shim, Some(&managed), &env, true)
            .expect("windows alook-daemon.cmd should resolve to package entry");
        assert!(cli_entry.is_file());
        assert!(
            !cli_entry.to_string_lossy().starts_with(r"\\?\"),
            "cli_entry must not keep verbatim prefix: {}",
            cli_entry.display()
        );

        let nodes = resolve_external_node_candidates(&npm_dir, None, Some(&managed), &env, true);
        assert!(!nodes.is_empty(), "expected node.exe candidate");
        for node_bin in &nodes {
            assert!(node_bin.is_file());
            assert!(
                !node_bin.to_string_lossy().starts_with(r"\\?\"),
                "node_bin must not keep verbatim prefix: {}",
                node_bin.display()
            );
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn unavailable_outcomes_emit_classified_zero_pii_reason_prefixes() {
        let missing_path = resolve_external_daemon_outcome_in(None, &[("HOME".into(), "/tmp".into())]);
        match missing_path {
            ExternalDaemonProbeOutcome::Unavailable { reason } => {
                assert!(
                    reason.starts_with("shell_path_missing:"),
                    "expected shell_path_missing prefix, got: {reason}"
                );
            }
            other => panic!("expected Unavailable for missing PATH, got: {other:?}"),
        }

        let root = make_temp_dir("broken-ext-prefix");
        let managed = root.join("managed");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let broken_name = if cfg!(windows) { "alook-daemon.cmd" } else { "alook-daemon" };
        fs::write(bin_dir.join(broken_name), "not a valid package shim").unwrap();
        let env = vec![("PATH".to_string(), bin_dir.to_string_lossy().into_owned())];
        let outcome = resolve_external_daemon_outcome_internal(Some(&managed), &env, true);
        match outcome {
            ExternalDaemonProbeOutcome::Unavailable { reason } => {
                assert!(
                    reason.starts_with("external_cli_probe_failed:"),
                    "expected external_cli_probe_failed prefix, got: {reason}"
                );
                assert!(
                    !reason.to_ascii_lowercase().contains("timed out"),
                    "probe failure reason must not contain misleading timeout substring: {reason}"
                );
            }
            other => panic!("expected Unavailable for broken candidate, got: {other:?}"),
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn recognizes_copied_and_symlinked_binary_cli_shims_as_managed() {
        let root = make_temp_dir("binary-shim-detect");
        let managed = root.join("managed");
        let managed_shim = managed.join("bin").join(DEPLOYED_CLI_SHIM_NAME);
        fs::create_dir_all(managed_shim.parent().unwrap()).unwrap();
        let binary_payload = vec![0x7f, b'E', b'L', b'F', 0x00, 0x01, 0xff];
        let mut big_payload = Vec::with_capacity(16 * 1024);
        while big_payload.len() < 16 * 1024 {
            big_payload.extend_from_slice(&binary_payload);
        }
        fs::write(&managed_shim, &big_payload).unwrap();

        let user_bin = root.join("local-bin");
        fs::create_dir_all(&user_bin).unwrap();
        let copied = user_bin.join("alook-daemon");
        fs::write(&copied, &big_payload).unwrap();
        assert!(is_managed_or_desktop_shim(&copied, Some(&managed)));

        // Non-matching binary is NOT misclassified as managed shim.
        let other = user_bin.join("other-daemon");
        fs::write(&other, b"\x7fELF-unrelated-binary").unwrap();
        assert!(!is_managed_or_desktop_shim(&other, Some(&managed)));

        #[cfg(unix)]
        {
            let linked = user_bin.join("linked-alook-daemon");
            std::os::unix::fs::symlink(&managed_shim, &linked).unwrap();
            assert!(is_managed_or_desktop_shim(&linked, Some(&managed)));
        }

        // Copied Rust shim on PATH must produce Absent (not false Unavailable).
        let env = vec![("PATH".to_string(), user_bin.to_string_lossy().into_owned())];
        assert_eq!(
            resolve_external_daemon_outcome_internal(Some(&managed), &env, true),
            ExternalDaemonProbeOutcome::Absent
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_volta_installation_offline_without_spawning_volta_shim() {
        let root = make_temp_dir("volta-offline");
        let managed = root.join("managed");
        let volta_home = root.join(".volta");
        let volta_bin = volta_home.join("bin");
        fs::create_dir_all(&volta_bin).unwrap();

        // Simulate compiled native volta-shim binaries (non-UTF-8 > 8 KiB) that would fail if executed.
        let shim_name = if cfg!(windows) { "alook-daemon.exe" } else { "alook-daemon" };
        let node_shim_name = if cfg!(windows) { "node.exe" } else { "node" };
        let fake_volta_shim = vec![0x00u8; 16 * 1024];
        let daemon_shim = volta_bin.join(shim_name);
        let node_shim = volta_bin.join(node_shim_name);
        fs::write(&daemon_shim, &fake_volta_shim).unwrap();
        fs::write(&node_shim, &fake_volta_shim).unwrap();

        // Real @alook/daemon package under Volta image dir.
        let pkg_dir = volta_home
            .join("tools/image/packages/@alook/daemon")
            .join(if cfg!(windows) { "node_modules/@alook/daemon" } else { "lib/node_modules/@alook/daemon" });
        let entry = write_mock_pkg(
            &pkg_dir,
            "@alook/daemon",
            "alook-daemon",
            "dist/cli/index.js",
            "console.log('0.1.124');\n",
        );

        // Volta bin metadata JSON.
        let bins_meta = volta_home.join("tools/user/bins");
        fs::create_dir_all(&bins_meta).unwrap();
        fs::write(
            bins_meta.join("alook-daemon.json"),
            serde_json::json!({
                "name": "alook-daemon",
                "package": "@alook/daemon",
                "version": "0.1.124",
                "path": "dist/cli/index.js",
                "platform": { "node": { "runtime": "22.14.0" } }
            })
            .to_string(),
        )
        .unwrap();

        // Real Node binary under Volta image dir.
        let real_node = if cfg!(windows) {
            volta_home.join("tools/image/node/22.14.0/node.exe")
        } else {
            volta_home.join("tools/image/node/22.14.0/bin/node")
        };
        fs::create_dir_all(real_node.parent().unwrap()).unwrap();
        #[cfg(unix)]
        {
            fs::write(
                &real_node,
                "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo v22.14.0; exit 0; fi\nif [ \"$2\" = \"--version\" ]; then echo 0.1.124; exit 0; fi\nif [ \"$2\" = \"daemon\" ]; then echo '--credential-stdin --startup-receipt --install-source'; exit 0; fi\nexit 1\n",
            )
            .unwrap();
            make_executable(&real_node);
            make_executable(&node_shim);
        }
        #[cfg(not(unix))]
        fs::write(&real_node, b"MZ").unwrap();

        let env = vec![("PATH".to_string(), volta_bin.to_string_lossy().into_owned())];
        let (resolved_entry, resolved_node) =
            resolve_external_cli_target(&daemon_shim, Some(&managed), &env, true)
                .expect("Volta daemon shim should resolve offline");
        assert_eq!(resolved_entry, canonicalize_for_launch(&entry).unwrap());
        assert_eq!(resolved_node, Some(canonicalize_for_launch(&real_node).unwrap()));

        // Node candidate unwrapping returns the real image binary, NEVER volta_bin/node shim.
        let node_cands =
            resolve_external_node_candidates(&volta_bin, None, Some(&managed), &env, true);
        assert_eq!(node_cands, vec![canonicalize_for_launch(&real_node).unwrap()]);

        #[cfg(unix)]
        {
            let outcome = resolve_external_daemon_outcome_internal(Some(&managed), &env, true);
            match outcome {
                ExternalDaemonProbeOutcome::Verified(v) => {
                    assert_eq!(v.node_bin, canonicalize_for_launch(&real_node).unwrap());
                    assert_eq!(v.node_version, "22.14.0");
                    assert_eq!(v.cli_entry, canonicalize_for_launch(&entry).unwrap());
                    assert_eq!(v.daemon_version, "0.1.124");
                }
                other => panic!("expected Verified Volta external launch, got: {other:?}"),
            }
        }

        // Real volta-core BinConfig JSON (string platform.node, no "path" field) selects the pinned
        // Node version even when a newer Node image is also installed.
        let newer_node = if cfg!(windows) {
            volta_home.join("tools/image/node/22.20.0/node.exe")
        } else {
            volta_home.join("tools/image/node/22.20.0/bin/node")
        };
        fs::create_dir_all(newer_node.parent().unwrap()).unwrap();
        fs::write(&newer_node, b"#!/bin/sh\necho v22.20.0\n").unwrap();
        #[cfg(unix)]
        make_executable(&newer_node);

        fs::write(
            bins_meta.join("alook-daemon.json"),
            serde_json::json!({
                "name": "alook-daemon",
                "package": "@alook/daemon",
                "version": "0.1.124",
                "platform": { "node": "22.14.0", "npm": null, "yarn": null },
                "loader": null
            })
            .to_string(),
        )
        .unwrap();
        let (resolved_bin_cfg_entry, resolved_bin_cfg_node) =
            resolve_external_cli_target(&daemon_shim, Some(&managed), &env, true)
                .expect("real Volta BinConfig with string platform.node should resolve");
        assert_eq!(resolved_bin_cfg_entry, canonicalize_for_launch(&entry).unwrap());
        assert_eq!(
            resolved_bin_cfg_node,
            Some(canonicalize_for_launch(&real_node).unwrap())
        );

        // Volta pnpm layout (`5/node_modules/@alook/daemon`) with string platform.node & no "path".
        let pnpm_volta = root.join(".volta-pnpm");
        let pnpm_bin = pnpm_volta.join("bin");
        fs::create_dir_all(&pnpm_bin).unwrap();
        let pnpm_shim = pnpm_bin.join(shim_name);
        fs::write(&pnpm_shim, &fake_volta_shim).unwrap();
        let pnpm_pkg_dir = pnpm_volta.join("tools/image/packages/@alook/daemon/5/node_modules/@alook/daemon");
        let pnpm_entry = write_mock_pkg(
            &pnpm_pkg_dir,
            "@alook/daemon",
            "alook-daemon",
            "dist/cli/index.js",
            "console.log('0.1.124');\n",
        );
        let pnpm_bins_meta = pnpm_volta.join("tools/user/bins");
        fs::create_dir_all(&pnpm_bins_meta).unwrap();
        fs::write(
            pnpm_bins_meta.join("alook-daemon.json"),
            serde_json::json!({
                "name": "alook-daemon",
                "package": "@alook/daemon",
                "version": "0.1.124",
                "platform": { "node": "22.16.0", "npm": null, "yarn": null },
                "loader": null
            })
            .to_string(),
        )
        .unwrap();
        let pnpm_node = if cfg!(windows) {
            pnpm_volta.join("tools/image/node/22.16.0/node.exe")
        } else {
            pnpm_volta.join("tools/image/node/22.16.0/bin/node")
        };
        fs::create_dir_all(pnpm_node.parent().unwrap()).unwrap();
        fs::write(&pnpm_node, b"#!/bin/sh\necho v22.16.0\n").unwrap();
        #[cfg(unix)]
        make_executable(&pnpm_node);
        let pnpm_env = vec![("PATH".to_string(), pnpm_bin.to_string_lossy().into_owned())];
        let (resolved_pnpm_entry, resolved_pnpm_node) =
            resolve_external_cli_target(&pnpm_shim, Some(&managed), &pnpm_env, true)
                .expect("Volta pnpm 5/node_modules layout should resolve offline");
        assert_eq!(resolved_pnpm_entry, canonicalize_for_launch(&pnpm_entry).unwrap());
        assert_eq!(
            resolved_pnpm_node,
            Some(canonicalize_for_launch(&pnpm_node).unwrap())
        );

        // Spoofed package name or path traversal in Volta metadata fails closed.
        fs::write(
            bins_meta.join("alook-daemon.json"),
            r#"{"package":"@evil/daemon","path":"dist/cli/index.js"}"#,
        )
        .unwrap();
        assert!(resolve_external_cli_target(&daemon_shim, Some(&managed), &env, true).is_none());
        fs::write(
            bins_meta.join("alook-daemon.json"),
            r#"{"package":"@alook/daemon","path":"../../escape.js"}"#,
        )
        .unwrap();
        assert!(resolve_external_cli_target(&daemon_shim, Some(&managed), &env, true).is_none());

        let _ = fs::remove_dir_all(&root);
    }
}
