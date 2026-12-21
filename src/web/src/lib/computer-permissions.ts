import { isDesktop, tauriInvoke } from "@alook/shared/mode"

type ComputerPermissionGrant = "granted" | "denied"
export type ComputerPermissionKey = "accessibility" | "screen_recording"

export interface ComputerPermissionsStatus {
  supported: boolean
  accessibility: ComputerPermissionGrant
  screenRecording: ComputerPermissionGrant
  helperBundled: boolean
}

export interface ComputerPermissionsController {
  getStatus: () => Promise<ComputerPermissionsStatus>
  openSystemSettings: (permission: ComputerPermissionKey) => Promise<void>
  resetPermissions: () => Promise<ComputerPermissionsStatus>
}

export function isMacosDesktopRuntime(): boolean {
  if (!isDesktop()) return false
  if (typeof navigator === "undefined") return false
  const ua = navigator.userAgent ?? ""
  const nav = navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } }
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? ""
  const identity = `${ua} ${platform}`
  return /(macintosh|macintel|macos)/i.test(identity) && !/(iphone|ipad|ipod|android)/i.test(identity)
}

function normalizeGrant(value: unknown): ComputerPermissionGrant {
  return value === "granted" ? "granted" : "denied"
}

function parseStatus(raw: unknown): ComputerPermissionsStatus {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}
  return {
    supported: obj.supported === true,
    accessibility: normalizeGrant(obj.accessibility),
    screenRecording: normalizeGrant(obj.screenRecording),
    helperBundled: obj.helperBundled === true,
  }
}

export const defaultComputerPermissionsController: ComputerPermissionsController = {
  async getStatus() {
    const raw = await tauriInvoke<unknown>("computer_permissions_status")
    return parseStatus(raw)
  },
  async openSystemSettings(permission) {
    await tauriInvoke<void>("computer_permissions_open_settings", { permission })
  },
  async resetPermissions() {
    const raw = await tauriInvoke<unknown>("computer_permissions_reset")
    return parseStatus(raw)
  },
}
