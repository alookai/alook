import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as unmappedTelemetry from "@/lib/unmapped-error-telemetry"
import { formatTauriCommandError, formatTauriCommandErrorCode } from "./native-error-messages"

const IPC_CODE_TO_MESSAGE: ReadonlyArray<readonly [string, () => string]> = [
  ["untrusted_caller", () => m.errors_ipc_untrusted_caller()],
  ["account_switched", () => m.errors_ipc_account_switched()],
  ["active_account_required", () => m.errors_ipc_active_account_required()],
  ["attest_failed", () => m.errors_ipc_attest_failed()],
  ["auto_pair_check_failed", () => m.errors_ipc_auto_pair_check_failed()],
  ["autostart_dev_build", () => m.errors_ipc_autostart_dev_build()],
  ["autostart_settings_unavailable", () => m.errors_ipc_autostart_settings_unavailable()],
  ["autostart_unavailable", () => m.errors_ipc_autostart_unavailable()],
  ["autostart_unsupported", () => m.errors_ipc_autostart_unsupported()],
  ["boot_state_unavailable", () => m.errors_ipc_runtime_state_unavailable()],
  ["bridge_bootstrap_failed", () => m.errors_ipc_bridge_bootstrap_failed()],
  ["bridge_rejected", () => m.errors_ipc_bridge_rejected()],
  ["bridge_unavailable", () => m.errors_ipc_bridge_unavailable()],
  ["cancelled", () => m.errors_ipc_action_cancelled()],
  ["crl_refresh_failed", () => m.errors_ipc_crl_refresh_failed()],
  ["daemon_busy", () => m.errors_ipc_connection_busy()],
  ["daemon_pair_failed", () => m.errors_ipc_pair_failed()],
  ["daemon_start_failed", () => m.errors_ipc_reconnect_failed()],
  ["data_dir_unavailable", () => m.errors_ipc_data_dir_unavailable()],
  ["device_revoked", () => m.errors_ipc_device_revoked()],
  ["devices_store_corrupt", () => m.errors_ipc_devices_store_corrupt()],
  ["discovery_unknown", () => m.errors_ipc_local_state_unknown()],
  ["file_too_large", () => m.errors_ipc_file_too_large()],
  ["invalid_machine_id", () => m.errors_ipc_invalid_machine_id()],
  ["invalid_pair_token", () => m.errors_ipc_invalid_pair_token()],
  ["invalid_permission", () => m.errors_ipc_invalid_permission()],
  ["invalid_request", () => m.errors_ipc_invalid_request()],
  ["ipc_failed", () => m.errors_ipc_command_failed()],
  ["keychain_locked", () => m.errors_ipc_keychain_locked()],
  ["keychain_unavailable", () => m.errors_ipc_keychain_unavailable()],
  ["local_preview_invalid_url", () => m.errors_ipc_local_preview_invalid_url()],
  ["local_preview_limit_reached", () => m.errors_ipc_local_preview_limit_reached()],
  ["local_preview_open_failed", () => m.errors_ipc_local_preview_open_failed()],
  ["local_preview_reserved_port", () => m.errors_ipc_local_preview_reserved_port()],
  ["local_preview_unreachable", () => m.errors_ipc_local_preview_unreachable()],
  ["managed_runtime_unavailable", () => m.errors_ipc_runtime_folder_unavailable()],
  ["pair_timeout", () => m.errors_ipc_pair_timeout()],
  ["permissions_check_failed", () => m.errors_ipc_permissions_check_failed()],
  ["permissions_open_settings_failed", () => m.errors_ipc_permissions_open_settings_failed()],
  ["permissions_reset_failed", () => m.errors_ipc_permissions_reset_failed()],
  ["permissions_unsupported_platform", () => m.errors_ipc_permissions_unsupported_platform()],
  ["renew_failed", () => m.errors_ipc_renew_failed()],
  ["save_failed", () => m.errors_ipc_save_failed()],
  ["share_failed", () => m.errors_ipc_share_failed()],
  ["sign_failed", () => m.errors_ipc_sign_failed()],
  ["storage_unavailable", () => m.errors_ipc_storage_unavailable()],
]

describe("native-error-messages", () => {
  afterEach(() => {
    setLocale("en", { reload: false })
  })

  it("formats every mapped Tauri IPC error code across all 5 active locales", () => {
    for (const locale of ["en", "zh-CN", "zh-TW", "ja", "ko"] as const) {
      setLocale(locale, { reload: false })
      for (const [code, expected] of IPC_CODE_TO_MESSAGE) {
        expect(formatTauriCommandErrorCode(code)).toBe(expected())
      }
    }
  })

  it("formats structured TauriCommandError objects and JSON-encoded payloads across locales", () => {
    setLocale("zh-CN", { reload: false })
    expect(
      formatTauriCommandError({ code: "keychain_locked", message: "Keychain is locked" }),
    ).toBe(m.errors_ipc_keychain_locked())
    expect(
      formatTauriCommandError(JSON.stringify({ code: "pair_timeout", message: "Timed out" })),
    ).toBe(m.errors_ipc_pair_timeout())
    expect(
      formatTauriCommandError(new Error(JSON.stringify({ code: "save_failed", message: "IO" }))),
    ).toBe(m.errors_ipc_save_failed())
  })

  it("returns null for unknown codes, empty values, and N-1 plain legacy strings", () => {
    const reportSpy = vi.spyOn(unmappedTelemetry, "reportUnmappedErrorCode").mockImplementation(() => {})
    try {
      expect(formatTauriCommandErrorCode(null)).toBeNull()
      expect(formatTauriCommandErrorCode(undefined)).toBeNull()
      expect(formatTauriCommandErrorCode("")).toBeNull()
      expect(reportSpy).not.toHaveBeenCalled()

      expect(formatTauriCommandErrorCode("keychain_locked")).toBe(m.errors_ipc_keychain_locked())
      expect(reportSpy).not.toHaveBeenCalled()

      expect(formatTauriCommandErrorCode("unknown_custom_code")).toBeNull()
      expect(reportSpy).toHaveBeenCalledTimes(1)
      expect(reportSpy).toHaveBeenCalledWith("tauri_ipc", "unknown_custom_code")

      expect(formatTauriCommandError("plain legacy error")).toBeNull()
      expect(formatTauriCommandError(new Error("raw error"))).toBeNull()
      expect(formatTauriCommandError(null)).toBeNull()
      expect(reportSpy).toHaveBeenCalledTimes(1)
    } finally {
      reportSpy.mockRestore()
    }
  })
})
