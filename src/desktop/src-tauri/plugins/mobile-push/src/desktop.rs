use crate::{Activation, Error, PermissionResponse, RegistrationSnapshot};
use serde::de::DeserializeOwned;
use tauri::{ipc::Channel, plugin::PluginApi, AppHandle, Runtime};

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> Result<MobilePush<R>, Error> {
    Ok(MobilePush(std::marker::PhantomData))
}

pub struct MobilePush<R: Runtime>(std::marker::PhantomData<fn() -> R>);

impl<R: Runtime> MobilePush<R> {
    pub async fn check_permissions(&self) -> Result<PermissionResponse, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn request_permissions(&self) -> Result<PermissionResponse, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn snapshot(&self) -> Result<RegistrationSnapshot, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn acknowledge_registration(&self, _provider_token: String) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn peek_activation(&self) -> Result<Option<Activation>, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn ack_activation(&self, _notification_id: String) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn dismiss_notification(&self, _notification_id: String) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn dismiss_conversation(
        &self,
        _viewer_user_id: String,
        _target_id: String,
    ) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn clear_viewer(&self, _viewer_user_id: String) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn listen(&self, _channel: Channel<()>) -> Result<u64, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn unlisten(&self, _registration_id: u64) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn retire_listener(&self) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn set_badge_count(&self, _count: u32, _has_unread: bool) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn trigger_haptic(&self, _style: String) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn set_direct_reply_token(
        &self,
        _token: Option<String>,
        _owner_user_id: Option<String>,
        _api_base_url: Option<String>,
    ) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn sync_live_status(
        &self,
        _viewer_user_id: String,
        _snapshot_json: String,
    ) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn cache_live_status_avatar(
        &self, _viewer_user_id: String, _avatar_url: String, _data_base64: String,
    ) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn open_live_status_settings(&self) -> Result<(), Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }

    pub async fn owner_device_auth(&self, _req: serde_json::Value) -> Result<serde_json::Value, Error> {
        Err(Error::unavailable("Mobile push is unavailable"))
    }
}
