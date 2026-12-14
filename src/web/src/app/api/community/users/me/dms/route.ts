import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest } from "next/server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared/db"
import { parseCommunityDmsRead, CommunityResourceProfileSchema, CommunityMemberRelationSchema, communityChannelResourceFromStorage, type CommunityDmConversationItem } from "@alook/shared"
import { canonicalUserImage } from "@/lib/community/storage"
import { serializeGroupDmConversation } from "@/lib/community/server/group-dm.server"

export const GET = withAuth(humanAuthPolicy, async (_req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const canShareUnreadContext =
    typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityInbox.listReadableDmChannelIds === "function"
    && typeof queries.communityNotificationEligibility?.loadUserNotificationSettingLookup === "function"
  let rows: Awaited<ReturnType<typeof queries.communityDm.listDMs>>
  let unreadRows: Awaited<ReturnType<typeof queries.communityInbox.listEligibleUnreadDms>>
  let groupRows: Awaited<ReturnType<typeof queries.communityGroupDm.listGroupDMs>>
  let unreadGroupRows: Awaited<ReturnType<typeof queries.communityInbox.listEligibleUnreadGroupDms>>
  let pinnedRows: Awaited<ReturnType<typeof queries.communityDmPin.listPinnedDmChannels>>

  if (canShareUnreadContext) {
    let readableDmIds: string[]
    let settings: Awaited<ReturnType<typeof queries.communityNotificationEligibility.loadUserNotificationSettingLookup>>
    ;[rows, groupRows, pinnedRows, readableDmIds, settings] = await Promise.all([
      queries.communityDm.listDMs(db, ctx.userId),
      queries.communityGroupDm.listGroupDMs(db, ctx.userId),
      queries.communityDmPin.listPinnedDmChannels(db, ctx.userId),
      queries.communityInbox.listReadableDmChannelIds(db, ctx.userId),
      queries.communityNotificationEligibility.loadUserNotificationSettingLookup(db, ctx.userId),
    ])
    const groupDmChannelIds = groupRows.map((g) => g.id)
    ;[unreadRows, unreadGroupRows] = await Promise.all([
      readableDmIds.length > 0
        ? queries.communityInbox.listEligibleUnreadDms(db, ctx.userId, {
            settings,
            dmChannelIds: readableDmIds,
            includePassive: true,
          })
        : Promise.resolve([]),
      groupDmChannelIds.length > 0
        ? queries.communityInbox.listEligibleUnreadGroupDms(db, ctx.userId, {
            settings,
            groupDmChannelIds,
            includePassive: true,
          })
        : Promise.resolve([]),
    ])
  } else {
    ;[rows, unreadRows, groupRows, unreadGroupRows, pinnedRows] = await Promise.all([
      queries.communityDm.listDMs(db, ctx.userId),
      queries.communityInbox.listEligibleUnreadDms(db, ctx.userId, { includePassive: true }),
      queries.communityGroupDm.listGroupDMs(db, ctx.userId),
      queries.communityInbox.listEligibleUnreadGroupDms(db, ctx.userId, { includePassive: true }),
      queries.communityDmPin.listPinnedDmChannels(db, ctx.userId),
    ])
  }
  const unreadByChannelId = new Map(
    unreadRows.map((row) => [row.channelId, row.lastUnreadSeq]),
  )
  const unreadGroupByChannelId = new Map(
    unreadGroupRows.map((row) => [row.channelId, row.lastUnreadSeq]),
  )
  const pinnedAtByChannelId = new Map(
    pinnedRows.map((row) => [row.channelId, row.pinnedAt]),
  )
  const dmConversations: CommunityDmConversationItem[] = rows.map((r) => ({
    id: r.id,
    channel: communityChannelResourceFromStorage(r.channel),
    profile: CommunityResourceProfileSchema.parse({
      id: r.otherUserId,
      name: r.otherUserName,
      discriminator: r.otherUserDiscriminator,
      avatar: canonicalUserImage(r.otherUserId, r.otherUserImage, r.otherUserAvatarVersion),
      avatarVersion: r.otherUserAvatarVersion,
      statusEmoji: r.otherUserStatusEmoji ?? null,
      statusText: r.otherUserStatusText ?? null,
      ...(r.otherUserIsBot === true
        ? {
            kind: "bot" as const,
            ...(r.otherUserOwnerUserId === ctx.userId
              ? { ownerUserId: ctx.userId, ownedByViewer: true }
              : {}),
          }
        : r.otherUserIsBot === false
          ? { kind: "human" as const }
          : {}),
    }),
    memberships: [
      CommunityMemberRelationSchema.parse({ channelId: r.id, userId: ctx.userId, relation: "access", source: r.selfSource, isCreator: r.channel?.creatorId === ctx.userId, role: null, memberId: null }),
      CommunityMemberRelationSchema.parse({ channelId: r.id, userId: r.otherUserId, relation: "access", source: r.peerSource, isCreator: r.channel?.creatorId === r.otherUserId, role: null, memberId: null }),
    ],
    userId: r.otherUserId,
    preview: "",
    activityAt: r.lastMessageAt ?? r.createdAt,
    pinnedAt: pinnedAtByChannelId.get(r.id) ?? null,
    unread: unreadByChannelId.has(r.id),
    ...(unreadByChannelId.has(r.id)
      ? { lastUnreadSeq: unreadByChannelId.get(r.id) }
      : {}),
  }))
  const groupConversations: CommunityDmConversationItem[] = groupRows.map((g) =>
    serializeGroupDmConversation(
      g,
      ctx.userId,
      unreadGroupByChannelId.get(g.id),
      pinnedAtByChannelId.get(g.id) ?? null,
    ),
  )
  const conversations = [...dmConversations, ...groupConversations].sort((a, b) => {
    const aPinned = Boolean(a.pinnedAt)
    const bPinned = Boolean(b.pinnedAt)
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    return (
      b.activityAt.localeCompare(a.activityAt)
      || (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "")
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
  })
  return writeJSON(parseCommunityDmsRead({ conversations }, ctx.userId))
})
