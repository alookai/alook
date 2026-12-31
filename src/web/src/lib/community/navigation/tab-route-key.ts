import * as m from "#paraglide/messages"
import { resolveCommunityModulePlan } from "./community-route"

type BuiltInTabKind =
  | "channel"
  | "forum"
  | "post"
  | "thread"
  | "dm"
  | "home"

export type TabKind = BuiltInTabKind | (string & {})

export type TabRouteHints = {
  channelType?: "text" | "forum" | "thread" | "dm" | "group_dm"
  parentChannelType?: "text" | "forum" | "dm" | "group_dm"
}

type TabRouteEntity =
  | { type: "server-channel"; serverId: string; channelId: string }
  | { type: "server-root"; serverId: string }
  | { type: "dm"; dmId: string }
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
      defaultTitle: m.tools_mcp_server_trigger(),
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
      defaultTitle: kind === "forum"
        ? m.community_settings_channel_type_forum()
        : kind === "post"
          ? m.community_shell_inbox_post_fallback()
          : kind === "thread"
            ? m.home_demo_thread_title()
            : m.community_onboarding_privacy_channel_label(),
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
      defaultTitle: kind === "thread"
        ? m.home_demo_thread_title()
        : m.community_shell_tabs_direct_message(),
      entity: { type: "dm", dmId },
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

type HomeRouteSpec = {
  routeKey: string
  defaultTitle: string
  section: Extract<TabRouteEntity, { type: "home" }>["section"]
  allowedParams?: readonly string[]
}

function homeRouteSpec(
  routeKey: string,
  getDefaultTitle: () => string,
  section: HomeRouteSpec["section"],
  allowedParams?: readonly string[],
): HomeRouteSpec {
  return {
    routeKey,
    get defaultTitle() { return getDefaultTitle() },
    section,
    ...(allowedParams ? { allowedParams } : {}),
  }
}

const HOME_ROUTE_SPECS: Partial<Record<ReturnType<typeof resolveCommunityModulePlan>["route"], HomeRouteSpec>> = {
  "me-friends": homeRouteSpec("/c/me/friends", () => m.community_social_friends_tab(), "friends", ["tab"]),
  "me-machines": homeRouteSpec("/c/me/machines", () => m.home_preview_machines_heading(), "machines"),
  "me-bots": homeRouteSpec("/c/me/bots", () => m.community_shell_rail_bots(), "bots", ["machineId"]),
  "me-privacy": homeRouteSpec(
    "/c/me/privacy",
    () => m.community_bots_privacy_heading(),
    "privacy",
    ["tab", "bot", "filter", "server"],
  ),
  "me-schedule": homeRouteSpec("/c/me/schedule", () => m.community_schedule_heading(), "schedule"),
  "me-root": homeRouteSpec("/c/me", () => m.seo_home_breadcrumb(), "root"),
}

function createBuiltInDescriptor(
  kind: BuiltInTabKind,
  getDefaultTitle: () => string,
  supportsAnchorSeq: boolean,
): TabKindDescriptor {
  return {
    kind,
    priority: 0,
    get defaultTitle() { return getDefaultTitle() },
    supportsAnchorSeq,
    match: (pathname, search, hints) => {
      const target = matchBuiltInCommunityRoute(pathname, search, hints)
      return target && target.kind === kind ? target : null
    },
  }
}

const BUILT_IN_DESCRIPTORS: readonly TabKindDescriptor[] = [
  createBuiltInDescriptor("channel", () => m.community_onboarding_privacy_channel_label(), true),
  createBuiltInDescriptor("forum", () => m.community_settings_channel_type_forum(), false),
  createBuiltInDescriptor("post", () => m.community_shell_inbox_post_fallback(), true),
  createBuiltInDescriptor("thread", () => m.home_demo_thread_title(), true),
  createBuiltInDescriptor("dm", () => m.community_shell_tabs_direct_message(), true),
  createBuiltInDescriptor("home", () => m.seo_home_breadcrumb(), false),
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
