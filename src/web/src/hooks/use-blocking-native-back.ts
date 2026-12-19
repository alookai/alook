"use client"

import { useEffect } from "react"
import { isMobile } from "@alook/shared/mode"
import { useNativeBackOwner } from "@/components/ui/native-back-layer"

type NativeBackListener = { unregister: () => Promise<void> }
type TauriBackWindow = Window & {
  __TAURI__?: {
    app?: { onBackButtonPress?: (callback: () => void) => Promise<NativeBackListener> }
  }
}

const blockNativeBack = () => "blocked" as const
const noopBack = () => {}

export function useAndroidTauriBackListener(active: boolean, onBack: () => void): void {
  useEffect(() => {
    if (!active) return
    if (!isMobile() || !/android/i.test(navigator.userAgent)) return
    const app = (window as TauriBackWindow).__TAURI__?.app
    if (!app?.onBackButtonPress) return
    const register = app.onBackButtonPress.bind(app)
    const report = (error: unknown) => { console.error("Native Back listener failed", error) }
    const subscribe = () => {
      let subscribed = true
      let listener: NativeBackListener | undefined
      void register(() => {
        if (subscribed) onBack()
      }).then((registered) => {
        if (subscribed) listener = registered
        else void registered.unregister().catch(report)
      }).catch(report)
      return () => {
        if (!subscribed) return
        subscribed = false
        if (listener) void listener.unregister().catch(report)
      }
    }
    let stop = subscribe()
    const hide = () => { stop() }
    const show = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      stop()
      stop = subscribe()
    }
    window.addEventListener("pagehide", hide)
    window.addEventListener("pageshow", show)
    return () => {
      window.removeEventListener("pagehide", hide)
      window.removeEventListener("pageshow", show)
      stop()
    }
  }, [active, onBack])
}

export function useBlockingNativeBack(
  getElement: () => HTMLElement | null,
  active: boolean,
): void {
  useNativeBackOwner(getElement, blockNativeBack)
  useAndroidTauriBackListener(active, noopBack)
}
