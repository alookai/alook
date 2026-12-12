import { createStore } from "@tanstack/store"
import { resolveCommunityModulePlan } from "./community-route"
import { setLastChannel } from "./last-channel"
import { BUSINESS_UPDATE_MARKER } from "../../service-worker/business-upgrade"
import {
  clearNavigationMemory,
  readNavigationMemory,
  writeNavigationMemory,
} from "./navigation-memory"

const PREFIX = "community:lastRoute:"
const RECENT_ROUTES_PREFIX = "community:recentRoutes:"
const MAX_RECENT_COMMUNITY_ROUTES = 20
export const COMMUNITY_COLD_ENTRY_FALLBACK = "/c/me/machines"

const activeRestoreByAccount = createStore<ReadonlyMap<string, string>>(new Map())

function setActiveRestore(accountId: string, destination?: string) {
  activeRestoreByAccount.setState((current) => {
    const next = new Map(current)
    if (destination) next.set(accountId, destination)
    else next.delete(accountId)
    return next
  })
}

export function lastCommunityRouteKey(accountId: string): string {
  return `${PREFIX}${encodeURIComponent(accountId)}`
}

export function recentCommunityRoutesKey(accountId: string): string {
  return `${RECENT_ROUTES_PREFIX}${encodeURIComponent(accountId)}`
}

export function getRecentCommunityRoutes(accountId: string): string[] {
  if (!accountId) return []
  const key = recentCommunityRoutesKey(accountId)
  const raw = readNavigationMemory(key)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const entry of parsed) {
      if (typeof entry !== "string") continue
      const canonical = canonicalCommunityLeafPathname(entry)
      if (!canonical || seen.has(canonical)) continue
      seen.add(canonical)
      out.push(canonical)
      if (out.length >= MAX_RECENT_COMMUNITY_ROUTES) break
    }
    return out
  } catch {
    return []
  }
}

export function recordRecentCommunityRoute(accountId: string, href: string): string[] {
  const canonical = canonicalCommunityLeafPathname(href)
  if (!accountId || !canonical) return []
  const current = getRecentCommunityRoutes(accountId)
  if (current[0] === canonical) return current
  const next = [canonical, ...current.filter((entry) => entry !== canonical)].slice(0, MAX_RECENT_COMMUNITY_ROUTES)
  writeNavigationMemory(recentCommunityRoutesKey(accountId), JSON.stringify(next))
  return next
}

export function canonicalCommunityLeafPathname(href: string): string | null {
  const pathname = href.split(/[?#]/, 1)[0] || "/"
  const plan = resolveCommunityModulePlan(pathname)

  if (plan.route === "me-friends") return "/c/me/friends"
  if (plan.route === "me-machines") return "/c/me/machines"
  if (plan.route === "me-privacy") return "/c/me/privacy"
  if (plan.route === "me-schedule") return "/c/me/schedule"
  if (plan.route === "me-bots") return "/c/me/bots"
  if (plan.route === "me-threads") return "/c/me/threads"
  if (plan.main.kind === "work-thread") {
    return `/c/me/threads/${encodeURIComponent(plan.main.channelId)}`
  }
  if (plan.main.kind === "dm") {
    return `/c/me/${encodeURIComponent(plan.main.dmId)}`
  }
  if (plan.main.kind === "server-conversation") {
    return `/c/channels/${encodeURIComponent(plan.main.serverId)}/${encodeURIComponent(plan.main.leafId)}`
  }
  return null
}

export function getLastCommunityRoute(accountId: string): string | null {
  if (!accountId) return null
  const key = lastCommunityRouteKey(accountId)
  const stored = readNavigationMemory(key)
  if (!stored) return null
  const canonical = canonicalCommunityLeafPathname(stored)
  if (!canonical) {
    clearNavigationMemory(key)
    return null
  }
  if (canonical !== stored) writeNavigationMemory(key, canonical)
  return canonical
}

export function commitLastCommunityRoute(accountId: string, href: string): string | null {
  const canonical = canonicalCommunityLeafPathname(href)
  if (!accountId || !canonical) return null
  writeNavigationMemory(lastCommunityRouteKey(accountId), canonical)
  recordRecentCommunityRoute(accountId, canonical)
  setActiveRestore(accountId)
  return canonical
}

export function commitCommunityChannelRoute(accountId: string, serverId: string | null, channelId: string) {
  const href = serverId === null
    ? `/c/me/${encodeURIComponent(channelId)}`
    : `/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(channelId)}`
  const canonical = commitLastCommunityRoute(accountId, href)
  if (canonical) setLastChannel(serverId ?? "me", channelId)
  return canonical
}

export function resolveCommunityColdEntryDestination({
  accountId,
  pathname,
  search,
  hash,
}: {
  accountId: string
  pathname: string
  search: string
  hash: string
}): string {
  if (accountId) setActiveRestore(accountId)
  const entrySearch = new URLSearchParams(search)
  entrySearch.delete(BUSINESS_UPDATE_MARKER)
  if (pathname !== "/c" || entrySearch.size !== 0 || hash !== "") {
    return COMMUNITY_COLD_ENTRY_FALLBACK
  }
  const destination = getLastCommunityRoute(accountId)
  if (!destination) return COMMUNITY_COLD_ENTRY_FALLBACK
  setActiveRestore(accountId, destination)
  return destination
}

export function consumeCommunityColdEntryFailure(accountId: string, href: string): boolean {
  const canonical = canonicalCommunityLeafPathname(href)
  if (!accountId || !canonical || activeRestoreByAccount.get().get(accountId) !== canonical) {
    return false
  }
  setActiveRestore(accountId)
  clearNavigationMemory(lastCommunityRouteKey(accountId))
  return true
}

export function retireCommunityColdEntryAttempt(accountId: string, href: string): boolean {
  const target = activeRestoreByAccount.get().get(accountId)
  if (!target) return false

  const pathname = href.split(/[?#]/, 1)[0] || "/"
  if (pathname === "/c" || canonicalCommunityLeafPathname(href) === target) {
    return false
  }

  setActiveRestore(accountId)
  return true
}

export function clearCommunityColdEntryAttempts(): void {
  activeRestoreByAccount.setState(() => new Map())
}
