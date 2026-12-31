use crate::{
    current_listener::CurrentListener,
    native_command_guard::guard,
    share_intake::{
        delete_batch, discard_all_batches, now_epoch_ms, parse_json_input,
        peek_oldest_valid_batch_excluding, read_batch_chunk, valid_uuid_v4, BatchIdInput,
        ConsumedBatches, ReadChunkInput, ShareInBatch, ShareInChunk, UnlistenInput,
        SHARE_INTAKE_DIR_NAME,
    },
};
use std::{collections::HashSet, path::PathBuf, sync::Mutex};
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};

#[derive(Default)]
pub struct ShareInState {
    listener: Mutex<CurrentListener<Channel<()>>>,
    consumed_ids: Mutex<ConsumedBatches>,
}

impl ShareInState {
    fn mark_consumed(&self, batch_id: &str) {
        if let Ok(mut consumed) = self.consumed_ids.lock() {
            consumed.mark(batch_id);
        }
    }

    fn consumed_snapshot(&self) -> HashSet<String> {
        self.consumed_ids
            .lock()
            .map(|consumed| consumed.snapshot())
            .unwrap_or_default()
    }
}

fn intake_root(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "ios")]
    if let Some(group_root) = tauri_plugin_file_save::ios_app_group_share_intake_dir() {
        return Ok(group_root);
    }
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|_| "storage_unavailable".to_owned())?
        .join(SHARE_INTAKE_DIR_NAME))
}

pub fn setup(app: &AppHandle) {
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_file_save::FileSaveExt;
        let handle = app.clone();
        let channel = Channel::new(move |_| {
            notify_updated(&handle);
            Ok(())
        });
        if app.file_save().register_share_intake_listener(channel).is_err() {
            eprintln!("share intake listener registration unavailable");
        }
    }
    #[cfg(target_os = "ios")]
    {
        use crate::share_intake::is_share_in_deep_link;
        use tauri_plugin_deep_link::DeepLinkExt;

        let handle = app.clone();
        app.deep_link().on_open_url(move |event| {
            if event.urls().iter().any(is_share_in_deep_link) {
                notify_if_pending(&handle);
            }
        });
        notify_if_pending(app);
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let _ = app;
}

pub fn retire_listener(app: &AppHandle) {
    if let Some(state) = app.try_state::<ShareInState>() {
        if let Ok(mut listener) = state.listener.lock() {
            listener.retire();
        }
    }
}

pub fn notify_updated(app: &AppHandle) {
    if let Some(state) = app.try_state::<ShareInState>() {
        if let Ok(mut listener) = state.listener.lock() {
            listener.notify(|channel| channel.send(()).is_ok());
        }
    }
}

pub fn notify_if_pending(app: &AppHandle) {
    let Ok(root) = intake_root(app) else {
        return;
    };
    let excluded = app
        .try_state::<ShareInState>()
        .map(|state| state.consumed_snapshot())
        .unwrap_or_default();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let has_batch = tauri::async_runtime::spawn_blocking(move || {
            peek_oldest_valid_batch_excluding(&root, now_epoch_ms(), &excluded)
                .ok()
                .flatten()
                .is_some()
        })
        .await
        .unwrap_or(false);
        if has_batch {
            notify_updated(&handle);
        }
    });
}

#[tauri::command]
pub fn mobile_share_in_listen(
    window: WebviewWindow,
    channel: Channel<()>,
) -> Result<u64, String> {
    guard(&window)?;
    let app = window.app_handle();
    let state = app
        .try_state::<ShareInState>()
        .ok_or_else(|| "state_unavailable".to_owned())?;
    let registration_id = state
        .listener
        .lock()
        .map_err(|_| "state_unavailable".to_owned())?
        .install(channel);
    notify_if_pending(app);
    Ok(registration_id)
}

#[tauri::command]
pub fn mobile_share_in_unlisten(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    guard(&window)?;
    let input: UnlistenInput = parse_json_input(request.body())?;
    let state = window
        .app_handle()
        .try_state::<ShareInState>()
        .ok_or_else(|| "state_unavailable".to_owned())?;
    state
        .listener
        .lock()
        .map_err(|_| "state_unavailable".to_owned())?
        .remove(input.registration_id);
    Ok(())
}

#[tauri::command]
pub async fn mobile_share_in_peek(window: WebviewWindow) -> Result<Option<ShareInBatch>, String> {
    guard(&window)?;
    let app = window.app_handle();
    let root = intake_root(app)?;
    let excluded = app
        .try_state::<ShareInState>()
        .map(|state| state.consumed_snapshot())
        .unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        peek_oldest_valid_batch_excluding(&root, now_epoch_ms(), &excluded)
    })
    .await
    .map_err(|_| "storage_unavailable".to_owned())?
}

#[tauri::command]
pub async fn mobile_share_in_read_chunk(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<ShareInChunk, String> {
    guard(&window)?;
    let input: ReadChunkInput = parse_json_input(request.body())?;
    let root = intake_root(window.app_handle())?;
    tauri::async_runtime::spawn_blocking(move || read_batch_chunk(&root, &input, now_epoch_ms()))
        .await
        .map_err(|_| "read_failed".to_owned())?
}

#[tauri::command]
pub async fn mobile_share_in_ack(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    guard(&window)?;
    let input: BatchIdInput = parse_json_input(request.body())?;
    if !valid_uuid_v4(&input.batch_id) {
        return Err("invalid_request".into());
    }
    let app = window.app_handle();
    if let Some(state) = app.try_state::<ShareInState>() {
        state.mark_consumed(&input.batch_id);
    }
    let root = intake_root(app)?;
    tauri::async_runtime::spawn_blocking(move || delete_batch(&root, &input.batch_id))
        .await
        .map_err(|_| "cleanup_failed".to_owned())?
}

#[tauri::command]
pub async fn mobile_share_in_discard(
    window: WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    guard(&window)?;
    let input: BatchIdInput = parse_json_input(request.body())?;
    if !valid_uuid_v4(&input.batch_id) {
        return Err("invalid_request".into());
    }
    let app = window.app_handle();
    if let Some(state) = app.try_state::<ShareInState>() {
        state.mark_consumed(&input.batch_id);
    }
    let root = intake_root(app)?;
    tauri::async_runtime::spawn_blocking(move || delete_batch(&root, &input.batch_id))
        .await
        .map_err(|_| "cleanup_failed".to_owned())?
}

#[tauri::command]
pub async fn mobile_share_in_discard_all(window: WebviewWindow) -> Result<(), String> {
    guard(&window)?;
    let root = intake_root(window.app_handle())?;
    tauri::async_runtime::spawn_blocking(move || discard_all_batches(&root))
        .await
        .map_err(|_| "cleanup_failed".to_owned())?
}
