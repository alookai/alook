use serde::Deserialize;
#[cfg(mobile)]
use tauri::{Manager, WebviewWindow};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MobileHapticStyle {
    Light,
    Medium,
    Selection,
    Success,
    Warning,
    Error,
}

impl MobileHapticStyle {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Light => "light",
            Self::Medium => "medium",
            Self::Selection => "selection",
            Self::Success => "success",
            Self::Warning => "warning",
            Self::Error => "error",
        }
    }
}

#[cfg(mobile)]
#[tauri::command]
pub async fn trigger_mobile_haptic(
    window: WebviewWindow,
    style: MobileHapticStyle,
) -> Result<(), &'static str> {
    use tauri_plugin_mobile_push::MobilePushExt;

    crate::native_command_guard::guard(&window)?;
    if let Err(error) = window
        .app_handle()
        .mobile_push()
        .trigger_haptic(style.as_str().to_string())
        .await
    {
        eprintln!("mobile haptic unavailable: {error}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_only_allowlisted_haptic_styles() {
        let cases = [
            ("\"light\"", MobileHapticStyle::Light, "light"),
            ("\"medium\"", MobileHapticStyle::Medium, "medium"),
            ("\"selection\"", MobileHapticStyle::Selection, "selection"),
            ("\"success\"", MobileHapticStyle::Success, "success"),
            ("\"warning\"", MobileHapticStyle::Warning, "warning"),
            ("\"error\"", MobileHapticStyle::Error, "error"),
        ];
        for (raw, expected, canonical) in cases {
            let parsed: MobileHapticStyle = serde_json::from_str(raw).unwrap();
            assert_eq!(parsed, expected);
            assert_eq!(parsed.as_str(), canonical);
        }

        for invalid in ["\"\"", "\"heavy\"", "\"LIGHT\"", "\"unknown\"", "123"] {
            assert!(serde_json::from_str::<MobileHapticStyle>(invalid).is_err());
        }
    }

    #[test]
    fn permissions_and_mobile_registration_include_trigger_mobile_haptic() {
        let mobile_perms = include_str!("../permissions/mobile-system-notification.toml");
        let desktop_perms = include_str!("../permissions/desktop-commands.toml");
        let lib_source = include_str!("lib.rs");
        assert!(mobile_perms.contains("\"trigger_mobile_haptic\""));
        assert!(!desktop_perms.contains("\"trigger_mobile_haptic\""));
        assert_eq!(
            lib_source.matches("mobile_haptics::trigger_mobile_haptic").count(),
            1
        );
    }
}
