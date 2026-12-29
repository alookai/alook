use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
#[cfg(any(target_os = "linux", test))]
use std::io::Read;
use std::io::Write;
use std::path::{Path, PathBuf};

pub const WEBKIT_DISABLE_DMABUF_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
pub const NV_DISABLE_EXPLICIT_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";

const APP_IDENTIFIER: &str = "ai.alook.desktop";
const STATE_FILE_NAME: &str = "linux-dmabuf-state.json";
const STATE_VERSION: u32 = 1;
#[cfg(target_os = "linux")]
const NVIDIA_VERSION_SYSFS_PATH: &str = "/sys/module/nvidia/version";
const NVIDIA_DRIVER_PATHS: [&str; 2] = ["/proc/driver/nvidia/version", "/dev/nvidia0"];
#[cfg(any(target_os = "linux", test))]
const MAX_NVIDIA_VERSION_BYTES: u64 = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DmabufStatus {
    Probing,
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DmabufFingerprint {
    pub app_version: String,
    pub session_type: String,
    pub nvidia_driver_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DmabufStateFile {
    version: u32,
    status: DmabufStatus,
    fingerprint: DmabufFingerprint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebProcessTerminationKind {
    Crashed,
    ExceededMemoryLimit,
    TerminatedByApi,
    Other,
}

pub fn should_downgrade_for_termination(kind: WebProcessTerminationKind) -> bool {
    matches!(kind, WebProcessTerminationKind::Crashed)
}

pub fn should_mark_healthy_on_splash_close(from_frontend: bool, main_shown: bool) -> bool {
    from_frontend && main_shown
}

pub fn should_mark_healthy_on_page_load(
    window_label: &str,
    finished: bool,
    is_bootstrap: bool,
    is_recovery: bool,
    trusted: bool,
) -> bool {
    window_label == "main" && finished && !is_bootstrap && (is_recovery || trusted)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LaunchDecision {
    UserOverride,
    ProbeEnabled,
    FallbackDisabled,
}

pub fn is_wayland_session(get_env: &impl Fn(&str) -> Option<OsString>) -> bool {
    get_env("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
        || get_env("XDG_SESSION_TYPE").is_some_and(|value| {
            value
                .to_str()
                .is_some_and(|session| session.eq_ignore_ascii_case("wayland"))
        })
}

pub fn resolve_state_path_from_env(get_env: &impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    if let Some(xdg) = get_env("XDG_DATA_HOME").filter(|value| !value.is_empty()) {
        let base = PathBuf::from(xdg);
        if base.is_absolute() {
            return Some(base.join(APP_IDENTIFIER).join(STATE_FILE_NAME));
        }
    }
    let home = get_env("HOME").filter(|value| !value.is_empty())?;
    let base = PathBuf::from(home);
    if !base.is_absolute() {
        return None;
    }
    Some(
        base.join(".local")
            .join("share")
            .join(APP_IDENTIFIER)
            .join(STATE_FILE_NAME),
    )
}

#[cfg(any(target_os = "linux", test))]
fn read_bounded_version(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut raw = String::new();
    file.take(MAX_NVIDIA_VERSION_BYTES)
        .read_to_string(&mut raw)
        .ok()?;
    let trimmed = raw.lines().next()?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(128).collect())
}

#[cfg(any(target_os = "linux", test))]
fn build_fingerprint(
    app_version: &str,
    wayland: bool,
    nvidia_driver_version: Option<String>,
) -> DmabufFingerprint {
    DmabufFingerprint {
        app_version: app_version.to_string(),
        session_type: if wayland { "wayland" } else { "x11" }.to_string(),
        nvidia_driver_version,
    }
}

fn read_state_file(path: &Path) -> Option<DmabufStateFile> {
    let raw = fs::read_to_string(path).ok()?;
    let parsed: DmabufStateFile = serde_json::from_str(&raw).ok()?;
    (parsed.version == STATE_VERSION).then_some(parsed)
}

fn write_file_secure(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn write_state_atomic(path: &Path, state: &DmabufStateFile) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(state)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    write_file_secure(&tmp, &bytes)?;
    if fs::rename(&tmp, path).is_err() {
        let _ = fs::remove_file(&tmp);
        write_file_secure(path, &bytes)?;
    }
    Ok(())
}

pub fn prepare_launch_with(
    state_path: Option<&Path>,
    fingerprint: DmabufFingerprint,
    get_env: &impl Fn(&str) -> Option<OsString>,
    path_exists: &impl Fn(&str) -> bool,
) -> (LaunchDecision, Vec<(&'static str, &'static str)>) {
    let mut overrides = Vec::new();
    let decision = if get_env(WEBKIT_DISABLE_DMABUF_RENDERER).is_some() {
        LaunchDecision::UserOverride
    } else if let Some(path) = state_path {
        match read_state_file(path) {
            Some(existing) if existing.fingerprint == fingerprint => match existing.status {
                DmabufStatus::Probing => {
                    let disabled = DmabufStateFile {
                        version: STATE_VERSION,
                        status: DmabufStatus::Disabled,
                        fingerprint,
                    };
                    let _ = write_state_atomic(path, &disabled);
                    overrides.push((WEBKIT_DISABLE_DMABUF_RENDERER, "1"));
                    LaunchDecision::FallbackDisabled
                }
                DmabufStatus::Disabled => {
                    overrides.push((WEBKIT_DISABLE_DMABUF_RENDERER, "1"));
                    LaunchDecision::FallbackDisabled
                }
            },
            _ => {
                let probing = DmabufStateFile {
                    version: STATE_VERSION,
                    status: DmabufStatus::Probing,
                    fingerprint,
                };
                let _ = write_state_atomic(path, &probing);
                LaunchDecision::ProbeEnabled
            }
        }
    } else {
        LaunchDecision::ProbeEnabled
    };

    let has_nvidia = NVIDIA_DRIVER_PATHS.iter().any(|path| path_exists(path));
    if has_nvidia && is_wayland_session(get_env) && get_env(NV_DISABLE_EXPLICIT_SYNC).is_none() {
        overrides.push((NV_DISABLE_EXPLICIT_SYNC, "1"));
    }

    (decision, overrides)
}

pub fn clear_probing_marker_at(path: &Path) {
    if let Some(existing) = read_state_file(path) {
        if existing.status == DmabufStatus::Probing {
            let _ = fs::remove_file(path);
        }
    }
}

pub fn record_runtime_crash_at(
    path: &Path,
    fingerprint: DmabufFingerprint,
    dmabuf_disabled_env: Option<&OsString>,
) -> bool {
    if dmabuf_disabled_env.is_some_and(|value| value == "1") {
        return false;
    }
    let disabled = DmabufStateFile {
        version: STATE_VERSION,
        status: DmabufStatus::Disabled,
        fingerprint,
    };
    write_state_atomic(path, &disabled).is_ok()
}

#[cfg(target_os = "linux")]
fn current_fingerprint() -> DmabufFingerprint {
    let get_env = |key: &str| std::env::var_os(key);
    build_fingerprint(
        env!("CARGO_PKG_VERSION"),
        is_wayland_session(&get_env),
        read_bounded_version(Path::new(NVIDIA_VERSION_SYSFS_PATH)),
    )
}

#[cfg(target_os = "linux")]
pub fn apply_launch_env() {
    let get_env = |key: &str| std::env::var_os(key);
    let path_exists = |path: &str| Path::new(path).exists();
    let state_path = resolve_state_path_from_env(&get_env);
    let (_decision, overrides) = prepare_launch_with(
        state_path.as_deref(),
        current_fingerprint(),
        &get_env,
        &path_exists,
    );
    for (key, value) in overrides {
        std::env::set_var(key, value);
    }
}

#[cfg(target_os = "linux")]
pub fn mark_boot_healthy() {
    let get_env = |key: &str| std::env::var_os(key);
    if let Some(path) = resolve_state_path_from_env(&get_env) {
        clear_probing_marker_at(&path);
    }
}

#[cfg(target_os = "linux")]
pub fn record_web_process_crash() {
    let get_env = |key: &str| std::env::var_os(key);
    let Some(path) = resolve_state_path_from_env(&get_env) else {
        return;
    };
    let env_val = std::env::var_os(WEBKIT_DISABLE_DMABUF_RENDERER);
    let _ = record_runtime_crash_at(&path, current_fingerprint(), env_val.as_ref());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_from<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |key| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| OsString::from(value))
        }
    }

    fn paths_from<'a>(paths: &'a [&'a str]) -> impl Fn(&str) -> bool + 'a {
        move |candidate| paths.contains(&candidate)
    }

    fn sample_fingerprint(version: &str, wayland: bool, driver: Option<&str>) -> DmabufFingerprint {
        build_fingerprint(version, wayland, driver.map(str::to_string))
    }

    #[test]
    fn user_env_override_leaves_state_file_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(STATE_FILE_NAME);
        for value in ["0", "1", ""] {
            let pairs = [(WEBKIT_DISABLE_DMABUF_RENDERER, value)];
            let env = env_from(&pairs);
            let (decision, overrides) = prepare_launch_with(
                Some(&state),
                sample_fingerprint("26.12.2901", false, None),
                &env,
                &paths_from(&[]),
            );
            assert_eq!(decision, LaunchDecision::UserOverride);
            assert!(overrides.is_empty());
            assert!(!state.exists());
        }
    }

    #[test]
    fn probe_clears_on_healthy_boot_and_promotes_to_disabled_after_startup_crash() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(STATE_FILE_NAME);
        let fp = sample_fingerprint("26.12.2901", true, Some("550.54"));
        let env = env_from(&[("WAYLAND_DISPLAY", "wayland-0")]);

        // First boot probes with DMA-BUF enabled.
        let (d1, ov1) = prepare_launch_with(
            Some(&state),
            fp.clone(),
            &env,
            &paths_from(&["/proc/driver/nvidia/version"]),
        );
        assert_eq!(d1, LaunchDecision::ProbeEnabled);
        assert_eq!(ov1, vec![(NV_DISABLE_EXPLICIT_SYNC, "1")]);
        assert_eq!(read_state_file(&state).unwrap().status, DmabufStatus::Probing);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&state).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Healthy startup removes the probing marker.
        clear_probing_marker_at(&state);
        assert!(!state.exists());

        // Second boot starts probing again; simulate startup crash (no clear).
        let (d2, _) = prepare_launch_with(Some(&state), fp.clone(), &env, &paths_from(&[]));
        assert_eq!(d2, LaunchDecision::ProbeEnabled);

        // Next boot sees stale probing marker -> promotes to Disabled + sets env var.
        let (d3, ov3) = prepare_launch_with(Some(&state), fp.clone(), &env, &paths_from(&[]));
        assert_eq!(d3, LaunchDecision::FallbackDisabled);
        assert_eq!(ov3, vec![(WEBKIT_DISABLE_DMABUF_RENDERER, "1")]);
        assert_eq!(read_state_file(&state).unwrap().status, DmabufStatus::Disabled);

        // Healthy startup must NEVER clear a Disabled marker.
        clear_probing_marker_at(&state);
        assert_eq!(read_state_file(&state).unwrap().status, DmabufStatus::Disabled);

        // Subsequent boot with same fingerprint stays Disabled.
        let (d4, ov4) = prepare_launch_with(Some(&state), fp, &env, &paths_from(&[]));
        assert_eq!(d4, LaunchDecision::FallbackDisabled);
        assert_eq!(ov4, vec![(WEBKIT_DISABLE_DMABUF_RENDERER, "1")]);
    }

    #[test]
    fn fingerprint_change_and_corrupt_json_reset_to_probe() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(STATE_FILE_NAME);
        let env = env_from(&[]);
        let fp_v1 = sample_fingerprint("26.12.2901", false, Some("550.54"));

        assert!(record_runtime_crash_at(&state, fp_v1.clone(), None));
        assert_eq!(read_state_file(&state).unwrap().status, DmabufStatus::Disabled);

        // Upgrading app version, session type, or NVIDIA driver re-probes cleanly.
        for next_fp in [
            sample_fingerprint("26.12.2902", false, Some("550.54")),
            sample_fingerprint("26.12.2901", true, Some("550.54")),
            sample_fingerprint("26.12.2901", false, Some("560.35")),
        ] {
            assert!(record_runtime_crash_at(&state, fp_v1.clone(), None));
            let (decision, overrides) =
                prepare_launch_with(Some(&state), next_fp, &env, &paths_from(&[]));
            assert_eq!(decision, LaunchDecision::ProbeEnabled);
            assert!(overrides.is_empty());
        }

        // Corrupt JSON recovers safely to ProbeEnabled.
        fs::write(&state, "{not-valid-json").unwrap();
        let (decision, overrides) = prepare_launch_with(Some(&state), fp_v1, &env, &paths_from(&[]));
        assert_eq!(decision, LaunchDecision::ProbeEnabled);
        assert!(overrides.is_empty());
    }

    #[test]
    fn runtime_crash_skips_when_dmabuf_already_disabled_and_resolves_xdg_paths() {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join(STATE_FILE_NAME);
        let fp = sample_fingerprint("26.12.2901", false, None);
        let disabled = OsString::from("1");
        assert!(!record_runtime_crash_at(&state, fp.clone(), Some(&disabled)));
        assert!(!state.exists());

        let enabled = OsString::from("0");
        assert!(record_runtime_crash_at(&state, fp, Some(&enabled)));
        assert_eq!(read_state_file(&state).unwrap().status, DmabufStatus::Disabled);

        assert_eq!(
            resolve_state_path_from_env(&env_from(&[
                ("XDG_DATA_HOME", "/tmp/xdg-data"),
                ("HOME", "/home/alice"),
            ])),
            Some(PathBuf::from(
                "/tmp/xdg-data/ai.alook.desktop/linux-dmabuf-state.json"
            ))
        );
        assert_eq!(
            resolve_state_path_from_env(&env_from(&[
                ("XDG_DATA_HOME", "relative/path"),
                ("HOME", "/home/alice"),
            ])),
            Some(PathBuf::from(
                "/home/alice/.local/share/ai.alook.desktop/linux-dmabuf-state.json"
            ))
        );
        assert_eq!(resolve_state_path_from_env(&env_from(&[])), None);

        let ver_file = dir.path().join("version");
        fs::write(&ver_file, "  550.107.02  \nextra line\n").unwrap();
        assert_eq!(read_bounded_version(&ver_file), Some("550.107.02".into()));

        assert!(should_downgrade_for_termination(
            WebProcessTerminationKind::Crashed
        ));
        assert!(!should_downgrade_for_termination(
            WebProcessTerminationKind::ExceededMemoryLimit
        ));
        assert!(!should_downgrade_for_termination(
            WebProcessTerminationKind::TerminatedByApi
        ));
        assert!(!should_downgrade_for_termination(
            WebProcessTerminationKind::Other
        ));

        // Pre-show / native-only startup or bootstrap/started/untrusted loads never clear probing.
        assert!(!should_mark_healthy_on_splash_close(false, true));
        assert!(!should_mark_healthy_on_splash_close(true, false));
        assert!(should_mark_healthy_on_splash_close(true, true));
        assert!(!should_mark_healthy_on_page_load("main", true, true, false, true));
        assert!(!should_mark_healthy_on_page_load("main", false, false, false, true));
        assert!(!should_mark_healthy_on_page_load("main", true, false, false, false));
        assert!(!should_mark_healthy_on_page_load("splash", true, false, false, true));
        assert!(should_mark_healthy_on_page_load("main", true, false, false, true));
        assert!(should_mark_healthy_on_page_load("main", true, false, true, false));
    }
}
