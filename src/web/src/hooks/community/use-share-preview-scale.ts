"use client"

import { useCallback, useSyncExternalStore } from "react"

export type SharePreviewScale = Readonly<{
  scale: number
  scaledWidth: number
  scaledHeight: number | null
}>

type CachedEntry = Readonly<{
  cardWidth: number
  value: SharePreviewScale
}>

const snapshotCache = new WeakMap<HTMLDivElement, CachedEntry>()
const fallbackCache = new Map<number, SharePreviewScale>()

function fallbackSnapshot(cardWidth: number): SharePreviewScale {
  let cached = fallbackCache.get(cardWidth)
  if (!cached) {
    cached = Object.freeze({ scale: 1, scaledWidth: cardWidth, scaledHeight: null })
    if (fallbackCache.size >= 32) fallbackCache.clear()
    fallbackCache.set(cardWidth, cached)
  }
  return cached
}

function readSharePreviewScale(
  stageNode: HTMLDivElement | null,
  cardNode: HTMLDivElement | null,
  cardWidth: number,
): SharePreviewScale {
  if (!stageNode) return fallbackSnapshot(cardWidth)
  const availableWidth = stageNode.clientWidth || stageNode.getBoundingClientRect().width
  const scale = availableWidth > 0 && cardWidth > availableWidth
    ? availableWidth / cardWidth
    : 1
  const scaledWidth = scale < 1 ? Math.floor(availableWidth) : cardWidth
  const rawCardHeight = cardNode
    ? Math.max(
        cardNode.offsetHeight,
        cardNode.scrollHeight,
        scale === 1 ? cardNode.getBoundingClientRect().height : 0,
      )
    : 0
  const scaledHeight = rawCardHeight > 0 ? Math.ceil(rawCardHeight * scale) : null
  const prev = snapshotCache.get(stageNode)
  if (
    prev
    && prev.cardWidth === cardWidth
    && prev.value.scale === scale
    && prev.value.scaledWidth === scaledWidth
    && prev.value.scaledHeight === scaledHeight
  ) {
    return prev.value
  }
  const value: SharePreviewScale = Object.freeze({ scale, scaledWidth, scaledHeight })
  snapshotCache.set(stageNode, { cardWidth, value })
  return value
}

export function useSharePreviewScale(
  stageNode: HTMLDivElement | null,
  cardNode: HTMLDivElement | null,
  cardWidth: number,
): SharePreviewScale {
  const subscribe = useCallback((onStoreChange: () => void) => {
    if (!stageNode && !cardNode) return () => {}
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onStoreChange) : null
    if (stageNode) observer?.observe(stageNode)
    if (cardNode) observer?.observe(cardNode)
    window.addEventListener("resize", onStoreChange)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", onStoreChange)
    }
  }, [stageNode, cardNode])

  const getSnapshot = useCallback(
    () => readSharePreviewScale(stageNode, cardNode, cardWidth),
    [stageNode, cardNode, cardWidth],
  )

  const getServerSnapshot = useCallback(
    () => fallbackSnapshot(cardWidth),
    [cardWidth],
  )

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}
