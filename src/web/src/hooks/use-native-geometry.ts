"use client"

import { useSyncExternalStore } from "react"

export type NativeGeometrySnapshot = Readonly<{
  top: number
  right: number
  bottom: number
  left: number
  viewportWidth: number
  viewportHeight: number
  caption: boolean
  zoom?: number
  windowHeight?: number
  windowBottom?: number
  chromeMode?: "integrated-left-controls" | "integrated-right-controls" | "native-frame-strip"
  leftInset?: number
  rightInset?: number
  isFullscreen?: boolean
  isMaximized?: boolean
  supportsSnapHover?: boolean
  maximizeButtonState?: "idle" | "hover" | "pressed"
}>

export type NativeGeometryState = Readonly<{
  status: "pending" | "ready" | "error"
  insets: NativeGeometrySnapshot | null
}>

type GeometryWindow = Window & {
  __alookNativeGeometry?: {
    getSnapshot: () => NativeGeometryState
    subscribe: (callback: () => void) => () => void
  }
}

const unknown: NativeGeometryState = Object.freeze({ status: "pending", insets: null })
const serverSnapshot = () => unknown
const snapshot = () => (window as GeometryWindow).__alookNativeGeometry?.getSnapshot() ?? unknown
const subscribe = (callback: () => void) => {
  let unsubscribe = (window as GeometryWindow).__alookNativeGeometry?.subscribe(callback)
  const ready = () => {
    unsubscribe?.()
    unsubscribe = (window as GeometryWindow).__alookNativeGeometry?.subscribe(callback)
    callback()
  }
  window.addEventListener("alook:geometry-ready", ready)
  return () => {
    window.removeEventListener("alook:geometry-ready", ready)
    unsubscribe?.()
  }
}

export function useNativeGeometry(): NativeGeometryState {
  return useSyncExternalStore(subscribe, snapshot, serverSnapshot)
}
