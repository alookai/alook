#[cfg(desktop)]
use std::io::ErrorKind;
#[cfg(desktop)]
use std::path::Path;

#[cfg(desktop)]
use crate::daemon_commands::valid_machine_id;

#[cfg(desktop)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PairedDaemonDiscovery {
    pub(crate) known_machine_ids: Vec<String>,
    pub(crate) has_legacy_unidentified_pairing: bool,
    pub(crate) discovery_failed: bool,
}

#[cfg(desktop)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PairConfirmationPolicy {
    AllowWithoutPrompt,
    RequireNativeConfirmation { existing_count: usize },
}

#[cfg(desktop)]
pub(crate) fn discover_existing_paired_daemons_in(base_dir: &Path) -> PairedDaemonDiscovery {
    let mut known_machine_ids = Vec::new();
    let mut has_legacy_unidentified_pairing = false;
    let mut discovery_failed = false;

    let daemons_dir = base_dir.join("daemons");
    match std::fs::read_dir(&daemons_dir) {
        Ok(entries) => {
            for entry_res in entries {
                let Ok(entry) = entry_res else {
                    discovery_failed = true;
                    continue;
                };
                let path = entry.path();
                let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                if path.is_file() {
                    if let Some(stem) = name.strip_suffix(".credential.json") {
                        if valid_machine_id(stem) {
                            known_machine_ids.push(stem.to_string());
                        }
                    } else if let Some(stem) = name.strip_suffix(".pid") {
                        if valid_machine_id(stem) {
                            known_machine_ids.push(stem.to_string());
                        } else {
                            has_legacy_unidentified_pairing = true;
                        }
                    }
                    continue;
                }
                if path.is_dir() && valid_machine_id(&name) {
                    if path.join("daemon.pid").is_file() || path.join("credential.json").is_file() {
                        known_machine_ids.push(name);
                    }
                }
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(_) => {
            discovery_failed = true;
        }
    }

    match std::fs::metadata(base_dir.join("machine.key")) {
        Ok(meta) if meta.is_file() && meta.len() > 0 => {
            has_legacy_unidentified_pairing = true;
        }
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(_) => {
            discovery_failed = true;
        }
    }

    known_machine_ids.sort();
    known_machine_ids.dedup();
    PairedDaemonDiscovery {
        known_machine_ids,
        has_legacy_unidentified_pairing,
        discovery_failed,
    }
}

#[cfg(desktop)]
pub(crate) fn resolve_existing_paired_daemons(base_dir: Option<&Path>) -> PairedDaemonDiscovery {
    match base_dir {
        Some(dir) => discover_existing_paired_daemons_in(dir),
        None => PairedDaemonDiscovery {
            known_machine_ids: Vec::new(),
            has_legacy_unidentified_pairing: false,
            discovery_failed: true,
        },
    }
}

#[cfg(desktop)]
pub(crate) fn evaluate_pair_confirmation(
    discovery: &PairedDaemonDiscovery,
    requested_machine_id: Option<&str>,
) -> PairConfirmationPolicy {
    if discovery.discovery_failed {
        return PairConfirmationPolicy::RequireNativeConfirmation {
            existing_count: discovery.known_machine_ids.len().max(1),
        };
    }
    if discovery.known_machine_ids.is_empty() && !discovery.has_legacy_unidentified_pairing {
        return PairConfirmationPolicy::AllowWithoutPrompt;
    }
    if let Some(target_id) = requested_machine_id {
        if discovery
            .known_machine_ids
            .iter()
            .any(|existing| existing == target_id)
        {
            return PairConfirmationPolicy::AllowWithoutPrompt;
        }
    }
    let existing_count = discovery.known_machine_ids.len()
        + usize::from(discovery.has_legacy_unidentified_pairing);
    PairConfirmationPolicy::RequireNativeConfirmation {
        existing_count: existing_count.max(1),
    }
}

#[cfg(desktop)]
pub(crate) async fn confirm_additional_daemon_pairing(
    window: &tauri::WebviewWindow,
    existing_count: usize,
) -> bool {
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let detail = if existing_count == 1 {
        "An Alook daemon is already paired on this computer."
    } else {
        "Alook daemons are already paired on this computer."
    };
    let message = format!(
        "{detail} Only continue if you intentionally started pairing a new machine.\n\nPair and start a new daemon anyway?"
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    window
        .app_handle()
        .dialog()
        .message(message)
        .title("Confirm Alook Daemon Pairing")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Pair Daemon".into(),
            "Cancel".into(),
        ))
        .parent(window)
        .show(move |confirmed| {
            let _ = tx.send(confirmed);
        });
    rx.await.unwrap_or(false)
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn make_temp_dir(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "alook-daemon-pair-guard-{label}-{}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn fresh_install_allows_zero_click_onboarding_without_prompt() {
        let missing = make_temp_dir("missing");
        let missing_discovery = discover_existing_paired_daemons_in(&missing);
        assert_eq!(
            missing_discovery,
            PairedDaemonDiscovery {
                known_machine_ids: Vec::new(),
                has_legacy_unidentified_pairing: false,
                discovery_failed: false,
            }
        );
        assert_eq!(
            evaluate_pair_confirmation(&missing_discovery, None),
            PairConfirmationPolicy::AllowWithoutPrompt
        );

        std::fs::create_dir_all(missing.join("daemons")).unwrap();
        let empty_discovery = discover_existing_paired_daemons_in(&missing);
        assert_eq!(
            evaluate_pair_confirmation(&empty_discovery, None),
            PairConfirmationPolicy::AllowWithoutPrompt
        );
        let _ = std::fs::remove_dir_all(&missing);
    }

    #[test]
    fn stopped_sibling_credential_file_blocks_silent_repair_and_allows_same_machine_reconnect() {
        let root = make_temp_dir("sibling-cred");
        std::fs::create_dir_all(root.join("daemons")).unwrap();
        // Real daemon-state.ts layout: <baseDir>/daemons/<machineId>.credential.json (no daemon.pid when stopped).
        std::fs::write(
            root.join("daemons/cm_stopped001.credential.json"),
            r#"{"schemaVersion":1,"credential":"cmk_x","machineId":"cm_stopped001"}"#,
        )
        .unwrap();

        let discovery = discover_existing_paired_daemons_in(&root);
        assert_eq!(discovery.known_machine_ids, vec!["cm_stopped001".to_string()]);
        assert!(!discovery.has_legacy_unidentified_pairing);
        assert!(!discovery.discovery_failed);

        // Reconnecting the same stopped daemon stays frictionless.
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_stopped001")),
            PairConfirmationPolicy::AllowWithoutPrompt
        );
        // Pairing a new/different machine MUST prompt natively.
        assert_eq!(
            evaluate_pair_confirmation(&discovery, None),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_other99999")),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn running_daemon_a_plus_stopped_daemon_b_allows_reconnecting_b_and_prompts_for_new() {
        let root = make_temp_dir("multi-daemon");
        std::fs::create_dir_all(root.join("daemons/cm_running001")).unwrap();
        std::fs::write(root.join("daemons/cm_running001/daemon.pid"), "{}").unwrap();
        std::fs::write(root.join("daemons/cm_running001.credential.json"), "{}").unwrap();
        std::fs::write(root.join("daemons/cm_stopped002.credential.json"), "{}").unwrap();

        let discovery = discover_existing_paired_daemons_in(&root);
        assert_eq!(
            discovery.known_machine_ids,
            vec!["cm_running001".to_string(), "cm_stopped002".to_string()]
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_stopped002")),
            PairConfirmationPolicy::AllowWithoutPrompt
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, None),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 2 }
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_third00003")),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 2 }
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn legacy_pidfiles_and_machine_key_require_confirmation_without_false_match() {
        let root = make_temp_dir("legacy");
        std::fs::create_dir_all(root.join("daemons")).unwrap();
        std::fs::write(root.join("daemons/cm_legacypid1.pid"), "{}").unwrap();
        std::fs::write(root.join("daemons/legacy-anon.pid"), "{}").unwrap();
        std::fs::write(root.join("machine.key"), "cmk_legacy_secret").unwrap();

        let discovery = discover_existing_paired_daemons_in(&root);
        assert_eq!(discovery.known_machine_ids, vec!["cm_legacypid1".to_string()]);
        assert!(discovery.has_legacy_unidentified_pairing);
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_legacypid1")),
            PairConfirmationPolicy::AllowWithoutPrompt
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, Some("cm_unmatched99")),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 2 }
        );
        assert_eq!(
            evaluate_pair_confirmation(&discovery, None),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 2 }
        );

        // Legacy machine.key alone (no known machineId) must never match any target_machine_id.
        let key_only = make_temp_dir("legacy-key-only");
        std::fs::create_dir_all(&key_only).unwrap();
        std::fs::write(key_only.join("machine.key"), "cmk_legacy_only").unwrap();
        let key_only_discovery = discover_existing_paired_daemons_in(&key_only);
        assert!(key_only_discovery.known_machine_ids.is_empty());
        assert!(key_only_discovery.has_legacy_unidentified_pairing);
        assert_eq!(
            evaluate_pair_confirmation(&key_only_discovery, Some("cm_any1234567")),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&key_only);
    }

    #[test]
    fn missing_data_dir_or_unreadable_daemons_dir_fails_closed() {
        let unresolved = resolve_existing_paired_daemons(None);
        assert!(unresolved.discovery_failed);
        assert_eq!(
            evaluate_pair_confirmation(&unresolved, None),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );
        assert_eq!(
            evaluate_pair_confirmation(&unresolved, Some("cm_any1234567")),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );

        // If `daemons` is a regular file instead of a directory, read_dir returns non-NotFound -> fail closed.
        let bad_dir = make_temp_dir("not-a-dir");
        std::fs::create_dir_all(&bad_dir).unwrap();
        std::fs::write(bad_dir.join("daemons"), "not a directory").unwrap();
        let bad_discovery = discover_existing_paired_daemons_in(&bad_dir);
        assert!(bad_discovery.discovery_failed);
        assert_eq!(
            evaluate_pair_confirmation(&bad_discovery, None),
            PairConfirmationPolicy::RequireNativeConfirmation { existing_count: 1 }
        );
        let _ = std::fs::remove_dir_all(&bad_dir);
    }
}
