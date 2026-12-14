import { canonicalCommunityUserImage, communityChannelResourceFromStorage, CommunityGroupDmReadItemSchema, CommunityResourceProfileSchema, MAX_GROUP_DM_NAME_LENGTH, type CommunityGroupDmReadItem } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { createCommunityMessage } from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"

const MAX_INVITEE_CHECK_CONCURRENCY = 3

export type ApiGroupDmNameResult =
  | { ok: true; value: string | null }
  | { ok: false; status: 400; error: string }

export function parseGroupDmName(raw: unknown): ApiGroupDmNameResult {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== "string") {
    return { ok: false, status: 400, error: "name must be a string or null" }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > MAX_GROUP_DM_NAME_LENGTH) {
    return {
      ok: false,
      status: 400,
      error: `name must be <= ${MAX_GROUP_DM_NAME_LENGTH} characters`,
    }
  }
  return { ok: true, value: trimmed }
}

export type ApiInviteeValidationResult =
  | { ok: true; users: Awaited<ReturnType<typeof queries.user.getUsersByIdsInternal>> }
  | { ok: false; status: 400 | 403 | 404; error: string }

export async function validateGroupDmInvitees(
  db: Database,
  inviterId: string,
  targetUserIds: readonly string[],
): Promise<ApiInviteeValidationResult> {
  const uniqueIds = [...new Set(targetUserIds.filter((uid) => uid && uid !== inviterId))]
  if (uniqueIds.length === 0) {
    return { ok: false, status: 400, error: "at least one other member is required" }
  }

  const users = await queries.user.getUsersByIdsInternal(db, uniqueIds)
  const userById = new Map(users.map((u) => [u.id, u]))
  for (const targetId of uniqueIds) {
    const target = userById.get(targetId)
    if (!target || target.deletedAt) {
      return { ok: false, status: 404, error: "user not found" }
    }
  }

  const checks: Array<{ targetId: string; blocked: boolean; allowed: boolean }> = new Array(
    uniqueIds.length,
  )
  let next = 0
  const workers = Array.from(
    { length: Math.min(MAX_INVITEE_CHECK_CONCURRENCY, uniqueIds.length) },
    async () => {
      while (next < uniqueIds.length) {
        const index = next++
        const targetId = uniqueIds[index]!
        const target = userById.get(targetId)!
        const isOwnActiveBot = Boolean(target.isBot && target.ownerUserId === inviterId)
        const [blocked, friends] = await Promise.all([
          queries.communityFriendship.isBlocked(db, inviterId, targetId),
          isOwnActiveBot
            ? Promise.resolve(true)
            : queries.communityFriendship.areFriends(db, inviterId, targetId),
        ])
        checks[index] = { targetId, blocked, allowed: isOwnActiveBot || friends }
      }
    },
  )
  await Promise.all(workers)

  for (const check of checks) {
    if (check.blocked) return { ok: false, status: 403, error: "blocked" }
    if (!check.allowed) {
      return {
        ok: false,
        status: 403,
        error: "you can only invite accepted friends or your own bots",
      }
    }
  }

  return { ok: true, users: uniqueIds.map((id) => userById.get(id)!) }
}

export function serializeGroupDmConversation(
  row: Awaited<ReturnType<typeof queries.communityGroupDm.listGroupDMs>>[number] & {
    preview?: string
  },
  viewerId: string,
  lastUnreadSeq?: number,
  pinnedAt?: string | null,
): CommunityGroupDmReadItem {
  return CommunityGroupDmReadItemSchema.parse({
    kind: "group_dm",
    id: row.id,
    channel: communityChannelResourceFromStorage(row.channel),
    name: row.channel.name ?? null,
    creatorId: row.channel.creatorId ?? null,
    memberCount: row.memberCount,
    memberPreviews: row.memberPreviews.map((m) =>
      CommunityResourceProfileSchema.parse({
        id: m.userId,
        name: m.name,
        discriminator: m.discriminator,
        avatar: canonicalCommunityUserImage(m.userId, m.image, m.avatarVersion),
        avatarVersion: m.avatarVersion,
        statusEmoji: m.statusEmoji ?? null,
        statusText: m.statusText ?? null,
        ...(m.isBot === true
          ? {
              kind: "bot" as const,
              ...(m.ownerUserId === viewerId
                ? { ownerUserId: viewerId, ownedByViewer: true }
                : {}),
            }
          : m.isBot === false
            ? { kind: "human" as const }
            : {}),
      }),
    ),
    preview: row.preview ?? "",
    activityAt: row.lastMessageAt ?? row.createdAt,
    ...(pinnedAt !== undefined ? { pinnedAt } : {}),
    unread: lastUnreadSeq !== undefined,
    ...(lastUnreadSeq !== undefined ? { lastUnreadSeq } : {}),
  })
}

export async function postGroupDmSystemMessage(
  deps: ApiDispatchDeps,
  params: {
    channelId: string
    authorId: string
    authorKind?: "human" | "bot"
    content: string
  },
): Promise<{ createdAt: string; content: string } | null> {
  const res = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: params.authorKind ?? "human",
    target: { kind: "group_dm", channelId: params.channelId },
    type: "system",
    body: { content: params.content },
    source: "web",
  })
  if (!res.ok) return null
  return { createdAt: res.row.createdAt, content: params.content }
}
