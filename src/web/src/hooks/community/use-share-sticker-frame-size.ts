"use client"

import { useCallback, useSyncExternalStore, type RefObject } from "react"
import { isDarkShareTheme } from "@/lib/community/share-sticker-frame"

export type ShareStickerFrameSize = Readonly<{
  width: number
  height: number
  dark: boolean
}>

const DEFAULT_SHARE_STICKER_FRAME_SIZE: ShareStickerFrameSize = {
  width: 640,
  height: 220,
  dark: false,
}

const snapshotCache = new WeakMap<HTMLDivElement, ShareStickerFrameSize>()

function readShareStickerFrameSize(node: HTMLDivElement | null): ShareStickerFrameSize {
  if (!node) return DEFAULT_SHARE_STICKER_FRAME_SIZE
  const width = Math.max(80, Math.ceil(node.offsetWidth || node.getBoundingClientRect().width))
  const height = Math.max(60, Math.ceil(Math.max(node.offsetHeight, node.scrollHeight)))
  const dark = isDarkShareTheme(node)
  const prev = snapshotCache.get(node)
  if (prev && prev.width === width && prev.height === height && prev.dark === dark) {
    return prev
  }
  const next: ShareStickerFrameSize = { width, height, dark }
  snapshotCache.set(node, next)
  return next
}

export function useShareStickerFrameSize(
  targetRef: RefObject<HTMLDivElement | null>,
): ShareStickerFrameSize {
  const subscribe = useCallback((onStoreChange: () => void) => {
    const node = targetRef.current
    if (!node) return () => {}
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onStoreChange) : null
    observer?.observe(node)
    window.addEventListener("resize", onStoreChange)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", onStoreChange)
    }
  }, [targetRef])

  const getSnapshot = useCallback(
    () => readShareStickerFrameSize(targetRef.current),
    [targetRef],
  )

  return useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => DEFAULT_SHARE_STICKER_FRAME_SIZE,
  )
}
