import { withAuth } from "@/lib/middleware/auth-policy"
import { flattenError } from "zod"
import { NextResponse, type NextRequest } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { CommunityAgentInboxPullRequestSchema } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { log } from "@/lib/logger"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { applyBotAckCursors, mergeAckCursorResults } from "@/lib/community/server/bot-inbox-ack.server"

const MAX_PULL = 200

/**
 * Bot-only, self-scoped unread fetch. Read-only by default; when `ackCursors`
 * or `ackPulled: true` are supplied, read-state updates are applied with
 * per-cursor transient error isolation so pulled messages are never lost.
 */
export const POST = withAuth(communityActorPolicy({ allowInactiveBot: true }), async (req: NextRequest, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  const { userId: botUserId, isActive } = gate.bot

  // Inactive bots have no inbox surface at all. Gate before visibility,
  // unread, mark, attachment, or hydration work so an inactive daemon cannot
  // observe or consume backlog through the REST door. Runner auth already read
  // this binding flag, so the polling hot path does not pay a duplicate D1 read.
  if (!isActive) {
    return NextResponse.json({ messages: [], hasMore: false, markedCount: 0 })
  }

  const db = getPrimaryDb(ctx.env.DB)

  // Body is optional (`InboxPullRequest = { max? }`) — an empty/missing body is
  // equivalent to `{}`, not a 400. Only a body that parses to JSON but fails
  // schema validation (e.g. `max` out of range) is rejected.
  let raw: unknown = {}
  try {
    const text = await req.text()
    if (text) raw = JSON.parse(text)
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const parsed = CommunityAgentInboxPullRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid payload", details: flattenError(parsed.error) }, { status: 400 })
  }
  const max = Math.min(parsed.data.max ?? MAX_PULL, MAX_PULL)
  const preAckCursors = parsed.data.ackCursors ?? []
  const ackPulled = parsed.data.ackPulled === true
  const shouldReturnAckResult = preAckCursors.length > 0 || ackPulled

  const preAckResult = preAckCursors.length > 0
    ? await applyBotAckCursors(db, botUserId, preAckCursors, { isolateTransientErrors: true })
    : null

  const [anchorScope, notificationSettings] = await Promise.all([
    withD1Retry(
      () => queries.communityAgentInbox.listAccessVisibleAnchorScopeForUser(db, botUserId),
      { route: "community/users/me/inbox/pull:visibility" },
    ),
    withD1Retry(
      () => queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
        db,
        botUserId,
        { includeServerDefaults: true },
      ),
      { route: "community/users/me/inbox/pull:notification-settings" },
    ),
  ])
  const resolvedChannels: NonNullable<
    Parameters<typeof queries.communityAgentInbox.listUnreadMessagesForAgent>[2]["resolvedChannels"]
  > = new Map()
  const markedCountPromise = withD1Retry(
    () => queries.communityMessageMark.countMarksForUser(
      db,
      botUserId,
      { visibleAnchorChannelIds: anchorScope.anchorChannelIds },
    ),
    { route: "community/users/me/inbox/pull:count-marks" },
  ).catch((err: unknown) => {
    log.warn("community_inbox_marked_count_failed", {
      botUserId,
      err: err instanceof Error ? err.message : String(err),
    })
    return 0
  })
  const [rows, markedCount] = await Promise.all([
    withD1Retry(
      () => queries.communityAgentInbox.listUnreadMessagesForAgent(
        db,
        botUserId,
        { max: max + 1, anchorScope, settings: notificationSettings, resolvedChannels },
      ),
      { route: "community/users/me/inbox/pull:list-unread" },
    ),
    markedCountPromise,
  ])
  const hasMore = rows.length > max
  const page = hasMore ? rows.slice(0, max) : rows
  if (page.length === 0) {
    const mergedAck = shouldReturnAckResult ? mergeAckCursorResults(preAckResult) : null
    return NextResponse.json({
      messages: [],
      hasMore: false,
      markedCount,
      ...(mergedAck ? { ackApplied: mergedAck.applied, ackFailed: mergedAck.failed } : {}),
    })
  }

  // Batch-fetch attachments in parallel with message scope/author/reply hydration
  // so attachment lookup adds zero serial D1 RTTs on the hot path.
  const messageIds = page.map((r) => r.id)
  const attachmentsByMessageIdPromise = withD1Retry(
    () => queries.communityAttachment.listByMessageIds(db, messageIds),
    { route: "community/users/me/inbox/pull:attachments" },
  ).then((attachmentRows) => {
    const map = new Map<string, Array<{ id: string; filename: string; contentType: string | null; size: number | null }>>()
    for (const a of attachmentRows) {
      if (!a.messageId) continue
      const list = map.get(a.messageId) ?? []
      list.push({ id: a.id, filename: a.filename, contentType: a.contentType, size: a.size })
      map.set(a.messageId, list)
    }
    return map
  })

  const messages = await withD1Retry(
    () => queries.communityAgentInbox.toAgentMessages(
      db,
      page,
      botUserId,
      attachmentsByMessageIdPromise,
      { prefetchedChannels: resolvedChannels },
    ),
    { route: "community/users/me/inbox/pull:hydrate" },
  )
  const ackCursorByChannelId = new Map<string, { channel: string; channelId: string; seq: number }>()
  for (let i = 0; i < page.length && i < messages.length; i += 1) {
    const row = page[i]
    const msg = messages[i]
    if (!row?.channelId || !msg?.channel || typeof row.seq !== "number" || row.seq < 1) continue
    const existing = ackCursorByChannelId.get(row.channelId)
    if (!existing || row.seq > existing.seq) {
      ackCursorByChannelId.set(row.channelId, {
        channel: msg.channel,
        channelId: row.channelId,
        seq: row.seq,
      })
    }
  }
  const ackCursors = [...ackCursorByChannelId.values()]
  const postAckResult = ackPulled && ackCursors.length > 0
    ? await applyBotAckCursors(db, botUserId, ackCursors, { isolateTransientErrors: true })
    : null
  const mergedAck = shouldReturnAckResult ? mergeAckCursorResults(preAckResult, postAckResult) : null
  return NextResponse.json({
    messages,
    hasMore,
    markedCount,
    ...(ackCursors.length > 0 ? { ackCursors } : {}),
    ...(mergedAck ? { ackApplied: mergedAck.applied, ackFailed: mergedAck.failed } : {}),
  })
})
