import { formatHandle, isStoredChannelType, MAX_MARK_BLOCKED_BY, MAX_MARK_NOTE_BYTES, messagePropertyCapabilities, parseNameAndTag, WS_EVENTS, type BotTaskEventKind, type ChannelFollowSyncDelta, type MessagePropertyMutation } from "@alook/shared"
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
import {
  emitWorkThreadSystemEvent,
  formatWorkThreadPropertySummary,
} from "../../services/work-thread-system-event"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseJsonBody,
  requireBotOrWorkThreadActor,
  tryGetExecutionCtx,
} from "../route-helpers"

type PropertyType = MessagePropertyMutation["type"]
type BotProfileLoader = () => Promise<queries.communityBotFollow.FollowingBotPublicProfileRow | null>

const BLOCKED_BY_HINT = 'Use {"type":"mark","value":true,"blocked":true,"blockedBy":["@handle#NNNN"],"note":"..."} with 1-10 valid active @handle#NNNN handles.'

function parseProperty(raw: unknown):
  | { ok: true; property: { type: PropertyType; value: unknown; note?: unknown; follow?: unknown; blocked?: unknown; blockedBy?: unknown } }
  | { ok: false; response: Response } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      response: Response.json({ error: "property must be an object" }, { status: 400 }),
    }
  }
  const property = raw as { type?: unknown; value?: unknown; note?: unknown; follow?: unknown; blocked?: unknown; blockedBy?: unknown }
  if (property.type !== "tag" && property.type !== "emoji" && property.type !== "mark") {
    return {
      ok: false,
      response: Response.json({ error: "unknown property type" }, { status: 400 }),
    }
  }
  const keys = Object.keys(raw)
  const allowed = property.type === "mark" ? ["type", "value", "note", "follow", "blocked", "blockedBy"] : ["type", "value"]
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
    },
  }
}

function parseBlockedByHandles(
  raw: unknown,
): { ok: true; handles: Array<{ raw: string; name: string; discriminator: string }> } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "blockedBy must be a non-empty array of @handle#NNNN strings" }
  }
  const seen = new Set<string>()
  const handles: Array<{ raw: string; name: string; discriminator: string }> = []
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, error: "blockedBy entries must be @handle#NNNN strings" }
    }
    const trimmed = item.trim()
    const normalized = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed
    const parsed = parseNameAndTag(normalized)
    if (!parsed) {
      return { ok: false, error: `invalid blockedBy handle '${trimmed}'` }
    }
    const dedupeKey = `${parsed.name.toLowerCase()}#${parsed.discriminator}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    handles.push({ raw: trimmed, name: parsed.name, discriminator: parsed.discriminator })
    if (handles.length > MAX_MARK_BLOCKED_BY) {
      return { ok: false, error: `blockedBy supports at most ${MAX_MARK_BLOCKED_BY} handles` }
    }
  }
  return { ok: true, handles }
}

function parseStoredBlockedBy(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
  if (typeof raw === "string") return queries.communityMessageMark?.parseBlockedByIds ? queries.communityMessageMark.parseBlockedByIds(raw) : []
  return []
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

async function resolveUserIdsToHandles(db: Database, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0 || !queries.user?.getUsersByIdsInternal) return []
  const users = await withD1Retry(
    () => queries.user.getUsersByIdsInternal(db, [...new Set(ids)]),
    { route: "community/messages/properties:blocked-by-handles" },
  )
  const byId = new Map(
    users
      .filter((u) => u.deletedAt == null && typeof u.discriminator === "string" && u.discriminator.length > 0)
      .map((u) => [u.id, `@${formatHandle(u.name, u.discriminator)}`]),
  )
  return ids.map((id) => byId.get(id)).filter((h): h is string => Boolean(h))
}

function normalizeMarkNote(note: string | null | undefined): string | null {
  if (typeof note !== "string") return null
  const trimmed = note.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractReturnedMark(row: unknown) {
  if (!row || typeof row !== "object" || !("following" in row) || !("updatedAt" in row)) return null
  return {
    following: Number(row.following) !== 0,
    blocked: "blocked" in row ? Number(row.blocked) !== 0 : false,
    blockedBy: "blockedBy" in row ? parseStoredBlockedBy(row.blockedBy) : [],
    note: "note" in row && typeof row.note === "string" ? row.note : null,
    updatedAt: typeof row.updatedAt === "string" ? row.updatedAt : null,
  }
}

function deriveBotTaskMutation(
  prevMark: { blocked?: boolean; blockedBy?: readonly string[]; note?: string | null } | null,
  hasBlocked: boolean,
  blockedArg: boolean,
  hasNote: boolean,
  normalizedNoteArg: string | null | undefined,
  nextBlockedByArg?: readonly string[] | null,
): { kind: BotTaskEventKind | null; broadcast: boolean; state: "running" | "blocked"; note: string | null; blockedBy: readonly string[] | null } {
  const prevBlocked = Boolean(prevMark?.blocked)
  const nextBlocked = hasBlocked ? blockedArg : prevBlocked
  const prevNote = normalizeMarkNote(prevMark?.note)
  const nextNote = hasNote ? normalizeMarkNote(normalizedNoteArg) : prevNote
  const noteChanged = hasNote && nextNote !== prevNote
  const prevBlockedBy = prevMark?.blockedBy ?? []
  const nextBlockedBy = !nextBlocked
    ? []
    : nextBlockedByArg !== undefined
      ? (nextBlockedByArg ?? [])
      : prevBlockedBy
  const blockedByChanged = nextBlocked && prevBlocked && !sameStringList(prevBlockedBy, nextBlockedBy)
  const kind: BotTaskEventKind | null = !prevMark
    ? (nextBlocked ? "blocked" : "marked")
    : !prevBlocked && nextBlocked
      ? "blocked"
      : prevBlocked && !nextBlocked
        ? "resumed"
        : blockedByChanged
          ? "blocked"
          : noteChanged && nextNote !== null
            ? "progress"
            : null
  return {
    kind,
    broadcast: kind !== null || noteChanged,
    state: nextBlocked ? "blocked" : "running",
    note: nextNote,
    blockedBy: kind === "blocked" ? nextBlockedBy : null,
  }
}

async function persistAndBroadcastBotTaskUpdate(
  c: Context<AppEnv>,
  db: Database,
  fanoutDeps: ApiFanoutDeps,
  input: {
    ownerUserId: string; botId: string; channelId: string; messageId: string
    kind: BotTaskEventKind | null; state: "running" | "blocked" | "done"; note: string | null
    blockedBy?: readonly string[] | null; at: string
  },
): Promise<void> {
  if (input.kind && typeof queries.communityBotTask?.appendBotTaskEvent === "function") {
    await withD1Retry(
      () => queries.communityBotTask.appendBotTaskEvent(db, {
        ownerUserId: input.ownerUserId, botId: input.botId, channelId: input.channelId,
        messageId: input.messageId, kind: input.kind!, note: input.note,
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
    type: WS_EVENTS.BOT_TASK_UPDATE, botId: input.botId, channelId: input.channelId,
    messageId: input.messageId, state: input.state, updatedAt: input.at,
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

async function resolveTarget(db: Database, userId: string, raw: unknown) {
  const target = await resolveMessageRefForBot(db, userId, raw, { requireSurfaceAccess: true })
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
    const parentType = await queries.communityChannel.getChannelType(db, channelRow.parentChannelId)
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
  },
): Promise<ChannelFollowSyncDelta> {
  const { db } = fanoutDeps
  const [activeMarks, wasFollowing] = await Promise.all([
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

  const now = new Date().toISOString()
  if (activeMarks.length > 0) {
    await queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
      botId: args.botId,
      channelId: args.scope.channelId,
      serverId: args.scope.serverId,
      now,
    })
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
    for (const row of activeMarks) {
      if (row.seq === null) continue
      const msgRef =
        args.scope.forumOpenerMessageId
        && row.messageId === args.scope.forumOpenerMessageId
        && args.scope.openerRef
          ? args.scope.openerRef
          : `${args.scope.channelRef}#${row.seq}`
      markRefs.push(msgRef)
    }
    return {
      state: "following",
      channel: args.scope.channelRef,
      channelId: args.scope.channelId,
      resetBackoff: args.resetBackoff,
      markRefs,
    }
  }

  if (wasFollowing) {
    await queries.communityBotFollow.buildClearBotChannelFollowStatement(db, {
      botId: args.botId,
      channelId: args.scope.channelId,
    })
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
  const gate = requireBotOrWorkThreadActor(actor)
  if (!gate.ok) return gate.response
  const agentActor = gate.actor
  const isWorkThread = agentActor.kind === "work_thread_machine"
  if (c.req.param("id") !== "resolve") return c.json({ error: "not found" }, 404)

  const [raw, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
  if (jsonErr) return jsonErr

  const db = getPrimaryDb(c.env.DB)
  const fanoutDeps = makeFanoutDeps(c, db)
  const target = await resolveTarget(db, agentActor.userId, raw)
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

  const emitPropertyReceipt = async (type: "emoji" | "tag", value: unknown) => {
    if (!isWorkThread) return
    await emitWorkThreadSystemEvent(
      makeDispatchDeps(c, db),
      agentActor,
      formatWorkThreadPropertySummary({ action, channel: raw.channel.trim(), seq: raw.seq, type, value }),
    )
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
    if (result.value.changed) await emitPropertyReceipt("tag", parsed.property.value)
    return c.json({
      type: "tag",
      value: result.value.tags,
      changed: result.value.changed,
    })
  }

  if (parsed.property.type === "mark") {
    if (isWorkThread) {
      return c.json({ error: "forbidden: work threads may only set or remove emoji and tag properties" }, 403)
    }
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
    const hasBlockedBy = Object.hasOwn(parsed.property, "blockedBy")
    if (hasBlockedBy && action !== "set") {
      return c.json({ error: "blockedBy is only supported when setting a mark" }, 400)
    }
    if (hasBlocked && parsed.property.blocked === false && hasBlockedBy) {
      return c.json({ error: "blockedBy is only allowed when blocked is true", hint: BLOCKED_BY_HINT }, 400)
    }
    let parsedBlockedBy: Array<{ raw: string; name: string; discriminator: string }> | null = null
    if (hasBlocked && parsed.property.blocked === true) {
      if (!hasBlockedBy) {
        return c.json({ error: "blockedBy is required when blocked is true", hint: BLOCKED_BY_HINT }, 400)
      }
      const checked = parseBlockedByHandles(parsed.property.blockedBy)
      if (!checked.ok) return c.json({ error: checked.error, hint: BLOCKED_BY_HINT }, 400)
      parsedBlockedBy = checked.handles
    } else if (hasBlockedBy) {
      const checked = parseBlockedByHandles(parsed.property.blockedBy)
      if (!checked.ok) return c.json({ error: checked.error, hint: BLOCKED_BY_HINT }, 400)
      parsedBlockedBy = checked.handles
    }

    // Legacy `follow` is silently tolerated for N -> N+1 daemon rollout, but bots
    // no longer toggle `follow` directly: `blocked` is the single source of truth
    // (`blocked: true` pauses follow; `blocked: false` resumes follow & resets backoff).
    const effectiveFollow = hasBlocked ? !(parsed.property.blocked as boolean) : undefined
    const normalizedNoteArg = hasNote
      ? (parsed.property.note === null ? null : (parsed.property.note as string).trim() || null)
      : undefined

    const [prevMark, scope, resolvedBlockerRows] = await Promise.all([
      action === "set"
        ? queries.communityMessageMark.getMessageMark(db, agentActor.userId, target.messageId)
        : Promise.resolve(null),
      resolveMarkFollowScope(db, target, raw.channel.trim(), raw.seq),
      parsedBlockedBy
        ? Promise.all(parsedBlockedBy.map(async (h) => ({
            raw: h.raw,
            user: await queries.user.getUserByNameAndDiscriminator(db, h.name, h.discriminator),
          })))
        : Promise.resolve(null),
    ])

    if (!hasBlocked && hasBlockedBy && !prevMark?.blocked) {
      return c.json({ error: "blockedBy is only allowed when blocked is true", hint: BLOCKED_BY_HINT }, 400)
    }

    let resolvedBlockedByIds: string[] | null | undefined = undefined
    let resolvedBlockedByHandles: string[] | undefined = undefined
    if (hasBlocked && parsed.property.blocked === false) {
      resolvedBlockedByIds = null
      resolvedBlockedByHandles = []
    } else if (resolvedBlockerRows) {
      const missing = resolvedBlockerRows.filter((r) => !r.user).map((r) => r.raw)
      if (missing.length > 0) {
        return c.json({ error: `unknown or deleted blockedBy handle(s): ${missing.join(", ")}`, hint: BLOCKED_BY_HINT }, 400)
      }
      const seenUserIds = new Set<string>()
      resolvedBlockedByIds = []
      resolvedBlockedByHandles = []
      for (const r of resolvedBlockerRows) {
        const u = r.user!
        if (seenUserIds.has(u.id)) continue
        seenUserIds.add(u.id)
        resolvedBlockedByIds.push(u.id)
        resolvedBlockedByHandles.push(`@${formatHandle(u.name, u.discriminator)}`)
      }
    }

    const changedRow =
      action === "set"
        ? await queries.communityMessageMark.markMessage(db, {
            userId: agentActor.userId,
            channelId: target.channelId,
            messageId: target.messageId,
            ...(hasNote ? { note: normalizedNoteArg } : {}),
            ...(effectiveFollow !== undefined ? { following: effectiveFollow } : {}),
            ...(hasBlocked ? { blocked: parsed.property.blocked as boolean } : {}),
            ...(resolvedBlockedByIds !== undefined ? { blockedBy: resolvedBlockedByIds } : {}),
          })
        : await queries.communityMessageMark.unmarkMessage(db, {
            userId: agentActor.userId,
            messageId: target.messageId,
          })
    const changed = changedRow !== null
    let botProfilePromise: ReturnType<BotProfileLoader> | null = null
    const loadBotProfile: BotProfileLoader = () =>
      (botProfilePromise ??= queries.communityBotFollow
        .getFollowingBotPublicProfile(db, agentActor.userId)
        .catch(() => null))

    if (action === "remove") {
      const finalNote =
        changedRow && typeof changedRow === "object" && "note" in changedRow && typeof changedRow.note === "string"
          ? normalizeMarkNote(changedRow.note)
          : null
      const [follow] = await Promise.all([
        syncMarkChannelFollow(fanoutDeps, c, {
          botId: agentActor.userId,
          ownerUserId: agentActor.ownerUserId,
          scope,
          resetBackoff: false,
          loadBotProfile,
        }),
        changed && agentActor.ownerUserId
          ? persistAndBroadcastBotTaskUpdate(c, db, fanoutDeps, {
              ownerUserId: agentActor.ownerUserId, botId: agentActor.userId, channelId: target.channelId,
              messageId: target.messageId, kind: "done", state: "done", note: finalNote, at: new Date().toISOString(),
            })
          : Promise.resolve(),
      ])
      syncProjectedSideThreadFollow(fanoutDeps, c, {
        botId: agentActor.userId,
        ownerUserId: agentActor.ownerUserId,
        parentChannelId: target.channelId,
        parentChannelType: target.channelType,
        messageId: target.messageId,
        wasFollowingMessage: Boolean(
          changedRow
          && typeof changedRow === "object"
          && "following" in changedRow
          && Number(changedRow.following) !== 0,
        ),
        isFollowingMessage: false,
        loadBotProfile,
      })
      return c.json({ type: "mark", value: true, changed, follow })
    }

    const returnedMark = extractReturnedMark(changedRow)
    const knownMark = returnedMark ?? (changed ? null : prevMark)
    const taskMutation = deriveBotTaskMutation(
      prevMark,
      hasBlocked,
      Boolean(parsed.property.blocked),
      hasNote,
      normalizedNoteArg,
      resolvedBlockedByIds,
    )
    const appendTaskEventPromise = changed && taskMutation.broadcast && agentActor.ownerUserId
      ? persistAndBroadcastBotTaskUpdate(c, db, fanoutDeps, {
          ownerUserId: agentActor.ownerUserId, botId: agentActor.userId, channelId: target.channelId,
          messageId: target.messageId, kind: taskMutation.kind, state: taskMutation.state,
          note: taskMutation.note, blockedBy: taskMutation.blockedBy, at: knownMark?.updatedAt ?? new Date().toISOString(),
        })
      : Promise.resolve()
    const [peers, resolvedMark, follow] = knownMark
      ? await Promise.all([
          queries.communityMessageMark.listOtherBotMarks(db, agentActor.userId, [target.messageId]),
          Promise.resolve(knownMark),
          syncMarkChannelFollow(fanoutDeps, c, {
            botId: agentActor.userId,
            ownerUserId: agentActor.ownerUserId,
            scope,
            resetBackoff: knownMark.following && (!prevMark || !prevMark.following),
            loadBotProfile,
          }),
          appendTaskEventPromise,
        ])
      : await (async () => {
          const [peerMap, mark] = await Promise.all([
            queries.communityMessageMark.listOtherBotMarks(db, agentActor.userId, [target.messageId]),
            queries.communityMessageMark.getMessageMark(db, agentActor.userId, target.messageId),
            appendTaskEventPromise,
          ])
          const syncFollow = await syncMarkChannelFollow(fanoutDeps, c, {
            botId: agentActor.userId,
            ownerUserId: agentActor.ownerUserId,
            scope,
            resetBackoff: Boolean(mark?.following) && (!prevMark || !prevMark.following),
            loadBotProfile,
          })
          return [peerMap, mark, syncFollow] as const
        })()
    const following = resolvedMark ? resolvedMark.following : false
    const blocked = resolvedMark ? Boolean(resolvedMark.blocked) : false
    const blockedByHandles = !blocked
      ? []
      : resolvedBlockedByHandles !== undefined
        ? resolvedBlockedByHandles
        : await resolveUserIdsToHandles(db, resolvedMark?.blockedBy ?? [])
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
  if (result.value.changed) await emitPropertyReceipt("emoji", result.value.emoji)
  return c.json({ type: "emoji", value: result.value.emoji, changed: result.value.changed })
}

export const messagePropertiesRoutes = new Hono<AppEnv>()
  .get("/:id/properties", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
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
          queries.communityMessageMark.getMessageMark(db, actor.userId, target.messageId),
          queries.communityMessageMark.listOtherBotMarks(db, actor.userId, [target.messageId]),
        ])
        const blocked = mark ? Boolean(mark.blocked) : false
        const blockedBy = blocked && mark?.blockedBy?.length
          ? await resolveUserIdsToHandles(db, mark.blockedBy)
          : []
        return {
          ok: true as const,
          prop: {
            type: "mark" as const,
            value: mark !== null,
            following: mark ? mark.following : false,
            blocked,
            ...(blocked && blockedBy.length > 0 ? { blockedBy } : {}),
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
  .put("/:id/properties", requireCommunityActor({ allowWorkThreadMachine: true }), (c) => mutateProperty(c, "set"))
  .delete("/:id/properties", requireCommunityActor({ allowWorkThreadMachine: true }), (c) => mutateProperty(c, "remove"))
