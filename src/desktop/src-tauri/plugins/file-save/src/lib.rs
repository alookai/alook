use serde::{Deserialize, Serialize};
#[cfg(mobile)]
use tauri::plugin::PluginHandle;
use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_file_save);

#[cfg(target_os = "ios")]
extern "C" {
    fn alook_share_intake_app_group_dir(
        buffer: *mut std::ffi::c_char,
        capacity: usize,
    ) -> usize;
}

#[cfg(target_os = "ios")]
pub fn ios_app_group_share_intake_dir() -> Option<std::path::PathBuf> {
    let mut buf = vec![0u8; 4096];
    let written = unsafe {
        alook_share_intake_app_group_dir(buf.as_mut_ptr().cast::<std::ffi::c_char>(), buf.len())
    };
    if written == 0 || written >= buf.len() {
        return None;
    }
    let path = std::str::from_utf8(&buf[..written]).ok()?;
    if path.is_empty() {
        return None;
    }
    Some(std::path::PathBuf::from(path))
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    pub attempt_id: String,
    pub path: String,
    pub name: String,
    pub mime: String,
    pub bytes: u64,
    pub sha256: String,
    pub action: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyImageRequest {
    pub attempt_id: String,
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareTextRequest {
    pub title: Option<String>,
    pub text: Option<String>,
    pub url: Option<String>,
}

#[cfg(target_os = "android")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareIntakeListenerRequest {
    channel: tauri::ipc::Channel,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub attempt_id: String,
    pub status: String,
    pub destination: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareTextResult {
    pub status: String,
    pub destination: String,
}

#[derive(Clone, Debug)]
pub struct PluginError {
    pub code: String,
    pub message: String,
}

impl std::fmt::Display for PluginError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for PluginError {}

#[cfg(mobile)]
impl From<tauri::plugin::mobile::PluginInvokeError> for PluginError {
    fn from(error: tauri::plugin::mobile::PluginInvokeError) -> Self {
        match error {
            tauri::plugin::mobile::PluginInvokeError::InvokeRejected(response) => Self {
                code: response.code.unwrap_or_else(|| "write_failed".to_owned()),
                message: response
                    .message
                    .unwrap_or_else(|| "Native transfer failed".to_owned()),
            },
            other => Self {
                code: "unavailable".to_owned(),
                message: other.to_string(),
            },
        }
    }
}

#[cfg(mobile)]
pub struct FileSave<R: Runtime>(PluginHandle<R>);
#[cfg(desktop)]
pub struct FileSave<R: Runtime>(std::marker::PhantomData<fn() -> R>);

pub trait FileSaveExt<R: Runtime> {
    fn file_save(&self) -> &FileSave<R>;
}

impl<R: Runtime, T: Manager<R>> FileSaveExt<R> for T {
    fn file_save(&self) -> &FileSave<R> {
        self.state::<FileSave<R>>().inner()
    }
}

#[cfg(mobile)]
impl<R: Runtime> FileSave<R> {
    pub async fn export(&self, request: ExportRequest) -> Result<ExportResult, PluginError> {
        self.0
            .run_mobile_plugin_async("exportFile", request)
            .await
            .map_err(Into::into)
    }

    pub async fn copy_image(
        &self,
        request: CopyImageRequest,
    ) -> Result<ExportResult, PluginError> {
        self.0
            .run_mobile_plugin_async("copyImage", request)
            .await
            .map_err(Into::into)
    }

    pub async fn share_text(
        &self,
        request: ShareTextRequest,
    ) -> Result<ShareTextResult, PluginError> {
        self.0
            .run_mobile_plugin_async("shareText", request)
            .await
            .map_err(Into::into)
    }

    pub async fn cancel(&self, attempt_id: String) -> Result<(), PluginError> {
        self.0
            .run_mobile_plugin_async("cancel", serde_json::json!({ "attemptId": attempt_id }))
            .await
            .map_err(Into::into)
    }

    #[cfg(target_os = "android")]
    pub fn register_share_intake_listener(
        &self,
        channel: tauri::ipc::Channel,
    ) -> Result<(), PluginError> {
        self.0
            .run_mobile_plugin::<()>(
                "registerShareIntakeListener",
                ShareIntakeListenerRequest { channel },
            )
            .map_err(Into::into)
    }
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R, ()>::new("file-save")
        .setup(|app, _api| {
            #[cfg(target_os = "android")]
            let plugin = FileSave(
                _api.register_android_plugin("ai.alook.plugin.filesave", "FileSavePlugin")?,
            );
            #[cfg(target_os = "ios")]
            let plugin = FileSave(_api.register_ios_plugin(init_plugin_file_save)?);
            #[cfg(desktop)]
            let plugin = FileSave::<R>(std::marker::PhantomData);
            app.manage(plugin);
            Ok(())
        })
        .build()
}
