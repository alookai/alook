#[cfg(desktop)]
use crate::file_save::{ensure_regular_single_link_path, ensure_single_link_handle};
use crate::{
    file_save::{Ack, Begin, Chunk, Commit, Receipt, Transfer},
    native_command_guard,
};
#[cfg(mobile)]
use crate::{
    file_save::{
        validate_share_text_input, CommitAction, MobileTransferCapabilities, ShareTextInput,
        ShareTextReceipt, TransferAction, MAX_BYTES,
    },
    mobile_share_image::MAX_PNG_BYTES,
};
use std::{
    collections::VecDeque,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager, State, WebviewWindow};

#[derive(Default)]
pub struct FileSaveState {
    session: Mutex<Session>,
    ready: AtomicBool,
}
struct ActiveExport {
    attempt_id: String,
    generation: u64,
    cancelled: Arc<AtomicBool>,
    #[allow(dead_code)]
    publish_guard: Arc<Mutex<()>>,
}

#[derive(Default)]
struct Session {
    generation: u64,
    starting: bool,
    writing: Option<(String, Arc<AtomicBool>)>,
    transfer: Option<Transfer>,
    recent_attempts: VecDeque<String>,
    exporting: Option<ActiveExport>,
}
impl Session {
    fn is_busy(&self) -> bool {
        self.starting
            || self.writing.is_some()
            || self.transfer.is_some()
            || self.exporting.is_some()
    }

    fn clear_export_if_matches(&mut self, attempt_id: &str, generation: u64) -> bool {
        if self
            .exporting
            .as_ref()
            .is_some_and(|e| e.attempt_id == attempt_id && e.generation == generation)
        {
            self.exporting = None;
            true
        } else {
            false
        }
    }

    fn retire_active(&mut self, clear_export_slot: bool) -> Option<String> {
        self.generation = self.generation.wrapping_add(1);
        if let Some(transfer) = self.transfer.take() {
            transfer.cancelled.store(true, Ordering::Release);
        }
        if let Some((_, cancelled)) = &self.writing {
            cancelled.store(true, Ordering::Release);
        }
        if clear_export_slot {
            self.exporting.take().map(|active| {
                active.cancelled.store(true, Ordering::Release);
                active.attempt_id
            })
        } else {
            self.exporting.as_ref().map(|active| {
                active.cancelled.store(true, Ordering::Release);
                active.attempt_id.clone()
            })
        }
    }

    fn cancel_attempt(&mut self, attempt_id: &str, clear_export_slot: bool) -> bool {
        if self
            .transfer
            .as_ref()
            .is_some_and(|t| t.metadata.attempt_id == attempt_id)
        {
            if let Some(transfer) = self.transfer.take() {
                transfer.cancelled.store(true, Ordering::Release);
            }
        }
        if let Some((id, cancelled)) = &self.writing {
            if id == attempt_id {
                cancelled.store(true, Ordering::Release);
            }
        }
        if self
            .exporting
            .as_ref()
            .is_some_and(|e| e.attempt_id == attempt_id)
        {
            if clear_export_slot {
                if let Some(active) = self.exporting.take() {
                    active.cancelled.store(true, Ordering::Release);
                }
            } else if let Some(active) = &self.exporting {
                active.cancelled.store(true, Ordering::Release);
            }
            true
        } else {
            false
        }
    }
}

struct StartingResetGuard<'a> {
    session: &'a Mutex<Session>,
    armed: bool,
}
impl Drop for StartingResetGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut guard) = self.session.lock() {
                guard.starting = false;
            }
        }
    }
}

struct WritingResetGuard<'a> {
    session: &'a Mutex<Session>,
    armed: bool,
}
impl Drop for WritingResetGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            if let Ok(mut guard) = self.session.lock() {
                guard.writing = None;
            }
        }
    }
}

struct ExportResetGuard<'a> {
    session: &'a Mutex<Session>,
    attempt_id: String,
    generation: u64,
}
impl Drop for ExportResetGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.session.lock() {
            guard.clear_export_if_matches(&self.attempt_id, self.generation);
        }
    }
}
fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "Save storage unavailable")?
        .join("user-file-save"))
}
pub fn setup(app: &AppHandle) -> Result<(), String> {
    let path = root(app)?;
    #[cfg(desktop)]
    repair_desktop(&path)?;
    if path.exists() {
        fs::remove_dir_all(&path).map_err(|_| "Save cleanup failed")?;
    }
    fs::create_dir_all(path).map_err(|_| "Save storage unavailable")?;
    app.state::<FileSaveState>()
        .ready
        .store(true, Ordering::Release);
    Ok(())
}
pub fn retire(app: &AppHandle) {
    let mobile_cancel_id = if let Ok(mut state) = app.state::<FileSaveState>().session.lock() {
        // Clear desktop export slot immediately so an orphaned native save dialog cannot
        // permanently block future saves; the cancelled flag prevents any late file write.
        state.retire_active(cfg!(desktop))
    } else {
        None
    };
    #[cfg(mobile)]
    if let Some(id) = mobile_cancel_id {
        use tauri_plugin_file_save::FileSaveExt;
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = app.file_save().cancel(id).await;
        });
    }
    #[cfg(desktop)]
    let _ = mobile_cancel_id;
}
use crate::ipc_error::TauriCommandError;

fn map_file_save_error(message: impl Into<String>) -> TauriCommandError {
    let msg = message.into();
    let code = match msg.as_str() {
        "untrusted_caller" => return TauriCommandError::new("untrusted_caller", "Caller is not trusted"),
        "busy" => "busy",
        "Save cancelled" | "cancelled" => "cancelled",
        "permission_denied" => "permission_denied",
        "unsupported_media" => "unsupported_media",
        "unavailable" => "unavailable",
        "File too large" => "file_too_large",
        "Save state unavailable" | "Save storage unavailable" => "storage_unavailable",
        "Share failed" => "share_failed",
        "invalid_request"
        | "Invalid file metadata"
        | "Invalid file link"
        | "Invalid save chunk"
        | "File length mismatch"
        | "Invalid save source"
        | "Invalid save destination"
        | "Invalid export receipt"
        | "Save attempt already used"
        | "No active save"
        | "Unknown save attempt" => "invalid_request",
        _ => "save_failed",
    };
    TauriCommandError::new(code, msg)
}

#[tauri::command]
pub async fn file_save_begin(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    payload: Begin,
) -> Result<Ack, TauriCommandError> {
    file_save_begin_inner(window, state, payload)
        .await
        .map_err(map_file_save_error)
}

async fn file_save_begin_inner(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    payload: Begin,
) -> Result<Ack, String> {
    native_command_guard::guard(&window)?;
    let generation = {
        let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
        if session.is_busy() {
            return Err("busy".into());
        }
        if session.recent_attempts.contains(&payload.attempt_id) {
            return Err("Save attempt already used".into());
        }
        session.starting = true;
        session.generation
    };
    let mut starting_guard = StartingResetGuard {
        session: &state.session,
        armed: true,
    };
    let app = window.app_handle().clone();
    let ready = state.ready.load(Ordering::Acquire);
    let created = tauri::async_runtime::spawn_blocking(move || {
        if !ready {
            setup(&app)?;
        }
        let cache_root = root(&app)?;
        #[cfg(desktop)]
        repair_desktop(&cache_root)?;
        Transfer::begin(&cache_root, payload)
    })
    .await
    .map_err(|_| "Save storage unavailable".to_string())
    .and_then(|res| res);

    let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
    session.starting = false;
    starting_guard.armed = false;
    let transfer = created?;
    if session.generation != generation {
        drop(transfer);
        return Err("Save cancelled".into());
    }
    session
        .recent_attempts
        .push_back(transfer.metadata.attempt_id.clone());
    if session.recent_attempts.len() > 256 {
        session.recent_attempts.pop_front();
    }
    let ack = transfer.begin_ack();
    session.transfer = Some(transfer);
    Ok(ack)
}
#[tauri::command]
pub async fn file_save_write_chunk(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    payload: Chunk,
) -> Result<Ack, TauriCommandError> {
    file_save_write_chunk_inner(window, state, payload)
        .await
        .map_err(map_file_save_error)
}

async fn file_save_write_chunk_inner(
    window: WebviewWindow,
    state: State<'_, FileSaveState>,
    payload: Chunk,
) -> Result<Ack, String> {
    native_command_guard::guard(&window)?;
    let (mut transfer, generation) = {
        let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
        let Some(existing) = session.transfer.as_ref() else {
            return Err("No active save".into());
        };
        if existing.metadata.attempt_id != payload.attempt_id {
            return Err("Unknown save attempt".into());
        }
        let transfer = session.transfer.take().ok_or("No active save")?;
        session.writing = Some((
            transfer.metadata.attempt_id.clone(),
            transfer.cancelled.clone(),
        ));
        (transfer, session.generation)
    };
    let mut writing_guard = WritingResetGuard {
        session: &state.session,
        armed: true,
    };
    let written = tauri::async_runtime::spawn_blocking(move || {
        let result = transfer.write(payload);
        (transfer, result)
    })
    .await
    .map_err(|_| "File write failed".to_string());

    let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
    session.writing = None;
    writing_guard.armed = false;
    let (transfer, result) = written?;
    if session.generation != generation || transfer.cancelled.load(Ordering::Acquire) {
        drop(transfer);
        return Err("Save cancelled".into());
    }
    match result {
        Ok(ack) => {
            session.transfer = Some(transfer);
            Ok(ack)
        }
        Err(error) => {
            drop(transfer);
            Err(error)
        }
    }
}
#[tauri::command]
pub async fn file_save_cancel(
    window: WebviewWindow,
    app: AppHandle,
    attempt_id: String,
) -> Result<(), TauriCommandError> {
    file_save_cancel_inner(window, app, attempt_id)
        .await
        .map_err(map_file_save_error)
}

async fn file_save_cancel_inner(
    window: WebviewWindow,
    app: AppHandle,
    attempt_id: String,
) -> Result<(), String> {
    native_command_guard::guard(&window)?;
    let exporting = {
        let state = app.state::<FileSaveState>();
        let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
        session.cancel_attempt(&attempt_id, cfg!(desktop))
    };
    #[cfg(mobile)]
    if exporting {
        use tauri_plugin_file_save::FileSaveExt;
        app.file_save()
            .cancel(attempt_id)
            .await
            .map_err(|_| "Save cancellation failed")?;
    }
    #[cfg(desktop)]
    let _ = exporting;
    Ok(())
}
#[tauri::command]
pub async fn file_save_commit(
    window: WebviewWindow,
    app: AppHandle,
    payload: Commit,
) -> Result<Receipt, TauriCommandError> {
    commit_internal(
        window,
        app,
        payload,
        #[cfg(mobile)]
        TransferAction::ShareOut,
    )
    .await
    .map_err(map_file_save_error)
}

#[cfg(mobile)]
#[tauri::command]
pub fn mobile_transfer_capabilities(
    window: WebviewWindow,
) -> Result<MobileTransferCapabilities, TauriCommandError> {
    native_command_guard::guard(&window).map_err(map_file_save_error)?;
    Ok(MobileTransferCapabilities {
        save_to_photos: true,
        save_video_to_photos: true,
        save_to_files: true,
        share_out: true,
        share_in: cfg!(mobile),
        copy_image: true,
        max_file_bytes: MAX_BYTES,
        max_copy_image_bytes: MAX_PNG_BYTES as u64,
    })
}

#[cfg(mobile)]
#[tauri::command]
pub async fn file_save_commit_action(
    window: WebviewWindow,
    app: AppHandle,
    payload: CommitAction,
) -> Result<Receipt, TauriCommandError> {
    let commit = Commit {
        attempt_id: payload.attempt_id,
        bytes: payload.bytes,
    };
    commit_internal(window, app, commit, payload.action)
        .await
        .map_err(map_file_save_error)
}

#[cfg(mobile)]
#[tauri::command]
pub async fn mobile_share_out_text(
    window: WebviewWindow,
    app: AppHandle,
    payload: ShareTextInput,
) -> Result<ShareTextReceipt, TauriCommandError> {
    mobile_share_out_text_inner(window, app, payload)
        .await
        .map_err(map_file_save_error)
}

#[cfg(mobile)]
async fn mobile_share_out_text_inner(
    window: WebviewWindow,
    app: AppHandle,
    payload: ShareTextInput,
) -> Result<ShareTextReceipt, String> {
    use tauri_plugin_file_save::{FileSaveExt, ShareTextRequest};
    native_command_guard::guard(&window)?;
    let validated = validate_share_text_input(payload)?;
    let result = app
        .file_save()
        .share_text(ShareTextRequest {
            title: validated.title,
            text: validated.text,
            url: validated.url,
        })
        .await
        .map_err(|error| map_plugin_error(error.code.as_str()))?;
    match result.status.as_str() {
        "started" if result.destination == "share" => Ok(ShareTextReceipt {
            status: "started",
            destination: "share",
        }),
        "cancelled" => Ok(ShareTextReceipt {
            status: "cancelled",
            destination: "",
        }),
        _ => Err("Share failed".into()),
    }
}

async fn commit_internal(
    window: WebviewWindow,
    app: AppHandle,
    payload: Commit,
    #[cfg(mobile)] action: TransferAction,
) -> Result<Receipt, String> {
    native_command_guard::guard(&window)?;
    let (transfer, attempt_id, generation) = {
        let state = app.state::<FileSaveState>();
        let mut session = state.session.lock().map_err(|_| "Save state unavailable")?;
        if session
            .transfer
            .as_ref()
            .is_none_or(|t| t.metadata.attempt_id != payload.attempt_id)
        {
            return Err("Unknown save attempt".into());
        }
        #[cfg(mobile)]
        if let Some(existing) = session.transfer.as_ref() {
            if let Err(code) = action.validate_mime(&existing.metadata.mime) {
                return Err(code.into());
            }
        }
        let transfer = session.transfer.take().ok_or("No active save")?;
        let attempt_id = transfer.metadata.attempt_id.clone();
        let generation = session.generation;
        session.exporting = Some(ActiveExport {
            attempt_id: attempt_id.clone(),
            generation,
            cancelled: transfer.cancelled.clone(),
            publish_guard: transfer.publish_guard.clone(),
        });
        (transfer, attempt_id, generation)
    };
    let state_ref = app.state::<FileSaveState>();
    let _export_guard = ExportResetGuard {
        session: &state_ref.session,
        attempt_id,
        generation,
    };
    let sealed = tauri::async_runtime::spawn_blocking(move || {
        let mut transfer = transfer;
        let result = transfer.seal(payload);
        (transfer, result)
    })
    .await
    .map_err(|_| "File write failed".to_string());

    match sealed {
        Err(error) => Err(error),
        Ok((_transfer, Err(error))) => Err(error),
        Ok((transfer, Ok(()))) => {
            #[cfg(mobile)]
            let exported = export(&app, &window, &transfer, action).await;
            #[cfg(desktop)]
            let exported = export(&app, &window, &transfer).await;
            exported.map(|destination| transfer.receipt(destination))
        }
    }
}
#[cfg(mobile)]
fn map_plugin_error(code: &str) -> String {
    match code {
        "busy" | "permission_denied" | "unsupported_media" | "unavailable" | "invalid_request" => {
            code.to_owned()
        }
        _ => "File export failed".to_owned(),
    }
}
#[cfg(mobile)]
async fn export(
    app: &AppHandle,
    _window: &WebviewWindow,
    transfer: &Transfer,
    action: TransferAction,
) -> Result<Option<String>, String> {
    use tauri_plugin_file_save::{ExportRequest, FileSaveExt};
    if transfer.cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    let result = app
        .file_save()
        .export(ExportRequest {
            attempt_id: transfer.metadata.attempt_id.clone(),
            path: transfer.path.to_string_lossy().into_owned(),
            name: transfer.metadata.name.clone(),
            mime: transfer.metadata.mime.clone(),
            bytes: transfer.bytes,
            sha256: transfer.receipt(None).sha256,
            action: action.as_str().to_owned(),
        })
        .await
        .map_err(|error| map_plugin_error(error.code.as_str()))?;
    if result.attempt_id != transfer.metadata.attempt_id {
        return Err("Invalid export receipt".into());
    }
    match result.status.as_str() {
        "saved"
            if matches!(
                (action, result.destination.as_str()),
                (
                    TransferAction::SaveToPhotos,
                    "photos" | "pictures" | "movies" | "document"
                ) | (
                    TransferAction::SaveToFiles,
                    "files" | "document" | "downloads"
                ) | (
                    TransferAction::ShareOut,
                    "downloads" | "files" | "document"
                )
            ) =>
        {
            Ok(Some(result.destination))
        }
        "started" if action == TransferAction::ShareOut && result.destination == "share" => {
            Ok(Some(result.destination))
        }
        "cancelled" => Ok(None),
        _ => Err("File export failed".into()),
    }
}
#[cfg(desktop)]
async fn export(
    app: &AppHandle,
    window: &WebviewWindow,
    transfer: &Transfer,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let journal = root(app)?;
    let app = app.clone();
    let parent_window = window.clone();
    let name = transfer.metadata.name.clone();
    let path = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_file_name(name)
            .set_parent(&parent_window)
            .blocking_save_file()
    })
    .await
    .map_err(|_| "Save dialog failed")?;
    if transfer.cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    let Some(path) = path else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|_| "Invalid save destination")?;
    let source = transfer.path.clone();
    let id = transfer.metadata.attempt_id.clone();
    let cancelled = transfer.cancelled.clone();
    let publish_guard = transfer.publish_guard.clone();
    tauri::async_runtime::spawn_blocking(move || {
        copy_desktop(&source, &path, &id, &cancelled, &publish_guard, &journal)
    })
    .await
    .map_err(|_| "File export failed")?
}
#[cfg(desktop)]
fn copy_desktop(
    source: &std::path::Path,
    target: &std::path::Path,
    id: &str,
    cancelled: &AtomicBool,
    publish_guard: &Mutex<()>,
    journal: &std::path::Path,
) -> Result<Option<String>, String> {
    use std::io::{Read, Write};
    let parent = target.parent().ok_or("Invalid save destination")?;
    let partial = parent.join(format!(".alook-{id}.partial"));
    crate::file_save_journal::repair(journal, &crate::file_save_journal::Disk)?;
    crate::file_save_journal::prepare(journal, &partial, &crate::file_save_journal::Disk)?;
    let mut created = false;
    let result = (|| {
        ensure_regular_single_link_path(source).map_err(|_| "Invalid save source")?;
        let mut input = fs::File::open(source).map_err(|_| "File read failed")?;
        ensure_single_link_handle(&input, source).map_err(|_| "Invalid save source")?;
        if fs::symlink_metadata(target).is_ok() {
            ensure_regular_single_link_path(target).map_err(|_| "Invalid save destination")?;
        }
        let mut options = fs::OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options.open(&partial).map_err(|_| "File write failed")?;
        created = true;
        ensure_single_link_handle(&output, &partial).map_err(|_| "File write failed")?;
        let mut buffer = [0u8; 65_536];
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Ok(None);
            }
            let n = input.read(&mut buffer).map_err(|_| "File read failed")?;
            if n == 0 {
                break;
            }
            output
                .write_all(&buffer[..n])
                .map_err(|_| "File write failed")?;
        }
        output.sync_all().map_err(|_| "File write failed")?;
        ensure_single_link_handle(&output, &partial).map_err(|_| "File publish failed")?;
        drop(output);
        let _publication = publish_guard.lock().map_err(|_| "Save state unavailable")?;
        if cancelled.load(Ordering::Acquire) {
            return Ok(None);
        }
        if fs::symlink_metadata(target).is_ok() {
            ensure_regular_single_link_path(target).map_err(|_| "Invalid save destination")?;
        }
        ensure_regular_single_link_path(&partial).map_err(|_| "File publish failed")?;
        fs::rename(&partial, target).map_err(|_| "File publish failed")?;
        Ok(Some("desktop".into()))
    })();
    let _ = crate::file_save_journal::finish(
        journal,
        &partial,
        created,
        &crate::file_save_journal::Disk,
    );
    result
}
#[cfg(desktop)]
fn repair_desktop(root: &std::path::Path) -> Result<(), String> {
    crate::file_save_journal::repair(root, &crate::file_save_journal::Disk)
}
#[cfg(all(test, desktop))]
mod tests {
    use super::*;
    fn fixture() -> PathBuf {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).unwrap();
        let root = std::env::temp_dir().join(format!("alook-export-test-{:x?}", bytes));
        fs::create_dir_all(&root).unwrap();
        root
    }
    const ID: &str = "00000000-0000-4000-8000-000000000001";
    #[test]
    fn atomic_export_replaces_only_after_complete_and_cleans_cancel() {
        let root = fixture();
        let source = root.join("source");
        let target = root.join("target");
        fs::write(&source, vec![42; 131_073]).unwrap();
        fs::write(&target, b"old").unwrap();
        assert_eq!(
            copy_desktop(
                &source,
                &target,
                ID,
                &AtomicBool::new(true),
                &Mutex::new(()),
                &root
            )
            .unwrap(),
            None
        );
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(
            copy_desktop(
                &source,
                &target,
                ID,
                &AtomicBool::new(false),
                &Mutex::new(()),
                &root
            )
            .unwrap(),
            Some("desktop".into())
        );
        assert_eq!(fs::read(&target).unwrap(), fs::read(source).unwrap());
        assert!(!root.join("desktop-export.json").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn startup_reclaims_partial_and_keeps_existing_destination() {
        let root = fixture();
        let partial = root.join(format!(".alook-{ID}.partial"));
        let target = root.join("target");
        fs::write(&partial, b"incomplete").unwrap();
        fs::write(&target, b"old").unwrap();
        fs::write(
            root.join("desktop-export.json"),
            serde_json::to_vec(&partial).unwrap(),
        )
        .unwrap();
        repair_desktop(&root).unwrap();
        assert!(!partial.exists());
        assert_eq!(fs::read(target).unwrap(), b"old");
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn session_cancel_does_not_block_on_held_publish_guard() {
        let publish_guard = Arc::new(Mutex::new(()));
        let cancelled = Arc::new(AtomicBool::new(false));
        let _held = publish_guard.lock().unwrap();
        let mut session = Session {
            generation: 1,
            exporting: Some(ActiveExport {
                attempt_id: ID.to_string(),
                generation: 1,
                cancelled: cancelled.clone(),
                publish_guard: publish_guard.clone(),
            }),
            ..Session::default()
        };
        assert!(session.is_busy());
        assert!(session.cancel_attempt(ID, true));
        assert!(cancelled.load(Ordering::Acquire));
        assert!(!session.is_busy());
    }

    #[test]
    fn desktop_export_rejects_hardlinked_source_or_target() {
        let root = fixture();
        let source = root.join("source");
        let source_link = root.join("source-hardlink");
        let target = root.join("target");
        let target_link = root.join("target-hardlink");
        fs::write(&source, b"payload").unwrap();
        fs::hard_link(&source, &source_link).unwrap();
        assert!(copy_desktop(
            &source,
            &target,
            ID,
            &AtomicBool::new(false),
            &Mutex::new(()),
            &root
        )
        .is_err());
        fs::remove_file(&source_link).unwrap();

        fs::write(&target, b"existing").unwrap();
        fs::hard_link(&target, &target_link).unwrap();
        assert!(copy_desktop(
            &source,
            &target,
            ID,
            &AtomicBool::new(false),
            &Mutex::new(()),
            &root
        )
        .is_err());
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn orphaned_export_unblocks_new_save_and_late_cleanup_does_not_clobber_active_slot() {
        let session_mutex = Mutex::new(Session {
            generation: 1,
            exporting: Some(ActiveExport {
                attempt_id: ID.to_string(),
                generation: 1,
                cancelled: Arc::new(AtomicBool::new(false)),
                publish_guard: Arc::new(Mutex::new(())),
            }),
            ..Session::default()
        });

        let late_guard = ExportResetGuard {
            session: &session_mutex,
            attempt_id: ID.to_string(),
            generation: 1,
        };

        // Retiring (e.g. navigation while dialog is orphaned) marks cancelled and frees session.
        {
            let mut session = session_mutex.lock().unwrap();
            let retired_id = session.retire_active(true);
            assert_eq!(retired_id.as_deref(), Some(ID));
            assert!(!session.is_busy());
            // Start a newer export on generation 2.
            session.exporting = Some(ActiveExport {
                attempt_id: "00000000-0000-4000-8000-000000000002".to_string(),
                generation: 2,
                cancelled: Arc::new(AtomicBool::new(false)),
                publish_guard: Arc::new(Mutex::new(())),
            });
        }

        // Dropping the late guard from generation 1 MUST NOT clear generation 2's active export.
        drop(late_guard);
        let session = session_mutex.lock().unwrap();
        assert!(session.is_busy());
        assert_eq!(
            session.exporting.as_ref().map(|e| (e.attempt_id.as_str(), e.generation)),
            Some(("00000000-0000-4000-8000-000000000002", 2))
        );
    }

    #[test]
    fn maps_file_save_errors_to_stable_tauri_command_error_codes() {
        assert_eq!(map_file_save_error("untrusted_caller").code, "untrusted_caller");
        assert_eq!(map_file_save_error("busy").code, "busy");
        assert_eq!(map_file_save_error("Save cancelled").code, "cancelled");
        assert_eq!(map_file_save_error("permission_denied").code, "permission_denied");
        assert_eq!(map_file_save_error("unsupported_media").code, "unsupported_media");
        assert_eq!(map_file_save_error("File too large").code, "file_too_large");
        assert_eq!(map_file_save_error("Save storage unavailable").code, "storage_unavailable");
        assert_eq!(map_file_save_error("Share failed").code, "share_failed");
        assert_eq!(map_file_save_error("Unknown save attempt").code, "invalid_request");
        let fallback = map_file_save_error("File write failed");
        assert_eq!(fallback.code, "save_failed");
        assert_eq!(fallback.message, "File write failed");
    }
}
