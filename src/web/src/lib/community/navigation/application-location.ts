import { isCommunityApplicationPath } from "./application-route"

type CommunityApplicationLocationSnapshot = {
  pathname: string
  href: string
}

const POST_PAINT_FALLBACK_MS = 50

const listeners = new Set<() => void>()
let attachedTarget: Pick<Window, "addEventListener" | "removeEventListener"> | null = null
let publishedSnapshot: CommunityApplicationLocationSnapshot | null = null
let hasPublishedSnapshot = false
let pendingFlush = false
let scheduledRafId: number | null = null
let scheduledTaskId: ReturnType<typeof setTimeout> | null = null
let scheduledFallbackId: ReturnType<typeof setTimeout> | null = null

function readWindowLocation(): CommunityApplicationLocationSnapshot | null {
  if (typeof window === "undefined") return null
  const location = window.location
  if (!location || typeof location.pathname !== "string") return null
  const pathname = location.pathname
  if (!isCommunityApplicationPath(pathname)) return null
  const rawSearch = typeof location.search === "string" ? location.search : ""
  const search = rawSearch ? new URLSearchParams(rawSearch).toString() : ""
  return {
    pathname,
    href: search ? `${pathname}?${search}` : pathname,
  }
}

function getCurrentSnapshot(): CommunityApplicationLocationSnapshot | null {
  return hasPublishedSnapshot ? publishedSnapshot : readWindowLocation()
}

function cancelScheduledFlush(): void {
  pendingFlush = false
  if (scheduledRafId !== null) {
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(scheduledRafId)
    scheduledRafId = null
  }
  if (scheduledTaskId !== null) {
    clearTimeout(scheduledTaskId)
    scheduledTaskId = null
  }
  if (scheduledFallbackId !== null) {
    clearTimeout(scheduledFallbackId)
    scheduledFallbackId = null
  }
}

function schedulePostPaintPublish(): void {
  if (pendingFlush || listeners.size === 0) return
  pendingFlush = true
  const flush = () => {
    notifyCommunityApplicationLocation()
  }
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden"
  if (hidden || typeof requestAnimationFrame !== "function") {
    scheduledTaskId = setTimeout(flush, 0)
    return
  }
  scheduledFallbackId = setTimeout(flush, POST_PAINT_FALLBACK_MS)
  scheduledRafId = requestAnimationFrame(() => {
    scheduledRafId = null
    scheduledTaskId = setTimeout(flush, 0)
  })
}

export function readCommunityApplicationPathname(): string | null {
  return getCurrentSnapshot()?.pathname ?? null
}

export function readCommunityApplicationHref(): string | null {
  return getCurrentSnapshot()?.href ?? null
}

export function notifyCommunityApplicationLocation(): void {
  cancelScheduledFlush()
  const next = readWindowLocation()
  if (hasPublishedSnapshot) {
    publishedSnapshot = next
  }
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

export function subscribeCommunityApplicationLocation(listener: () => void): () => void {
  if (!hasPublishedSnapshot) {
    publishedSnapshot = readWindowLocation()
    hasPublishedSnapshot = true
  }
  listeners.add(listener)
  if (attachedTarget === null && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    attachedTarget = window
    attachedTarget.addEventListener("popstate", notifyCommunityApplicationLocation)
  }
  return () => {
    if (!listeners.delete(listener)) return
    if (listeners.size === 0) {
      cancelScheduledFlush()
      publishedSnapshot = null
      hasPublishedSnapshot = false
      if (attachedTarget !== null) {
        attachedTarget.removeEventListener("popstate", notifyCommunityApplicationLocation)
        attachedTarget = null
      }
    }
  }
}

export function commitCommunityApplicationHistory(method: "push" | "replace", href: string): void {
  window.history[method === "push" ? "pushState" : "replaceState"](null, "", href)
  schedulePostPaintPublish()
}
