import type { CommunityActorHandler } from "@/lib/middleware/community-actor"
import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import {
  isStoredChannelType,
  MAX_MARK_NOTE_BYTES,
  messagePropertyCapabilities,
  WS_EVENTS,
  type ChannelFollowSyncDelta,
  type MessagePropertyMutation,
} from "@alook/shared"
import { getDb, getPrimaryDb } from "@/lib/db"
import { listForumTagsForActor, mutateForumTagsForActor } from "@/lib/community/server/forum-tag-operations.server"
import { listReactionsForActor, removeReactionForActor, setReactionForActor } from "@/lib/community/server/reaction-operations.server"
import { resolveMessageRefForBot } from "@/lib/community/server/resolve-message-ref.server"
import { fanOutToChannel } from "@/lib/community/server/fanout.server"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { canonicalUserImage } from "@/lib/community/storage"
import { requireBot, communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { queries } from "@alook/shared/db"

type PropertyType = MessagePropertyMutation["type"]

function runInBackground(work: Promise<void>): void {
  const safeWork = work.catch(() => {})
  try {
    const { ctx } = getCloudflareContext()
    if (typeof ctx?.waitUntil === "function") {
      ctx.waitUntil(safeWork)
    }
  } catch {
    // Non-CF test/runtime context
  }
}

function buildFollowingBotSnapshot(
  profile: Awaited<ReturnType<typeof queries.communityBotFollow.getFollowingBotPublicProfile>>,
) {
  if (!profile) return undefined
  return {
    name: profile.name,
    discriminator: profile.discriminator,
    avatar: canonicalUserImage(profile.id, profile.image, profile.avatarVersion),
  }
}

function parseProperty(raw: unknown):
  | { ok: true; property: { type: PropertyType; value: unknown; note?: unknown; follow?: unknown } }
  | { ok: false; response: Response } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: writeError("property must be an object", 400) }
  }
  const property = raw as { type?: unknown; value?: unknown; note?: unknown; follow?: unknown }
  if (property.type !== "tag" && property.type !== "emoji" && property.type !== "mark") {
    return { ok: false, response: writeError("unknown property type", 400) }
  }
  const keys = Object.keys(raw)
  const allowed = property.type === "mark" ? ["type", "value", "note", "follow"] : ["type", "value"]
  if (!keys.includes("value") || keys.some((key) => !allowed.includes(key))) {
    return { ok: false, response: writeError("invalid property fields", 400) }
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
  return keys.length === 3
    && keys[0] === "channel"
    && keys[1] === "property"
    && keys[2] === "seq"
}

async function resolveTarget(
  db: ReturnType<typeof getDb>,
  userId: string,
  raw: unknown,
) {
  const target = await resolveMessageRefForBot(db, userId, raw, {
    requireSurfaceAccess: true,
  })
  if (!target.ok) return target

  const channelType = target.channel?.type ?? await queries.communityChannel.getChannelType(db, target.channelId)
  if (!isStoredChannelType(channelType)) {
    return { ok: false as const, status: 404, error: "message not found" }
  }
  return { ...target, channelType }
}

async function resolveMarkFollowScope(
  db: ReturnType<typeof getPrimaryDb>,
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
    const forumChannel = target.channel ?? await queries.communityChannel.getChannel(db, target.channelId)
    return {
      channelId: target.channelId,
      serverId: forumChannel?.serverId ?? null,
      channelRef: targetChannelRef,
      forumOpenerMessageId: null,
      openerRef: null,
    }
  }

  const channelRow = target.channel ?? await queries.communityChannel.getChannel(db, target.channelId)
  let forumOpenerMessageId: string | null = null
  let openerRef: string | null = null
  if (target.channelType === "thread" && channelRow?.parentChannelId && channelRow.parentMessageId) {
    const parentType = await queries.communityChannel.getChannelType(db, channelRow.parentChannelId)
    if (parentType === "forum") {
      forumOpenerMessageId = channelRow.parentMessageId
      openerRef = targetChannelRef.replace(/\/#(\d+)$/, "#$1")
    }
  }
  return {
    channelId: target.channelId,
    serverId: channelRow?.serverId ?? null,
    channelRef: targetChannelRef,
    forumOpenerMessageId,
    openerRef,
  }
}

async function syncMarkChannelFollow(
  db: ReturnType<typeof getPrimaryDb>,
  args: {
    botId: string
    scope: Awaited<ReturnType<typeof resolveMarkFollowScope>>
    resetBackoff: boolean
  },
): Promise<ChannelFollowSyncDelta> {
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
      runInBackground(
        (async () => {
          const profile = await queries.communityBotFollow
            .getFollowingBotPublicProfile(db, args.botId)
            .catch(() => null)
          const bot = buildFollowingBotSnapshot(profile)
          await fanOutToChannel(args.scope.channelId, {
            type: WS_EVENTS.BOT_FOLLOW_UPDATE,
            channelId: args.scope.channelId,
            serverId: args.scope.serverId,
            botId: args.botId,
            state: "following",
            updatedAt: now,
            ...(bot ? { bot } : {}),
          })
        })(),
      )
    }
    const markRefs: string[] = []
    for (const row of activeMarks) {
      if (row.seq === null) continue
      const msgRef = args.scope.forumOpenerMessageId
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
    void fanOutToChannel(args.scope.channelId, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      channelId: args.scope.channelId,
      serverId: args.scope.serverId,
      botId: args.botId,
      state: "unfollowed",
      updatedAt: now,
    })
  }
  return {
    state: "unfollowed",
    channel: args.scope.channelRef,
    channelId: args.scope.channelId,
  }
}

function unsupportedProperty(type: PropertyType, channelType: string, capabilities: readonly PropertyType[]) {
  return writeJSON({
    error: `property type '${type}' is not supported for ${channelType} messages`,
    hint: `supported property types: ${capabilities.join(", ")}`,
  }, 400)
}

export const GET = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  if (ctx.params?.id !== "resolve") return writeError("not found", 404)

  const url = new URL(req.url)
  const ref = url.searchParams.get("ref") ?? ""
  const seqRaw = url.searchParams.get("seq")
  const seq = seqRaw !== null && /^[1-9]\d*$/.test(seqRaw) ? Number(seqRaw) : NaN
  const db = getDb(ctx.env.DB)
  const target = await resolveTarget(db, gate.bot.userId, { channel: ref, seq })
  if (!target.ok) return writeError(target.error, target.status)

  const capabilities = [...messagePropertyCapabilities(target.channelType)]
  const properties = []
  for (const capability of capabilities) {
    if (capability === "tag") {
      const result = await listForumTagsForActor(db, {
        messageId: target.messageId,
        userId: gate.bot.userId,
      })
      if (!result.ok) return writeError(result.error, result.status)
      properties.push({ type: "tag" as const, value: result.value })
    } else if (capability === "emoji") {
      const result = await listReactionsForActor(db, {
        messageId: target.messageId,
        userId: gate.bot.userId,
      })
      if (!result.ok) return writeError(result.error, result.status)
      properties.push({ type: "emoji" as const, value: result.value })
    } else {
      const mark = await queries.communityMessageMark.getMessageMark(
        db,
        gate.bot.userId,
        target.messageId,
      )
      const peers = await queries.communityMessageMark.listOtherBotMarks(db, gate.bot.userId, [target.messageId])
      properties.push({
        type: "mark" as const,
        value: mark !== null,
        following: mark ? mark.following : false,
        note: mark?.note ?? null,
        updatedAt: mark?.updatedAt ?? null,
        otherBotMarks: peers.get(target.messageId) ?? [],
      })
    }
  }
  return writeJSON({ capabilities, properties })
})

async function mutate(req: NextRequest, ctx: Parameters<CommunityActorHandler>[1], action: "set" | "remove") {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  if (ctx.params?.id !== "resolve") return writeError("not found", 404)

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return writeError("invalid JSON body", 400)
  }

  const db = getPrimaryDb(ctx.env.DB)
  const target = await resolveTarget(db, gate.bot.userId, raw)
  if (!target.ok) return writeError(target.error, target.status)

  if (!hasExactMutationKeys(raw)) {
    return writeError("request must contain exactly channel, seq, and property", 400)
  }
  const parsed = parseProperty(raw.property)
  if (!parsed.ok) return parsed.response

  const capabilities = messagePropertyCapabilities(target.channelType)
  if (!capabilities.includes(parsed.property.type)) {
    return unsupportedProperty(parsed.property.type, target.channelType, capabilities)
  }

  if (parsed.property.type === "tag") {
    if (typeof queries.communityChannel.canUserWriteChannel === "function") {
      const canWrite = await queries.communityChannel.canUserWriteChannel(db, target.channelId, gate.bot.userId)
      if (!canWrite) return writeError("This channel is read-only", 403)
    }
    const result = await mutateForumTagsForActor(db, {
      messageId: target.messageId,
      userId: gate.bot.userId,
      action,
      tags: parsed.property.value,
    })
    if (!result.ok) return writeError(result.error, result.status)
    return writeJSON({
      type: "tag",
      value: result.value.tags,
      changed: result.value.changed,
    })
  }

  if (parsed.property.type === "mark") {
    if (parsed.property.value !== true) {
      return writeError("mark value must be true", 400)
    }
    const hasNote = Object.hasOwn(parsed.property, "note")
    if (hasNote && (action !== "set" || (parsed.property.note !== null && typeof parsed.property.note !== "string"))) {
      return writeError(action === "set" ? "mark note must be a string or null" : "note is only supported when setting a mark", 400)
    }
    if (typeof parsed.property.note === "string" && new TextEncoder().encode(parsed.property.note).byteLength > MAX_MARK_NOTE_BYTES) {
      return writeError(`mark note must be at most ${MAX_MARK_NOTE_BYTES} UTF-8 bytes`, 400)
    }
    const hasFollow = Object.hasOwn(parsed.property, "follow")
    if (hasFollow && (action !== "set" || typeof parsed.property.follow !== "boolean")) {
      return writeError(action === "set" ? "mark follow must be a boolean" : "follow is only supported when setting a mark", 400)
    }

    const prevMark = action === "set"
      ? await queries.communityMessageMark.getMessageMark(db, gate.bot.userId, target.messageId)
      : null
    const changedRow = action === "set"
      ? await queries.communityMessageMark.markMessage(db, {
          userId: gate.bot.userId,
          channelId: target.channelId,
          messageId: target.messageId,
          ...(hasNote ? { note: parsed.property.note as string | null } : {}),
          ...(hasFollow ? { following: parsed.property.follow as boolean } : {}),
        })
      : await queries.communityMessageMark.unmarkMessage(db, {
          userId: gate.bot.userId,
          messageId: target.messageId,
        })
    const changed = changedRow !== null

    const scope = await resolveMarkFollowScope(db, target, raw.channel.trim(), raw.seq)
    if (action === "remove") {
      const follow = await syncMarkChannelFollow(db, {
        botId: gate.bot.userId,
        scope,
        resetBackoff: false,
      })
      return writeJSON({ type: "mark", value: true, changed, follow })
    }

    const returnedMark = changedRow && typeof changedRow === "object"
      && "following" in changedRow && "updatedAt" in changedRow
      ? {
          following: Number(changedRow.following) !== 0,
          updatedAt: typeof changedRow.updatedAt === "string" ? changedRow.updatedAt : null,
        }
      : null
    const knownMark = returnedMark ?? (changed ? null : prevMark)
    if (knownMark) {
      const following = knownMark.following
      const resetBackoff = following && (!prevMark || !prevMark.following)
      const [peers, follow] = await Promise.all([
        queries.communityMessageMark.listOtherBotMarks(db, gate.bot.userId, [target.messageId]),
        syncMarkChannelFollow(db, {
          botId: gate.bot.userId,
          scope,
          resetBackoff,
        }),
      ])
      return writeJSON({
        type: "mark",
        value: true,
        following,
        changed,
        updatedAt: knownMark.updatedAt ?? null,
        otherBotMarks: peers.get(target.messageId) ?? [],
        follow,
      })
    }

    const [peers, mark] = await Promise.all([
      queries.communityMessageMark.listOtherBotMarks(db, gate.bot.userId, [target.messageId]),
      queries.communityMessageMark.getMessageMark(db, gate.bot.userId, target.messageId),
    ])
    const following = mark ? mark.following : false
    const resetBackoff = following && (!prevMark || !prevMark.following)
    const follow = await syncMarkChannelFollow(db, {
      botId: gate.bot.userId,
      scope,
      resetBackoff,
    })
    return writeJSON({
      type: "mark",
      value: true,
      following,
      changed,
      updatedAt: mark?.updatedAt ?? null,
      otherBotMarks: peers.get(target.messageId) ?? [],
      follow,
    })
  }

  const result = action === "set"
    ? await setReactionForActor(db, {
      messageId: target.messageId,
      userId: gate.bot.userId,
      emoji: parsed.property.value,
    })
    : await removeReactionForActor(db, {
      messageId: target.messageId,
      userId: gate.bot.userId,
      emoji: parsed.property.value,
    })
  if (!result.ok) return writeError(result.error, result.status)
  return writeJSON({ type: "emoji", value: result.value.emoji, changed: result.value.changed })
}

export const PUT = withAuth(communityActorPolicy(), (req, ctx) => mutate(req, ctx, "set"))
export const DELETE = withAuth(communityActorPolicy(), (req, ctx) => mutate(req, ctx, "remove"))
