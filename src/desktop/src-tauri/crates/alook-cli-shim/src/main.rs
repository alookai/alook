use serde::Deserialize;
use std::cmp::Ordering;
use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const MANAGED_ROOT_ENV: &str = "ALOOK_MANAGED_ROOT";
const EXTRA_CA_CERTS_ENV: &str = "NODE_EXTRA_CA_CERTS";
const MAX_CURRENT_JSON_BYTES: u64 = 64 * 1024;

const STRIPPED_EXACT_ENV_KEYS: &[&str] = &[
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_INSPECT",
    "NODE_INSPECT_RESUME_ON_START",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "APPDIR",
    "APPIMAGE",
];

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedCurrentPointer {
    schema_version: u32,
    node_version: Option<String>,
    current_slot: String,
    previous_slot: Option<String>,
    min_security_version: String,
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, Vec<String>)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let mut pre_parts = Vec::new();
    if let Some(p) = pre {
        if p.is_empty() {
            return None;
        }
        for seg in p.split('.') {
            if seg.is_empty()
                || !seg
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            pre_parts.push(seg.to_string());
        }
    }
    Some((major, minor, patch, pre_parts))
}

fn compare_semver(a: &str, b: &str) -> Option<Ordering> {
    let (a_maj, a_min, a_pat, a_pre) = parse_semver(a)?;
    let (b_maj, b_min, b_pat, b_pre) = parse_semver(b)?;
    match (a_maj, a_min, a_pat).cmp(&(b_maj, b_min, b_pat)) {
        Ordering::Equal => {}
        ord => return Some(ord),
    }
    match (a_pre.is_empty(), b_pre.is_empty()) {
        (true, true) => Some(Ordering::Equal),
        (true, false) => Some(Ordering::Greater),
        (false, true) => Some(Ordering::Less),
        (false, false) => {
            for (ap, bp) in a_pre.iter().zip(b_pre.iter()) {
                if ap == bp {
                    continue;
                }
                let ord = match (ap.parse::<u64>(), bp.parse::<u64>()) {
                    (Ok(an), Ok(bn)) => an.cmp(&bn),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => ap.cmp(bp),
                };
                return Some(ord);
            }
            Some(a_pre.len().cmp(&b_pre.len()))
        }
    }
}

fn slot_meets_security_floor(slot_id: &str, min_security_version: &str) -> bool {
    let floor = min_security_version.trim();
    if floor.is_empty() {
        return false;
    }
    matches!(
        compare_semver(slot_id, floor),
        Some(Ordering::Greater | Ordering::Equal)
    )
}

#[derive(Debug, PartialEq, Eq)]
struct LaunchTarget {
    managed_root: PathBuf,
    node_bin: PathBuf,
    slot_id: String,
    cli_entry: PathBuf,
}

fn is_safe_version_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && !value.contains("..")
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+')
        })
        && !value.starts_with('.')
        && !value.starts_with('-')
}

fn strip_windows_verbatim_prefix(path: PathBuf, is_windows: bool) -> PathBuf {
    if !is_windows {
        return path;
    }
    let Some(raw) = path.to_str() else {
        return path;
    };
    let bytes = raw.as_bytes();
    if bytes.get(..8).is_some_and(|h| h.eq_ignore_ascii_case(br"\\?\UNC\")) {
        let rest = &raw[8..];
        if !rest.is_empty() {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        return path;
    }
    if bytes.get(..4) == Some(br"\\?\")
        && bytes.get(4).is_some_and(u8::is_ascii_alphabetic)
        && bytes.get(5) == Some(&b':')
        && matches!(bytes.get(6), None | Some(b'\\') | Some(b'/'))
    {
        return PathBuf::from(&raw[4..]);
    }
    path
}

fn managed_root_from_bin_exe(exe: &Path) -> Option<PathBuf> {
    let bin_dir = exe.parent()?;
    if !bin_dir
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case("bin"))
    {
        return None;
    }
    let root = bin_dir.parent()?;
    root.join("current.json").is_file().then(|| root.to_path_buf())
}

fn resolve_managed_root_from(
    env_override: Option<&OsStr>,
    exe_path: Option<&Path>,
    local_app_data: Option<&OsStr>,
    home_dir: Option<&OsStr>,
    is_windows: bool,
) -> Option<PathBuf> {
    if let Some(raw) = env_override {
        let s = raw.to_string_lossy();
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    if let Some(exe) = exe_path {
        if let Some(root) = managed_root_from_bin_exe(exe) {
            return Some(root);
        }
        if let Ok(canon) = std::fs::canonicalize(exe) {
            let normalized = strip_windows_verbatim_prefix(canon, is_windows);
            if let Some(root) = managed_root_from_bin_exe(&normalized) {
                return Some(root);
            }
        }
    }
    if is_windows {
        if let Some(local) = local_app_data {
            let trimmed = local.to_string_lossy();
            if !trimmed.trim().is_empty() {
                return Some(PathBuf::from(trimmed.trim()).join("Alook").join("runtime"));
            }
        }
    }
    home_dir.and_then(|home| {
        let trimmed = home.to_string_lossy();
        let trimmed = trimmed.trim();
        if trimmed.is_empty() {
            return None;
        }
        if is_windows {
            Some(
                PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("Alook")
                    .join("runtime"),
            )
        } else {
            Some(PathBuf::from(trimmed).join(".alook").join("runtime"))
        }
    })
}

fn read_current_pointer(managed_root: &Path) -> Result<ManagedCurrentPointer, String> {
    let pointer_path = managed_root.join("current.json");
    let meta = std::fs::symlink_metadata(&pointer_path)
        .map_err(|err| format!("unable to read {}: {err}", pointer_path.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_CURRENT_JSON_BYTES {
        return Err(format!(
            "invalid managed pointer file: {}",
            pointer_path.display()
        ));
    }
    let file = std::fs::File::open(&pointer_path)
        .map_err(|err| format!("failed opening {}: {err}", pointer_path.display()))?;
    let mut raw = String::new();
    file.take(MAX_CURRENT_JSON_BYTES + 1)
        .read_to_string(&mut raw)
        .map_err(|err| format!("failed reading {}: {err}", pointer_path.display()))?;
    if (raw.len() as u64) > MAX_CURRENT_JSON_BYTES {
        return Err(format!(
            "managed pointer file exceeds size limit: {}",
            pointer_path.display()
        ));
    }
    let pointer: ManagedCurrentPointer = serde_json::from_str(&raw)
        .map_err(|err| format!("invalid JSON in {}: {err}", pointer_path.display()))?;
    if pointer.schema_version != 1 {
        return Err(format!(
            "unsupported managed pointer schemaVersion: {}",
            pointer.schema_version
        ));
    }
    if parse_semver(&pointer.current_slot).is_none() {
        return Err(format!(
            "invalid currentSlot semver in {}: {}",
            pointer_path.display(),
            pointer.current_slot
        ));
    }
    if parse_semver(&pointer.min_security_version).is_none() {
        return Err(format!(
            "invalid or missing minSecurityVersion in {}",
            pointer_path.display()
        ));
    }
    Ok(pointer)
}

fn node_binary_path(managed_root: &Path, node_version: &str, is_windows: bool) -> Result<PathBuf, String> {
    let normalized = node_version.trim().trim_start_matches('v');
    if !is_safe_version_segment(normalized) {
        return Err(format!("invalid managed Node version: {node_version}"));
    }
    let base = managed_root.join("node").join(format!("v{normalized}"));
    let candidate = if is_windows {
        base.join("node.exe")
    } else {
        base.join("bin").join("node")
    };
    let meta = std::fs::symlink_metadata(&candidate)
        .map_err(|err| format!("managed Node binary missing at {}: {err}", candidate.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "managed Node binary must be a regular file: {}",
            candidate.display()
        ));
    }
    Ok(candidate)
}

fn slot_entry_path(managed_root: &Path, slot_id: &str) -> Result<PathBuf, String> {
    let trimmed = slot_id.trim();
    if !is_safe_version_segment(trimmed) {
        return Err(format!("invalid managed slot version: {slot_id}"));
    }
    let candidate = managed_root
        .join("slots")
        .join(trimmed)
        .join("dist")
        .join("cli")
        .join("index.js");
    let meta = std::fs::symlink_metadata(&candidate)
        .map_err(|err| format!("managed slot entry missing at {}: {err}", candidate.display()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "managed slot entry must be a regular file: {}",
            candidate.display()
        ));
    }
    Ok(candidate)
}

fn resolve_launch_target(managed_root: &Path, is_windows: bool) -> Result<LaunchTarget, String> {
    let pointer = read_current_pointer(managed_root)?;
    let node_version = pointer
        .node_version
        .as_deref()
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| "current.json is missing nodeVersion".to_string())?;
    let node_bin = node_binary_path(managed_root, node_version, is_windows)?;

    let min_sec = pointer.min_security_version.as_str();
    let current_res = if slot_meets_security_floor(&pointer.current_slot, min_sec) {
        slot_entry_path(managed_root, &pointer.current_slot)
    } else {
        Err(format!(
            "current slot {} is below minSecurityVersion {min_sec}",
            pointer.current_slot
        ))
    };

    let (slot_id, cli_entry) = match current_res {
        Ok(entry) => (pointer.current_slot.trim().to_string(), entry),
        Err(primary_err) => {
            if let Some(prev) = pointer
                .previous_slot
                .as_deref()
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                if !slot_meets_security_floor(prev, min_sec) {
                    return Err(format!(
                        "current slot unavailable ({primary_err}); previous slot {prev} is below minSecurityVersion {min_sec}"
                    ));
                }
                let entry = slot_entry_path(managed_root, prev).map_err(|prev_err| {
                    format!(
                        "current slot unavailable ({primary_err}); previous slot unavailable ({prev_err})"
                    )
                })?;
                (prev.to_string(), entry)
            } else {
                return Err(primary_err);
            }
        }
    };

    Ok(LaunchTarget {
        managed_root: managed_root.to_path_buf(),
        node_bin,
        slot_id,
        cli_entry,
    })
}

fn is_stripped_env_key(key: &OsStr) -> bool {
    let upper = key.to_string_lossy().to_ascii_uppercase();
    upper.starts_with("DYLD_") || STRIPPED_EXACT_ENV_KEYS.contains(&upper.as_str())
}

fn is_valid_regular_file(path: &Path) -> bool {
    if path.as_os_str().is_empty() {
        return false;
    }
    match std::fs::symlink_metadata(path) {
        Ok(meta) => !meta.file_type().is_symlink() && meta.is_file(),
        Err(_) => false,
    }
}

fn sanitize_environment(
    entries: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    let mut sanitized = Vec::new();
    for (key, value) in entries {
        if is_stripped_env_key(&key) {
            continue;
        }
        if key.to_string_lossy().eq_ignore_ascii_case(EXTRA_CA_CERTS_ENV) {
            let trimmed = value.to_string_lossy();
            let candidate = Path::new(trimmed.trim());
            if !is_valid_regular_file(candidate) {
                continue;
            }
        }
        sanitized.push((key, value));
    }
    sanitized
}

fn build_command(target: &LaunchTarget, args: &[OsString], env: &[(OsString, OsString)]) -> Command {
    let mut cmd = Command::new(&target.node_bin);
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd.env("ALOOK_INSTALL_SOURCE", "managed-slot");
    cmd.env(MANAGED_ROOT_ENV, &target.managed_root);
    cmd.env("ALOOK_DAEMON_SLOT_ID", &target.slot_id);
    cmd.arg("--use-system-ca");
    cmd.arg(&target.cli_entry);
    cmd.args(args);
    cmd.stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    cmd
}

fn exec_error_exit_code(kind: std::io::ErrorKind) -> i32 {
    match kind {
        std::io::ErrorKind::PermissionDenied => 126,
        std::io::ErrorKind::NotFound => 127,
        _ => 1,
    }
}

#[cfg_attr(unix, allow(dead_code))]
fn normalize_exit_code(code: Option<i32>) -> i32 {
    code.unwrap_or(1)
}

// `alook-cli-shim` is itself a CLI console wrapper that must inherit
// parent stdio directly without creating a hidden window.
#[allow(clippy::disallowed_methods)]
fn run_shim() -> i32 {
    let exe_path = std::env::current_exe().ok();
    let env_override = std::env::var_os(MANAGED_ROOT_ENV);
    let local_app_data = std::env::var_os("LOCALAPPDATA");
    let home_dir = if cfg!(windows) {
        std::env::var_os("USERPROFILE")
    } else {
        std::env::var_os("HOME")
    };
    let Some(managed_root) = resolve_managed_root_from(
        env_override.as_deref(),
        exe_path.as_deref(),
        local_app_data.as_deref(),
        home_dir.as_deref(),
        cfg!(windows),
    ) else {
        eprintln!("alook-cli-shim: unable to determine Alook managed runtime directory");
        return 1;
    };

    let target = match resolve_launch_target(&managed_root, cfg!(windows)) {
        Ok(target) => target,
        Err(err) => {
            eprintln!("alook-cli-shim: {err}");
            return 1;
        }
    };

    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    let sanitized_env = sanitize_environment(std::env::vars_os());
    let mut cmd = build_command(&target, &args, &sanitized_env);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        eprintln!(
            "alook-cli-shim: failed to exec {}: {err}",
            target.node_bin.display()
        );
        exec_error_exit_code(err.kind())
    }
    #[cfg(not(unix))]
    {
        match cmd.status() {
            Ok(status) => normalize_exit_code(status.code()),
            Err(err) => {
                eprintln!(
                    "alook-cli-shim: failed to launch {}: {err}",
                    target.node_bin.display()
                );
                exec_error_exit_code(err.kind())
            }
        }
    }
}

fn main() {
    std::process::exit(run_shim());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alook-cli-shim-{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn resolves_managed_root_from_override_exe_sibling_or_defaults() {
        let root = make_temp_dir("root");
        std::fs::write(root.join("current.json"), "{}").unwrap();
        let bin_exe = root.join("bin").join("alook.exe");
        std::fs::create_dir_all(bin_exe.parent().unwrap()).unwrap();
        std::fs::write(&bin_exe, b"stub").unwrap();

        let from_override = resolve_managed_root_from(
            Some(OsStr::new(" /custom/root ")),
            Some(&bin_exe),
            None,
            None,
            false,
        );
        assert_eq!(from_override, Some(PathBuf::from("/custom/root")));

        let from_sibling =
            resolve_managed_root_from(None, Some(&bin_exe), None, None, true);
        assert_eq!(from_sibling, Some(root.clone()));

        let from_local_app_data = resolve_managed_root_from(
            None,
            None,
            Some(OsStr::new("C:\\Users\\Alice\\AppData\\Local")),
            None,
            true,
        );
        assert_eq!(
            from_local_app_data,
            Some(
                PathBuf::from("C:\\Users\\Alice\\AppData\\Local")
                    .join("Alook")
                    .join("runtime")
            )
        );

        let from_home = resolve_managed_root_from(
            None,
            None,
            None,
            Some(OsStr::new("/home/alice")),
            false,
        );
        assert_eq!(
            from_home,
            Some(PathBuf::from("/home/alice").join(".alook").join("runtime"))
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resolves_current_slot_and_falls_back_to_previous_slot() {
        let root = make_temp_dir("slots");
        let node_bin = root.join("node").join("v22.24.0").join("bin").join("node");
        std::fs::create_dir_all(node_bin.parent().unwrap()).unwrap();
        std::fs::write(&node_bin, b"node").unwrap();

        let prev_entry = root
            .join("slots")
            .join("0.1.113")
            .join("dist")
            .join("cli")
            .join("index.js");
        std::fs::create_dir_all(prev_entry.parent().unwrap()).unwrap();
        std::fs::write(&prev_entry, b"console.log('prev');").unwrap();

        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.114","previousSlot":"0.1.113","minSecurityVersion":"0.1.113"}"#,
        )
        .unwrap();

        // Missing currentSlot falls back cleanly to previousSlot.
        let fallback = resolve_launch_target(&root, false).unwrap();
        assert_eq!(fallback.slot_id, "0.1.113");
        assert_eq!(fallback.cli_entry, prev_entry);

        // Present currentSlot takes priority.
        let cur_entry = root
            .join("slots")
            .join("0.1.114")
            .join("dist")
            .join("cli")
            .join("index.js");
        std::fs::create_dir_all(cur_entry.parent().unwrap()).unwrap();
        std::fs::write(&cur_entry, b"console.log('cur');").unwrap();

        let current = resolve_launch_target(&root, false).unwrap();
        assert_eq!(current.slot_id, "0.1.114");
        assert_eq!(current.cli_entry, cur_entry);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn sanitizes_dangerous_env_vars_and_validates_extra_ca_certs() {
        let root = make_temp_dir("env");
        let ca_file = root.join("corp-ca.pem");
        std::fs::write(&ca_file, b"-----BEGIN CERTIFICATE-----\n").unwrap();
        let missing_ca = root.join("missing.pem");

        let sanitized = sanitize_environment(vec![
            (OsString::from("NODE_OPTIONS"), OsString::from("--require /evil.js")),
            (OsString::from("NODE_PATH"), OsString::from("/tmp/hijack")),
            (OsString::from("DYLD_INSERT_LIBRARIES"), OsString::from("/evil.dylib")),
            (OsString::from("LD_PRELOAD"), OsString::from("/evil.so")),
            (OsString::from("LD_LIBRARY_PATH"), OsString::from("/tmp/lib")),
            (OsString::from("APPIMAGE"), OsString::from("/tmp/a.AppImage")),
            (OsString::from("NODE_EXTRA_CA_CERTS"), ca_file.as_os_str().to_os_string()),
            (OsString::from("PATH"), OsString::from("/usr/bin")),
        ]);

        let keys: Vec<String> = sanitized
            .iter()
            .map(|(k, _)| k.to_string_lossy().to_string())
            .collect();
        assert!(!keys.contains(&"NODE_OPTIONS".to_string()));
        assert!(!keys.contains(&"NODE_PATH".to_string()));
        assert!(!keys.contains(&"DYLD_INSERT_LIBRARIES".to_string()));
        assert!(!keys.contains(&"LD_PRELOAD".to_string()));
        assert!(!keys.contains(&"LD_LIBRARY_PATH".to_string()));
        assert!(!keys.contains(&"APPIMAGE".to_string()));
        assert!(keys.contains(&"NODE_EXTRA_CA_CERTS".to_string()));
        assert!(keys.contains(&"PATH".to_string()));

        // Missing or directory NODE_EXTRA_CA_CERTS is dropped.
        let dropped = sanitize_environment(vec![(
            OsString::from("NODE_EXTRA_CA_CERTS"),
            missing_ca.as_os_str().to_os_string(),
        )]);
        assert!(dropped.is_empty());

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let link_ca = root.join("link-ca.pem");
            symlink(&ca_file, &link_ca).unwrap();
            let dropped_link = sanitize_environment(vec![(
                OsString::from("NODE_EXTRA_CA_CERTS"),
                link_ca.as_os_str().to_os_string(),
            )]);
            assert!(dropped_link.is_empty());
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_traversal_in_current_json_versions() {
        let root = make_temp_dir("traversal");
        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"../evil","currentSlot":"0.1.114","minSecurityVersion":"0.1.114"}"#,
        )
        .unwrap();
        assert!(resolve_launch_target(&root, false).is_err());

        let node_bin = root.join("node").join("v22.24.0").join("bin").join("node");
        std::fs::create_dir_all(node_bin.parent().unwrap()).unwrap();
        std::fs::write(&node_bin, b"node").unwrap();
        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"../../etc","minSecurityVersion":"0.1.114"}"#,
        )
        .unwrap();
        assert!(resolve_launch_target(&root, false).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    #[allow(clippy::disallowed_methods)]
    fn executes_target_with_verbatim_args_and_propagates_exit_code() {
        use std::os::unix::fs::PermissionsExt;
        let root = make_temp_dir("exec");
        let fake_node = root.join("node").join("v22.24.0").join("bin").join("node");
        std::fs::create_dir_all(fake_node.parent().unwrap()).unwrap();
        std::fs::write(
            &fake_node,
            "#!/bin/sh\n# Expect --use-system-ca <entry> <arg1> <arg2>\nif [ \"$1\" != \"--use-system-ca\" ]; then exit 2; fi\nif [ \"$3\" != \"hello world\" ]; then exit 3; fi\nif [ \"$4\" != \"a&b%c\" ]; then exit 4; fi\nif [ -n \"$NODE_OPTIONS\" ]; then exit 5; fi\nexit 42\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake_node, std::fs::Permissions::from_mode(0o755)).unwrap();

        let entry = root
            .join("slots")
            .join("0.1.114")
            .join("dist")
            .join("cli")
            .join("index.js");
        std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
        std::fs::write(&entry, b"").unwrap();

        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.114","minSecurityVersion":"0.1.114"}"#,
        )
        .unwrap();

        let target = resolve_launch_target(&root, false).unwrap();
        let env = sanitize_environment(vec![
            (OsString::from("NODE_OPTIONS"), OsString::from("--evil")),
            (OsString::from("PATH"), OsString::from("/usr/bin:/bin")),
        ]);
        let args = vec![OsString::from("hello world"), OsString::from("a&b%c")];
        let status = build_command(&target, &args, &env).status().unwrap();
        assert_eq!(status.code(), Some(42));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn enforces_min_security_version_on_current_and_previous_slots() {
        let root = make_temp_dir("minsec");
        let node_bin = root.join("node").join("v22.24.0").join("bin").join("node");
        std::fs::create_dir_all(node_bin.parent().unwrap()).unwrap();
        std::fs::write(&node_bin, b"node").unwrap();

        for ver in ["0.1.114", "0.1.116"] {
            let entry = root
                .join("slots")
                .join(ver)
                .join("dist")
                .join("cli")
                .join("index.js");
            std::fs::create_dir_all(entry.parent().unwrap()).unwrap();
            std::fs::write(&entry, b"export {};").unwrap();
        }

        // Missing currentSlot + previousSlot (0.1.114) < minSecurityVersion (0.1.115) -> REJECTED.
        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.120","previousSlot":"0.1.114","minSecurityVersion":"0.1.115"}"#,
        )
        .unwrap();
        let err = resolve_launch_target(&root, false).unwrap_err();
        assert!(err.contains("minSecurityVersion"), "unexpected err: {err}");

        // Present currentSlot (0.1.114) < minSecurityVersion (0.1.115) -> REJECTED.
        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.114","minSecurityVersion":"0.1.115"}"#,
        )
        .unwrap();
        assert!(resolve_launch_target(&root, false).is_err());

        // Missing currentSlot + previousSlot (0.1.116) >= minSecurityVersion (0.1.115) -> ALLOWED.
        std::fs::write(
            root.join("current.json"),
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.120","previousSlot":"0.1.116","minSecurityVersion":"0.1.115"}"#,
        )
        .unwrap();
        let resolved = resolve_launch_target(&root, false).unwrap();
        assert_eq!(resolved.slot_id, "0.1.116");

        // Missing, empty, or malformed minSecurityVersion must fail closed.
        for bad_ptr in [
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.116"}"#,
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.116","minSecurityVersion":""}"#,
            r#"{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.116","minSecurityVersion":"not-semver"}"#,
        ] {
            std::fs::write(root.join("current.json"), bad_ptr).unwrap();
            assert!(resolve_launch_target(&root, false).is_err(), "expected failure for {bad_ptr}");
        }

        // Oversized pointer rejected cleanly.
        let oversized = format!(
            r#"{{"schemaVersion":1,"nodeVersion":"22.24.0","currentSlot":"0.1.116","minSecurityVersion":"0.1.115","pad":"{}"}}"#,
            "x".repeat((MAX_CURRENT_JSON_BYTES as usize) + 64)
        );
        std::fs::write(root.join("current.json"), oversized).unwrap();
        assert!(resolve_launch_target(&root, false).is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn preserves_full_32_bit_exit_and_crash_codes_without_u8_truncation() {
        assert_eq!(normalize_exit_code(Some(0)), 0);
        assert_eq!(normalize_exit_code(Some(42)), 42);
        assert_eq!(normalize_exit_code(Some(300)), 300);
        // STATUS_ACCESS_VIOLATION (0xC0000005) as signed i32.
        let access_violation = 0xC000_0005_u32 as i32;
        assert_eq!(normalize_exit_code(Some(access_violation)), -1_073_741_819);
        assert_eq!(normalize_exit_code(None), 1);
        assert_eq!(exec_error_exit_code(std::io::ErrorKind::PermissionDenied), 126);
        assert_eq!(exec_error_exit_code(std::io::ErrorKind::NotFound), 127);
        assert_eq!(exec_error_exit_code(std::io::ErrorKind::Other), 1);
    }

    #[test]
    fn resolves_managed_root_across_symlinked_shim_and_strips_windows_verbatim_prefix() {
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\Alice\alook.exe"), true),
            PathBuf::from(r"C:\Users\Alice\alook.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\UNC\server\share\alook.exe"), true),
            PathBuf::from(r"\\server\share\alook.exe")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(PathBuf::from(r"\\?\C:\Users\Alice\alook.exe"), false),
            PathBuf::from(r"\\?\C:\Users\Alice\alook.exe")
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let root = make_temp_dir("symlink-root");
            let managed = root.join("managed-runtime");
            let bin_exe = managed.join("bin").join("alook");
            std::fs::create_dir_all(bin_exe.parent().unwrap()).unwrap();
            std::fs::write(&bin_exe, b"stub").unwrap();
            std::fs::write(managed.join("current.json"), "{}").unwrap();

            let user_bin = root.join("usr-local-bin");
            std::fs::create_dir_all(&user_bin).unwrap();
            let linked_exe = user_bin.join("alook");
            symlink(&bin_exe, &linked_exe).unwrap();

            let resolved = resolve_managed_root_from(None, Some(&linked_exe), None, None, false);
            assert_eq!(resolved, Some(std::fs::canonicalize(&managed).unwrap()));
            let _ = std::fs::remove_dir_all(&root);
        }
    }
}
