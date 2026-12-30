import { isMobile, isTauri } from "@alook/shared/mode"
import {
  currentTauriInvoke,
  isUnsupportedTauriCommandError,
  type TauriInvokeFn,
} from "./community/notifications/tauri-coalesced-invoke"

export type MobileHapticStyle =
  | "light"
  | "medium"
  | "selection"
  | "success"
  | "warning"
  | "error"

const unsupportedInvokes = new WeakSet<TauriInvokeFn>()

export function triggerMobileHaptic(style: MobileHapticStyle): void {
  if (!isTauri() || !isMobile()) return
  const invoke = currentTauriInvoke()
  if (!invoke || unsupportedInvokes.has(invoke)) return
  try {
    void Promise.resolve(invoke("trigger_mobile_haptic", { style })).catch((error: unknown) => {
      if (isUnsupportedTauriCommandError(error)) {
        unsupportedInvokes.add(invoke)
      }
    })
  } catch (error) {
    if (isUnsupportedTauriCommandError(error)) {
      unsupportedInvokes.add(invoke)
    }
  }
}

export function triggerMobileHapticOrVibrate(style: MobileHapticStyle, durationMs = 10): void {
  if (isTauri() && isMobile()) {
    triggerMobileHaptic(style)
    return
  }
  if (typeof navigator !== "undefined") {
    navigator.vibrate?.(durationMs)
  }
}
