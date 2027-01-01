import { queries, type Database } from "@alook/shared/db"
import type { CommunityWsEvent } from "@alook/shared"
import type { ChannelAccessCache } from "./ws-durable/channel-access-cache"

type AccessKind = "channel" | "child-create" | "child-update" | "channel-create" | "mention" | "notification" | "control"

export const communityContentAccessKinds = {
  "community:message.create": "channel",
  "community:message.updated": "channel",
  "community:message.delete": "channel",
  "community:reaction.add": "channel",
  "community:reaction.remove": "channel",
  "community:pin.add": "channel",
  "community:pin.remove": "channel",
  "community:bot_follow.update": "channel",
  "community:bot_task.update": "channel",
  "community:typing.start": "channel",
  "community:typing.stop": "channel",
  "community:channel.child_create": "child-create",
  "community:channel.child_update": "child-update",
  "community:channel.create": "channel-create",
  "community:channel.update": "channel",
  "community:unread.bump": "notification",
  "community:mention.create": "mention",
  "community:channel.delete": "control",
  "community:member.leave": "control",
  "community:server.delete": "control",
  "community:channel.membership.change": "control",
  "community:channel.poster.change": "channel",
  "community:channel.permission.change": "control",
  "community:member.join": "control",
  "community:server.update": "control",
  "community:server_rail.changed": "control",
  "community:channel.reorder": "control",
  "community:category.create": "control",
  "community:category.update": "control",
  "community:category.delete": "control",
  "community:category.reorder": "control",
  "community:member.update": "control",
  "community:invite.create": "control",
  "community:friend.request": "control",
  "community:friend.accept": "control",
  "community:friend.reject": "control",
  "community:friend.remove": "control",
  "community:friend.block": "control",
  "community:friend.unblock": "control",
  "community:message_mark.changed": "control",
  "community:read_state.advanced": "control",
  "community:inbox.changed": "control",
  "community:presence.update": "control",
  "community:presence.snapshot": "control",
  "community:status.update": "control",
  "community:identity.update": "control",
  "community:profile.update": "control",
  "community:machine.created": "control",
  "community:machine.status": "control",
  "community:machine.updated": "control",
  "community:runtime.models": "control",
  "community:bot.pii": "control",
  "community:machine_accounts": "control",
  "community:bot.im_status": "control",
  "community:machine.removed": "control",
  "community:machine.quota_updated": "control",
  "community:machine.update_status": "control",
  "community:bot.model_changed": "control",
  "community:bot.audit_event": "control",
  "community:bot.runtime_snapshot": "control",
  "community:bot.runtime_update": "control",
  "community:bot.context_usage": "control",
  "community:schedule.changed": "control",
  "community:owner.security_blocks_snapshot": "control",
  "community:owner.security_block": "control",
  "community:owner.security_blocks_cleared": "control",
  "community:owner.security_changed": "control",
  "community:user.feedback_reply": "control",
  "community:channel_pin.changed": "control",
} as const satisfies Record<CommunityWsEvent["type"], AccessKind>

type Scope = { id: string; serverId?: string | null; parentChannelId?: string }

async function resolveEventScopes(
  db: Database,
  targetUserId: string,
  event: CommunityWsEvent,
): Promise<Scope[] | "deny"> {
  const kind = communityContentAccessKinds[event.type]
  if (kind === "control") return []
  switch (event.type) {
    case "community:mention.create": {
      if (event.userId !== targetUserId) return "deny"
      const id = event.channelId ?? await queries.communityChannel.getReadableMessageChannelId(
        db, targetUserId, event.messageId,
      )
      return id ? [{ id }] : "deny"
    }
    case "community:unread.bump":
      if (event.userId !== targetUserId) return "deny"
      return [{ id: event.channelId, serverId: event.serverId }]
    case "community:channel.child_create":
      return [{ id: event.parentChannelId }, { id: event.channel.id, parentChannelId: event.parentChannelId }]
    case "community:channel.child_update":
      return [{ id: event.parentChannelId }, { id: event.channelId, parentChannelId: event.parentChannelId }]
    case "community:channel.create":
      return [{ id: event.channel.id, serverId: event.serverId }]
    case "community:message.create":
      return [{ id: event.channelId, serverId: event.serverId, parentChannelId: event.parentChannelId }]
    case "community:channel.update":
    case "community:channel.poster.change":
      return [{ id: event.channelId, serverId: event.serverId }]
    case "community:message.delete":
      return [{
        id: event.channelId,
        ...(event.serverId !== undefined ? { serverId: event.serverId } : {}),
        ...(event.parentChannelId !== undefined ? { parentChannelId: event.parentChannelId } : {}),
      }]
    case "community:bot_follow.update":
      // Pure ID-only unfollow teardown (no bot profile metadata) must bypass
      // channel readability so post-revocation cleanup reaches the owner.
      return event.state === "unfollowed" && event.bot === undefined
        ? []
        : [{ id: event.channelId }]
    case "community:bot_task.update":
      // Pure ID-only done/sync signals contain zero notes/titles and must
      // bypass channel readability so post-revocation cleanup reaches the owner.
      return event.state === "done" || event.state === "sync"
        ? []
        : [{ id: event.channelId }]
    case "community:message.updated":
    case "community:reaction.add":
    case "community:reaction.remove":
    case "community:pin.add":
    case "community:pin.remove":
    case "community:typing.start":
    case "community:typing.stop":
      return [{ id: event.channelId }]
    default:
      return "deny"
  }
}

export async function filterDeliverableCommunityContent(
  db: Database,
  targetUserId: string,
  events: readonly CommunityWsEvent[],
  cache?: ChannelAccessCache,
): Promise<boolean[]> {
  const perEvent: Array<Scope[] | "deny"> = []
  const uniqueScopeIds = new Set<string>()
  for (const event of events) {
    const resolved = await resolveEventScopes(db, targetUserId, event)
    perEvent.push(resolved)
    if (resolved !== "deny") {
      for (const scope of resolved) uniqueScopeIds.add(scope.id)
    }
  }
  if (uniqueScopeIds.size === 0) {
    return perEvent.map((resolved) => resolved !== "deny")
  }
  const now = Date.now()
  const readable = new Map<string, { serverId: string | null; parentChannelId: string | null }>()
  const missingIds: string[] = []
  for (const id of uniqueScopeIds) {
    const cached = cache?.getReadable(targetUserId, id, now)
    if (cached) readable.set(id, cached)
    else missingIds.push(id)
  }
  if (missingIds.length > 0) {
    const rows = await queries.communityChannel.listReadableChannelsForUser(db, targetUserId, missingIds)
    cache?.setReadable(targetUserId, rows, now)
    for (const row of rows) {
      readable.set(row.id, { serverId: row.serverId, parentChannelId: row.parentChannelId })
    }
  }
  return perEvent.map((resolved) => {
    if (resolved === "deny") return false
    return resolved.every((scope) => {
      const row = readable.get(scope.id)
      return row !== undefined
        && (scope.serverId === undefined || row.serverId === scope.serverId)
        && (scope.parentChannelId === undefined || row.parentChannelId === scope.parentChannelId)
    })
  })
}

export async function canDeliverCommunityContent(
  db: Database,
  targetUserId: string,
  events: readonly CommunityWsEvent[],
  cache?: ChannelAccessCache,
): Promise<boolean> {
  const allowed = await filterDeliverableCommunityContent(db, targetUserId, events, cache)
  return allowed.every(Boolean)
}
