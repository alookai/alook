import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import type { NativeGeometrySnapshot, NativeGeometryState } from "@/hooks/use-native-geometry"
import type {
  DesktopChromeMode,
  DesktopChromePlatform,
  DesktopChromeSnapshot,
  DesktopMaximizeButtonRect,
  DesktopMaximizeButtonState,
  DesktopWindowActions,
  DesktopWindowChromeAdapter,
} from "./types"

const MACOS_DEFAULT_LEFT_INSET_OS_PX = 80
const MACOS_DEFAULT_CAPTION_HEIGHT_OS_PX = 38
const MACOS_FULLSCREEN_HEIGHT_CSS_PX = 36
const WINDOWS_DEFAULT_RIGHT_INSET_OS_PX = 138
const WINDOWS_DEFAULT_CAPTION_HEIGHT_OS_PX = 38
const LINUX_STRIP_HEIGHT_CSS_PX = 34

type NativeRuntimeGlobal = {
  platform?: unknown
  formFactor?: unknown
}

type TauriCurrentWindowLike = {
  minimize?: () => Promise<void>
  toggleMaximize?: () => Promise<void>
  close?: () => Promise<void>
}

type TauriChannelCtor = new <T>(onmessage?: (message: T) => void) => {
  onmessage?: (message: T) => void
}

type TauriDesktopWindow = Window & {
  __ALOOK_NATIVE_RUNTIME__?: NativeRuntimeGlobal
  __alookNativeGeometry?: {
    getSnapshot: () => NativeGeometryState
    subscribe: (callback: () => void) => () => void
  }
  __TAURI__?: {
    core?: {
      Channel?: TauriChannelCtor
    }
    window?: {
      getCurrentWindow?: () => TauriCurrentWindowLike | null | undefined
    }
  }
}

export const NONE_DESKTOP_CHROME_SNAPSHOT: DesktopChromeSnapshot = Object.freeze({
  chromeMode: "none",
  insets: Object.freeze({ left: 0, right: 0, height: 0 }),
  isFullscreen: false,
  isMaximized: false,
  isWindowFocused: true,
  supportsSnapHover: false,
  maximizeButtonState: "idle",
})

function isDesktopTauriRuntime(): boolean {
  return isTauri() && isDesktop()
}

export function getNativeDesktopPlatform(): DesktopChromePlatform {
  if (typeof window === "undefined") return "unknown"
  const runtime = (window as TauriDesktopWindow).__ALOOK_NATIVE_RUNTIME__
  if (runtime?.platform === "macos" || runtime?.platform === "windows" || runtime?.platform === "linux") {
    return runtime.platform
  }
  if (!isDesktopTauriRuntime()) return "unknown"
  if (typeof navigator === "undefined") return "unknown"
  const identity = `${navigator.userAgent ?? ""} ${navigator.platform ?? ""}`
  if (/macintosh|macintel|mac os/i.test(identity)) return "macos"
  if (/windows|win32|win64/i.test(identity)) return "windows"
  if (/linux/i.test(identity)) return "linux"
  return "unknown"
}

export function isWindowsDesktopTauri(): boolean {
  return isDesktopTauriRuntime() && getNativeDesktopPlatform() === "windows"
}

function normalizeZoom(zoom: number | undefined): number {
  return typeof zoom === "number" && Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}

function divideInsetByZoom(osPx: number, zoom: number): number {
  if (!Number.isFinite(osPx) || osPx <= 0) return 0
  return Math.round((osPx / zoom) * 100) / 100
}

function normalizeMaximizeState(value: unknown): DesktopMaximizeButtonState {
  return value === "hover" || value === "pressed" ? value : "idle"
}

export function deriveDesktopChromeSnapshot(input: {
  desktopTauri: boolean
  platform: DesktopChromePlatform
  geometry: NativeGeometrySnapshot | null
  isWindowFocused: boolean
}): DesktopChromeSnapshot {
  if (!input.desktopTauri) return NONE_DESKTOP_CHROME_SNAPSHOT

  const geometry = input.geometry
  const zoom = normalizeZoom(geometry?.zoom)
  const explicitMode = geometry?.chromeMode

  let chromeMode: DesktopChromeMode
  if (
    explicitMode === "integrated-left-controls"
    || explicitMode === "integrated-right-controls"
    || explicitMode === "native-frame-strip"
  ) {
    chromeMode = explicitMode
  } else if (input.platform === "macos") {
    chromeMode = "integrated-left-controls"
  } else if (input.platform === "windows" || input.platform === "linux") {
    // Legacy Windows desktop binaries still draw OS decorations (caption: false, chromeMode absent),
    // so they fall back cleanly to the 34px strip with zero duplicate window buttons.
    chromeMode = "native-frame-strip"
  } else {
    return NONE_DESKTOP_CHROME_SNAPSHOT
  }

  const isFullscreen = typeof geometry?.isFullscreen === "boolean"
    ? geometry.isFullscreen
    : chromeMode === "integrated-left-controls"
      && geometry !== null
      && geometry.caption === false
      && geometry.top === 0

  const isMaximized = geometry?.isMaximized === true
  const supportsSnapHover = chromeMode === "integrated-right-controls" && geometry?.supportsSnapHover === true
  const maximizeButtonState: DesktopMaximizeButtonState = supportsSnapHover
    ? normalizeMaximizeState(geometry?.maximizeButtonState)
    : "idle"

  let left = 0
  let right = 0
  let height = 0

  if (chromeMode === "integrated-left-controls") {
    if (isFullscreen) {
      left = 0
      right = 0
      height = MACOS_FULLSCREEN_HEIGHT_CSS_PX
    } else {
      const osLeft = typeof geometry?.leftInset === "number" && Number.isFinite(geometry.leftInset)
        ? geometry.leftInset
        : MACOS_DEFAULT_LEFT_INSET_OS_PX
      const osTop = typeof geometry?.top === "number" && Number.isFinite(geometry.top)
        ? Math.max(geometry.top, MACOS_DEFAULT_CAPTION_HEIGHT_OS_PX)
        : MACOS_DEFAULT_CAPTION_HEIGHT_OS_PX
      left = divideInsetByZoom(osLeft, zoom)
      right = 0
      height = divideInsetByZoom(osTop, zoom)
    }
  } else if (chromeMode === "integrated-right-controls") {
    const osRight = typeof geometry?.rightInset === "number" && Number.isFinite(geometry.rightInset)
      ? geometry.rightInset
      : WINDOWS_DEFAULT_RIGHT_INSET_OS_PX
    const osTop = typeof geometry?.top === "number" && geometry.top > 0
      ? geometry.top
      : WINDOWS_DEFAULT_CAPTION_HEIGHT_OS_PX
    left = 0
    right = divideInsetByZoom(osRight, zoom)
    height = divideInsetByZoom(osTop, zoom)
  } else if (chromeMode === "native-frame-strip") {
    left = 0
    right = 0
    height = LINUX_STRIP_HEIGHT_CSS_PX
  }

  return Object.freeze({
    chromeMode,
    insets: Object.freeze({ left, right, height }),
    isFullscreen,
    isMaximized,
    isWindowFocused: input.isWindowFocused,
    supportsSnapHover,
    maximizeButtonState,
  })
}

function snapshotsEqual(a: DesktopChromeSnapshot, b: DesktopChromeSnapshot): boolean {
  return (
    a.chromeMode === b.chromeMode
    && a.insets.left === b.insets.left
    && a.insets.right === b.insets.right
    && a.insets.height === b.insets.height
    && a.isFullscreen === b.isFullscreen
    && a.isMaximized === b.isMaximized
    && a.isWindowFocused === b.isWindowFocused
    && a.supportsSnapHover === b.supportsSnapHover
    && a.maximizeButtonState === b.maximizeButtonState
  )
}

function rectsEqual(a: DesktopMaximizeButtonRect | null, b: DesktopMaximizeButtonRect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function getCurrentTauriWindow(): TauriCurrentWindowLike | null {
  if (typeof window === "undefined") return null
  try {
    return (window as TauriDesktopWindow).__TAURI__?.window?.getCurrentWindow?.() ?? null
  } catch {
    return null
  }
}

export function createTauriDesktopChromeAdapter(): DesktopWindowChromeAdapter {
  const listeners = new Set<() => void>()
  let attached = false
  let unsubscribeGeometry: (() => void) | undefined
  let lastReportedRect: DesktopMaximizeButtonRect | null = null
  let cachedSnapshot: DesktopChromeSnapshot = NONE_DESKTOP_CHROME_SNAPSHOT

  const computeSnapshot = (): DesktopChromeSnapshot => {
    if (typeof window === "undefined") return NONE_DESKTOP_CHROME_SNAPSHOT
    const win = window as TauriDesktopWindow
    const geometry = win.__alookNativeGeometry?.getSnapshot?.().insets ?? null
    const isWindowFocused = typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? document.hasFocus()
      : true
    return deriveDesktopChromeSnapshot({
      desktopTauri: isDesktopTauriRuntime(),
      platform: getNativeDesktopPlatform(),
      geometry,
      isWindowFocused,
    })
  }

  const refresh = (notify: boolean): DesktopChromeSnapshot => {
    const next = computeSnapshot()
    if (snapshotsEqual(cachedSnapshot, next)) return cachedSnapshot
    cachedSnapshot = next
    if (notify) {
      for (const listener of listeners) listener()
    }
    return cachedSnapshot
  }

  const handleStateChange = () => {
    refresh(true)
  }

  const handleGeometryReady = () => {
    unsubscribeGeometry?.()
    if (typeof window !== "undefined") {
      unsubscribeGeometry = (window as TauriDesktopWindow).__alookNativeGeometry?.subscribe(handleStateChange)
    }
    refresh(true)
  }

  const attach = () => {
    if (attached || typeof window === "undefined") return
    attached = true
    unsubscribeGeometry = (window as TauriDesktopWindow).__alookNativeGeometry?.subscribe(handleStateChange)
    window.addEventListener("alook:geometry-ready", handleGeometryReady)
    window.addEventListener("focus", handleStateChange)
    window.addEventListener("blur", handleStateChange)
    document.addEventListener("visibilitychange", handleStateChange)
    refresh(false)
  }

  const detach = () => {
    if (!attached || typeof window === "undefined") return
    attached = false
    unsubscribeGeometry?.()
    unsubscribeGeometry = undefined
    window.removeEventListener("alook:geometry-ready", handleGeometryReady)
    window.removeEventListener("focus", handleStateChange)
    window.removeEventListener("blur", handleStateChange)
    document.removeEventListener("visibilitychange", handleStateChange)
  }

  const windowActions: DesktopWindowActions = Object.freeze({
    async minimize() {
      try {
        await getCurrentTauriWindow()?.minimize?.()
      } catch {
        // Older desktop binaries without core:window:allow-minimize fail closed silently.
      }
    },
    async toggleMaximize() {
      try {
        await getCurrentTauriWindow()?.toggleMaximize?.()
      } catch {
        // Older desktop binaries without core:window:allow-toggle-maximize fail closed silently.
      }
    },
    async close() {
      try {
        await getCurrentTauriWindow()?.close?.()
      } catch {
        // Older desktop binaries without core:window:allow-close fail closed silently.
      }
    },
    reportMaximizeButtonRect(rect) {
      if (!isDesktopTauriRuntime()) return
      if (rectsEqual(lastReportedRect, rect)) return
      lastReportedRect = rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null
      void tauriInvoke("desktop_window_set_maximize_rect", { rect: lastReportedRect }).catch(() => {
        // Older desktop binaries do not implement desktop_window_set_maximize_rect.
      })
    },
  })

  return {
    getSnapshot() {
      return attached ? cachedSnapshot : refresh(false)
    },
    subscribe(listener) {
      listeners.add(listener)
      attach()
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) detach()
      }
    },
    windowActions,
    onNativeCloseTabRequest(handler) {
      if (!isDesktopTauriRuntime() || typeof window === "undefined") {
        return () => {}
      }
      const ChannelCtor = (window as TauriDesktopWindow).__TAURI__?.core?.Channel
      if (typeof ChannelCtor !== "function") {
        return () => {}
      }
      let active = true
      let registrationId: number | null = null
      const channel = new ChannelCtor<{ type?: string }>((message) => {
        if (!active) return
        if (message?.type === "close_active_tab") {
          handler()
        }
      })
      void tauriInvoke<{ registrationId?: number }>("desktop_tab_close_listen", { channel })
        .then((result) => {
          const id = typeof result?.registrationId === "number" ? result.registrationId : null
          if (!active) {
            if (id !== null) {
              void tauriInvoke("desktop_tab_close_unlisten", { registrationId: id }).catch(() => {})
            }
            return
          }
          registrationId = id
        })
        .catch(() => {
          // Older desktop binaries do not implement desktop_tab_close_listen.
        })

      return () => {
        active = false
        if (registrationId !== null) {
          const id = registrationId
          registrationId = null
          void tauriInvoke("desktop_tab_close_unlisten", { registrationId: id }).catch(() => {})
        }
      }
    },
  }
}

let sharedAdapter: DesktopWindowChromeAdapter | null = null

export function getSharedDesktopWindowChromeAdapter(): DesktopWindowChromeAdapter {
  if (!sharedAdapter) {
    sharedAdapter = createTauriDesktopChromeAdapter()
  }
  return sharedAdapter
}

const noopWindowActions: DesktopWindowActions = Object.freeze({
  minimize: async () => {},
  toggleMaximize: async () => {},
  close: async () => {},
  reportMaximizeButtonRect: () => {},
})

export function createStaticDesktopChromeAdapter(
  snapshot: DesktopChromeSnapshot,
  actions?: Partial<DesktopWindowActions>,
): DesktopWindowChromeAdapter {
  const mergedActions: DesktopWindowActions = Object.freeze({
    ...noopWindowActions,
    ...actions,
  })
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    windowActions: mergedActions,
    onNativeCloseTabRequest: () => () => {},
  }
}
