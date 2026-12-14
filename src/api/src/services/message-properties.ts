import { canManageServer, FORUM_ARCHIVE_TAG, formatHandle, isUniqueConstraintError, MAX_EMOJI_BYTES, MAX_FORUM_TAG_LENGTH, MAX_FORUM_TAGS_PER_POST, supportsMessageProperty, WS_EVENTS, type MessagePropertyEmojiEntry } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { requireReactableSurface } from "./channel-write-guard"
import type { ApiCommunityOperationResult } from "./create-channels"
import { fanOutToChannel, fanOutToDM, type ApiFanoutDeps } from "./fanout"
import {
  requireChannelAccess,
  requireMessageSurfaceAccess,
  requireMessageSurfaceCommunicationAccess,
} from "./permissions"

type PropertyOpResult<T> = ApiCommunityOperationResult<T, 400 | 401 | 403 | 404>

function normalizeForumTags(raw: unknown): PropertyOpResult<string[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, status: 400, error: "tags must be an array" }
  }
  if (raw.some((tag) => typeof tag !== "string")) {
    return { ok: false, status: 400, error: "tags must contain only strings" }
  }
  const tags = [...new Set(raw.map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
  if (tags.filter((tag) => tag !== FORUM_ARCHIVE_TAG).length > MAX_FORUM_TAGS_PER_POST) {
    return { ok: false, status: 400, error: `too many tags (max ${MAX_FORUM_TAGS_PER_POST})` }
  }
  if (tags.some((tag) => tag.length > MAX_FORUM_TAG_LENGTH)) {
    return { ok: false, status: 400, error: `tag must be ≤ ${MAX_FORUM_TAG_LENGTH} characters` }
  }
  return { ok: true, value: tags }
}

async function authorizeForumTagTarget(
  db: Database,
  messageId: string,
  userId: string,
  requireEdit: boolean,
): Promise<
  PropertyOpResult<{
    message: NonNullable<Awaited<ReturnType<typeof queries.communityMessage.getMessage>>>
    threadId: string
  }>
> {
  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message) return { ok: false, status: 404, error: "message not found" }

  const surface = await requireMessageSurfaceAccess(db, message.channelId, userId)
  if (!surface.ok) {
    return surface.status === 404
      ? { ok: false, status: 404, error: "message not found" }
      : surface
  }
  if (surface.value.surface !== "channel") {
    return { ok: false, status: 400, error: "tags are only supported on forum opener messages" }
  }

  const access = await requireChannelAccess(db, message.channelId, userId)
  if (!access.ok) return access
  if (!supportsMessageProperty(access.value.channel.type, "tag")) {
    return { ok: false, status: 400, error: "tags are only supported on forum opener messages" }
  }

  const thread = await queries.communityChannel.getThreadChannelByParentMessage(
    db,
    message.channelId,
    message.id,
  )
  if (!thread || thread.type !== "thread") {
    return { ok: false, status: 400, error: "message is not a forum opener" }
  }

  if (requireEdit) {
    const canWrite = await queries.communityChannel.canUserWriteChannel(
      db,
      message.channelId,
      userId,
    )
    if (!canWrite) return { ok: false, status: 403, error: "This channel is read-only" }
    const mayEdit = message.authorId === userId || canManageServer(access.value.member.role)
    if (!mayEdit) return { ok: false, status: 403, error: "forbidden" }
  }
  return { ok: true, value: { message, threadId: thread.id } }
}

function sameTagSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].sort()
  const sortedB = [...b].sort()
  return sortedA.every((tag, index) => tag === sortedB[index])
}

export async function replaceForumTagsForActor(
  deps: ApiFanoutDeps,
  input: { messageId: string; userId: string; tags: unknown },
): Promise<PropertyOpResult<{ tags: string[]; changed: boolean }>> {
  const normalized = normalizeForumTags(input.tags)
  if (!normalized.ok) return normalized
  const target = await authorizeForumTagTarget(deps.db, input.messageId, input.userId, true)
  if (!target.ok) return target

  const current = await queries.communityMessageTag.listTagsForMessage(
    deps.db,
    target.value.message.id,
  )
  if (sameTagSet(current, normalized.value)) {
    return { ok: true, value: { tags: normalized.value, changed: false } }
  }

  await queries.communityMessageTag.replaceMessageTags(deps.db, {
    messageId: target.value.message.id,
    channelId: target.value.message.channelId,
    threadId: target.value.threadId,
    tags: normalized.value,
  })
  void fanOutToChannel(deps, target.value.message.channelId, {
    type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
    parentChannelId: target.value.message.channelId,
    channelId: target.value.threadId,
    changes: {
      tags: normalized.value,
      archived: normalized.value.includes(FORUM_ARCHIVE_TAG),
    },
  })
  return { ok: true, value: { tags: normalized.value, changed: true } }
}

export async function mutateForumTagsForActor(
  deps: ApiFanoutDeps,
  input: {
    messageId: string
    userId: string
    action: "set" | "remove"
    tags: unknown
  },
): Promise<PropertyOpResult<{ tags: string[]; changed: boolean }>> {
  const requested = normalizeForumTags(input.tags)
  if (!requested.ok) return requested
  const target = await authorizeForumTagTarget(deps.db, input.messageId, input.userId, true)
  if (!target.ok) return target

  const current = (
    await queries.communityMessageTag.listTagsForMessage(deps.db, input.messageId)
  ).sort()
  const currentSet = new Set(current)
  const requestedSet = new Set(requested.value)
  const intended =
    input.action === "set"
      ? [...new Set([...current, ...requested.value])].sort()
      : current.filter((tag) => !requestedSet.has(tag))
  const normalizedIntended = normalizeForumTags(intended)
  if (!normalizedIntended.ok) return normalizedIntended

  let changed = false
  if (input.action === "set") {
    const additions = requested.value.filter((tag) => !currentSet.has(tag))
    for (const tag of additions) {
      await queries.communityMessageTag.addMessageTag(deps.db, {
        messageId: input.messageId,
        channelId: target.value.message.channelId,
        threadId: target.value.threadId,
        tag,
      })
    }
    changed = additions.length > 0
  } else {
    for (const tag of requested.value) {
      const removed = await queries.communityMessageTag.removeMessageTag(deps.db, {
        messageId: input.messageId,
        threadId: target.value.threadId,
        tag,
      })
      changed ||= removed !== null
    }
  }
  if (!changed) {
    return { ok: true, value: { tags: requested.value, changed: false } }
  }

  const tags = (
    await queries.communityMessageTag.listTagsForMessage(deps.db, input.messageId)
  ).sort()
  void fanOutToChannel(deps, target.value.message.channelId, {
    type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
    parentChannelId: target.value.message.channelId,
    channelId: target.value.threadId,
    changes: { tags, archived: tags.includes(FORUM_ARCHIVE_TAG) },
  })
  return { ok: true, value: { tags: requested.value, changed: true } }
}

export async function listForumTagsForActor(
  db: Database,
  input: { messageId: string; userId: string },
): Promise<PropertyOpResult<string[]>> {
  const target = await authorizeForumTagTarget(db, input.messageId, input.userId, false)
  if (!target.ok) return target
  const tags = await queries.communityMessageTag.listTagsForMessage(db, input.messageId)
  return { ok: true, value: tags.sort() }
}

type ApiReactionAccessScope =
  | { kind: "server"; serverId: string; channelId: string }
  | { kind: "dm"; channelId: string }

export type ApiReactionAccessResult =
  | { ok: true; channelId: string; isDm: boolean; scope: ApiReactionAccessScope }
  | { ok: false; status: 400 | 401 | 403 | 404; error: string }

export async function authorizeReaction(
  db: Database,
  messageId: string,
  userId: string,
  intent: "read-or-remove" | "add" = "read-or-remove",
): Promise<ApiReactionAccessResult> {
  const message = await queries.communityMessage.getMessage(db, messageId)
  if (!message || message.deletedAt) return { ok: false, status: 404, error: "not found" }

  const access =
    intent === "add"
      ? await requireMessageSurfaceCommunicationAccess(db, message.channelId, userId, {
          enforcePostingPolicy: false,
        })
      : await requireMessageSurfaceAccess(db, message.channelId, userId)
  if (!access.ok) return access

  const channelType = await queries.communityChannel.getChannelType(db, message.channelId)
  const reactable = requireReactableSurface(channelType)
  if (!reactable.ok) return reactable

  if (
    access.value.surface === "dm"
    || access.value.surface === "group_dm"
    || !access.value.channel.serverId
  ) {
    return {
      ok: true,
      channelId: message.channelId,
      isDm: access.value.surface === "dm",
      scope: { kind: "dm", channelId: message.channelId },
    }
  }

  return {
    ok: true,
    channelId: message.channelId,
    isDm: false,
    scope: { kind: "server", serverId: access.value.channel.serverId, channelId: message.channelId },
  }
}

function validateEmoji(raw: unknown): PropertyOpResult<string> {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, status: 400, error: "emoji must be a non-empty string" }
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_EMOJI_BYTES) {
    return { ok: false, status: 400, error: "emoji too long" }
  }
  return { ok: true, value: raw }
}

function fanOutReaction(
  deps: ApiFanoutDeps,
  access: Extract<ApiReactionAccessResult, { ok: true }>,
  event: {
    type: typeof WS_EVENTS.REACTION_ADD | typeof WS_EVENTS.REACTION_REMOVE
    messageId: string
    userId: string
    emoji: string
    channelId: string
  },
): void {
  if (access.isDm) void fanOutToDM(deps, access.channelId, event)
  else void fanOutToChannel(deps, access.channelId, event)
}

export async function setReactionForActor(
  deps: ApiFanoutDeps,
  input: { messageId: string; userId: string; emoji: unknown },
): Promise<PropertyOpResult<{ emoji: string; changed: boolean; reaction?: unknown }>> {
  const emoji = validateEmoji(input.emoji)
  if (!emoji.ok) return emoji
  const access = await authorizeReaction(deps.db, input.messageId, input.userId, "add")
  if (!access.ok) return access

  let reaction: unknown
  try {
    reaction = await queries.communityReaction.addReaction(deps.db, {
      messageId: input.messageId,
      userId: input.userId,
      emoji: emoji.value,
    })
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return { ok: true, value: { emoji: emoji.value, changed: false } }
    }
    throw error
  }

  fanOutReaction(deps, access, {
    type: WS_EVENTS.REACTION_ADD,
    messageId: input.messageId,
    userId: input.userId,
    emoji: emoji.value,
    channelId: access.channelId,
  })
  return { ok: true, value: { emoji: emoji.value, changed: true, reaction } }
}

export async function removeReactionForActor(
  deps: ApiFanoutDeps,
  input: { messageId: string; userId: string; emoji: unknown },
): Promise<PropertyOpResult<{ emoji: string; changed: boolean }>> {
  const emoji = validateEmoji(input.emoji)
  if (!emoji.ok) return emoji
  const access = await authorizeReaction(deps.db, input.messageId, input.userId)
  if (!access.ok) return access

  const removed = await queries.communityReaction.removeReaction(deps.db, {
    messageId: input.messageId,
    userId: input.userId,
    emoji: emoji.value,
  })
  if (!removed) return { ok: true, value: { emoji: emoji.value, changed: false } }

  fanOutReaction(deps, access, {
    type: WS_EVENTS.REACTION_REMOVE,
    messageId: input.messageId,
    userId: input.userId,
    emoji: emoji.value,
    channelId: access.channelId,
  })
  return { ok: true, value: { emoji: emoji.value, changed: true } }
}

export async function listReactionsForActor(
  db: Database,
  input: { messageId: string; userId: string },
): Promise<PropertyOpResult<MessagePropertyEmojiEntry[]>> {
  const access = await authorizeReaction(db, input.messageId, input.userId)
  if (!access.ok) return access

  const [reactions, actors] = await Promise.all([
    queries.communityReaction.listReactionsByMessageIds(db, [input.messageId]),
    queries.communityReaction.getReactionDetailsActors(db, input.messageId, access.scope),
  ])
  const handles = new Map(
    actors.map((actor) => [
      actor.userId,
      actor.profile
        ? `@${formatHandle(actor.profile.name, actor.profile.discriminator)}`
        : "Deleted user",
    ]),
  )
  const byEmoji = new Map<string, { actorIds: Set<string>; me: boolean }>()
  for (const reaction of reactions) {
    const group = byEmoji.get(reaction.emoji) ?? { actorIds: new Set<string>(), me: false }
    group.actorIds.add(reaction.userId)
    group.me ||= reaction.userId === input.userId
    byEmoji.set(reaction.emoji, group)
  }
  return {
    ok: true,
    value: [...byEmoji.entries()]
      .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
      .map(([emoji, group]) => ({
        emoji,
        actors: [...group.actorIds]
          .map((userId) => handles.get(userId) ?? "Deleted user")
          .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1)),
        me: group.me,
      })),
  }
}
