"use client"

import { useCallback, useSyncExternalStore, type RefObject } from "react"
import { isDarkShareTheme } from "@/lib/community/media/share-sticker-frame"

export type ShareStickerFrameSize = Readonly<{
  width: number
  height: number
  dark: boolean
}>

const DEFAULT_SHARE_STICKER_FRAME_SIZE: ShareStickerFrameSize = {
  width: 560,
  height: 220,
  dark: false,
}

const snapshotCache = new WeakMap<HTMLDivElement, ShareStickerFrameSize>()

function readDeclaredWidth(node: HTMLDivElement): number {
  const attr = Number.parseFloat(node.dataset.shareCardWidth ?? "")
  if (Number.isFinite(attr) && attr > 0) return attr
  const inline = Number.parseFloat(node.style.width)
  return node.style.width.endsWith("px") && Number.isFinite(inline) && inline > 0 ? inline : 0
}

function readShareStickerFrameSize(node: HTMLDivElement | null): ShareStickerFrameSize {
  if (!node) return DEFAULT_SHARE_STICKER_FRAME_SIZE
  const rawWidth = node.offsetWidth || readDeclaredWidth(node) || node.getBoundingClientRect().width
  const width = Math.max(80, Math.ceil(rawWidth))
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
