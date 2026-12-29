import {
  communityMessageProfileIds,
  deriveCommunityDeliveryOperationId,
  isSystemMessageType,
  reachIsParticipantSet,
  validateCommunityWsEvent,
  WS_EVENTS,
  type CommunityContract,
  type CommunityDeliveryOperationId,
  type CommunityResourceProfile,
  type MessageDeliveryBatch,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createActorEgress } from "./actor-egress"
import { groupAttachments, runWithRequestMediaEdge } from "./member-dto"
import { loadApiMessageContext, mapMessageForWs } from "./message-payload"
import { fetchServerOnlineUserIds } from "./presence"
import type { ApiWsDoEnv } from "./ws-do-client"

export interface ApiCommittedMessageStructuralOutcome {
  joinedParticipantUserIds?: string[]
}

export type ApiCommittedMessageRow = Awaited<
  ReturnType<typeof queries.communityMessage.getMessage>
>

export interface ApiCommittedMessageCore {
  message: NonNullable<ApiCommittedMessageRow>
  channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
  channelIsPrivate?: boolean
  parentChannelType?: string | null
  anchorCreatorId?: string | null
  attachments: Awaited<ReturnType<typeof queries.communityAttachment.listMessageAttachments>>
  clientNonce: Awaited<
    ReturnType<typeof queries.communityMessage.getMessageClientNonceForDelivery>
  >
  authorResourceProfile?: CommunityResourceProfile
  replyTargetPromise: Promise<
    Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>>[number] | null
  >
  contentUserIds: string[]
  notificationUserIds: string[]
  attentionIds: string[]
  eligibilityUserIds: string[]
  joinedParticipantUserIds: string[]
  largePublicBrowserUserIds?: ReadonlySet<string>
}

export interface ApiCommittedMessageDispatchContext {
  message?: ApiCommittedMessageCore["message"]
  channel?: ApiCommittedMessageCore["channel"]
  channelIsPrivate?: boolean
  parentChannel?: {
    type?: string | null
    creatorId: string | null
    botDefaultPermission: string | null
  } | null
  channelRef?: string
  attentionIds?: readonly string[]
  attachments?: ApiCommittedMessageCore["attachments"]
  clientNonce?: ApiCommittedMessageCore["clientNonce"]
  authorResourceProfile?: CommunityResourceProfile
}

export type ApiWakeCandidateRow = Awaited<
  ReturnType<typeof queries.communityBot.findWakeCandidates>
>[number]

export interface ApiAudienceAndWakePlan {
  unreadPlainUserIds: string[]
  unreadMentionUserIds: string[]
  unreadPassiveUserIds: string[]
  mentionUserIds: string[]
  wakeBotUserIds: string[]
  eligibleWakeCandidates: ApiWakeCandidateRow[]
  candidatePushUserIds: string[]
  prefetchedPushTargets?: Array<{ userId: string; installationId: string }>
  browserExcludedBotUserIds: ReadonlySet<string>
  readableContentUserIds?: ReadonlySet<string>
}

const RECIPIENT_RETRY_ROUTE = {
  "channel-type": "message-dispatcher:channel-type",
  "thread-participants": "message-dispatcher:thread-participants",
  "dm-members": "message-dispatcher:dm-members",
  "scope-members": "message-dispatcher:scope-members",
  "readable-members": "message-dispatcher:readable-members",
} as const

export function uniqueIds(values: readonly string[]): string[] {
  return [...new Set(values)]
}

const PUBLIC_DIRECT_FANOUT_CAP = 50

async function resolveRecipients(
  db: Database,
  channel: ApiCommittedMessageCore["channel"],
  committed?: ApiCommittedMessageDispatchContext,
  env?: ApiWsDoEnv,
): Promise<{ userIds: string[]; largePublicOnlineUserIds?: ReadonlySet<string> | null }> {
  const isRealDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  const isKnownPublicServerChannel =
    isRealDb
    && Boolean(channel.serverId)
    && !channel.parentChannelId
    && channel.type !== "thread"
    && (committed?.channelIsPrivate === false || (committed?.channelIsPrivate === undefined && !channel.categoryId))
  if (isKnownPublicServerChannel && typeof queries.communityChannel.listPublicServerTargetedRecipientUserIds === "function") {
    const bounded = await withD1Retry(
      () =>
        queries.communityChannel.listReadableServerChannelMemberUserIds(
          db,
          channel.serverId!,
          channel.id,
          channel.botDefaultPermission,
          PUBLIC_DIRECT_FANOUT_CAP + 1,
        ),
      { route: RECIPIENT_RETRY_ROUTE["scope-members"] },
    )
    if (bounded.length <= PUBLIC_DIRECT_FANOUT_CAP) {
      return { userIds: bounded }
    }
    const [targeted, onlineSet] = await Promise.all([
      withD1Retry(
        () => queries.communityChannel.listPublicServerTargetedRecipientUserIds(db, channel.serverId!, channel.id),
        { route: RECIPIENT_RETRY_ROUTE["scope-members"] },
      ),
      env ? fetchServerOnlineUserIds(env, channel.serverId!) : Promise.resolve(undefined),
    ])
    return {
      userIds: uniqueIds([...targeted, ...(onlineSet ?? [])]),
      largePublicOnlineUserIds: onlineSet ?? null,
    }
  }

  const preloadedChannel =
    committed?.channelIsPrivate !== undefined
      ? {
          ...channel,
          ...(channel.parentChannelId
            ? committed.parentChannel
              ? {
                  anchorScope: {
                    isPrivate: committed.channelIsPrivate,
                    creatorId: committed.parentChannel.creatorId,
                    botDefaultPermission: committed.parentChannel.botDefaultPermission,
                  },
                }
              : {}
            : { isPrivate: committed.channelIsPrivate }),
        }
      : channel
  const userIds = await queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
    db,
    channel.id,
    (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
    preloadedChannel,
  )
  return { userIds }
}

export async function loadCommittedMessageCore(
  db: Database,
  messageId: string,
  structural: ApiCommittedMessageStructuralOutcome,
  messagePromise?: Promise<ApiCommittedMessageRow>,
  committed?: ApiCommittedMessageDispatchContext,
  env?: ApiWsDoEnv,
): Promise<ApiCommittedMessageCore> {
  const knownMessage =
    committed?.message && committed.message.id === messageId ? committed.message : undefined
  const knownChannel =
    knownMessage && committed?.channel && committed.channel.id === knownMessage.channelId
      ? committed.channel
      : undefined

  const attentionTargetsPromise =
    committed?.attentionIds !== undefined
      ? Promise.resolve(committed.attentionIds.map((userId) => ({ userId })))
      : withD1Retry(() => queries.communityMention.listMessageAttentionTargets(db, messageId), {
          route: "message-dispatcher:attention",
        })
  const attachmentsPromise =
    committed?.attachments !== undefined
      ? Promise.resolve(committed.attachments)
      : withD1Retry(() => queries.communityAttachment.listMessageAttachments(db, messageId), {
          route: "message-dispatcher:attachments",
        })
  const clientNoncePromise =
    committed?.clientNonce !== undefined
      ? Promise.resolve(committed.clientNonce)
      : withD1Retry(
          () => queries.communityMessage.getMessageClientNonceForDelivery(db, messageId),
          { route: "message-dispatcher:client-nonce" },
        )

  let message: ApiCommittedMessageCore["message"]
  let channel: ApiCommittedMessageCore["channel"]
  let replyTargetPromise: ApiCommittedMessageCore["replyTargetPromise"]
  let attentionTargets: Awaited<typeof attentionTargetsPromise>
  let attachments: ApiCommittedMessageCore["attachments"]
  let clientNonce: ApiCommittedMessageCore["clientNonce"]
  let contentCandidates: string[]
  let largePublicOnlineUserIds: ReadonlySet<string> | null | undefined
  let participantCandidates: string[] | null
  let parentChannelType: string | null | undefined = committed?.parentChannel?.type

  const loadParentChannelTypeIfNeeded = (
    ch: ApiCommittedMessageCore["channel"],
  ): Promise<string | null | undefined> => {
    if (parentChannelType !== undefined) return Promise.resolve(parentChannelType)
    if (ch.serverId || ch.type !== "thread" || !ch.parentChannelId) {
      return Promise.resolve(undefined)
    }
    return withD1Retry(() => queries.communityChannel.getChannel(db, ch.parentChannelId!), {
      route: "message-dispatcher:parent-channel-type",
    }).then((parent) => parent?.type ?? null)
  }

  if (knownMessage && knownChannel) {
    message = knownMessage
    channel = knownChannel
    replyTargetPromise = message.replyToId
      ? withD1Retry(
          () =>
            queries.communityMessage
              .getMessagesByIdsInScope(db, [message.replyToId!], { channelId: message.channelId })
              .then((rows) => rows[0] ?? null),
          { route: "message-dispatcher:reply" },
        )
      : Promise.resolve(null)
    let resolvedRecipients: { userIds: string[]; largePublicOnlineUserIds?: ReadonlySet<string> | null }
    ;[
      attentionTargets,
      attachments,
      clientNonce,
      resolvedRecipients,
      participantCandidates,
      parentChannelType,
    ] = await Promise.all([
      attentionTargetsPromise,
      attachmentsPromise,
      clientNoncePromise,
      resolveRecipients(db, channel, committed, env),
      reachIsParticipantSet(channel.type)
        ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
            db,
            channel.id,
            (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
            channel,
          )
        : Promise.resolve(null),
      loadParentChannelTypeIfNeeded(channel),
    ])
    contentCandidates = resolvedRecipients.userIds
    largePublicOnlineUserIds = resolvedRecipients.largePublicOnlineUserIds
  } else {
    const [loadedMessage, loadedAttentionTargets, loadedAttachments, loadedClientNonce] =
      await Promise.all([
        messagePromise
          ? messagePromise
          : knownMessage
            ? Promise.resolve(knownMessage)
            : withD1Retry(() => queries.communityMessage.getMessage(db, messageId), {
                route: "message-dispatcher:message",
              }),
        attentionTargetsPromise,
        attachmentsPromise,
        clientNoncePromise,
      ])
    if (!loadedMessage) throw new Error("committed message not found")
    message = loadedMessage
    attentionTargets = loadedAttentionTargets
    attachments = loadedAttachments
    clientNonce = loadedClientNonce

    replyTargetPromise = message.replyToId
      ? withD1Retry(
          () =>
            queries.communityMessage
              .getMessagesByIdsInScope(db, [message.replyToId!], { channelId: message.channelId })
              .then((rows) => rows[0] ?? null),
          { route: "message-dispatcher:reply" },
        )
      : Promise.resolve(null)

    const loadedChannel =
      committed?.channel && committed.channel.id === message.channelId
        ? committed.channel
        : await withD1Retry(() => queries.communityChannel.getChannel(db, message.channelId), {
            route: "message-dispatcher:channel",
          })
    if (!loadedChannel || loadedChannel.id !== message.channelId) {
      void replyTargetPromise.catch(() => undefined)
      throw new Error("committed message scope not found")
    }
    channel = loadedChannel
    let resolvedRecipients: { userIds: string[]; largePublicOnlineUserIds?: ReadonlySet<string> | null }
    ;[resolvedRecipients, participantCandidates, parentChannelType] = await Promise.all([
      resolveRecipients(db, channel, committed, env),
      reachIsParticipantSet(channel.type)
        ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
            db,
            channel.id,
            (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
            channel,
          )
        : Promise.resolve(null),
      loadParentChannelTypeIfNeeded(channel),
    ])
    contentCandidates = resolvedRecipients.userIds
    largePublicOnlineUserIds = resolvedRecipients.largePublicOnlineUserIds
  }

  const rawAttentionUserIds = attentionTargets.map((target) => target.userId)
  const isLargePublic = largePublicOnlineUserIds !== undefined
  const contentUserIds = isLargePublic
    ? uniqueIds([message.authorId, ...rawAttentionUserIds, ...contentCandidates])
    : uniqueIds(contentCandidates)
  const largePublicBrowserUserIds =
    largePublicOnlineUserIds !== undefined
      ? new Set(
          largePublicOnlineUserIds !== null
            ? [message.authorId, ...rawAttentionUserIds, ...largePublicOnlineUserIds]
            : [message.authorId, ...rawAttentionUserIds],
        )
      : undefined
  const contentSet = new Set(contentUserIds)
  const joinedParticipantUserIds = [...new Set(structural.joinedParticipantUserIds ?? [])]
  if (
    joinedParticipantUserIds.some(
      (id) => (!channel.serverId && !channel.parentChannelId) || !contentSet.has(id),
    )
  ) {
    void replyTargetPromise.catch(() => undefined)
    throw new Error("committed participant outcome is outside message scope")
  }

  const notificationCandidates = participantCandidates ?? (isLargePublic ? contentUserIds : contentCandidates)
  const candidateNotificationUserIds = uniqueIds(notificationCandidates).filter(
    (id) => id !== message.authorId,
  )
  const attentionIds = uniqueIds(rawAttentionUserIds).filter((id) => id !== message.authorId)
  const eligibilityUserIds = uniqueIds([...candidateNotificationUserIds, ...attentionIds])
  const notificationUserIds = candidateNotificationUserIds.filter((id) => contentSet.has(id))

  return {
    message,
    channel,
    ...(committed?.channelIsPrivate !== undefined ? { channelIsPrivate: committed.channelIsPrivate } : {}),
    ...(parentChannelType !== undefined ? { parentChannelType } : {}),
    anchorCreatorId: committed?.parentChannel?.creatorId ?? channel.creatorId,
    attachments,
    clientNonce,
    ...(committed?.authorResourceProfile
      ? { authorResourceProfile: committed.authorResourceProfile }
      : {}),
    replyTargetPromise,
    contentUserIds,
    notificationUserIds,
    attentionIds,
    eligibilityUserIds,
    joinedParticipantUserIds,
    ...(largePublicBrowserUserIds ? { largePublicBrowserUserIds } : {}),
  }
}

export async function resolveAudienceAndWake(
  db: Database,
  core: ApiCommittedMessageCore,
): Promise<ApiAudienceAndWakePlan> {
  const canBatch =
    typeof db.batch === "function"
    && typeof (db as unknown as { select?: unknown }).select === "function"
    && typeof queries.communityBatchReads?.batchResolveAudienceAndPush === "function"
  const isSystemMessage = isSystemMessageType(core.message.type)
  const shouldPrefetchPush = canBatch && !isSystemMessage && core.notificationUserIds.length <= 50
  let eligibility: Awaited<ReturnType<typeof queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers>>
  let wakeCandidates: ApiWakeCandidateRow[]
  let rawPrefetchedPush: Array<{ userId: string; installationId: string }> | undefined
  if (canBatch) {
    const batched = await withD1Retry(
      () =>
        queries.communityBatchReads.batchResolveAudienceAndPush(db, {
          eligibilityUserIds: core.eligibilityUserIds,
          notificationUserIds: core.notificationUserIds,
          messageId: core.message.id,
          channelId: core.message.channelId,
          newSeq: core.message.seq,
          includePushTargets: shouldPrefetchPush,
        }),
      { route: "message-dispatcher:audience-batch" },
    )
    eligibility = batched.eligibility
    wakeCandidates = batched.wakeCandidates
    rawPrefetchedPush = batched.pushTargets
  } else {
    ;[eligibility, wakeCandidates] = await Promise.all([
      withD1Retry(
        () =>
          queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
            db,
            core.eligibilityUserIds,
            core.message.id,
          ),
        { route: "message-dispatcher:eligibility" },
      ),
      withD1Retry(
        () =>
          queries.communityBot.findWakeCandidates(db, {
            recipients: core.notificationUserIds,
            channelId: core.message.channelId,
            newSeq: core.message.seq,
          }),
        { route: "message-dispatcher:wake-candidates" },
      ),
    ])
  }

  const allowed = (userId: string) => {
    const state = eligibility.get(userId)
    return Boolean(
      state?.isReadable
        && state.isUnread
        && queries.communityNotificationSetting.policyAllows(
          state.currentLevel,
          state.hasAttention,
        ),
    )
  }
  const unreadMentionUserIds = isSystemMessage
    ? []
    : core.notificationUserIds.filter((id) => {
        const state = eligibility.get(id)
        return allowed(id) && Boolean(state?.hasAttention)
      })
  const unreadMentionSet = new Set(unreadMentionUserIds)
  const unreadPlainUserIds = isSystemMessage
    ? []
    : core.notificationUserIds.filter((id) => allowed(id) && !unreadMentionSet.has(id))
  const unreadPassiveUserIds = isSystemMessage
    ? []
    : core.notificationUserIds.filter((id) => {
        const state = eligibility.get(id)
        return Boolean(state?.isReadable && state.isUnread && !state.isBot && !allowed(id))
      })
  const mentionUserIds = isSystemMessage
    ? []
    : core.attentionIds.filter((id) => {
        const state = eligibility.get(id)
        return allowed(id) && Boolean(state?.hasAttention)
      })
  const browserExcludedBotUserIds = new Set<string>()
  if (core.authorResourceProfile?.kind === "bot") {
    browserExcludedBotUserIds.add(core.message.authorId)
  }
  for (const [userId, state] of eligibility) {
    if (state.isBot) browserExcludedBotUserIds.add(userId)
  }
  const notificationSet = new Set(core.notificationUserIds)
  const seenWakeBotIds = new Set<string>()
  let eligibleWakeCandidates: ApiWakeCandidateRow[] = []
  for (const candidate of wakeCandidates) {
    browserExcludedBotUserIds.add(candidate.botUserId)
    if (isSystemMessage) continue
    if (seenWakeBotIds.has(candidate.botUserId)) continue
    if (!notificationSet.has(candidate.botUserId) || !allowed(candidate.botUserId)) continue
    seenWakeBotIds.add(candidate.botUserId)
    eligibleWakeCandidates.push(candidate)
  }
  if (
    eligibleWakeCandidates.length > 0
    && core.channel.serverId
    && core.channelIsPrivate !== false
    && (core.channelIsPrivate === true || core.channel.categoryId || core.channel.parentChannelId)
  ) {
    const anchorId = core.channel.parentChannelId ?? core.channel.id
    let isPrivate: boolean | undefined = core.channelIsPrivate
    let anchorCreatorId = core.anchorCreatorId ?? core.channel.creatorId
    if (isPrivate === undefined) {
      const [priv, anchor] = await Promise.all([
        withD1Retry(() => queries.communityChannel.isChannelPrivate(db, anchorId), {
          route: "message-dispatcher:private-anchor-check",
        }),
        core.channel.parentChannelId
          ? withD1Retry(() => queries.communityChannel.getChannel(db, anchorId), {
              route: "message-dispatcher:private-anchor-channel",
            })
          : Promise.resolve(core.channel),
      ])
      isPrivate = priv
      anchorCreatorId = anchor?.creatorId ?? anchorCreatorId
    }
    if (isPrivate) {
      const blockedBotIds = await withD1Retry(
        () =>
          queries.communityMember.findUnattendedPrivateChannelBotIds(db, {
            serverId: core.channel.serverId!,
            channelId: anchorId,
            channelCreatorId: anchorCreatorId ?? null,
            botUserIds: eligibleWakeCandidates.map((c) => c.botUserId),
          }),
        { route: "message-dispatcher:private-unattended-bots" },
      )
      if (blockedBotIds.size > 0) {
        eligibleWakeCandidates = eligibleWakeCandidates.filter((c) => !blockedBotIds.has(c.botUserId))
      }
    }
  }
  const wakeBotUserIds = eligibleWakeCandidates.map((candidate) => candidate.botUserId)
  const candidatePushUserIds = uniqueIds([
    ...unreadPlainUserIds,
    ...unreadMentionUserIds,
    ...mentionUserIds,
  ]).filter((id) => !browserExcludedBotUserIds.has(id))
  const candidatePushSet = rawPrefetchedPush !== undefined ? new Set(candidatePushUserIds) : null
  const prefetchedPushTargets =
    rawPrefetchedPush !== undefined
      ? rawPrefetchedPush.filter((target) => candidatePushSet!.has(target.userId))
      : undefined

  const readableContentUserIds = core.largePublicBrowserUserIds
    ? new Set<string>([
        core.message.authorId,
        ...[...eligibility.entries()].filter(([, state]) => state.isReadable).map(([userId]) => userId),
      ])
    : undefined

  return {
    unreadPlainUserIds,
    unreadMentionUserIds,
    unreadPassiveUserIds,
    mentionUserIds,
    wakeBotUserIds,
    eligibleWakeCandidates,
    candidatePushUserIds,
    ...(prefetchedPushTargets !== undefined ? { prefetchedPushTargets } : {}),
    browserExcludedBotUserIds,
    ...(readableContentUserIds ? { readableContentUserIds } : {}),
  }
}

export async function resolvePushTargets(
  db: Database,
  candidatePushUserIds: readonly string[],
): Promise<Array<{ userId: string; installationId: string }>> {
  if (candidatePushUserIds.length === 0) return []
  return withD1Retry(
    () => queries.communityPushDevice.listActivePushTargetsForUsers(db, [...candidatePushUserIds]),
    { route: "message-dispatcher:push-devices" },
  )
}

export async function hydrateBrowserMessage(
  db: Database,
  core: ApiCommittedMessageCore,
  contract: CommunityContract,
  mediaSigningSecret?: string,
): Promise<{
  operationId: CommunityDeliveryOperationId
  messageEvent: MessageDeliveryBatch["messageEvent"]
}> {
  const { message, channel, attachments, clientNonce, replyTargetPromise } = core
  const canHaveApprovalCards = channel.type === "dm" || (channel.type === "thread" && !channel.serverId)
  const creationRequestPromise =
    canHaveApprovalCards && message.type === "bot_creation_request"
      ? queries.communityBotCreation
          .hydrateCreationRequestsForDmMessages(db, [message.id], message.authorId)
          .then((map) => map.get(message.id))
      : Promise.resolve(undefined)
  const serverSetupRequestPromise =
    canHaveApprovalCards && message.type === "server_setup_request"
      ? queries.communityServerSetup
          .hydrateServerSetupRequestsForDmMessages(db, [message.id], message.authorId)
          .then((map) => map.get(message.id))
      : Promise.resolve(undefined)
  const botTriggerRequestPromise =
    canHaveApprovalCards && message.type === "bot_trigger_request"
      ? queries.communityBotTriggerRequest
          .hydrateBotTriggerRequestsForDmMessages(db, [message.id], message.authorId)
          .then((map) => map.get(message.id))
      : Promise.resolve(undefined)

  const [replyTarget, creationRequest, serverSetupRequest, botTriggerRequest, operationId] =
    await Promise.all([
      replyTargetPromise,
      creationRequestPromise,
      serverSetupRequestPromise,
      botTriggerRequestPromise,
      deriveCommunityDeliveryOperationId(message.id),
    ])

  const { relatedContext, resourceAttachments } = await runWithRequestMediaEdge(
    mediaSigningSecret,
    async () => ({
      relatedContext: (
        await loadApiMessageContext(
          db,
          message.authorId,
          [],
          () => Promise.resolve(replyTarget ? [replyTarget] : []),
          { skipEmpty: true },
        )
      )(message.channelId),
      resourceAttachments: groupAttachments(attachments)[message.id] ?? [],
    }),
    [channel.id, { channel, isPrivate: core.channelIsPrivate }],
  )
  const messageInput = {
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId: message.channelId,
    ...(channel.serverId ? { serverId: channel.serverId } : {}),
    ...(channel.parentChannelId ? { parentChannelId: channel.parentChannelId } : {}),
    relatedMessages: relatedContext.relatedMessages,
    message: mapMessageForWs(
      message,
      {
        replyMap: relatedContext.replyMap,
        botCreation: creationRequest,
        serverSetup: serverSetupRequest,
        botTrigger: botTriggerRequest,
        clientNonce: clientNonce ?? undefined,
        resourceAttachments,
      },
      contract,
      message.channelId,
    ),
  }
  const allMessages = [messageInput.message, ...(relatedContext.relatedMessages ?? [])]
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  const profiles = await createActorEgress(db, "").projectCommittedMessageProfiles({
    channel,
    ...(core.parentChannelType !== undefined ? { parentChannelType: core.parentChannelType } : {}),
    authorId: message.authorId,
    authorResourceProfile: core.authorResourceProfile,
    requiredProfileIds,
    contentUserIds: core.contentUserIds,
  })
  const messageResult = validateCommunityWsEvent({ ...messageInput, profiles }, contract)
  if (!messageResult.ok || messageResult.event.type !== WS_EVENTS.MESSAGE_CREATE) {
    throw new Error("Invalid committed message event")
  }
  return {
    operationId,
    messageEvent: messageResult.event,
  }
}

export function buildBrowserBatch(
  core: ApiCommittedMessageCore,
  audience: ApiAudienceAndWakePlan,
  messageEvent: MessageDeliveryBatch["messageEvent"],
  contract: CommunityContract,
): MessageDeliveryBatch {
  const { message, channel, contentUserIds, joinedParticipantUserIds, largePublicBrowserUserIds } = core
  const filterBrowserTargets = (ids: readonly string[]) =>
    ids.filter(
      (id) =>
        !audience.browserExcludedBotUserIds.has(id)
        && (largePublicBrowserUserIds === undefined
          || (largePublicBrowserUserIds.has(id) && Boolean(audience.readableContentUserIds?.has(id)))),
    )
  const browserContentUserIds = filterBrowserTargets(contentUserIds)
  const browserJoinedParticipantUserIds = filterBrowserTargets(joinedParticipantUserIds)
  const includeParent = Boolean(channel.parentChannelId)
  const parentProjectionUserIds = includeParent ? browserContentUserIds : []
  const parentProjection = includeParent
    ? ({
        type: WS_EVENTS.CHILD_CHANNEL_UPDATE,
        parentChannelId: channel.parentChannelId!,
        channelId: channel.id,
        changes: {
          messageCount: channel.messageCount,
          lastMessageAt: channel.lastMessageAt,
        },
      } as const)
    : undefined

  const browserUnreadPassiveUserIds = filterBrowserTargets(audience.unreadPassiveUserIds)
  return {
    communityContract: contract,
    messageId: message.id,
    messageEvent,
    contentUserIds: browserContentUserIds,
    unreadPlainUserIds: filterBrowserTargets(audience.unreadPlainUserIds),
    unreadMentionUserIds: filterBrowserTargets(audience.unreadMentionUserIds),
    ...(browserUnreadPassiveUserIds.length > 0
      ? { unreadPassiveUserIds: browserUnreadPassiveUserIds }
      : {}),
    mentionUserIds: filterBrowserTargets(audience.mentionUserIds),
    ...(joinedParticipantUserIds.length
      ? {
          joinedParticipantUserIds: browserJoinedParticipantUserIds,
          rosterRefreshUserId: joinedParticipantUserIds[0]!,
        }
      : {}),
    ...(parentProjection ? { parentProjection, parentProjectionUserIds } : {}),
  }
}
