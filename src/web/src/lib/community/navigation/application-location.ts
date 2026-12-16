import { isCommunityApplicationPath } from "./application-route"

export type CommunityApplicationLocationSnapshot = {
  pathname: string
  href: string
}

const listeners = new Set<() => void>()
let attachedTarget: Pick<Window, "addEventListener" | "removeEventListener"> | null = null
let cachedSnapshot: CommunityApplicationLocationSnapshot | null = null
let hasSubscribedSnapshot = false

function snapshotsEqual(
  a: CommunityApplicationLocationSnapshot | null,
  b: CommunityApplicationLocationSnapshot | null,
): boolean {
  return a === b || (a !== null && b !== null && a.pathname === b.pathname && a.href === b.href)
}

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

function readStableWindowLocation(): CommunityApplicationLocationSnapshot | null {
  const next = readWindowLocation()
  if (snapshotsEqual(cachedSnapshot, next)) return cachedSnapshot
  cachedSnapshot = next
  return next
}

export function readCommunityApplicationLocationSnapshot(): CommunityApplicationLocationSnapshot | null {
  return hasSubscribedSnapshot ? cachedSnapshot : readStableWindowLocation()
}

export function readCommunityApplicationPathname(): string | null {
  return readCommunityApplicationLocationSnapshot()?.pathname ?? null
}

export function readCommunityApplicationHref(): string | null {
  return readCommunityApplicationLocationSnapshot()?.href ?? null
}

export function notifyCommunityApplicationLocation(): void {
  const next = readWindowLocation()
  if (snapshotsEqual(cachedSnapshot, next)) {
    return
  }
  cachedSnapshot = next
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

export function subscribeCommunityApplicationLocation(listener: () => void): () => void {
  if (!hasSubscribedSnapshot) {
    readStableWindowLocation()
    hasSubscribedSnapshot = true
  }
  listeners.add(listener)
  if (attachedTarget === null && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    attachedTarget = window
    attachedTarget.addEventListener("popstate", notifyCommunityApplicationLocation)
  }
  return () => {
    if (!listeners.delete(listener)) return
    if (listeners.size === 0) {
      hasSubscribedSnapshot = false
      cachedSnapshot = null
      if (attachedTarget !== null) {
        attachedTarget.removeEventListener("popstate", notifyCommunityApplicationLocation)
        attachedTarget = null
      }
    }
  }
}

export function commitCommunityApplicationHistory(method: "push" | "replace", href: string): void {
  window.history[method === "push" ? "pushState" : "replaceState"](null, "", href)
  notifyCommunityApplicationLocation()
}
