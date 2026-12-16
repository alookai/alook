import { resolveCommunityModulePlan } from "./community-route"

type BuiltInTabKind =
  | "channel"
  | "forum"
  | "post"
  | "thread"
  | "work"
  | "dm"
  | "home"

export type TabKind = BuiltInTabKind | (string & {})

export type TabRouteHints = {
  channelType?: "text" | "forum" | "thread" | "dm" | "group_dm" | "work_thread"
  parentChannelType?: "text" | "forum" | "dm" | "group_dm"
}

type TabRouteEntity =
  | { type: "server-channel"; serverId: string; channelId: string }
  | { type: "server-root"; serverId: string }
  | { type: "dm"; dmId: string }
  | { type: "work-thread"; channelId: string }
  | { type: "work-home" }
  | { type: "home"; section: "root" | "friends" | "machines" | "bots" | "privacy" | "schedule" }
  | { type: "custom"; id: string }

export type NormalizedTabTarget = {
  routeKey: string
  href: string
  kind: TabKind
  ephemeral: boolean
  supportsAnchorSeq: boolean
  defaultTitle: string
  entity: TabRouteEntity
}

export type TabKindDescriptor = {
  kind: TabKind
  priority?: number
  defaultTitle: string
  supportsAnchorSeq: boolean
  match: (pathname: string, search: string, hints?: TabRouteHints) => NormalizedTabTarget | null
}

export interface TabKindRegistry {
  register(descriptor: TabKindDescriptor): () => void
  normalize(pathname: string, search?: string, hints?: TabRouteHints): NormalizedTabTarget | null
  resolveKind(routeKey: string, hints?: TabRouteHints): TabKind
  getDescriptor(kind: TabKind): TabKindDescriptor | undefined
}

const WORK_DRAFT_TAB_CHANNEL_ID = "new"
export const WORK_DRAFT_TAB_ROUTE_KEY = `/c/me/threads/${WORK_DRAFT_TAB_CHANNEL_ID}`

function splitPathnameAndSearch(inputPathname: string, inputSearch?: string): { pathname: string; search: string } {
  const hashIdx = inputPathname.indexOf("#")
  const noHash = hashIdx === -1 ? inputPathname : inputPathname.slice(0, hashIdx)
  const queryIdx = noHash.indexOf("?")
  const pathname = queryIdx === -1 ? noHash : noHash.slice(0, queryIdx)
  const embeddedSearch = queryIdx === -1 ? "" : noHash.slice(queryIdx + 1)
  const rawSearch = inputSearch !== undefined ? inputSearch : embeddedSearch
  const cleanSearch = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch
  const searchHashIdx = cleanSearch.indexOf("#")
  return {
    pathname: pathname || "/",
    search: searchHashIdx === -1 ? cleanSearch : cleanSearch.slice(0, searchHashIdx),
  }
}

function buildAllowedHref(routeKey: string, rawSearch: string, allowedParams: readonly string[]): string {
  if (!rawSearch || allowedParams.length === 0) return routeKey
  const incoming = new URLSearchParams(rawSearch)
  const kept = new URLSearchParams()
  for (const key of allowedParams) {
    const values = incoming.getAll(key)
    for (const value of values) {
      if (value.length > 0) kept.append(key, value)
    }
  }
  kept.sort()
  const serialized = kept.toString()
  return serialized ? `${routeKey}?${serialized}` : routeKey
}

function resolveServerConversationKind(hints?: TabRouteHints): BuiltInTabKind {
  if (hints?.channelType === "forum") return "forum"
  if (hints?.channelType === "thread") {
    return hints.parentChannelType === "forum" ? "post" : "thread"
  }
  return "channel"
}

function matchBuiltInCommunityRoute(
  pathname: string,
  search: string,
  hints?: TabRouteHints,
): NormalizedTabTarget | null {
  const plan = resolveCommunityModulePlan(pathname)

  if (
    plan.route === "unknown"
    || plan.route === "community-root-redirect"
    || plan.route === "public-invite"
    || plan.route === "message-resolution"
  ) {
    return null
  }

  if (plan.route === "onboarding-preview") {
    const routeKey = "/c/me/machines"
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search || "onboarding-preview=1", ["onboarding-preview"]),
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Machines",
      entity: { type: "home", section: "machines" },
    }
  }

  if (plan.route === "server-root" || plan.route === "server-settings-redirect") {
    const serverId = plan.main.kind === "server-landing" ? plan.main.serverId : ""
    if (!serverId) return null
    const routeKey = `/c/channels/${encodeURIComponent(serverId)}`
    return {
      routeKey,
      href: routeKey,
      kind: "channel",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Server",
      entity: { type: "server-root", serverId },
    }
  }

  if (plan.main.kind === "server-conversation") {
    const { serverId, leafId } = plan.main
    const routeKey = `/c/channels/${encodeURIComponent(serverId)}/${encodeURIComponent(leafId)}`
    const kind = resolveServerConversationKind(hints)
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search, ["tag", "view"]),
      kind,
      ephemeral: false,
      supportsAnchorSeq: kind !== "forum",
      defaultTitle: kind === "forum" ? "Forum" : kind === "post" ? "Post" : kind === "thread" ? "Thread" : "Channel",
      entity: { type: "server-channel", serverId, channelId: leafId },
    }
  }

  if (plan.main.kind === "dm") {
    const { dmId } = plan.main
    const routeKey = `/c/me/${encodeURIComponent(dmId)}`
    const kind: BuiltInTabKind = hints?.channelType === "thread" ? "thread" : "dm"
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search, ["view"]),
      kind,
      ephemeral: false,
      supportsAnchorSeq: true,
      defaultTitle: kind === "thread" ? "Thread" : "Direct Message",
      entity: { type: "dm", dmId },
    }
  }

  if (plan.main.kind === "work-thread") {
    const { channelId } = plan.main
    const ephemeral = channelId === WORK_DRAFT_TAB_CHANNEL_ID
    const routeKey = `/c/me/threads/${encodeURIComponent(channelId)}`
    return {
      routeKey,
      href: routeKey,
      kind: "work",
      ephemeral,
      supportsAnchorSeq: false,
      defaultTitle: ephemeral ? "New Work Thread" : "Work Thread",
      entity: { type: "work-thread", channelId },
    }
  }

  if (plan.main.kind === "work-threads") {
    const routeKey = "/c/me/threads"
    return {
      routeKey,
      href: routeKey,
      kind: "work",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Work Threads",
      entity: { type: "work-home" },
    }
  }

  if (plan.route === "me-friends") {
    const routeKey = "/c/me/friends"
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search, ["tab"]),
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Friends",
      entity: { type: "home", section: "friends" },
    }
  }

  if (plan.route === "me-machines") {
    const routeKey = "/c/me/machines"
    return {
      routeKey,
      href: routeKey,
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Machines",
      entity: { type: "home", section: "machines" },
    }
  }

  if (plan.route === "me-bots") {
    const routeKey = "/c/me/bots"
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search, ["machineId"]),
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Bots",
      entity: { type: "home", section: "bots" },
    }
  }

  if (plan.route === "me-privacy") {
    const routeKey = "/c/me/privacy"
    return {
      routeKey,
      href: buildAllowedHref(routeKey, search, ["bot", "filter"]),
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Privacy",
      entity: { type: "home", section: "privacy" },
    }
  }

  if (plan.route === "me-schedule") {
    const routeKey = "/c/me/schedule"
    return {
      routeKey,
      href: routeKey,
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Schedule",
      entity: { type: "home", section: "schedule" },
    }
  }

  if (plan.route === "me-root") {
    const routeKey = "/c/me"
    return {
      routeKey,
      href: routeKey,
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: "Home",
      entity: { type: "home", section: "root" },
    }
  }

  return null
}

const BUILT_IN_DESCRIPTORS: readonly TabKindDescriptor[] = [
  {
    kind: "channel",
    priority: 0,
    defaultTitle: "Channel",
    supportsAnchorSeq: true,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "channel" ? target : null
    },
  },
  {
    kind: "forum",
    priority: 0,
    defaultTitle: "Forum",
    supportsAnchorSeq: false,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "forum" ? target : null
    },
  },
  {
    kind: "post",
    priority: 0,
    defaultTitle: "Post",
    supportsAnchorSeq: true,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "post" ? target : null
    },
  },
  {
    kind: "thread",
    priority: 0,
    defaultTitle: "Thread",
    supportsAnchorSeq: true,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "thread" ? target : null
    },
  },
  {
    kind: "work",
    priority: 0,
    defaultTitle: "Work Thread",
    supportsAnchorSeq: false,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "work" ? target : null
    },
  },
  {
    kind: "dm",
    priority: 0,
    defaultTitle: "Direct Message",
    supportsAnchorSeq: true,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "dm" ? target : null
    },
  },
  {
    kind: "home",
    priority: 0,
    defaultTitle: "Home",
    supportsAnchorSeq: false,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === "home" ? target : null
    },
  },
]

export function createTabKindRegistry(
  initialDescriptors: readonly TabKindDescriptor[] = BUILT_IN_DESCRIPTORS,
): TabKindRegistry {
  const descriptors = new Map<TabKind, TabKindDescriptor>()
  for (const descriptor of initialDescriptors) {
    descriptors.set(descriptor.kind, descriptor)
  }

  const orderedDescriptors = (): TabKindDescriptor[] =>
    [...descriptors.values()].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))

  return {
    register(descriptor) {
      descriptors.set(descriptor.kind, descriptor)
      return () => {
        if (descriptors.get(descriptor.kind) === descriptor) {
          descriptors.delete(descriptor.kind)
        }
      }
    },
    normalize(pathname, search, hints) {
      const parts = splitPathnameAndSearch(pathname, search)
      for (const descriptor of orderedDescriptors()) {
        const matched = descriptor.match(parts.pathname, parts.search, hints)
        if (matched) return matched
      }
      return null
    },
    resolveKind(routeKey, hints) {
      const matched = this.normalize(routeKey, "", hints)
      return matched?.kind ?? "home"
    },
    getDescriptor(kind) {
      return descriptors.get(kind)
    },
  }
}

export const defaultTabKindRegistry: TabKindRegistry = createTabKindRegistry()

export function normalizeTabRouteKey(
  pathname: string,
  search?: string,
  hints?: TabRouteHints,
  registry: TabKindRegistry = defaultTabKindRegistry,
): NormalizedTabTarget | null {
  return registry.normalize(pathname, search, hints)
}

export function resolveTabKind(
  routeKey: string,
  hints?: TabRouteHints,
  registry: TabKindRegistry = defaultTabKindRegistry,
): TabKind {
  return registry.resolveKind(routeKey, hints)
}
