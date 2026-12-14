import { DECISION_CARD_MESSAGE_TYPE, CommunityChannelResourceSchema, CommunityMessageThreadParticipantSchema, type CommunityMessageResource, type CommunityResourceProfile, type CommunityContract } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import type { getDb } from "@/lib/db"
import { loadApiMessageContext, mapMessageForApi, readCommunityMessageProfiles } from "@/lib/community/server/message-payload.server"
import { canonicalUserImage } from "@/lib/community/storage"
import { readCommunityResourceProfiles, type CommunityResourceProfileReader } from "./resource-profiles.server"

// `items` is expected in chronological ASC (the wire order). Every scope is a
// channel now (a DM is a type=dm channel); `isDm` toggles the DM-only
// approval-card hydration and skips child-channel threads.

type Db = ReturnType<typeof getDb>

export type EnrichMessageScope = { channelId: string; isDm?: boolean; isWorkThread?: boolean; isForum?: boolean; contract?: CommunityContract }

export async function enrichMessages(
  db: Db,
  userId: string,
  scope: EnrichMessageScope,
  items: Array<Parameters<typeof mapMessageForApi>[0] & { channelId: string }>,
  readProfiles?: CommunityResourceProfileReader,
): Promise<{ messages: CommunityMessageResource[]; profiles: CommunityResourceProfile[]; relatedMessages: CommunityMessageResource[]; latestSeq: number }> {
  const isDm = scope.isDm === true
  const isWorkThread = scope.isWorkThread === true
  const hydrateApprovalCards = isDm || isWorkThread
  const messageIds = items.map((m) => m.id)
  const creationMessageIds = items.filter((message) => message.type === "bot_creation_request").map((message) => message.id)
  const serverSetupMessageIds = items.filter((message) => message.type === "server_setup_request").map((message) => message.id)
  const botTriggerMessageIds = items.filter((message) => message.type === "bot_trigger_request").map((message) => message.id)
  const questionMessageIds = items.filter((message) => message.type === DECISION_CARD_MESSAGE_TYPE).map((message) => message.id)
  const replyToIds = items.flatMap((row) => row.replyToId ? [row.replyToId] : [])

  const canBatch = typeof db.batch === "function" && typeof queries.communityBatchReads?.batchEnrichChannelMessages === "function"
  const initialProfileIds = !readProfiles ? [...new Set(items.map((m) => m.authorId))] : []

  let contextForChannel: Awaited<ReturnType<typeof loadApiMessageContext>>
  let childChannels: Awaited<ReturnType<typeof queries.communityChannel.listChildChannelsByParentMessageIds>>
  let latestSeq: number
  let initialProfiles: CommunityResourceProfile[] = []
  let approvalByMessageId: Awaited<ReturnType<typeof queries.communityFriendship.hydrateApprovalsForDmMessages>>
  let botCreationByMessageId: Awaited<ReturnType<typeof queries.communityBotCreation.hydrateCreationRequestsForDmMessages>>
  let serverSetupByMessageId: Awaited<ReturnType<typeof queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages>>
  let botTriggerByMessageId: Awaited<ReturnType<typeof queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages>>
  let respondedUserIdsByMessageId: Map<string, string[]>
  let dismissedQuestionMessageIds: Awaited<ReturnType<typeof queries.communityInbox.listDismissedQuestionMessageIdsForUser>> | undefined

  if (canBatch) {
    const [batched, approvalMap, botCreationMap, serverSetupMap, botTriggerMap, respondedMap, dismissedSet] = await Promise.all([
      withD1Retry(
        () => queries.communityBatchReads.batchEnrichChannelMessages(db, {
          channelId: scope.channelId,
          viewerId: userId,
          messageIds,
          replyToIds,
          includeChildChannels: !isDm && !isWorkThread,
          childChannelType: scope.isForum ? "thread" : null,
          initialProfileIds,
        }),
        { route: "community/messages:batch-enrich" },
      ),
      isDm && messageIds.length > 0
        ? queries.communityFriendship.hydrateApprovalsForDmMessages(db, messageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && creationMessageIds.length > 0
        ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, creationMessageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && serverSetupMessageIds.length > 0
        ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, serverSetupMessageIds, userId)
        : Promise.resolve(new Map()),
      isDm && botTriggerMessageIds.length > 0
        ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, botTriggerMessageIds, userId)
        : Promise.resolve(new Map()),
      questionMessageIds.length > 0
        ? queries.communityMessage.listReplierUserIdsByReplyTargets(db, scope.channelId, questionMessageIds).then((found) => {
          const complete = new Map<string, string[]>()
          for (const id of questionMessageIds) complete.set(id, found.get(id) ?? [])
          return complete
        })
        : Promise.resolve(new Map<string, string[]>()),
      questionMessageIds.length > 0
        ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(db, userId, questionMessageIds)
        : Promise.resolve(undefined),
    ])
    childChannels = batched.childChannels
    latestSeq = batched.latestSeq
    initialProfiles = batched.initialProfiles
    approvalByMessageId = approvalMap
    botCreationByMessageId = botCreationMap
    serverSetupByMessageId = serverSetupMap
    botTriggerByMessageId = botTriggerMap
    respondedUserIdsByMessageId = respondedMap
    dismissedQuestionMessageIds = dismissedSet
    contextForChannel = await loadApiMessageContext(
      db,
      userId,
      messageIds,
      () => Promise.resolve(batched.replyRows),
      {
        skipEmpty: true,
        prefetchedContext: {
          attachments: batched.attachments,
          reactionsByMessage: batched.reactionsByMessage,
          replyRows: batched.replyRows,
        },
      },
    )
  } else {
    ;[contextForChannel, childChannels, latestSeq, approvalByMessageId, botCreationByMessageId, serverSetupByMessageId, botTriggerByMessageId, respondedUserIdsByMessageId, dismissedQuestionMessageIds] = await Promise.all([
      loadApiMessageContext(db, userId, messageIds, () => replyToIds.length > 0
        ? withD1Retry(
          () => queries.communityMessage.getMessagesByIdsInScope(db, replyToIds, { channelId: scope.channelId }),
          { route: "community/messages:reply-enrichment" },
        )
        : Promise.resolve([]), { skipEmpty: true }),
      !isDm && !isWorkThread
        ? scope.isForum
          ? queries.communityChannel.listChildChannelsByParentMessageIds(db, scope.channelId, messageIds)
          : queries.communityChannel.listChildChannelsByParentMessageIds(db, scope.channelId, messageIds, null)
        : Promise.resolve([]),
      queries.communityMessage.getLatestMessageSeq(db, { channelId: scope.channelId }),
      isDm && messageIds.length > 0
        ? queries.communityFriendship.hydrateApprovalsForDmMessages(db, messageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && creationMessageIds.length > 0
        ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, creationMessageIds, userId)
        : Promise.resolve(new Map()),
      hydrateApprovalCards && serverSetupMessageIds.length > 0
        ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, serverSetupMessageIds, userId)
        : Promise.resolve(new Map()),
      isDm && botTriggerMessageIds.length > 0
        ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, botTriggerMessageIds, userId)
        : Promise.resolve(new Map()),
      questionMessageIds.length > 0
        ? queries.communityMessage.listReplierUserIdsByReplyTargets(db, scope.channelId, questionMessageIds).then((found) => {
          const complete = new Map<string, string[]>()
          for (const id of questionMessageIds) complete.set(id, found.get(id) ?? [])
          return complete
        })
        : Promise.resolve(new Map<string, string[]>()),
      questionMessageIds.length > 0
        ? queries.communityInbox.listDismissedQuestionMessageIdsForUser(db, userId, questionMessageIds)
        : Promise.resolve(undefined),
    ])
  }

  const context = contextForChannel(scope.channelId)

  const threadIds = childChannels.map((channel) => channel.id)
  const [forumTags, forumFirstMessages, forumParticipants] = scope.isForum && messageIds.length > 0
    ? await Promise.all([
      queries.communityMessageTag.listTagsForMessages(db, messageIds),
      queries.communityMessage.getFirstMessageResourcesByChannelIds(db, threadIds),
      queries.communityThread.listParticipantsForChannels(db, threadIds, 5),
    ])
    : [[], [], []]
  const tagsByMessage = new Map<string, string[]>()
  for (const row of forumTags) {
    tagsByMessage.set(row.messageId, [...(tagsByMessage.get(row.messageId) ?? []), row.tag])
  }
  const firstByChannel = new Map(forumFirstMessages.map((message) => [message.channelId, message]))
  const participantsByChannel = new Map<string, NonNullable<NonNullable<CommunityMessageResource["thread"]>["participants"]>>()
  const participantCountByChannel = new Map<string, number>()
  for (const row of forumParticipants) {
    participantCountByChannel.set(
      row.channelId,
      "participantCount" in row ? Number(row.participantCount) : 0,
    )
    participantsByChannel.set(row.channelId, [
      ...(participantsByChannel.get(row.channelId) ?? []),
      {
        id: row.userId,
        name: CommunityMessageThreadParticipantSchema.shape.name.parse(row.userName),
        avatar: canonicalUserImage(row.userId, row.userImage, row.userAvatarVersion),
        avatarVersion: row.userAvatarVersion,
      },
    ])
  }

  const threadByMessageId = new Map(
    childChannels
      .filter((c) => c.parentMessageId)
      .map((c) => {
        const first = firstByChannel.get(c.id)
        return [c.parentMessageId!, {
          id: c.id,
          name: c.name,
          messageCount: CommunityChannelResourceSchema.shape.messageCount.parse(c.messageCount),
          lastReplyAt: c.lastMessageAt,
          ...(scope.isForum ? {
            tags: tagsByMessage.get(c.parentMessageId!) ?? [],
            firstMessageId: first?.id ?? null,
            participants: participantsByChannel.get(c.id) ?? [],
            participantCount: participantCountByChannel.get(c.id) ?? 0,
          } : {}),
        }] as const
      }),
  )

  const messages = items.map((r) =>
    mapMessageForApi(r, {
      ...context,
      threadByMessageId,
      botCreationByMessageId,
      serverSetupByMessageId,
      botTriggerByMessageId,
      respondedUserIdsByMessageId,
      dismissedQuestionMessageIds,
      approvalByMessageId: approvalByMessageId as Map<string, import("@alook/shared").FriendApprovalPayload>,
    }, scope.contract, scope.channelId),
  )
  const relatedMessages = context.relatedMessages ?? []
  let profiles: CommunityResourceProfile[]
  if (canBatch && !readProfiles) {
    const initialById = new Map(initialProfiles.map((profile) => [profile.id, profile]))
    profiles = await readCommunityMessageProfiles(db, [...messages, ...relatedMessages], async (requiredIds) => {
      const missingIds = requiredIds.filter((id) => !initialById.has(id))
      const extraProfiles = missingIds.length > 0
        ? await readCommunityResourceProfiles(db, missingIds)
        : []
      const merged = new Map(initialById)
      for (const profile of extraProfiles) merged.set(profile.id, profile)
      return requiredIds
        .map((id) => merged.get(id))
        .filter((profile): profile is CommunityResourceProfile => profile !== undefined)
    })
  } else {
    profiles = await readCommunityMessageProfiles(db, [...messages, ...relatedMessages], readProfiles)
  }
  return { messages, relatedMessages, profiles, latestSeq }
}
