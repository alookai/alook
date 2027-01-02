import { errors_ipc_account_switched } from "#paraglide/messages/errors_ipc_account_switched"
import { errors_ipc_action_cancelled } from "#paraglide/messages/errors_ipc_action_cancelled"
import {
  errors_ipc_active_account_required,
} from "#paraglide/messages/errors_ipc_active_account_required"
import { errors_ipc_attest_failed } from "#paraglide/messages/errors_ipc_attest_failed"
import {
  errors_ipc_auto_pair_check_failed,
} from "#paraglide/messages/errors_ipc_auto_pair_check_failed"
import { errors_ipc_autostart_dev_build } from "#paraglide/messages/errors_ipc_autostart_dev_build"
import {
  errors_ipc_autostart_settings_unavailable,
} from "#paraglide/messages/errors_ipc_autostart_settings_unavailable"
import {
  errors_ipc_autostart_unavailable,
} from "#paraglide/messages/errors_ipc_autostart_unavailable"
import {
  errors_ipc_autostart_unsupported,
} from "#paraglide/messages/errors_ipc_autostart_unsupported"
import {
  errors_ipc_bridge_bootstrap_failed,
} from "#paraglide/messages/errors_ipc_bridge_bootstrap_failed"
import { errors_ipc_bridge_rejected } from "#paraglide/messages/errors_ipc_bridge_rejected"
import { errors_ipc_bridge_unavailable } from "#paraglide/messages/errors_ipc_bridge_unavailable"
import { errors_ipc_command_failed } from "#paraglide/messages/errors_ipc_command_failed"
import { errors_ipc_connection_busy } from "#paraglide/messages/errors_ipc_connection_busy"
import { errors_ipc_crl_refresh_failed } from "#paraglide/messages/errors_ipc_crl_refresh_failed"
import {
  errors_ipc_data_dir_unavailable,
} from "#paraglide/messages/errors_ipc_data_dir_unavailable"
import { errors_ipc_device_revoked } from "#paraglide/messages/errors_ipc_device_revoked"
import {
  errors_ipc_devices_store_corrupt,
} from "#paraglide/messages/errors_ipc_devices_store_corrupt"
import { errors_ipc_file_too_large } from "#paraglide/messages/errors_ipc_file_too_large"
import { errors_ipc_invalid_machine_id } from "#paraglide/messages/errors_ipc_invalid_machine_id"
import { errors_ipc_invalid_pair_token } from "#paraglide/messages/errors_ipc_invalid_pair_token"
import { errors_ipc_invalid_permission } from "#paraglide/messages/errors_ipc_invalid_permission"
import { errors_ipc_invalid_request } from "#paraglide/messages/errors_ipc_invalid_request"
import { errors_ipc_keychain_locked } from "#paraglide/messages/errors_ipc_keychain_locked"
import {
  errors_ipc_keychain_unavailable,
} from "#paraglide/messages/errors_ipc_keychain_unavailable"
import {
  errors_ipc_local_preview_invalid_url,
} from "#paraglide/messages/errors_ipc_local_preview_invalid_url"
import {
  errors_ipc_local_preview_limit_reached,
} from "#paraglide/messages/errors_ipc_local_preview_limit_reached"
import {
  errors_ipc_local_preview_open_failed,
} from "#paraglide/messages/errors_ipc_local_preview_open_failed"
import {
  errors_ipc_local_preview_reserved_port,
} from "#paraglide/messages/errors_ipc_local_preview_reserved_port"
import {
  errors_ipc_local_preview_unreachable,
} from "#paraglide/messages/errors_ipc_local_preview_unreachable"
import { errors_ipc_local_state_unknown } from "#paraglide/messages/errors_ipc_local_state_unknown"
import { errors_ipc_pair_failed } from "#paraglide/messages/errors_ipc_pair_failed"
import { errors_ipc_pair_timeout } from "#paraglide/messages/errors_ipc_pair_timeout"
import {
  errors_ipc_permissions_check_failed,
} from "#paraglide/messages/errors_ipc_permissions_check_failed"
import {
  errors_ipc_permissions_open_settings_failed,
} from "#paraglide/messages/errors_ipc_permissions_open_settings_failed"
import {
  errors_ipc_permissions_reset_failed,
} from "#paraglide/messages/errors_ipc_permissions_reset_failed"
import {
  errors_ipc_permissions_unsupported_platform,
} from "#paraglide/messages/errors_ipc_permissions_unsupported_platform"
import { errors_ipc_reconnect_failed } from "#paraglide/messages/errors_ipc_reconnect_failed"
import { errors_ipc_renew_failed } from "#paraglide/messages/errors_ipc_renew_failed"
import {
  errors_ipc_runtime_folder_unavailable,
} from "#paraglide/messages/errors_ipc_runtime_folder_unavailable"
import {
  errors_ipc_runtime_state_unavailable,
} from "#paraglide/messages/errors_ipc_runtime_state_unavailable"
import { errors_ipc_save_failed } from "#paraglide/messages/errors_ipc_save_failed"
import { errors_ipc_share_failed } from "#paraglide/messages/errors_ipc_share_failed"
import { errors_ipc_sign_failed } from "#paraglide/messages/errors_ipc_sign_failed"
import { errors_ipc_storage_unavailable } from "#paraglide/messages/errors_ipc_storage_unavailable"
import { errors_ipc_untrusted_caller } from "#paraglide/messages/errors_ipc_untrusted_caller"
import { reportUnmappedErrorCode } from "@/lib/unmapped-error-telemetry"
import { parseTauriCommandError } from "./native-error"

export function formatTauriCommandErrorCode(code: string | null | undefined): string | null {
  switch (code) {
    case "untrusted_caller":
      return errors_ipc_untrusted_caller()
    case "account_switched":
      return errors_ipc_account_switched()
    case "active_account_required":
      return errors_ipc_active_account_required()
    case "attest_failed":
      return errors_ipc_attest_failed()
    case "auto_pair_check_failed":
      return errors_ipc_auto_pair_check_failed()
    case "autostart_dev_build":
      return errors_ipc_autostart_dev_build()
    case "autostart_settings_unavailable":
      return errors_ipc_autostart_settings_unavailable()
    case "autostart_unavailable":
      return errors_ipc_autostart_unavailable()
    case "autostart_unsupported":
      return errors_ipc_autostart_unsupported()
    case "boot_state_unavailable":
      return errors_ipc_runtime_state_unavailable()
    case "bridge_bootstrap_failed":
      return errors_ipc_bridge_bootstrap_failed()
    case "bridge_rejected":
      return errors_ipc_bridge_rejected()
    case "bridge_unavailable":
      return errors_ipc_bridge_unavailable()
    case "cancelled":
      return errors_ipc_action_cancelled()
    case "crl_refresh_failed":
      return errors_ipc_crl_refresh_failed()
    case "daemon_busy":
      return errors_ipc_connection_busy()
    case "daemon_pair_failed":
      return errors_ipc_pair_failed()
    case "daemon_start_failed":
      return errors_ipc_reconnect_failed()
    case "data_dir_unavailable":
      return errors_ipc_data_dir_unavailable()
    case "device_revoked":
      return errors_ipc_device_revoked()
    case "devices_store_corrupt":
      return errors_ipc_devices_store_corrupt()
    case "discovery_unknown":
      return errors_ipc_local_state_unknown()
    case "file_too_large":
      return errors_ipc_file_too_large()
    case "invalid_machine_id":
      return errors_ipc_invalid_machine_id()
    case "invalid_pair_token":
      return errors_ipc_invalid_pair_token()
    case "invalid_permission":
      return errors_ipc_invalid_permission()
    case "invalid_request":
      return errors_ipc_invalid_request()
    case "ipc_failed":
      return errors_ipc_command_failed()
    case "keychain_locked":
      return errors_ipc_keychain_locked()
    case "keychain_unavailable":
      return errors_ipc_keychain_unavailable()
    case "local_preview_invalid_url":
      return errors_ipc_local_preview_invalid_url()
    case "local_preview_limit_reached":
      return errors_ipc_local_preview_limit_reached()
    case "local_preview_open_failed":
      return errors_ipc_local_preview_open_failed()
    case "local_preview_reserved_port":
      return errors_ipc_local_preview_reserved_port()
    case "local_preview_unreachable":
      return errors_ipc_local_preview_unreachable()
    case "managed_runtime_unavailable":
      return errors_ipc_runtime_folder_unavailable()
    case "pair_timeout":
      return errors_ipc_pair_timeout()
    case "permissions_check_failed":
      return errors_ipc_permissions_check_failed()
    case "permissions_open_settings_failed":
      return errors_ipc_permissions_open_settings_failed()
    case "permissions_reset_failed":
      return errors_ipc_permissions_reset_failed()
    case "permissions_unsupported_platform":
      return errors_ipc_permissions_unsupported_platform()
    case "renew_failed":
      return errors_ipc_renew_failed()
    case "save_failed":
      return errors_ipc_save_failed()
    case "share_failed":
      return errors_ipc_share_failed()
    case "sign_failed":
      return errors_ipc_sign_failed()
    case "storage_unavailable":
      return errors_ipc_storage_unavailable()
    default:
      if (code) reportUnmappedErrorCode("tauri_ipc", code)
      return null
  }
}

export function formatTauriCommandError(error: unknown): string | null {
  const parsed = parseTauriCommandError(error)
  return formatTauriCommandErrorCode(parsed.code)
}
