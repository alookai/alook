#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(any(target_os = "linux", test))]
const WEBKIT_DISABLE_DMABUF_RENDERER: &str = "WEBKIT_DISABLE_DMABUF_RENDERER";
#[cfg(any(target_os = "linux", test))]
const NV_DISABLE_EXPLICIT_SYNC: &str = "__NV_DISABLE_EXPLICIT_SYNC";
#[cfg(any(target_os = "linux", test))]
const NVIDIA_DRIVER_PATHS: [&str; 2] = ["/proc/driver/nvidia/version", "/dev/nvidia0"];

#[cfg(any(target_os = "linux", test))]
fn linux_webkit_env_defaults(
    get_env: impl Fn(&str) -> Option<std::ffi::OsString>,
    path_exists: impl Fn(&str) -> bool,
) -> Vec<(&'static str, &'static str)> {
    let mut overrides = Vec::new();
    if get_env(WEBKIT_DISABLE_DMABUF_RENDERER).is_none() {
        overrides.push((WEBKIT_DISABLE_DMABUF_RENDERER, "1"));
    }

    let has_nvidia = NVIDIA_DRIVER_PATHS.iter().any(|path| path_exists(path));
    let is_wayland = get_env("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty())
        || get_env("XDG_SESSION_TYPE").is_some_and(|value| {
            value
                .to_str()
                .is_some_and(|session| session.eq_ignore_ascii_case("wayland"))
        });

    if has_nvidia && is_wayland && get_env(NV_DISABLE_EXPLICIT_SYNC).is_none() {
        overrides.push((NV_DISABLE_EXPLICIT_SYNC, "1"));
    }

    overrides
}

#[cfg(target_os = "linux")]
fn apply_linux_webkit_env_defaults() {
    for (key, value) in linux_webkit_env_defaults(
        |key| std::env::var_os(key),
        |path| std::path::Path::new(path).exists(),
    ) {
        std::env::set_var(key, value);
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    apply_linux_webkit_env_defaults();
    alook_desktop_lib::run()
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;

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

    #[test]
    fn defaults_dmabuf_renderer_disable_only_when_unset() {
        assert_eq!(
            linux_webkit_env_defaults(env_from(&[]), paths_from(&[])),
            vec![(WEBKIT_DISABLE_DMABUF_RENDERER, "1")]
        );
        for value in ["0", "1", ""] {
            assert_eq!(
                linux_webkit_env_defaults(
                    env_from(&[(WEBKIT_DISABLE_DMABUF_RENDERER, value)]),
                    paths_from(&[]),
                ),
                Vec::<(&str, &str)>::new(),
                "must not overwrite user value {value:?}"
            );
        }
    }

    #[test]
    fn sets_nvidia_explicit_sync_disable_on_nvidia_wayland_when_unset() {
        for nvidia_path in NVIDIA_DRIVER_PATHS {
            for wayland_env in [
                ("WAYLAND_DISPLAY", "wayland-0"),
                ("XDG_SESSION_TYPE", "wayland"),
                ("XDG_SESSION_TYPE", "Wayland"),
            ] {
                assert_eq!(
                    linux_webkit_env_defaults(env_from(&[wayland_env]), paths_from(&[nvidia_path])),
                    vec![
                        (WEBKIT_DISABLE_DMABUF_RENDERER, "1"),
                        (NV_DISABLE_EXPLICIT_SYNC, "1"),
                    ],
                    "expected explicit sync disable for {nvidia_path} + {wayland_env:?}"
                );
            }
        }
    }

    #[test]
    fn preserves_user_nvidia_override_and_skips_non_nvidia_or_x11() {
        assert_eq!(
            linux_webkit_env_defaults(
                env_from(&[
                    ("WAYLAND_DISPLAY", "wayland-0"),
                    (NV_DISABLE_EXPLICIT_SYNC, "0"),
                ]),
                paths_from(&["/proc/driver/nvidia/version"]),
            ),
            vec![(WEBKIT_DISABLE_DMABUF_RENDERER, "1")]
        );
        assert_eq!(
            linux_webkit_env_defaults(
                env_from(&[
                    (WEBKIT_DISABLE_DMABUF_RENDERER, "0"),
                    ("WAYLAND_DISPLAY", "wayland-0"),
                    (NV_DISABLE_EXPLICIT_SYNC, "0"),
                ]),
                paths_from(&["/dev/nvidia0"]),
            ),
            Vec::<(&str, &str)>::new()
        );
        for (env, paths) in [
            (vec![("WAYLAND_DISPLAY", "wayland-0")], vec![]),
            (vec![("XDG_SESSION_TYPE", "wayland")], vec![]),
            (
                vec![("XDG_SESSION_TYPE", "x11")],
                vec!["/proc/driver/nvidia/version"],
            ),
            (
                vec![("WAYLAND_DISPLAY", ""), ("XDG_SESSION_TYPE", "x11")],
                vec!["/dev/nvidia0"],
            ),
            (vec![], vec!["/proc/driver/nvidia/version", "/dev/nvidia0"]),
        ] {
            assert_eq!(
                linux_webkit_env_defaults(env_from(&env), paths_from(&paths)),
                vec![(WEBKIT_DISABLE_DMABUF_RENDERER, "1")],
                "unexpected NVIDIA explicit sync override for env={env:?}, paths={paths:?}"
            );
        }
    }
}
