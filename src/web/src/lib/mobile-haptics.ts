import { isMobile, isTauri } from "@alook/shared/mode"

export type MobileHapticStyle =
  | "light"
  | "medium"
  | "selection"
  | "success"
  | "warning"
  | "error"

type TauriInvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

type TauriHapticWindow = Window & {
  __TAURI__?: {
    core?: {
      invoke?: TauriInvokeFn
    }
  }
}

const unsupportedInvokes = new WeakSet<TauriInvokeFn>()

function currentTauriInvoke(): TauriInvokeFn | null {
  if (typeof window === "undefined") return null
  const invoke = (window as TauriHapticWindow).__TAURI__?.core?.invoke
  return typeof invoke === "function" ? invoke : null
}

function isUnsupportedHapticCommandError(error: unknown): boolean {
  const message = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : ""
  const lower = message.toLowerCase()
  return lower.includes("not found")
    || lower.includes("not allowed")
    || lower.includes("unknown command")
}

export function triggerMobileHaptic(style: MobileHapticStyle): void {
  if (!isTauri() || !isMobile()) return
  const invoke = currentTauriInvoke()
  if (!invoke || unsupportedInvokes.has(invoke)) return
  try {
    void Promise.resolve(invoke("trigger_mobile_haptic", { style })).catch((error: unknown) => {
      if (isUnsupportedHapticCommandError(error)) {
        unsupportedInvokes.add(invoke)
      }
    })
  } catch (error) {
    if (isUnsupportedHapticCommandError(error)) {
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
