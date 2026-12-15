import { isCommunityApplicationPath } from "./application-route"

const listeners = new Set<() => void>()
let attachedTarget: Pick<Window, "addEventListener" | "removeEventListener"> | null = null

export function readCommunityApplicationPathname(): string | null {
  if (typeof window === "undefined") return null
  const location = window.location
  if (!location || typeof location.pathname !== "string") return null
  return isCommunityApplicationPath(location.pathname) ? location.pathname : null
}

export function readCommunityApplicationHref(): string | null {
  const pathname = readCommunityApplicationPathname()
  if (pathname === null) return null
  const rawSearch = typeof window.location.search === "string" ? window.location.search : ""
  const search = rawSearch ? new URLSearchParams(rawSearch).toString() : ""
  return search ? `${pathname}?${search}` : pathname
}

export function notifyCommunityApplicationLocation(): void {
  for (const listener of Array.from(listeners)) {
    listener()
  }
}

export function subscribeCommunityApplicationLocation(listener: () => void): () => void {
  listeners.add(listener)
  if (attachedTarget === null && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    attachedTarget = window
    attachedTarget.addEventListener("popstate", notifyCommunityApplicationLocation)
  }
  return () => {
    if (!listeners.delete(listener)) return
    if (listeners.size === 0 && attachedTarget !== null) {
      attachedTarget.removeEventListener("popstate", notifyCommunityApplicationLocation)
      attachedTarget = null
    }
  }
}

export function commitCommunityApplicationHistory(method: "push" | "replace", href: string): void {
  window.history[method === "push" ? "pushState" : "replaceState"](null, "", href)
  notifyCommunityApplicationLocation()
}
