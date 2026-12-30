#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "macos")]
    alook_desktop_lib::autostart::maybe_trampoline_macos_agent();
    #[cfg(target_os = "linux")]
    alook_desktop_lib::linux_dmabuf::apply_launch_env();
    alook_desktop_lib::run()
}

#[cfg(test)]
mod tests {
    use alook_desktop_lib::linux_dmabuf::{
        prepare_launch_with, DmabufFingerprint, LaunchDecision, NV_DISABLE_EXPLICIT_SYNC,
        WEBKIT_DISABLE_DMABUF_RENDERER,
    };
    use std::ffi::OsString;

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

    fn test_fingerprint(wayland: bool) -> DmabufFingerprint {
        DmabufFingerprint {
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            session_type: if wayland { "wayland" } else { "x11" }.to_string(),
            nvidia_driver_version: None,
        }
    }

    #[test]
    fn preserves_explicit_dmabuf_user_env_override_without_mutating_state() {
        for value in ["0", "1", ""] {
            let pairs = [(WEBKIT_DISABLE_DMABUF_RENDERER, value)];
            let (decision, overrides) = prepare_launch_with(
                None,
                test_fingerprint(false),
                &env_from(&pairs),
                &paths_from(&[]),
            );
            assert_eq!(decision, LaunchDecision::UserOverride);
            assert!(overrides.is_empty());
        }
    }

    #[test]
    fn sets_nvidia_explicit_sync_disable_on_nvidia_wayland_when_unset() {
        for nvidia_path in ["/proc/driver/nvidia/version", "/dev/nvidia0"] {
            for wayland_env in [
                ("WAYLAND_DISPLAY", "wayland-0"),
                ("XDG_SESSION_TYPE", "wayland"),
                ("XDG_SESSION_TYPE", "Wayland"),
            ] {
                let pairs = [wayland_env];
                let (decision, overrides) = prepare_launch_with(
                    None,
                    test_fingerprint(true),
                    &env_from(&pairs),
                    &paths_from(&[nvidia_path]),
                );
                assert_eq!(decision, LaunchDecision::ProbeEnabled);
                assert_eq!(overrides, vec![(NV_DISABLE_EXPLICIT_SYNC, "1")]);
            }
        }
    }

    #[test]
    fn preserves_user_nvidia_override_and_skips_non_nvidia_or_x11() {
        let pairs = [
            ("WAYLAND_DISPLAY", "wayland-0"),
            (NV_DISABLE_EXPLICIT_SYNC, "0"),
        ];
        let (decision, overrides) = prepare_launch_with(
            None,
            test_fingerprint(true),
            &env_from(&pairs),
            &paths_from(&["/proc/driver/nvidia/version"]),
        );
        assert_eq!(decision, LaunchDecision::ProbeEnabled);
        assert!(overrides.is_empty());

        let x11_pairs = [("XDG_SESSION_TYPE", "x11")];
        let (x11_decision, x11_overrides) = prepare_launch_with(
            None,
            test_fingerprint(false),
            &env_from(&x11_pairs),
            &paths_from(&["/dev/nvidia0"]),
        );
        assert_eq!(x11_decision, LaunchDecision::ProbeEnabled);
        assert!(x11_overrides.is_empty());
    }
}
