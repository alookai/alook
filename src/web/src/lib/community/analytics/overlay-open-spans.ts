"use client"

import {
  claimPointerDownAnalyticsTimer,
  startAnalyticsTimer,
  startPointerDownAnalyticsTimer,
} from "@/lib/analytics-foundation"

type TaskDetailOpenSurface = "tasks_card" | "message_pill" | "task_detail"
type MediaPreviewSurface = "image_lightbox" | "attachment_sheet"
type OverlayKey = "task_detail" | MediaPreviewSurface
type OverlayLoader = { isLoaded: () => boolean; preload: () => void }

const loaders = new Map<OverlayKey, OverlayLoader>()

export function registerOverlayLoader(key: OverlayKey, loader: OverlayLoader): void {
  loaders.set(key, loader)
}

function startOverlayOpen(
  key: "task_detail.load" | "media_preview.open",
  surface: string,
  matchId: string,
  loader: OverlayLoader | undefined,
  pointerDown?: boolean,
): number {
  const loaded = loader?.isLoaded() ?? false
  const meta = { surface, target: loaded ? "warm" : "cold", coldChunk: !loaded, matchId }
  if (pointerDown) {
    loader?.preload()
    return startPointerDownAnalyticsTimer(key, key, meta)
  }
  return startAnalyticsTimer(key, key, { ...meta, preservePointerDown: true })
}

export function startTaskDetailOpen(
  messageId: string,
  opts?: { surface?: TaskDetailOpenSurface; pointerDown?: boolean },
): number {
  if (!opts?.pointerDown && !opts?.surface) {
    const pendingToken = claimPointerDownAnalyticsTimer("task_detail.load", messageId)
    if (pendingToken > 0) return pendingToken
  }
  return startOverlayOpen(
    "task_detail.load",
    opts?.surface ?? "task_detail",
    messageId,
    loaders.get("task_detail"),
    opts?.pointerDown,
  )
}

export function startMediaPreviewOpen(
  surface: MediaPreviewSurface,
  matchId: string,
  opts?: { pointerDown?: boolean; loader?: OverlayLoader },
): number {
  return startOverlayOpen(
    "media_preview.open",
    surface,
    matchId,
    opts?.loader ?? loaders.get(surface),
    opts?.pointerDown,
  )
}
