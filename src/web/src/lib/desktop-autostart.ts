import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import { isOutdatedNativeError, parseTauriCommandError } from "@/lib/community/native-error"

export interface DesktopAutostartStatus {
  supported: boolean
  enabled: boolean
  requiresApproval: boolean
  disabledBySystem: boolean
  canOpenOsSettings: boolean
  unsupportedReason?: string
}

export interface DesktopAutostartController {
  getStatus: () => Promise<DesktopAutostartStatus>
  setEnabled: (enabled: boolean) => Promise<DesktopAutostartStatus>
  openSystemSettings: () => Promise<void>
}

const UNSUPPORTED_COMMAND_RE =
  /not allowed|not found|unknown command|autostart_unsupported|autostart_dev_build/i

export function isDesktopAutostartRuntime(): boolean {
  return isTauri() && isDesktop()
}

function unsupportedDesktopAutostartStatus(
  unsupportedReason: string,
): DesktopAutostartStatus {
  return {
    supported: false,
    enabled: false,
    requiresApproval: false,
    disabledBySystem: false,
    canOpenOsSettings: false,
    unsupportedReason,
  }
}

export function parseDesktopAutostartStatus(raw: unknown): DesktopAutostartStatus {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  const supported = obj.supported === true
  const rawReason = typeof obj.unsupportedReason === "string" ? obj.unsupportedReason.trim() : ""
  if (!supported) {
    return unsupportedDesktopAutostartStatus(rawReason || "unavailable")
  }
  return {
    supported: true,
    enabled: obj.enabled === true,
    requiresApproval: obj.requiresApproval === true,
    disabledBySystem: obj.disabledBySystem === true,
    canOpenOsSettings: obj.canOpenOsSettings === true,
  }
}

export function isUnsupportedAutostartCommandError(error: unknown): boolean {
  if (isOutdatedNativeError(error)) return true
  const parsed = parseTauriCommandError(error)
  if (parsed.code === "autostart_unsupported" || parsed.code === "autostart_dev_build") {
    return true
  }
  return UNSUPPORTED_COMMAND_RE.test(parsed.message)
}

export const defaultDesktopAutostartController: DesktopAutostartController = {
  async getStatus() {
    if (!isDesktopAutostartRuntime()) {
      return unsupportedDesktopAutostartStatus("unsupported_platform")
    }
    try {
      const raw = await tauriInvoke<unknown>("desktop_autostart_status")
      return parseDesktopAutostartStatus(raw)
    } catch (error) {
      if (isUnsupportedAutostartCommandError(error)) {
        return unsupportedDesktopAutostartStatus("shell_outdated")
      }
      throw error
    }
  },
  async setEnabled(enabled) {
    if (!isDesktopAutostartRuntime()) {
      throw new Error("autostart_unsupported")
    }
    const raw = await tauriInvoke<unknown>("desktop_autostart_set_enabled", { enabled })
    return parseDesktopAutostartStatus(raw)
  },
  async openSystemSettings() {
    if (!isDesktopAutostartRuntime()) {
      throw new Error("autostart_settings_unavailable")
    }
    await tauriInvoke<void>("desktop_autostart_open_settings")
  },
}
