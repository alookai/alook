"use client"

import {
  peekAnalyticsTimerToken,
  startAnalyticsTimer,
  startPointerDownAnalyticsTimer,
} from "@/lib/analytics-foundation"

export type TaskDetailOpenSurface = "tasks_card" | "message_pill" | "task_detail"
export type MediaPreviewSurface = "image_lightbox" | "attachment_sheet"

type OverlayKey = "task_detail" | MediaPreviewSurface

const overlayLoadedChecks = new Map<OverlayKey, () => boolean>()
const overlayPreloaders = new Map<OverlayKey, () => void>()

export function registerOverlaySpanHooks(
  key: OverlayKey,
  hooks: { isLoaded: () => boolean; preload: () => void },
): void {
  overlayLoadedChecks.set(key, hooks.isLoaded)
  overlayPreloaders.set(key, hooks.preload)
}

function isOverlayLoaded(key: OverlayKey): boolean {
  return overlayLoadedChecks.get(key)?.() ?? false
}

function preloadOverlay(key: OverlayKey): void {
  overlayPreloaders.get(key)?.()
}

function buildTaskDetailOpenMeta(
  messageId: string,
  surface: TaskDetailOpenSurface,
  hasCachedDetail = false,
) {
  return {
    surface,
    target: isOverlayLoaded("task_detail") && hasCachedDetail ? "warm" : "cold",
    matchId: messageId,
  }
}

export function startTaskDetailOpenPointerDownTimer(
  messageId: string,
  surface: Exclude<TaskDetailOpenSurface, "task_detail">,
  hasCachedDetail = false,
): number {
  preloadOverlay("task_detail")
  return startPointerDownAnalyticsTimer(
    "task_detail.load",
    "task_detail.load",
    buildTaskDetailOpenMeta(messageId, surface, hasCachedDetail),
  )
}

export function startTaskDetailOpenTimer(
  messageId: string,
  surface?: TaskDetailOpenSurface,
  hasCachedDetail = false,
): void {
  const hasPending = peekAnalyticsTimerToken("task_detail.load", messageId) > 0
  startAnalyticsTimer("task_detail.load", "task_detail.load", {
    ...(surface ? { surface } : hasPending ? {} : { surface: "task_detail" }),
    target: isOverlayLoaded("task_detail") && hasCachedDetail ? "warm" : "cold",
    matchId: messageId,
    preservePointerDown: true,
  })
}

function buildMediaPreviewMeta(surface: MediaPreviewSurface, matchId: string) {
  return {
    surface,
    target: isOverlayLoaded(surface) ? "warm" : "cold",
    matchId,
  }
}

export function startImageLightboxPointerDownTimer(matchId: string): number {
  preloadOverlay("image_lightbox")
  return startPointerDownAnalyticsTimer(
    "media_preview.open",
    "media_preview.open",
    buildMediaPreviewMeta("image_lightbox", matchId),
  )
}

export function startImageLightboxOpenTimer(matchId: string): void {
  startAnalyticsTimer("media_preview.open", "media_preview.open", {
    ...buildMediaPreviewMeta("image_lightbox", matchId),
    preservePointerDown: true,
  })
}

export function startAttachmentPreviewPointerDownTimer(matchId: string): number {
  preloadOverlay("attachment_sheet")
  return startPointerDownAnalyticsTimer(
    "media_preview.open",
    "media_preview.open",
    buildMediaPreviewMeta("attachment_sheet", matchId),
  )
}

export function startAttachmentPreviewOpenTimer(matchId: string): void {
  startAnalyticsTimer("media_preview.open", "media_preview.open", {
    ...buildMediaPreviewMeta("attachment_sheet", matchId),
    preservePointerDown: true,
  })
}
