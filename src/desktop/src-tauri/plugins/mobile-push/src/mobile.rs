use crate::{
    AckActivationRequest, AcknowledgeRequest, Activation, CacheLiveStatusAvatarRequest,
    ClearViewerRequest, DismissConversationRequest, DismissRequest, Error, ListenRequest,
    PermissionResponse, RegistrationSnapshot, SetBadgeRequest, SetDirectReplyTokenRequest,
    SyncLiveStatusRequest, TriggerHapticRequest, UnlistenRequest,
};
use serde::de::DeserializeOwned;
use tauri::{
    ipc::Channel,
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "ai.alook.plugin.mobilepush";

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_mobile_push);

#[cfg(target_os = "ios")]
extern "C" {
    fn alook_mobile_push_install_early_delegate();
    fn alook_mobile_push_intake_live_deep_link(bytes: *const u8, len: usize) -> bool;
}

#[cfg(target_os = "ios")]
pub fn install_early_delegate() {
    unsafe { alook_mobile_push_install_early_delegate() }
}

#[cfg(target_os = "ios")]
pub fn intake_live_deep_link(path: &str) -> bool {
    let bytes = path.as_bytes();
    unsafe { alook_mobile_push_intake_live_deep_link(bytes.as_ptr(), bytes.len()) }
}

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> Result<MobilePush<R>, Error> {
    #[cfg(target_os = "android")]
    let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, "MobilePushPlugin")?;
    #[cfg(target_os = "ios")]
    let handle = api.register_ios_plugin(init_plugin_mobile_push)?;
    Ok(MobilePush(handle))
}

pub struct MobilePush<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> MobilePush<R> {
    pub async fn check_permissions(&self) -> Result<PermissionResponse, Error> {
        self.0
            .run_mobile_plugin_async("checkPermissions", ())
            .await
            .map_err(Into::into)
    }

    pub async fn request_permissions(&self) -> Result<PermissionResponse, Error> {
        self.0
            .run_mobile_plugin_async("requestPermissions", ())
            .await
            .map_err(Into::into)
    }

    pub async fn snapshot(&self) -> Result<RegistrationSnapshot, Error> {
        self.0
            .run_mobile_plugin_async("snapshot", ())
            .await
            .map_err(Into::into)
    }

    pub async fn acknowledge_registration(&self, provider_token: String) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async(
                "acknowledgeRegistration",
                AcknowledgeRequest { provider_token },
            )
            .await
            .map_err(Into::into)
    }

    pub async fn peek_activation(&self) -> Result<Option<Activation>, Error> {
        self.0
            .run_mobile_plugin_async("peekActivation", ())
            .await
            .map_err(Into::into)
    }

    pub async fn ack_activation(&self, notification_id: String) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("ackActivation", AckActivationRequest { notification_id })
            .await
            .map_err(Into::into)
    }

    pub async fn dismiss_notification(&self, notification_id: String) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("dismissNotification", DismissRequest { notification_id })
            .await
            .map_err(Into::into)
    }

    pub async fn dismiss_conversation(
        &self,
        viewer_user_id: String,
        target_id: String,
    ) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async(
                "dismissConversation",
                DismissConversationRequest {
                    viewer_user_id,
                    target_id,
                },
            )
            .await
            .map_err(Into::into)
    }

    pub async fn clear_viewer(&self, viewer_user_id: String) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("clearViewer", ClearViewerRequest { viewer_user_id })
            .await
            .map_err(Into::into)
    }

    pub async fn listen(&self, channel: Channel<()>) -> Result<u64, Error> {
        self.0
            .run_mobile_plugin_async("listen", ListenRequest { channel })
            .await
            .map_err(Into::into)
    }

    pub async fn unlisten(&self, registration_id: u64) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("unlisten", UnlistenRequest { registration_id })
            .await
            .map_err(Into::into)
    }

    pub async fn retire_listener(&self) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("retireListener", ())
            .await
            .map_err(Into::into)
    }

    pub async fn set_badge_count(&self, count: u32, has_unread: bool) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("setBadgeCount", SetBadgeRequest { count, has_unread })
            .await
            .map_err(Into::into)
    }

    pub async fn trigger_haptic(&self, style: String) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("triggerHaptic", TriggerHapticRequest { style })
            .await
            .map_err(Into::into)
    }

    pub async fn set_direct_reply_token(
        &self,
        token: Option<String>,
        owner_user_id: Option<String>,
        api_base_url: Option<String>,
    ) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async(
                "setDirectReplyToken",
                SetDirectReplyTokenRequest {
                    token,
                    owner_user_id,
                    api_base_url,
                },
            )
            .await
            .map_err(Into::into)
    }

    pub async fn sync_live_status(
        &self,
        viewer_user_id: String,
        snapshot_json: String,
    ) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async(
                "syncLiveStatus",
                SyncLiveStatusRequest {
                    viewer_user_id,
                    snapshot_json,
                },
            )
            .await
            .map_err(Into::into)
    }

    pub async fn cache_live_status_avatar(
        &self, viewer_user_id: String, avatar_url: String, data_base64: String,
    ) -> Result<(), Error> {
        let req = CacheLiveStatusAvatarRequest { viewer_user_id, avatar_url, data_base64 };
        self.0.run_mobile_plugin_async("cacheLiveStatusAvatar", req).await.map_err(Into::into)
    }

    pub async fn open_live_status_settings(&self) -> Result<(), Error> {
        self.0
            .run_mobile_plugin_async("openLiveStatusSettings", ())
            .await
            .map_err(Into::into)
    }

    pub async fn owner_device_auth(&self, req: serde_json::Value) -> Result<serde_json::Value, Error> {
        self.0
            .run_mobile_plugin_async("ownerDeviceAuth", req)
            .await
            .map_err(Into::into)
    }
}
