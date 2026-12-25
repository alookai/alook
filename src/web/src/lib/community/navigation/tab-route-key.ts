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
    || plan.route === "legacy-work-redirect"
    || plan.route === "public-invite"
    || plan.route === "message-resolution"
  ) {
    return null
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

  const homeRoute = HOME_ROUTE_SPECS[plan.route]
  if (homeRoute) {
    return {
      routeKey: homeRoute.routeKey,
      href: homeRoute.allowedParams
        ? buildAllowedHref(homeRoute.routeKey, search, homeRoute.allowedParams)
        : homeRoute.routeKey,
      kind: "home",
      ephemeral: false,
      supportsAnchorSeq: false,
      defaultTitle: homeRoute.defaultTitle,
      entity: { type: "home", section: homeRoute.section },
    }
  }

  return null
}

const HOME_ROUTE_SPECS: Partial<
  Record<
    ReturnType<typeof resolveCommunityModulePlan>["route"],
    {
      routeKey: string
      defaultTitle: string
      section: Extract<TabRouteEntity, { type: "home" }>["section"]
      allowedParams?: readonly string[]
    }
  >
> = {
  "me-friends": { routeKey: "/c/me/friends", defaultTitle: "Friends", section: "friends", allowedParams: ["tab"] },
  "me-machines": { routeKey: "/c/me/machines", defaultTitle: "Machines", section: "machines" },
  "me-bots": { routeKey: "/c/me/bots", defaultTitle: "Bots", section: "bots", allowedParams: ["machineId"] },
  "me-privacy": { routeKey: "/c/me/privacy", defaultTitle: "Privacy", section: "privacy", allowedParams: ["bot", "filter"] },
  "me-schedule": { routeKey: "/c/me/schedule", defaultTitle: "Schedule", section: "schedule" },
  "me-root": { routeKey: "/c/me", defaultTitle: "Home", section: "root" },
}

function createBuiltInDescriptor(
  kind: BuiltInTabKind,
  defaultTitle: string,
  supportsAnchorSeq: boolean,
): TabKindDescriptor {
  return {
    kind,
    priority: 0,
    defaultTitle,
    supportsAnchorSeq,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === kind ? target : null
    },
  }
}

const BUILT_IN_DESCRIPTORS: readonly TabKindDescriptor[] = [
  createBuiltInDescriptor("channel", "Channel", true),
  createBuiltInDescriptor("forum", "Forum", false),
  createBuiltInDescriptor("post", "Post", true),
  createBuiltInDescriptor("thread", "Thread", true),
  createBuiltInDescriptor("work", "Work Thread", false),
  createBuiltInDescriptor("dm", "Direct Message", true),
  createBuiltInDescriptor("home", "Home", false),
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
