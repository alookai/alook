import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { getClientPlatform, isMobile } from "@alook/shared/mode"
import {
  hasNativeBackOwner,
  requestNativeBack,
  subscribeNativeBackOwners,
} from "@/components/ui/native-back-layer"
import { useAndroidTauriBackListener } from "@/hooks/use-blocking-native-back"

export const NATIVE_MOBILE_BACK_EVENT = "alook:native-back"

const isAndroidMobile = () =>
  typeof navigator !== "undefined" && isMobile() && /android/i.test(navigator.userAgent)

const dispatchNativeMobileBack = () => {
  window.dispatchEvent(new Event(NATIVE_MOBILE_BACK_EVENT, { cancelable: true }))
}

const subscribeNativeBackLayer = (callback: () => void) => (
  typeof document === "undefined" || !isAndroidMobile()
    ? () => {}
    : subscribeNativeBackOwners(document, callback)
)
const getNativeBackLayerSnapshot = () => (
  typeof document === "undefined" || !isAndroidMobile()
    ? false
    : hasNativeBackOwner(document)
)
const getServerNativeBackLayerSnapshot = () => false

export function useNativeMobileBack({
  dismissShellOverlay, hasShellOverlay = false, parentPath, replacePath,
}: {
  dismissShellOverlay: () => boolean
  hasShellOverlay?: boolean
  parentPath: string | null
  replacePath: (href: string) => void
}) {
  const actions = useRef({ dismissShellOverlay, parentPath, replacePath })
  const composing = useRef<EventTarget | null>(null)
  const hasNativeBackLayer = useSyncExternalStore(
    subscribeNativeBackLayer,
    getNativeBackLayerSnapshot,
    getServerNativeBackLayerSnapshot,
  )
  const shouldIntercept = parentPath !== null || hasShellOverlay || hasNativeBackLayer
  useLayoutEffect(() => {
    actions.current = { dismissShellOverlay, parentPath, replacePath }
  }, [dismissShellOverlay, parentPath, replacePath])
  useAndroidTauriBackListener(shouldIntercept, dispatchNativeMobileBack)
  useEffect(() => {
    if (getClientPlatform() === "desktop") return
    const start = (event: CompositionEvent) => { composing.current = event.target }
    const end = () => { composing.current = null }
    const onVisibility = () => { if (document.visibilityState === "hidden") end() }
    document.addEventListener("compositionstart", start)
    document.addEventListener("compositionend", end)
    document.addEventListener("focusout", end)
    window.addEventListener("blur", end, true)
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", end)
    return () => {
      end()
      document.removeEventListener("compositionstart", start)
      document.removeEventListener("compositionend", end)
      document.removeEventListener("focusout", end)
      window.removeEventListener("blur", end, true)
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", end)
    }
  }, [])
  useEffect(() => {
    const handleBack = (event: Event) => {
      if (!event.cancelable) return
      event.preventDefault()
      if (composing.current !== null && composing.current === document.activeElement) return
      const { dismissShellOverlay, parentPath, replacePath } = actions.current
      if (requestNativeBack(document) !== "none" || dismissShellOverlay()) return
      if (parentPath) replacePath(parentPath)
    }
    window.addEventListener(NATIVE_MOBILE_BACK_EVENT, handleBack)
    return () => window.removeEventListener(NATIVE_MOBILE_BACK_EVENT, handleBack)
  }, [])
}
