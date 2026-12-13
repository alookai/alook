use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const DEFAULT_PICKER_TITLE: &str = "Select Project Folder";
const MAX_DEFAULT_PATH_BYTES: usize = 4096;
const MAX_TITLE_CHARS: usize = 120;

static PICKER_OPEN: AtomicBool = AtomicBool::new(false);

struct PickerOpenGuard<'a>(&'a AtomicBool);

impl<'a> PickerOpenGuard<'a> {
    fn try_acquire(flag: &'a AtomicBool) -> Option<Self> {
        flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| Self(flag))
    }
}

impl Drop for PickerOpenGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn sanitize_default_path(raw: Option<&str>) -> Option<PathBuf> {
    let trimmed = raw?.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEFAULT_PATH_BYTES
        || trimmed.chars().any(|c| c.is_control())
        || trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
    {
        return None;
    }
    let path = Path::new(trimmed);
    if !path.is_absolute()
        || path
            .components()
            .any(|component| matches!(component, Component::ParentDir))
    {
        return None;
    }
    #[cfg(windows)]
    if path.components().any(|component| {
        matches!(
            component,
            Component::Prefix(prefix)
                if matches!(
                    prefix.kind(),
                    std::path::Prefix::UNC(..)
                        | std::path::Prefix::VerbatimUNC(..)
                        | std::path::Prefix::DeviceNS(..)
                )
        )
    }) {
        return None;
    }
    if !path.is_dir() {
        return None;
    }
    Some(path.to_path_buf())
}

fn sanitize_title(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return DEFAULT_PICKER_TITLE.to_string();
    };
    let mut clamped: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .skip_while(|c| c.is_whitespace())
        .take(MAX_TITLE_CHARS)
        .collect();
    clamped.truncate(clamped.trim_end().len());
    if clamped.is_empty() {
        DEFAULT_PICKER_TITLE.to_string()
    } else {
        clamped
    }
}

#[tauri::command]
pub async fn pick_work_directory(
    window: WebviewWindow,
    app: AppHandle,
    default_path: Option<String>,
    title: Option<String>,
) -> Result<Option<String>, String> {
    crate::native_command_guard::guard(&window)?;
    let Some(_guard) = PickerOpenGuard::try_acquire(&PICKER_OPEN) else {
        return Ok(None);
    };

    let sanitized_title = sanitize_title(title.as_deref());
    let sanitized_dir = sanitize_default_path(default_path.as_deref());

    let mut builder = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(&sanitized_title);
    if let Some(dir) = sanitized_dir {
        builder = builder.set_directory(dir);
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });

    let picked = rx.await.ok().flatten();
    Ok(picked
        .and_then(|fp| fp.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "alook-work-dir-{label}-{}-{nonce}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_default_path_accepts_existing_dirs_and_rejects_invalid_inputs() {
        let dir = make_temp_dir("sanitize");
        let file = dir.join("not-a-dir.txt");
        std::fs::write(&file, b"hello").unwrap();

        let dir_str = dir.to_string_lossy().into_owned();
        let file_str = file.to_string_lossy().into_owned();
        let missing_str = dir.join("missing-subdir").to_string_lossy().into_owned();

        assert_eq!(sanitize_default_path(None), None);
        assert_eq!(sanitize_default_path(Some("")), None);
        assert_eq!(sanitize_default_path(Some("   \t\n  ")), None);
        assert_eq!(sanitize_default_path(Some(&dir_str)), Some(dir.clone()));
        assert_eq!(
            sanitize_default_path(Some(&format!("  {dir_str}  "))),
            Some(dir.clone())
        );
        assert_eq!(sanitize_default_path(Some(&file_str)), None);
        assert_eq!(sanitize_default_path(Some(&missing_str)), None);
        assert_eq!(
            sanitize_default_path(Some(&format!("{dir_str}\0extra"))),
            None
        );
        let oversized = format!("/{}", "a".repeat(MAX_DEFAULT_PATH_BYTES + 1));
        assert_eq!(sanitize_default_path(Some(&oversized)), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_default_path_rejects_control_chars_relative_traversal_and_unc() {
        let dir = make_temp_dir("sanitize-security");
        let dir_str = dir.to_string_lossy().into_owned();
        let dir_name = dir.file_name().unwrap().to_string_lossy().into_owned();

        for ctrl_path in [
            format!("{dir_str}\0extra"),
            format!("{dir_str}/bad\ndir"),
            format!("{dir_str}/bad\rdir"),
            format!("{dir_str}/bad\tdir"),
        ] {
            assert_eq!(sanitize_default_path(Some(&ctrl_path)), None);
        }

        #[cfg(unix)]
        for name in ["bad\ndir", "bad\rdir", "bad\tdir"] {
            let ctrl_dir = dir.join(name);
            std::fs::create_dir_all(&ctrl_dir).unwrap();
            assert!(ctrl_dir.is_dir());
            assert_eq!(
                sanitize_default_path(Some(&ctrl_dir.to_string_lossy())),
                None
            );
        }

        for relative in [".", "..", "relative/dir"] {
            assert_eq!(sanitize_default_path(Some(relative)), None);
        }

        let traversal = format!("{dir_str}/../{dir_name}");
        assert!(Path::new(&traversal).is_dir());
        assert_eq!(sanitize_default_path(Some(&traversal)), None);

        for unc in [r"\\server\share", "//server/share", r"\\?\UNC\server\share"] {
            assert_eq!(sanitize_default_path(Some(unc)), None);
        }

        #[cfg(unix)]
        {
            let double_slash_existing = format!("/{dir_str}");
            assert!(double_slash_existing.starts_with("//"));
            assert!(Path::new(&double_slash_existing).is_dir());
            assert_eq!(sanitize_default_path(Some(&double_slash_existing)), None);
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_title_strips_controls_clamps_length_and_falls_back_to_default() {
        assert_eq!(sanitize_title(None), DEFAULT_PICKER_TITLE);
        assert_eq!(sanitize_title(Some("")), DEFAULT_PICKER_TITLE);
        assert_eq!(sanitize_title(Some("  \r\n\0\t  ")), DEFAULT_PICKER_TITLE);
        assert_eq!(
            sanitize_title(Some("  Choose\r\nWork\0 Folder  ")),
            "ChooseWork Folder"
        );
        assert_eq!(sanitize_title(Some("\0\r\n   Choose   ")), "Choose");
        assert_eq!(sanitize_title(Some("  \0  Choose  ")), "Choose");

        let long_ascii = "x".repeat(MAX_TITLE_CHARS + 30);
        let clamped_ascii = sanitize_title(Some(&long_ascii));
        assert_eq!(clamped_ascii.chars().count(), MAX_TITLE_CHARS);
        assert_eq!(clamped_ascii, "x".repeat(MAX_TITLE_CHARS));

        // cjk-fixture
        let long_utf8 = "文".repeat(MAX_TITLE_CHARS + 10);
        let clamped_utf8 = sanitize_title(Some(&long_utf8));
        assert_eq!(clamped_utf8.chars().count(), MAX_TITLE_CHARS);
        // cjk-fixture
        assert_eq!(clamped_utf8, "文".repeat(MAX_TITLE_CHARS));

        let trailing_space_after_clamp = format!("{}   extra", "a".repeat(MAX_TITLE_CHARS - 2));
        assert_eq!(
            sanitize_title(Some(&trailing_space_after_clamp)),
            "a".repeat(MAX_TITLE_CHARS - 2)
        );
    }

    #[test]
    fn picker_open_guard_prevents_reentrancy_and_releases_on_drop_or_unwind() {
        let flag = AtomicBool::new(false);
        let guard = PickerOpenGuard::try_acquire(&flag).expect("first acquire succeeds");
        assert!(flag.load(Ordering::Acquire));
        assert!(PickerOpenGuard::try_acquire(&flag).is_none());
        drop(guard);
        assert!(!flag.load(Ordering::Acquire));

        let unwind_result = std::panic::catch_unwind(|| {
            let _guard =
                PickerOpenGuard::try_acquire(&flag).expect("re-acquire after drop succeeds");
            assert!(PickerOpenGuard::try_acquire(&flag).is_none());
            panic!("simulated panic while dialog guard held");
        });
        assert!(unwind_result.is_err());
        assert!(!flag.load(Ordering::Acquire));
        assert!(PickerOpenGuard::try_acquire(&flag).is_some());
    }

    #[test]
    fn command_enforces_native_command_guard() {
        let source = include_str!("work_directory.rs");
        assert!(source.contains("crate::native_command_guard::guard(&window)?;"));
    }
}
