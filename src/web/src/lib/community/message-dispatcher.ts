import { BUSINESS_SCHEMA_VERSION } from "@ameyateams/shared"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import {
  deriveCommunityDeliveryOperationId,
  validateCommunityWsEvent,
  reachIsParticipantSet,
  WS_EVENTS,
  createLogger,
  queries,
  withD1Retry,
  type CommunityDeliveryOperationId,
  type Database,
  type MessageDeliveryBatch,
  type CommunityContract,
  type AlookQueueTask,
} from "@ameyateams/shared"
import { mapMessageForWs, loadApiMessageContext, readCommunityMessageProfiles } from "./message-payload"
import { sendMessageDeliveryBatch } from "./message-delivery-transport"
import { enqueueQueueTasks } from "./queue-producer"

import { groupAttachments } from "./messages"

const log = createLogger({ service: "committed-message-dispatcher" })

export type CommittedMessageStructuralOutcome = {
  /** A participant row inserted by this exact message write. */
  joinedParticipantUserIds?: string[]
  /** Existing thread-open collision suppression; no audience/policy input. */
}

export type MessageDeliveryPlan = MessageDeliveryBatch & {
  operationId: CommunityDeliveryOperationId
  wakeBotUserIds: string[]
  pushUserIds: string[]
  pushTargets: Array<{ userId: string; installationId: string }>
}

const recipientRetryRoute = {
  "channel-type": "message-dispatcher:channel-type",
  "thread-participants": "message-dispatcher:thread-participants",
  "dm-members": "message-dispatcher:dm-members",
  "scope-members": "message-dispatcher:scope-members",
  "readable-members": "message-dispatcher:readable-members",
} as const

async function resolveRecipients(db: Database, channelId: string): Promise<string[]> {
  return queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
    db,
    channelId,
    (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
  )
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

export async function planCommittedMessage(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome = {},
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
): Promise<MessageDeliveryPlan> {
  const message = await withD1Retry(
    () => queries.communityMessage.getMessage(db, messageId),
    { route: "message-dispatcher:message" },
  )
  if (!message) throw new Error("committed message not found")
  const [channel, attentionTargets, attachments, clientNonce] = await Promise.all([
    withD1Retry(
      () => queries.communityChannel.getChannel(db, message.channelId),
      { route: "message-dispatcher:channel" },
    ),
    withD1Retry(
      () => queries.communityMention.listMessageAttentionTargets(db, messageId),
      { route: "message-dispatcher:attention" },
    ),
    withD1Retry(
      () => queries.communityAttachment.listMessageAttachments(db, messageId),
      { route: "message-dispatcher:attachments" },
    ),
    withD1Retry(
      () => queries.communityMessage.getMessageClientNonceForDelivery(db, messageId),
      { route: "message-dispatcher:client-nonce" },
    ),
  ])
  if (!channel || channel.id !== message.channelId) {
    throw new Error("committed message scope not found")
  }

  const [contentCandidates, participantCandidates] = await Promise.all([
    resolveRecipients(db, channel.id),
    reachIsParticipantSet(channel.type)
      ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
          db, channel.id,
          (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
        )
      : Promise.resolve(null),
  ])
  const notificationCandidates = participantCandidates ?? contentCandidates
  const contentUserIds = unique(contentCandidates)
  const candidateNotificationUserIds = unique(notificationCandidates).filter((id) => id !== message.authorId)
  const attentionIds = unique(attentionTargets.map((target) => target.userId))
    .filter((id) => id !== message.authorId)
  const eligibilityUserIds = unique([...candidateNotificationUserIds, ...attentionIds])

  const [eligibility, replyTarget] = await Promise.all([
    withD1Retry(
      () => queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
        db,
        eligibilityUserIds,
        message.id,
      ),
      { route: "message-dispatcher:eligibility" },
    ),
    message.replyToId
      ? withD1Retry(
          () => queries.communityMessage.getMessagesByIdsInScope(db, [message.replyToId!], { channelId: message.channelId }).then(rows => rows[0] ?? null),
          { route: "message-dispatcher:reply" },
        )
      : Promise.resolve(null),
  ])

  const contentSet = new Set(contentUserIds)
  const notificationUserIds = candidateNotificationUserIds.filter(
    (id) => contentSet.has(id),
  )
  const wakeCandidates = await withD1Retry(
    () => queries.communityBot.findWakeCandidates(db, {
      recipients: notificationUserIds,
      channelId: message.channelId,
      newSeq: message.seq,
    }),
    { route: "message-dispatcher:wake-candidates" },
  )

  const allowed = (userId: string) => {
    const state = eligibility.get(userId)
    return Boolean(
      state?.isReadable
      && state.isUnread
      && queries.communityNotificationSetting.policyAllows(
        state.currentLevel,
        state.hasAttention,
      )
    )
  }
  const unreadMentionUserIds = notificationUserIds.filter((id) => {
    const state = eligibility.get(id)
    return allowed(id) && Boolean(state?.hasAttention)
  })
  const unreadMentionSet = new Set(unreadMentionUserIds)
  const unreadPlainUserIds = notificationUserIds.filter(
    (id) => allowed(id) && !unreadMentionSet.has(id),
  )
  const mentionUserIds = attentionIds.filter((id) => {
    const state = eligibility.get(id)
    return allowed(id) && Boolean(state?.hasAttention)
  })
  const notificationSet = new Set(notificationUserIds)
  const eligibleWakeCandidates = wakeCandidates.filter(
    (candidate) => notificationSet.has(candidate.botUserId) && allowed(candidate.botUserId),
  )
  const wakeBotUserIds = unique(eligibleWakeCandidates.map((candidate) => candidate.botUserId))
  const candidatePushUserIds = unique([
    ...unreadPlainUserIds,
    ...unreadMentionUserIds,
    ...mentionUserIds,
  ])
  const pushTargets = candidatePushUserIds.length > 0
    ? await withD1Retry(
        () => queries.communityPushDevice.listActivePushTargetsForUsers(db, candidatePushUserIds),
        { route: "message-dispatcher:push-devices" },
      )
    : []
  const pushUserIds = unique(pushTargets.map((target) => target.userId))

  const relatedContext = (await loadApiMessageContext(db, message.authorId, [], () => Promise.resolve(replyTarget ? [replyTarget] : []), { skipEmpty: true }))(message.channelId)
  const replyMap = relatedContext.replyMap
  const creationRequest = channel.type === "dm" && message.type === "bot_creation_request"
    ? (await queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, [message.id], message.authorId)).get(message.id)
    : undefined
  const messageInput = {
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId: message.channelId,
    ...(channel.serverId ? { serverId: channel.serverId } : {}),
    ...(channel.parentChannelId ? { parentChannelId: channel.parentChannelId } : {}),
    relatedMessages: relatedContext.relatedMessages,
    message: mapMessageForWs(message, {
      replyMap,
      botCreation: creationRequest,
      clientNonce: clientNonce ?? undefined,
      resourceAttachments: groupAttachments(attachments)[message.id] ?? [],
    }, contract, message.channelId),
  }
  const profiles = await readCommunityMessageProfiles(db, [messageInput.message, ...(relatedContext.relatedMessages ?? [])])
  const messageResult = validateCommunityWsEvent({ ...messageInput, profiles }, contract)
  if (!messageResult.ok || messageResult.event.type !== WS_EVENTS.MESSAGE_CREATE) throw new Error("Invalid committed message event")
  const messageEvent = messageResult.event

  const includeParent = Boolean(channel.parentChannelId)
  const parentProjectionUserIds = includeParent ? contentUserIds : []
  const parentProjection = includeParent
    ? {
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: channel.parentChannelId!,
        channelId: channel.id,
        changes: {
          messageCount: channel.messageCount,
          lastMessageAt: channel.lastMessageAt,
        },
      } as const
    : undefined

  const joinedParticipantUserIds = [...new Set(structural.joinedParticipantUserIds ?? [])]
  if (joinedParticipantUserIds.some((id) => !channel.serverId || !contentSet.has(id))) throw new Error("committed participant outcome is outside message scope")

  return {
    communityContract: contract,
    operationId: await deriveCommunityDeliveryOperationId(message.id),
    messageId: message.id,
    messageEvent,
    contentUserIds,
    unreadPlainUserIds,
    unreadMentionUserIds,
    mentionUserIds,
    wakeBotUserIds,
    pushUserIds,
    pushTargets,
    ...(joinedParticipantUserIds.length ? { joinedParticipantUserIds, rosterRefreshUserId: joinedParticipantUserIds[0]! } : {}),
    ...(parentProjection
      ? { parentProjection, parentProjectionUserIds }
      : {}),
  }
}

async function runCommittedMessageDispatch(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome,
): Promise<void> {
  const startedAt = Date.now()
  const contract = BUSINESS_SCHEMA_VERSION
  const plan = await planCommittedMessage(
    db,
    messageId,
    structural,
    contract,
  )
  const { operationId, wakeBotUserIds, pushUserIds, pushTargets, ...browserBatch } = plan
  const pushTasks: AlookQueueTask[] = pushTargets.map((target) => ({
    version: 1 as const,
    kind: "mobile-push" as const,
    messageId: plan.messageId,
    userId: target.userId,
    installationId: target.installationId,
  }))
  const browserDelivery = sendMessageDeliveryBatch(browserBatch, operationId)
  const pushDelivery = enqueueQueueTasks(pushTasks)
  const botWake = enqueueQueueTasks(wakeBotUserIds.map((botUserId) => ({
    version: 1 as const,
    kind: "bot-wake" as const,
    messageId: plan.messageId,
    botUserId,
  }))).then(() => wakeBotUserIds.length)
  const [browser, push, wake] = await Promise.allSettled([
    browserDelivery,
    pushDelivery,
    botWake,
  ])
  if (browser.status === "rejected") {
    log.warn("committed_message_browser_delivery_failed", {
      messageId,
      err: String(browser.reason),
    })
  }
  if (push.status === "rejected") {
    log.warn("committed_message_push_queue_delivery_failed", {
      messageId,
      err: String(push.reason),
    })
  }
  if (wake.status === "rejected") {
    log.warn("committed_message_wake_queue_delivery_failed", {
      messageId,
      err: String(wake.reason),
    })
  }
  log.debug("committed_message_dispatch_complete", {
    messageId,
    contentCount: plan.contentUserIds.length,
    unreadCount: plan.unreadPlainUserIds.length + plan.unreadMentionUserIds.length,
    mentionCount: plan.mentionUserIds.length,
    wakeCount: wake.status === "fulfilled" ? wake.value : 0,
    pushCount: pushUserIds.length,
    parentCount: plan.parentProjectionUserIds?.length ?? 0,
    durationMs: Date.now() - startedAt,
  })
}

/**
 * Register one committed delivery with the request lifetime. Delivery is a
 * fail-open realtime hint: a transport or planning failure never rejects the
 * already successful message mutation.
 */
export function dispatchCommittedMessage(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome = {},
): Promise<void> {
  let executionContext: ExecutionContext | undefined
  try {
    const cloudflare = getCloudflareContext()
    executionContext = cloudflare.ctx
  } catch {
    // Unit tests and non-Cloudflare callers may not expose a request context.
  }
  const work = runCommittedMessageDispatch(db, messageId, structural).catch((err) => {
    log.warn("committed_message_dispatch_failed", { messageId, err: String(err) })
  })
  executionContext?.waitUntil(work)
  return work
}
