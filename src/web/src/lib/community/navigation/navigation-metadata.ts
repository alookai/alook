import { forumTagFromUrl, readForumTagSelection } from "../channels/forum-tag-selection"
import { noop, QueryObserver, type QueryClient } from "@tanstack/react-query"
import { conversationEntryOptions, type ConversationEntryResource } from "./conversation-entry"
import { isChannelMetadataTokenCurrent } from "./conversation-qualification"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { resolveCommunityModulePlan } from "./community-route"
import { parsePositiveSeqParam } from "../messages/messages"
import { systemNotificationHref } from "../notifications/system-notification-route"
import { isPrimaryUnmodifiedPointerDown, startPointerDownAnalyticsTimer } from "@/lib/perf/pointerdown-timer"

function isGroupDmSideThreadRow(
  registry: NonNullable<ReturnType<typeof getCommunityDbRegistry>>,
  channel: { type: string; serverId: string | null; parentChannelId?: string | null },
) {
  if (channel.type !== "thread" || channel.serverId !== null || !channel.parentChannelId) return false
  const parent = registry.collections.channels.get(channel.parentChannelId)
  return !parent || parent.type === "group_dm" || parent.type === "dm"
}

function cachedNavigationTarget(queryClient: QueryClient, href: string) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.accountId || !registry.runtime.lifecycle.get().active) return
  const main = resolveCommunityModulePlan(href).main
  if (main.kind !== "dm" && main.kind !== "server-conversation") return
  const channelId = main.kind === "dm" ? main.dmId : main.leafId
  const serverId = main.kind === "dm" ? null : main.serverId
  const channel = registry.collections.channels.get(channelId)
  const isDmRouteChannel = channel
    ? channel.type === "dm" || channel.type === "group_dm" || isGroupDmSideThreadRow(registry, channel)
    : false
  if (!channel || channel.pending || channel.archived || (channel.serverId ?? null) !== serverId
    || (main.kind === "dm") !== isDmRouteChannel
    || !registry.collections.channelMemberships.has(channelMembershipKey(channelId, registry.accountId, "access"))
    || registry.runtime.ws.actions.isChannelAccessRevoked(channelId, serverId, channel.parentChannelId ?? undefined)) return
  return { channelId, serverId }
}

export function cachedConversationNavigationHref(
  queryClient: QueryClient,
  viewerUserId: string,
  channelId: string,
  seq: number | null = null,
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (registry?.accountId !== viewerUserId || registry.sessionViewer() !== viewerUserId) return
  const channel = registry.collections.channels.get(channelId)
  if (!channel) return
  const isDirectRoute = channel.type === "dm" || channel.type === "group_dm" || isGroupDmSideThreadRow(registry, channel)
  const href = isDirectRoute && channel.serverId === null
    ? systemNotificationHref({ kind: "dm", channelId, seq })
    : !isDirectRoute && channel.serverId
      ? systemNotificationHref({ kind: "server", channelId, serverId: channel.serverId, seq })
      : undefined
  return href && cachedNavigationTarget(queryClient, href) ? href : undefined
}

export function prepareNavigationMetadata(queryClient: QueryClient, href: string) {
  const target = cachedNavigationTarget(queryClient, href)
  if (!target) return
  const { channelId, serverId } = target
  const search = new URL(href, "https://alook.test").searchParams
  const anchorSeq = parsePositiveSeqParam(search.get("seq")) ?? null
  const channel = getCommunityDbRegistry(queryClient)?.collections.channels.get(channelId)
  let tag: string | null = null
  if (channel?.type === "forum") {
    let stored = "All"
    try { if (typeof window !== "undefined") stored = readForumTagSelection(window.localStorage, channelId) } catch {}
    const selected = forumTagFromUrl(search.get("tag")) ?? stored
    tag = selected === "All" ? null : selected
  }
  const options = conversationEntryOptions(queryClient, { serverId, channelId, anchorSeq, tag })
  const existing = queryClient.getQueryCache().find<ConversationEntryResource>({ queryKey: options.queryKey, exact: true })
  if (existing?.isActive() && existing.state.data && isChannelMetadataTokenCurrent(existing.state.data.proof)) {
    return
  }
  const observer = new QueryObserver(queryClient, { ...options, enabled: false })
  const unsubscribe = observer.subscribe(noop)
  return queryClient.query({ ...options, select: undefined }).catch(noop).finally(unsubscribe)
}

function warmThreadNavigation(queryClient: QueryClient, threadId: string) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.accountId) return
  const href = cachedConversationNavigationHref(queryClient, registry.accountId, threadId)
  if (!href) return
  return prepareNavigationMetadata(queryClient, href)
}

export function threadWarmProps(
  registry: ReturnType<typeof getCommunityDbRegistry> | null | undefined,
  threadId: string,
  disabled = false,
) {
  const warm = () => {
    if (!disabled && registry) void warmThreadNavigation(registry.queryClient, threadId)
  }
  return {
    onPointerEnter: warm,
    onFocus: warm,
    onPointerDown: (event: {
      pointerType: string
      button?: number
      metaKey?: boolean
      ctrlKey?: boolean
      shiftKey?: boolean
      altKey?: boolean
      defaultPrevented?: boolean
    }) => {
      if (event.pointerType === "touch") warm()
      if (
        !disabled
        && isPrimaryUnmodifiedPointerDown({
          button: event.button ?? 0,
          metaKey: Boolean(event.metaKey),
          ctrlKey: Boolean(event.ctrlKey),
          shiftKey: Boolean(event.shiftKey),
          altKey: Boolean(event.altKey),
          defaultPrevented: Boolean(event.defaultPrevented),
        })
      ) {
        startPointerDownAnalyticsTimer("nav", "thread.open", { surface: "open", matchId: threadId })
      }
    },
  }
}
