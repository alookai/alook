import {
  isStoredChannelType,
  MAX_MARK_NOTE_BYTES,
  messagePropertyCapabilities,
  WS_EVENTS,
  type BotTaskEventKind,
  type ChannelFollowSyncDelta,
  type MessagePropertyMutation,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { resolveAndAuthorize } from "@alook/shared/messaging-kernel"
import type { Context } from "hono"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe, buildBotFollowUpdateEvent, type ApiFanoutDeps } from "../../services/fanout"
import {
  listForumTagsForActor,
  listReactionsForActor,
  mutateForumTagsForActor,
  removeReactionForActor,
  setReactionForActor,
} from "../../services/message-properties"
import { resolveMessageRefForBot } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import {
  makeFanoutDeps,
  parseJsonBody,
  requireBotActor,
  tryGetExecutionCtx,
} from "../route-helpers"
import {
  authorizeBlockedByCandidates,
  BLOCKED_BY_HINT,
  deriveBotTaskMutation,
  executeBatchedMarkOp,
  HOLD_BY_HINT,
  lookupBlockedByHandleUsers,
  normalizeMarkNote,
  parseBlockedByHandles,
  parseStoredBlockedBy,
  resolveUserHandleMap,
  resolveUserIdsToHandles,
  type ParsedBlockedByHandle,
} from "./mark-blocked-by"

type PropertyType = MessagePropertyMutation["type"]
type BotProfileLoader = () => Promise<queries.communityBotFollow.FollowingBotPublicProfileRow | null>

type ParsedPropertyValue = {
  type: PropertyType
  value: unknown
  note?: unknown
  follow?: unknown
  blocked?: unknown
  blockedBy?: unknown
  hold?: unknown
  holdBy?: unknown
}

function parseProperty(
  raw: unknown,
): { ok: true; property: ParsedPropertyValue } | { ok: false; response: Response } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      response: Response.json({ error: "property must be an object" }, { status: 400 }),
    }
  }
  const property = raw as Partial<ParsedPropertyValue>
  if (property.type !== "tag" && property.type !== "emoji" && property.type !== "mark") {
    return {
      ok: false,
      response: Response.json({ error: "unknown property type" }, { status: 400 }),
    }
  }
  const keys = Object.keys(raw)
  const allowed = property.type === "mark" ? ["type", "value", "note", "follow", "blocked", "blockedBy", "hold", "holdBy"] : ["type", "value"]
  if (!keys.includes("value") || keys.some((key) => !allowed.includes(key))) {
    return {
      ok: false,
      response: Response.json({ error: "invalid property fields" }, { status: 400 }),
    }
  }
  return {
    ok: true,
    property: {
      type: property.type,
      value: property.value,
      ...(keys.includes("note") ? { note: property.note } : {}),
      ...(keys.includes("follow") ? { follow: property.follow } : {}),
      ...(keys.includes("blocked") ? { blocked: property.blocked } : {}),
      ...(keys.includes("blockedBy") ? { blockedBy: property.blockedBy } : {}),
      ...(keys.includes("hold") ? { hold: property.hold } : {}),
      ...(keys.includes("holdBy") ? { holdBy: property.holdBy } : {}),
    },
  }
}

function extractReturnedMark(row: unknown) {
  if (!row || typeof row !== "object" || !("following" in row) || !("updatedAt" in row)) return null
  return {
    following: Number(row.following) !== 0,
    blocked: "blocked" in row ? Number(row.blocked) !== 0 : false,
    blockedBy: "blockedBy" in row ? parseStoredBlockedBy(row.blockedBy) : [],
    hold: "hold" in row ? Number(row.hold) !== 0 : false,
    holdBy: "holdBy" in row ? parseStoredBlockedBy(row.holdBy) : [],
    note: "note" in row && typeof row.note === "string" ? row.note : null,
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : null,
  }
}

async function persistAndBroadcastBotTaskUpdate(
  c: Context<AppEnv>,
  db: Database,
  fanoutDeps: ApiFanoutDeps,
  input: {
    ownerUserId: string
    botId: string
    channelId: string
    messageId: string
    kind: BotTaskEventKind | null
    state: "running" | "blocked" | "done"
    note: string | null
    blockedBy?: readonly string[] | null
    at: string
  },
): Promise<void> {
  if (input.kind && typeof queries.communityBotTask?.appendBotTaskEvent === "function") {
    await withD1Retry(
      () => queries.communityBotTask.appendBotTaskEvent(db, {
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        channelId: input.channelId,
        messageId: input.messageId,
        kind: input.kind!,
        note: input.note,
        ...(input.blockedBy !== undefined ? { blockedBy: input.blockedBy } : {}),
        createdAt: input.at,
      }),
      { route: "community/messages/properties:bot-task-event" },
    )
  }
  // Intentional privacy & fanout boundary: only notify the mutating bot's owner.
  // Collaborating peer owners never receive push WS events for another user's bot
  // (preventing Hide-My-Bots inference on live WS frames); peers see updates on focus/refetch.
  const wsWork = broadcastToUserSafe(fanoutDeps, input.ownerUserId, {
    type: WS_EVENTS.BOT_TASK_UPDATE,
    botId: input.botId,
    channelId: input.channelId,
    messageId: input.messageId,
    state: input.state,
    updatedAt: input.at,
  }).catch(() => undefined)
  tryGetExecutionCtx(c)?.waitUntil(wsWork)
}

function hasExactMutationKeys(raw: unknown): raw is {
  channel: string
  seq: number
  property: unknown
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const keys = Object.keys(raw).sort()
  return (
    keys.length === 3
    && keys[0] === "channel"
    && keys[1] === "property"
    && keys[2] === "seq"
  )
}

async function resolveTarget(
  db: Database,
  userId: string,
  raw: unknown,
  opts?: { visibilityForUserId?: string | null; includeMarkForUserId?: string | null },
) {
  const target = await resolveMessageRefForBot(db, userId, raw, {
    requireSurfaceAccess: true,
    ...(opts?.visibilityForUserId ? { visibilityForUserId: opts.visibilityForUserId } : {}),
    ...(opts?.includeMarkForUserId ? { includeMarkForUserId: opts.includeMarkForUserId } : {}),
  })
  if (!target.ok) return target

  const channelType =
    target.channel?.type ?? (await queries.communityChannel.getChannelType(db, target.channelId))
  if (!isStoredChannelType(channelType)) {
    return { ok: false as const, status: 404, error: "message not found" }
  }
  return { ...target, channelType }
}

async function resolveMarkFollowScope(
  db: Database,
  target: {
    channelId: string
    messageId: string
    channelType: string
    channel?: {
      id: string
      type: string | null
      serverId: string | null
      parentChannelId: string | null
      parentMessageId: string | null
      parentChannelType?: string | null
    }
  },
  targetChannelRef: string,
  targetSeq: number,
): Promise<{
  channelId: string
  serverId: string | null
  channelRef: string
  forumOpenerMessageId: string | null
  openerRef: string | null
  inheritedParentMessageId?: string | null
}> {
  if (target.channelType === "forum") {
    const thread = await queries.communityChannel.getThreadChannelByParentMessage(
      db,
      target.channelId,
      target.messageId,
    )
    if (thread) {
      return {
        channelId: thread.id,
        serverId: thread.serverId ?? null,
        channelRef: `${targetChannelRef}/#${targetSeq}`,
        forumOpenerMessageId: target.messageId,
        openerRef: `${targetChannelRef}#${targetSeq}`,
      }
    }
    const forumChannel =
      target.channel ?? (await queries.communityChannel.getChannel(db, target.channelId))
    return {
      channelId: target.channelId,
      serverId: forumChannel?.serverId ?? null,
      channelRef: targetChannelRef,
      forumOpenerMessageId: null,
      openerRef: null,
    }
  }

  const channelRow =
    target.channel ?? (await queries.communityChannel.getChannel(db, target.channelId))
  let forumOpenerMessageId: string | null = null
  let openerRef: string | null = null
  let inheritedParentMessageId: string | null = null
  if (target.channelType === "thread" && channelRow?.parentChannelId && channelRow.parentMessageId) {
    const parentType =
      ("parentChannelType" in channelRow ? channelRow.parentChannelType : null)
      ?? (await queries.communityChannel.getChannelType(db, channelRow.parentChannelId))
    if (parentType === "forum") {
      forumOpenerMessageId = channelRow.parentMessageId
      openerRef = targetChannelRef.replace(/\/#(\d+)$/, "#$1")
    } else if (parentType === "text" || parentType === "group_dm") {
      inheritedParentMessageId = channelRow.parentMessageId
    }
  }
  return {
    channelId: target.channelId,
    serverId: channelRow?.serverId ?? null,
    channelRef: targetChannelRef,
    forumOpenerMessageId,
    openerRef,
    inheritedParentMessageId,
  }
}

function syncProjectedSideThreadFollow(
  fanoutDeps: ApiFanoutDeps,
  c: Context<AppEnv>,
  args: {
    botId: string
    ownerUserId: string
    parentChannelId: string
    parentChannelType: string
    messageId: string
    wasFollowingMessage: boolean
    isFollowingMessage: boolean
    loadBotProfile: BotProfileLoader
  },
): void {
  if ((args.parentChannelType !== "text" && args.parentChannelType !== "group_dm") || args.wasFollowingMessage === args.isFollowingMessage) return
  const { db } = fanoutDeps
  const work = (async () => {
    const childThread = await queries.communityChannel.getThreadChannelByParentMessage(db, args.parentChannelId, args.messageId)
    if (!childThread || childThread.archived !== 0) return
    const [hasDirect, visibleIds, currentMark, profile] = await Promise.all([
      queries.communityBotFollow.hasBotChannelFollow(db, { botId: args.botId, channelId: childThread.id }),
      queries.communityChannel.filterChannelVisibleUserIds(db, childThread.id, [args.botId, args.ownerUserId]),
      queries.communityMessageMark.getMessageMark(db, args.botId, args.messageId),
      args.isFollowingMessage ? args.loadBotProfile() : Promise.resolve(null),
    ])
    if (hasDirect || !visibleIds.has(args.ownerUserId)) return
    if (args.isFollowingMessage && (!visibleIds.has(args.botId) || !currentMark?.following)) return
    if (!args.isFollowingMessage && currentMark?.following) return
    await broadcastToUserSafe(
      fanoutDeps,
      args.ownerUserId,
      buildBotFollowUpdateEvent({
        channelId: childThread.id,
        serverId: childThread.serverId ?? null,
        botId: args.botId,
        state: args.isFollowingMessage ? "following" : "unfollowed",
        updatedAt: new Date().toISOString(),
        bot: profile,
      }),
    )
  })().catch(() => undefined)
  tryGetExecutionCtx(c)?.waitUntil(work)
}

async function syncMarkChannelFollow(
  fanoutDeps: ApiFanoutDeps,
  c: Context<AppEnv>,
  args: {
    botId: string
    ownerUserId: string
    scope: Awaited<ReturnType<typeof resolveMarkFollowScope>>
    resetBackoff: boolean
    loadBotProfile: BotProfileLoader
    prefetched?: Pick<Awaited<ReturnType<typeof executeBatchedMarkOp>>, "activeMarks" | "wasFollowing"> & {
      followAlreadyWritten?: boolean
      now: string
    }
  },
): Promise<ChannelFollowSyncDelta> {
  const { db } = fanoutDeps
  const [activeMarks, wasFollowing] = args.prefetched
    ? [args.prefetched.activeMarks, args.prefetched.wasFollowing]
    : await Promise.all([
        queries.communityMessageMark.listFollowingMarksForUserInChannel(db, {
          userId: args.botId,
          channelId: args.scope.channelId,
          forumOpenerMessageId: args.scope.forumOpenerMessageId,
        }),
        queries.communityBotFollow.hasBotChannelFollow(db, {
          botId: args.botId,
          channelId: args.scope.channelId,
        }),
      ])

  const now = args.prefetched?.now ?? new Date().toISOString()
  if (activeMarks.length > 0) {
    if (!args.prefetched?.followAlreadyWritten) {
      await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
        botId: args.botId,
        channelId: args.scope.channelId,
        serverId: args.scope.serverId,
        now,
      })
    }
    if (!wasFollowing) {
      const work = (async () => {
        const profile = await args.loadBotProfile()
        await broadcastToUserSafe(
          fanoutDeps,
          args.ownerUserId,
          buildBotFollowUpdateEvent({
            channelId: args.scope.channelId,
            serverId: args.scope.serverId,
            botId: args.botId,
            state: "following",
            updatedAt: now,
            bot: profile,
          }),
        )
      })().catch(() => undefined)
      tryGetExecutionCtx(c)?.waitUntil(work)
    }
    const markRefs: string[] = []
    const blockedRefEntries: Array<{ msgRef: string; blockerIds: string[] }> = []
    const allBlockerIds = new Set<string>()
    for (const row of activeMarks) {
      if (row.seq === null) continue
      const msgRef =
        args.scope.forumOpenerMessageId
        && row.messageId === args.scope.forumOpenerMessageId
        && args.scope.openerRef
          ? args.scope.openerRef
          : `${args.scope.channelRef}#${row.seq}`
      markRefs.push(msgRef)
      if (row.blocked) {
        const blockerIds = row.blockedByIds ?? []
        blockedRefEntries.push({ msgRef, blockerIds })
        for (const id of blockerIds) allBlockerIds.add(id)
      }
    }
    const blockedByRef: Record<string, string[]> = {}
    if (blockedRefEntries.length > 0) {
      const handleById = await resolveUserHandleMap(db, [...allBlockerIds])
      for (const entry of blockedRefEntries) {
        blockedByRef[entry.msgRef] = entry.blockerIds
          .map((id) => handleById.get(id))
          .filter((h): h is string => Boolean(h))
      }
    }
    return {
      state: "following",
      channel: args.scope.channelRef,
      channelId: args.scope.channelId,
      resetBackoff: args.resetBackoff,
      markRefs,
      ...(Object.keys(blockedByRef).length > 0 ? { blockedByRef } : {}),
    }
  }

  if (wasFollowing) {
    if (!args.prefetched?.followAlreadyWritten) {
      await queries.communityBotFollow.buildClearBotChannelFollowStatement(db, {
        botId: args.botId,
        channelId: args.scope.channelId,
      })
    }
    const parentStillFollowing = args.scope.inheritedParentMessageId
      ? Boolean(
          (
            await queries.communityMessageMark.getMessageMark(
              db,
              args.botId,
              args.scope.inheritedParentMessageId,
            )
          )?.following,
        )
      : false
    if (!parentStillFollowing) {
      void broadcastToUserSafe(
        fanoutDeps,
        args.ownerUserId,
        buildBotFollowUpdateEvent({
          channelId: args.scope.channelId,
          serverId: args.scope.serverId,
          botId: args.botId,
          state: "unfollowed",
          updatedAt: now,
        }),
      )
    }
  }
  return {
    state: "unfollowed",
    channel: args.scope.channelRef,
    channelId: args.scope.channelId,
  }
}

function unsupportedProperty(
  type: PropertyType,
  channelType: string,
  capabilities: readonly PropertyType[],
): Response {
  return Response.json(
    {
      error: `property type '${type}' is not supported for ${channelType} messages`,
      hint: `supported property types: ${capabilities.join(", ")}`,
    },
    { status: 400 },
  )
}

async function mutateProperty(c: Context<AppEnv>, action: "set" | "remove"): Promise<Response> {
  const actor = c.get("actor")!
  const gate = requireBotActor(actor)
  if (!gate.ok) return gate.response
  const agentActor = gate.bot
  if (c.req.param("id") !== "resolve") return c.json({ error: "not found" }, 404)

  const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
  if (jsonErr) return jsonErr

  const db = getPrimaryDb(c.env.DB)
  const fanoutDeps = makeFanoutDeps(c, db)
  const target = await resolveTarget(db, agentActor.userId, raw, {
    visibilityForUserId: agentActor.ownerUserId,
    includeMarkForUserId:
      action === "set" && (raw as { property?: { type?: unknown } } | null)?.property?.type === "mark"
        ? agentActor.userId
        : undefined,
  })
  if (!target.ok) return Response.json({ error: target.error }, { status: target.status })

  if (!hasExactMutationKeys(raw)) {
    return c.json({ error: "request must contain exactly channel, seq, and property" }, 400)
  }
  const parsed = parseProperty(raw.property)
  if (!parsed.ok) return parsed.response

  const capabilities = messagePropertyCapabilities(target.channelType)
  if (!capabilities.includes(parsed.property.type)) {
    return unsupportedProperty(parsed.property.type, target.channelType, capabilities)
  }

  if (parsed.property.type === "tag") {
    const auth = await resolveAndAuthorize(db, {
      kind: "channel_id",
      channelId: target.channelId,
      accountId: agentActor.userId,
    })
    if (!auth.ok || !auth.resolved.canWrite) {
      return c.json({ error: "This channel is read-only" }, 403)
    }
    const result = await mutateForumTagsForActor(fanoutDeps, {
      messageId: target.messageId,
      userId: agentActor.userId,
      action,
      tags: parsed.property.value,
      skipWriteCheck: true,
    })
    if (!result.ok) return c.json({ error: result.error }, result.status)
    return c.json({
      type: "tag",
      value: result.value.tags,
      changed: result.value.changed,
    })
  }

  if (parsed.property.type === "mark") {
    if (parsed.property.value !== true) {
      return c.json({ error: "mark value must be true" }, 400)
    }
    const hasNote = Object.hasOwn(parsed.property, "note")
    if (
      hasNote
      && (action !== "set"
        || (parsed.property.note !== null && typeof parsed.property.note !== "string"))
    ) {
      return c.json(
        {
          error:
            action === "set"
              ? "mark note must be a string or null"
              : "note is only supported when setting a mark",
        },
        400,
      )
    }
    if (
      typeof parsed.property.note === "string"
      && new TextEncoder().encode(parsed.property.note).byteLength > MAX_MARK_NOTE_BYTES
    ) {
      return c.json({ error: `mark note must be at most ${MAX_MARK_NOTE_BYTES} UTF-8 bytes` }, 400)
    }
    const hasFollow = Object.hasOwn(parsed.property, "follow")
    if (hasFollow && (action !== "set" || typeof parsed.property.follow !== "boolean")) {
      return c.json(
        {
          error:
            action === "set"
              ? "mark follow must be a boolean"
              : "follow is only supported when setting a mark",
        },
        400,
      )
    }
    const hasBlocked = Object.hasOwn(parsed.property, "blocked")
    if (hasBlocked && (action !== "set" || typeof parsed.property.blocked !== "boolean")) {
      return c.json(
        {
          error:
            action === "set"
              ? "mark blocked must be a boolean"
              : "blocked is only supported when setting a mark",
        },
        400,
      )
    }
    const hasHold = Object.hasOwn(parsed.property, "hold")
    if (hasHold && (action !== "set" || typeof parsed.property.hold !== "boolean")) {
      return c.json(
        {
          error:
            action === "set"
              ? "mark hold must be a boolean"
              : "hold is only supported when setting a mark",
        },
        400,
      )
    }
    const hasBlockedBy = Object.hasOwn(parsed.property, "blockedBy")
    if (hasBlockedBy && action !== "set") {
      return c.json({ error: "blockedBy is only supported when setting a mark" }, 400)
    }
    const hasHoldBy = Object.hasOwn(parsed.property, "holdBy")
    if (hasHoldBy && action !== "set") {
      return c.json({ error: "holdBy is only supported when setting a mark" }, 400)
    }
    if (hasBlocked && parsed.property.blocked === true && hasHold && parsed.property.hold === true) {
      return c.json(
        {
          error: "blocked and hold cannot both be true",
          hint: 'Use "blocked":true with "blockedBy" when waiting on a reply (reminders stay on), or "hold":true with "holdBy" when explicitly deferred (pauses reminders).',
        },
        400,
      )
    }
    if ((hasBlocked && parsed.property.blocked === false && hasBlockedBy) || (hasHold && parsed.property.hold === true && hasBlockedBy)) {
      return c.json({ error: "blockedBy is only allowed when blocked is true", hint: BLOCKED_BY_HINT }, 400)
    }
    if ((hasHold && parsed.property.hold === false && hasHoldBy) || (hasBlocked && parsed.property.blocked === true && hasHoldBy)) {
      return c.json({ error: "holdBy is only allowed when hold is true", hint: HOLD_BY_HINT }, 400)
    }
    if (hasBlockedBy && hasHoldBy) {
      return c.json({ error: "blockedBy and holdBy cannot both be set", hint: BLOCKED_BY_HINT }, 400)
    }
    let parsedBlockedBy: ParsedBlockedByHandle[] | null = null
    if (hasBlocked && parsed.property.blocked === true) {
      if (!hasBlockedBy) {
        return c.json({ error: "blockedBy is required when blocked is true", hint: BLOCKED_BY_HINT }, 400)
      }
      const checked = parseBlockedByHandles(parsed.property.blockedBy, "blockedBy")
      if (!checked.ok) return c.json({ error: checked.error, hint: BLOCKED_BY_HINT }, 400)
      parsedBlockedBy = checked.handles
    } else if (hasBlockedBy) {
      const checked = parseBlockedByHandles(parsed.property.blockedBy, "blockedBy")
      if (!checked.ok) return c.json({ error: checked.error, hint: BLOCKED_BY_HINT }, 400)
      parsedBlockedBy = checked.handles
    }
    let parsedHoldBy: ParsedBlockedByHandle[] | null = null
    if (hasHold && parsed.property.hold === true) {
      if (!hasHoldBy) {
        return c.json({ error: "holdBy is required when hold is true", hint: HOLD_BY_HINT }, 400)
      }
      const checked = parseBlockedByHandles(parsed.property.holdBy, "holdBy")
      if (!checked.ok) return c.json({ error: checked.error, hint: HOLD_BY_HINT }, 400)
      parsedHoldBy = checked.handles
    } else if (hasHoldBy) {
      const checked = parseBlockedByHandles(parsed.property.holdBy, "holdBy")
      if (!checked.ok) return c.json({ error: checked.error, hint: HOLD_BY_HINT }, 400)
      parsedHoldBy = checked.handles
    }

    // Legacy `follow` is silently tolerated for N -> N+1 daemon rollout, but bots
    // no longer toggle `follow` directly: 3-state open mark model enforces
    // `following === !hold` (`running` & `blocked` keep follow ON; `hold: true` pauses follow).
    const holdArg = hasHold ? (parsed.property.hold as boolean) : undefined
    const blockedArg = hasBlocked ? (parsed.property.blocked as boolean) : undefined
    const effectiveBlocked = holdArg === true ? false : blockedArg
    const effectiveHold = blockedArg === true ? false : holdArg
    const normalizedNoteArg = hasNote
      ? (parsed.property.note === null ? null : (parsed.property.note as string).trim() || null)
      : undefined

    // Only pre-lookup handles in Wave 1 when the matching flag (`blocked: true` or `hold: true`) is explicit;
    // when updating blockedBy/holdBy without the flag, verify `prevMark` state first (P1-1).
    const eagerActorHandles =
      hasBlocked && parsed.property.blocked === true && parsedBlockedBy !== null
        ? parsedBlockedBy
        : hasHold && parsed.property.hold === true && parsedHoldBy !== null
          ? parsedHoldBy
          : null
    const [prevMark, scope, eagerActorRows] = await Promise.all([
      action !== "set"
        ? Promise.resolve(null)
        : target.prevMark !== undefined
          ? Promise.resolve(target.prevMark)
          : queries.communityMessageMark.getMessageMark(db, agentActor.userId, target.messageId),
      resolveMarkFollowScope(db, target, raw.channel.trim(), raw.seq),
      eagerActorHandles ? lookupBlockedByHandleUsers(db, eagerActorHandles) : Promise.resolve(null),
    ])

    if (!hasBlocked && hasBlockedBy && !prevMark?.blocked) {
      return c.json({ error: "blockedBy is only allowed when blocked is true", hint: BLOCKED_BY_HINT }, 400)
    }
    if (!hasHold && hasHoldBy && !prevMark?.hold) {
      return c.json({ error: "holdBy is only allowed when hold is true", hint: HOLD_BY_HINT }, 400)
    }

    const effectiveFollow =
      effectiveHold !== undefined
        ? !effectiveHold
        : effectiveBlocked !== undefined || hasBlockedBy
          ? (prevMark?.hold ? undefined : true)
          : undefined

    const activeActorField = parsedBlockedBy ? "blockedBy" : parsedHoldBy ? "holdBy" : null
    const activeActorHandles = parsedBlockedBy ?? parsedHoldBy
    const resolvedActorRows =
      eagerActorRows
      ?? (activeActorHandles ? await lookupBlockedByHandleUsers(db, activeActorHandles) : null)

    let resolvedBlockedByIds: string[] | null | undefined = undefined
    let resolvedBlockedByHandles: string[] | undefined = undefined
    let resolvedHoldByIds: string[] | null | undefined = undefined
    let resolvedHoldByHandles: string[] | undefined = undefined
    if (effectiveBlocked === false) {
      resolvedBlockedByIds = null
      resolvedBlockedByHandles = []
    }
    if (effectiveHold === false) {
      resolvedHoldByIds = null
      resolvedHoldByHandles = []
    }
    if (activeActorField && resolvedActorRows) {
      const authResult = await authorizeBlockedByCandidates(db, {
        botId: agentActor.userId,
        ownerUserId: agentActor.ownerUserId,
        channelId: target.channelId,
        serverId: target.channel?.serverId ?? scope.serverId ?? null,
        resolvedRows: resolvedActorRows,
        field: activeActorField,
      })
      if (!authResult.ok) {
        return c.json(
          { error: authResult.error, hint: activeActorField === "holdBy" ? HOLD_BY_HINT : BLOCKED_BY_HINT },
          400,
        )
      }
      if (activeActorField === "blockedBy") {
        resolvedBlockedByIds = authResult.ids
        resolvedBlockedByHandles = authResult.handles
      } else {
        resolvedHoldByIds = authResult.ids
        resolvedHoldByHandles = authResult.handles
      }
    }

    let botProfilePromise: ReturnType<BotProfileLoader> | null = null
    const loadBotProfile: BotProfileLoader = () =>
      (botProfilePromise ??= queries.communityBotFollow
        .getFollowingBotPublicProfile(db, agentActor.userId)
        .catch(() => null))
    const ownerUserId = agentActor.ownerUserId
    const isHumanOrHiddenAuthor = target.authorIsVisibleBot === false
    const canBatch = typeof db.batch === "function"
    const now = new Date().toISOString()

    if (action === "remove") {
      const removed = canBatch
        ? await executeBatchedMarkOp(db, { botId: agentActor.userId, messageId: target.messageId, scope, now })
        : null
      const changedRow = removed
        ? removed.changedRow
        : await queries.communityMessageMark.unmarkMessage(db, { userId: agentActor.userId, messageId: target.messageId })
      const changed = changedRow !== null
      const finalNote =
        changedRow && typeof changedRow === "object" && "note" in changedRow && typeof changedRow.note === "string"
          ? normalizeMarkNote(changedRow.note)
          : null
      const prevBlocked = Boolean(
        changedRow && typeof changedRow === "object" && "blocked" in changedRow && Number(changedRow.blocked) !== 0,
      )
      const prevBlockedBy =
        changedRow && typeof changedRow === "object" && "blockedBy" in changedRow
          ? parseStoredBlockedBy(changedRow.blockedBy)
          : []
      const wasRelevant = isHumanOrHiddenAuthor || Boolean(ownerUserId && prevBlocked && prevBlockedBy.includes(ownerUserId))
      const [follow] = await Promise.all([
        syncMarkChannelFollow(fanoutDeps, c, {
          botId: agentActor.userId, ownerUserId: agentActor.ownerUserId,
          scope, resetBackoff: false, loadBotProfile,
          ...(removed ? { prefetched: { activeMarks: removed.activeMarks, wasFollowing: removed.wasFollowing, now } } : {}),
        }),
        changed && ownerUserId && wasRelevant
          ? persistAndBroadcastBotTaskUpdate(c, db, fanoutDeps, {
              ownerUserId, botId: agentActor.userId, channelId: target.channelId,
              messageId: target.messageId, kind: isHumanOrHiddenAuthor ? "done" : null,
              state: "done", note: finalNote, at: now,
            })
          : Promise.resolve(),
      ])
      syncProjectedSideThreadFollow(fanoutDeps, c, {
        botId: agentActor.userId, ownerUserId: agentActor.ownerUserId,
        parentChannelId: target.channelId, parentChannelType: target.channelType,
        messageId: target.messageId,
        wasFollowingMessage: Boolean(
          changedRow && typeof changedRow === "object" && "following" in changedRow && Number(changedRow.following) !== 0,
        ),
        isFollowingMessage: false, loadBotProfile,
      })
      return c.json({ type: "mark", value: true, changed, follow })
    }

    const markInput = {
      userId: agentActor.userId, channelId: target.channelId, messageId: target.messageId,
      ...(hasNote ? { note: normalizedNoteArg } : {}),
      ...(effectiveFollow !== undefined ? { following: effectiveFollow } : {}),
      ...(effectiveBlocked !== undefined ? { blocked: effectiveBlocked } : {}),
      ...(effectiveHold !== undefined ? { hold: effectiveHold } : {}),
      ...(resolvedBlockedByIds !== undefined ? { blockedBy: resolvedBlockedByIds } : {}),
      ...(resolvedHoldByIds !== undefined ? { holdBy: resolvedHoldByIds } : {}),
    }
    const taskMutation = deriveBotTaskMutation(
      prevMark, effectiveBlocked, effectiveHold, hasNote, normalizedNoteArg, resolvedBlockedByIds, resolvedHoldByIds,
    )
    const prevBlocked = Boolean(prevMark?.blocked)
    const prevBlockedBy = prevMark?.blockedBy ?? []
    const expectedNextBlocked = effectiveBlocked ?? prevBlocked
    const expectedNextBlockedBy = expectedNextBlocked ? (resolvedBlockedByIds ?? prevBlockedBy) : []
    const wasRelevant = isHumanOrHiddenAuthor || Boolean(ownerUserId && prevBlocked && prevBlockedBy.includes(ownerUserId))
    const expectedIsRelevant =
      isHumanOrHiddenAuthor || Boolean(ownerUserId && expectedNextBlocked && expectedNextBlockedBy.includes(ownerUserId))
    const willFollow = effectiveFollow !== undefined ? effectiveFollow : (prevMark ? prevMark.following : true)
    const batchedTaskEvent =
      taskMutation.broadcast && taskMutation.kind && ownerUserId && expectedIsRelevant
        ? {
            ownerUserId, botId: agentActor.userId, channelId: target.channelId, messageId: target.messageId,
            kind: taskMutation.kind, note: taskMutation.note, createdAt: now,
            ...(taskMutation.blockedBy !== undefined ? { blockedBy: taskMutation.blockedBy } : {}),
          }
        : null
    const batched = canBatch
      ? await executeBatchedMarkOp(db, {
          botId: agentActor.userId, messageId: target.messageId, scope, markInput, willFollow, now,
          taskEvent: batchedTaskEvent,
        })
      : null
    const changedRow = batched ? batched.changedRow : await queries.communityMessageMark.markMessage(db, markInput)
    const changed = changedRow !== null
    const returnedMark = extractReturnedMark(changedRow)
    const knownMark = returnedMark ?? (changed ? null : prevMark)
    const nextBlocked = returnedMark?.blocked ?? expectedNextBlocked
    const nextBlockedBy = nextBlocked ? (returnedMark?.blockedBy ?? expectedNextBlockedBy) : []
    const isRelevant = isHumanOrHiddenAuthor || Boolean(ownerUserId && nextBlocked && nextBlockedBy.includes(ownerUserId))
    const appendTaskEventPromise = changed && taskMutation.broadcast && ownerUserId && (wasRelevant || isRelevant)
      ? persistAndBroadcastBotTaskUpdate(c, db, fanoutDeps, {
          ownerUserId, botId: agentActor.userId, channelId: target.channelId, messageId: target.messageId,
          kind: batched && batchedTaskEvent ? null : isRelevant ? taskMutation.kind : null,
          state: isRelevant ? taskMutation.state : "done",
          note: taskMutation.note, blockedBy: isRelevant ? taskMutation.blockedBy : undefined,
          at: knownMark?.updatedAt ?? now,
        })
      : Promise.resolve()
    const loadPeers = () =>
      batched
        ? queries.communityMessageMark.hydrateOtherBotMarksRows(db, agentActor.userId, batched.otherBotRows)
        : queries.communityMessageMark.listOtherBotMarks(db, agentActor.userId, [target.messageId])
    const followPrefetched = batched
      ? { activeMarks: batched.activeMarks, wasFollowing: batched.wasFollowing, followAlreadyWritten: willFollow, now }
      : undefined
    const syncFollowFor = (markFollowing: boolean) =>
      syncMarkChannelFollow(fanoutDeps, c, {
        botId: agentActor.userId, ownerUserId: agentActor.ownerUserId, scope,
        resetBackoff: markFollowing && (!prevMark || !prevMark.following),
        loadBotProfile, prefetched: followPrefetched,
      })
    const [peers, resolvedMark, follow, hydratedKnownBlockedBy, hydratedKnownHoldBy] = knownMark
      ? await Promise.all([
          loadPeers(),
          Promise.resolve(knownMark),
          syncFollowFor(knownMark.following),
          resolvedBlockedByHandles === undefined && knownMark.blocked && knownMark.blockedBy.length > 0
            ? resolveUserIdsToHandles(db, knownMark.blockedBy)
            : Promise.resolve<string[] | undefined>(undefined),
          resolvedHoldByHandles === undefined && knownMark.hold && (knownMark.holdBy?.length ?? 0) > 0
            ? resolveUserIdsToHandles(db, knownMark.holdBy ?? [])
            : Promise.resolve<string[] | undefined>(undefined),
          appendTaskEventPromise,
        ])
      : await (async () => {
          const [peerMap, mark] = await Promise.all([
            loadPeers(),
            queries.communityMessageMark.getMessageMarkWithBlockedByHandles(db, agentActor.userId, target.messageId),
            appendTaskEventPromise,
          ])
          return [peerMap, mark, await syncFollowFor(Boolean(mark?.following)), mark?.blockedByHandles, mark?.holdByHandles] as const
        })()
    const following = resolvedMark ? resolvedMark.following : false
    const blocked = resolvedMark ? Boolean(resolvedMark.blocked) : false
    const hold = resolvedMark ? Boolean(resolvedMark.hold) : false
    const blockedByHandles: string[] = !blocked
      ? []
      : resolvedBlockedByHandles !== undefined
        ? resolvedBlockedByHandles
        : hydratedKnownBlockedBy ?? []
    const holdByHandles: string[] = !hold
      ? []
      : resolvedHoldByHandles !== undefined
        ? resolvedHoldByHandles
        : hydratedKnownHoldBy ?? []
    syncProjectedSideThreadFollow(fanoutDeps, c, {
      botId: agentActor.userId,
      ownerUserId: agentActor.ownerUserId,
      parentChannelId: target.channelId,
      parentChannelType: target.channelType,
      messageId: target.messageId,
      wasFollowingMessage: Boolean(prevMark?.following),
      isFollowingMessage: following,
      loadBotProfile,
    })
    return c.json({
      type: "mark",
      value: true,
      following,
      blocked,
      ...(blocked && blockedByHandles.length > 0 ? { blockedBy: blockedByHandles } : {}),
      hold,
      ...(hold && holdByHandles.length > 0 ? { holdBy: holdByHandles } : {}),
      changed,
      updatedAt: resolvedMark?.updatedAt ?? null,
      otherBotMarks: peers.get(target.messageId) ?? [],
      follow,
    })
  }

  const result =
    action === "set"
      ? await setReactionForActor(fanoutDeps, {
          messageId: target.messageId,
          userId: agentActor.userId,
          emoji: parsed.property.value,
        })
      : await removeReactionForActor(fanoutDeps, {
          messageId: target.messageId,
          userId: agentActor.userId,
          emoji: parsed.property.value,
        })
  if (!result.ok) return c.json({ error: result.error }, result.status)
  return c.json({ type: "emoji", value: result.value.emoji, changed: result.value.changed })
}

export const messagePropertiesRoutes = new Hono<AppEnv>()
  .get("/:id/properties", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (!isAgentActor(actor)) {
      return c.json({ error: "forbidden: bot-only endpoint" }, 403)
    }
    if (c.req.param("id") !== "resolve") return c.json({ error: "not found" }, 404)

    const url = new URL(c.req.url)
    const ref = url.searchParams.get("ref") ?? ""
    const seqRaw = url.searchParams.get("seq")
    const seq = seqRaw !== null && /^[1-9]\d*$/.test(seqRaw) ? Number(seqRaw) : NaN
    const db = getDb(c.env.DB)
    const target = await resolveTarget(db, actor.userId, { channel: ref, seq })
    if (!target.ok) return Response.json({ error: target.error }, { status: target.status })

    const capabilities = [...messagePropertyCapabilities(target.channelType)]
    const prefetched = target.channel
      ? {
          channelId: target.channelId,
          channelType: target.channelType,
          serverId: target.channel.serverId ?? null,
        }
      : undefined
    const resolved = await Promise.all(
      capabilities.map(async (capability) => {
        if (capability === "tag") {
          const result = await listForumTagsForActor(db, {
            messageId: target.messageId,
            userId: actor.userId,
            prefetched,
          })
          return result.ok
            ? { ok: true as const, prop: { type: "tag" as const, value: result.value } }
            : result
        }
        if (capability === "emoji") {
          const result = await listReactionsForActor(db, {
            messageId: target.messageId,
            userId: actor.userId,
            prefetched,
          })
          return result.ok
            ? { ok: true as const, prop: { type: "emoji" as const, value: result.value } }
            : result
        }
        const [mark, peers] = await Promise.all([
          queries.communityMessageMark.getMessageMarkWithBlockedByHandles(db, actor.userId, target.messageId),
          queries.communityMessageMark.listOtherBotMarks(db, actor.userId, [target.messageId]),
        ])
        const blocked = mark ? Boolean(mark.blocked) : false
        const hold = mark ? Boolean(mark.hold) : false
        const blockedBy = blocked && mark ? mark.blockedByHandles : []
        const holdBy = hold && mark ? (mark.holdByHandles ?? []) : []
        return {
          ok: true as const,
          prop: {
            type: "mark" as const,
            value: mark !== null,
            following: mark ? mark.following : false,
            blocked,
            ...(blocked && blockedBy.length > 0 ? { blockedBy } : {}),
            hold,
            ...(hold && holdBy.length > 0 ? { holdBy } : {}),
            note: mark?.note ?? null,
            updatedAt: mark?.updatedAt ?? null,
            otherBotMarks: peers.get(target.messageId) ?? [],
          },
        }
      }),
    )
    const properties = []
    for (const item of resolved) {
      if (!item.ok) return c.json({ error: item.error }, item.status)
      properties.push(item.prop)
    }
    return c.json({ capabilities, properties })
  })
  .put("/:id/properties", requireCommunityActor(), (c) => mutateProperty(c, "set"))
  .delete("/:id/properties", requireCommunityActor(), (c) => mutateProperty(c, "remove"))
