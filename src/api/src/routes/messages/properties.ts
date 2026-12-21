import { canonicalCommunityUserImage, isStoredChannelType, MAX_MARK_NOTE_BYTES, messagePropertyCapabilities, WS_EVENTS, type ChannelFollowSyncDelta, type MessagePropertyMutation } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { Context } from "hono"
import { Hono } from "hono"
import { isAgentActor, requireCommunityActor } from "../../middleware/auth"
import { getDb, getPrimaryDb } from "../../services/db"
import { broadcastToUserSafe, type ApiFanoutDeps } from "../../services/fanout"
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
  requireBotOrWorkThreadActor,
  tryGetExecutionCtx,
} from "../route-helpers"

type PropertyType = MessagePropertyMutation["type"]

function buildFollowingBotSnapshot(
  profile: Awaited<ReturnType<typeof queries.communityBotFollow.getFollowingBotPublicProfile>>,
) {
  if (!profile) return undefined
  return {
    name: profile.name,
    discriminator: profile.discriminator,
    avatar: canonicalCommunityUserImage(profile.id, profile.image, profile.avatarVersion),
  }
}

function parseProperty(raw: unknown):
  | { ok: true; property: { type: PropertyType; value: unknown; note?: unknown; follow?: unknown } }
  | { ok: false; response: Response } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      response: Response.json({ error: "property must be an object" }, { status: 400 }),
    }
  }
  const property = raw as { type?: unknown; value?: unknown; note?: unknown; follow?: unknown }
  if (property.type !== "tag" && property.type !== "emoji" && property.type !== "mark") {
    return {
      ok: false,
      response: Response.json({ error: "unknown property type" }, { status: 400 }),
    }
  }
  const keys = Object.keys(raw)
  const allowed = property.type === "mark" ? ["type", "value", "note", "follow"] : ["type", "value"]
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
    },
  }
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
  inheritedParentMessageId: string | null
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
        inheritedParentMessageId: null,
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
      inheritedParentMessageId: null,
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
  },
): void {
  if (args.parentChannelType !== "text" && args.parentChannelType !== "group_dm") return
  if (args.wasFollowingMessage === args.isFollowingMessage) return
  const { db } = fanoutDeps
  const work = (async () => {
    const childThread = await queries.communityChannel.getThreadChannelByParentMessage(
      db,
      args.parentChannelId,
      args.messageId,
    )
    if (!childThread || childThread.archived !== 0) return
    const hasDirectThreadFollow = await queries.communityBotFollow.hasBotChannelFollow(db, {
      botId: args.botId,
      channelId: childThread.id,
    })
    if (hasDirectThreadFollow) return
    const now = new Date().toISOString()
    if (args.isFollowingMessage) {
      const readable = await queries.communityChannel.listReadableChannelsForUser(db, args.botId, [
        childThread.id,
      ])
      if (readable.length === 0) return
      const profile = await queries.communityBotFollow
        .getFollowingBotPublicProfile(db, args.botId)
        .catch(() => null)
      const bot = buildFollowingBotSnapshot(profile)
      await broadcastToUserSafe(fanoutDeps, args.ownerUserId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: childThread.id,
        serverId: childThread.serverId ?? null,
        botId: args.botId,
        state: "following",
        updatedAt: now,
        ...(bot ? { bot } : {}),
      })
      return
    }
    await broadcastToUserSafe(fanoutDeps, args.ownerUserId, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      channelId: childThread.id,
      serverId: childThread.serverId ?? null,
      botId: args.botId,
      state: "unfollowed",
      updatedAt: now,
    })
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
        const profile = await queries.communityBotFollow
          .getFollowingBotPublicProfile(db, args.botId)
          .catch(() => null)
        const bot = buildFollowingBotSnapshot(profile)
        await broadcastToUserSafe(fanoutDeps, args.ownerUserId, {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: args.scope.channelId,
          serverId: args.scope.serverId,
          botId: args.botId,
          state: "following",
          updatedAt: now,
          ...(bot ? { bot } : {}),
        })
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
      void broadcastToUserSafe(fanoutDeps, args.ownerUserId, {
        type: WS_EVENTS.BOT_FOLLOW_UPDATE,
        channelId: args.scope.channelId,
        serverId: args.scope.serverId,
        botId: args.botId,
        state: "unfollowed",
        updatedAt: now,
      })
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

  let raw: unknown
  try {
    raw = await c.req.raw.json()
  } catch {
    return c.json({ error: "invalid JSON body" }, 400)
  }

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
    let checkedWrite = false
    if (typeof queries.communityChannel.canUserWriteChannel === "function") {
      const canWrite = await queries.communityChannel.canUserWriteChannel(
        db,
        target.channelId,
        agentActor.userId,
      )
      if (!canWrite) return c.json({ error: "This channel is read-only" }, 403)
      checkedWrite = true
    }
    const result = await mutateForumTagsForActor(fanoutDeps, {
      messageId: target.messageId,
      userId: agentActor.userId,
      action,
      tags: parsed.property.value,
      ...(checkedWrite ? { skipWriteCheck: true } : {}),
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

    const [prevMark, scope] = await Promise.all([
      action === "set"
        ? queries.communityMessageMark.getMessageMark(db, agentActor.userId, target.messageId)
        : Promise.resolve(null),
      resolveMarkFollowScope(db, target, raw.channel.trim(), raw.seq),
    ])
    const changedRow =
      action === "set"
        ? await queries.communityMessageMark.markMessage(db, {
            userId: agentActor.userId,
            channelId: target.channelId,
            messageId: target.messageId,
            ...(hasNote ? { note: parsed.property.note as string | null } : {}),
            ...(hasFollow ? { following: parsed.property.follow as boolean } : {}),
          })
        : await queries.communityMessageMark.unmarkMessage(db, {
            userId: agentActor.userId,
            messageId: target.messageId,
          })
    const changed = changedRow !== null

    if (action === "remove") {
      const follow = await syncMarkChannelFollow(fanoutDeps, c, {
        botId: agentActor.userId,
        ownerUserId: agentActor.ownerUserId,
        scope,
        resetBackoff: false,
      })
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
      })
      return c.json({ type: "mark", value: true, changed, follow })
    }

    const returnedMark =
      changedRow
      && typeof changedRow === "object"
      && "following" in changedRow
      && "updatedAt" in changedRow
        ? {
            following: Number(changedRow.following) !== 0,
            updatedAt: typeof changedRow.updatedAt === "string" ? changedRow.updatedAt : null,
          }
        : null
    const knownMark = returnedMark ?? (changed ? null : prevMark)
    let resolvedMark = knownMark
    let peers: Map<string, Awaited<ReturnType<typeof queries.communityMessageMark.listOtherBotMarks>> extends Map<string, infer V> ? V : never>
    let follow: ChannelFollowSyncDelta
    if (resolvedMark) {
      const resetBackoff = resolvedMark.following && (!prevMark || !prevMark.following)
      ;[peers, follow] = await Promise.all([
        queries.communityMessageMark.listOtherBotMarks(db, agentActor.userId, [target.messageId]),
        syncMarkChannelFollow(fanoutDeps, c, {
          botId: agentActor.userId,
          ownerUserId: agentActor.ownerUserId,
          scope,
          resetBackoff,
        }),
      ])
    } else {
      ;[peers, resolvedMark] = await Promise.all([
        queries.communityMessageMark.listOtherBotMarks(db, agentActor.userId, [target.messageId]),
        queries.communityMessageMark.getMessageMark(db, agentActor.userId, target.messageId),
      ])
      const resetBackoff = Boolean(resolvedMark?.following) && (!prevMark || !prevMark.following)
      follow = await syncMarkChannelFollow(fanoutDeps, c, {
        botId: agentActor.userId,
        ownerUserId: agentActor.ownerUserId,
        scope,
        resetBackoff,
      })
    }
    const following = resolvedMark ? resolvedMark.following : false
    syncProjectedSideThreadFollow(fanoutDeps, c, {
      botId: agentActor.userId,
      ownerUserId: agentActor.ownerUserId,
      parentChannelId: target.channelId,
      parentChannelType: target.channelType,
      messageId: target.messageId,
      wasFollowingMessage: Boolean(prevMark?.following),
      isFollowingMessage: following,
    })
    return c.json({
      type: "mark",
      value: true,
      following,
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
        return {
          ok: true as const,
          prop: {
            type: "mark" as const,
            value: mark !== null,
            following: mark ? mark.following : false,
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
