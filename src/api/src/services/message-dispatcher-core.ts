import { communityMessageProfileIds, deriveCommunityDeliveryOperationId, projectCommunityResourceProfile, reachIsParticipantSet, validateCommunityWsEvent, WS_EVENTS, type CommunityContract, type CommunityDeliveryOperationId, type CommunityResourceProfile, type MessageDeliveryBatch } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { groupAttachments } from "./member-dto"
import {
  loadApiMessageContext,
  mapMessageForWs,
  readCommunityMessageProfiles,
} from "./message-payload"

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
}

export interface ApiCommittedMessageDispatchContext {
  message?: ApiCommittedMessageCore["message"]
  channel?: ApiCommittedMessageCore["channel"]
  channelIsPrivate?: boolean
  parentChannel?: {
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
  browserExcludedBotUserIds: ReadonlySet<string>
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

async function resolveRecipients(
  db: Database,
  channel: ApiCommittedMessageCore["channel"],
  committed?: ApiCommittedMessageDispatchContext,
): Promise<string[]> {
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
  return queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
    db,
    channel.id,
    (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
    preloadedChannel,
  )
}

export async function loadCommittedMessageCore(
  db: Database,
  messageId: string,
  structural: ApiCommittedMessageStructuralOutcome,
  messagePromise?: Promise<ApiCommittedMessageRow>,
  committed?: ApiCommittedMessageDispatchContext,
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
  let participantCandidates: string[] | null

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
    ;[attentionTargets, attachments, clientNonce, contentCandidates, participantCandidates] =
      await Promise.all([
        attentionTargetsPromise,
        attachmentsPromise,
        clientNoncePromise,
        resolveRecipients(db, channel, committed),
        reachIsParticipantSet(channel.type)
          ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
              db,
              channel.id,
              (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
              channel,
            )
          : Promise.resolve(null),
      ])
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
    ;[contentCandidates, participantCandidates] = await Promise.all([
      resolveRecipients(db, channel, committed),
      reachIsParticipantSet(channel.type)
        ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
            db,
            channel.id,
            (phase, query) => withD1Retry(query, { route: RECIPIENT_RETRY_ROUTE[phase] }),
            channel,
          )
        : Promise.resolve(null),
    ])
  }

  const contentUserIds = uniqueIds(contentCandidates)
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

  const isWorkThreadApprovalCard =
    channel.type === "work_thread"
    && (message.type === "bot_creation_request"
      || message.type === "server_setup_request"
      || message.type === "bot_trigger_request")
  const notificationCandidates = participantCandidates ?? contentCandidates
  const candidateNotificationUserIds = uniqueIds(notificationCandidates).filter(
    (id) => isWorkThreadApprovalCard || id !== message.authorId,
  )
  const attentionIds = uniqueIds(attentionTargets.map((target) => target.userId)).filter(
    (id) => isWorkThreadApprovalCard || id !== message.authorId,
  )
  const eligibilityUserIds = uniqueIds([...candidateNotificationUserIds, ...attentionIds])
  const notificationUserIds = candidateNotificationUserIds.filter((id) => contentSet.has(id))

  return {
    message,
    channel,
    ...(committed?.channelIsPrivate !== undefined ? { channelIsPrivate: committed.channelIsPrivate } : {}),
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
  }
}

export async function resolveAudienceAndWake(
  db: Database,
  core: ApiCommittedMessageCore,
): Promise<ApiAudienceAndWakePlan> {
  const [eligibility, wakeCandidates] = await Promise.all([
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
  const isSystemMessage = core.message.type === "system"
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

  return {
    unreadPlainUserIds,
    unreadMentionUserIds,
    unreadPassiveUserIds,
    mentionUserIds,
    wakeBotUserIds,
    eligibleWakeCandidates,
    candidatePushUserIds,
    browserExcludedBotUserIds,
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
): Promise<{
  operationId: CommunityDeliveryOperationId
  messageEvent: MessageDeliveryBatch["messageEvent"]
}> {
  const { message, channel, attachments, clientNonce, replyTargetPromise } = core
  const canHaveApprovalCards = channel.type === "dm" || channel.type === "work_thread"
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
    channel.type === "dm" && message.type === "bot_trigger_request"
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

  const relatedContext = (
    await loadApiMessageContext(
      db,
      message.authorId,
      [],
      () => Promise.resolve(replyTarget ? [replyTarget] : []),
      { skipEmpty: true },
    )
  )(message.channelId)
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
        resourceAttachments: groupAttachments(attachments)[message.id] ?? [],
      },
      contract,
      message.channelId,
    ),
  }
  const allMessages = [messageInput.message, ...(relatedContext.relatedMessages ?? [])]
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  const isGroupDmSurface = !channel.serverId && (channel.type === "group_dm" || channel.type === "thread")
  let profiles: CommunityResourceProfile[]
  if (
    core.authorResourceProfile
    && requiredProfileIds.length === 1
    && requiredProfileIds[0] === core.authorResourceProfile.id
  ) {
    let authorProfile = core.authorResourceProfile
    const shouldMaskAuthor =
      authorProfile.kind === "bot"
      && (isGroupDmSurface
        || (Boolean(channel.serverId)
          && (await queries.communityUserProfile.resolveHiddenBotIdsInServer(db, channel.serverId, [
            { id: authorProfile.id, isBot: true, ownerUserId: authorProfile.ownerUserId ?? null },
          ])).has(authorProfile.id)))
    if (shouldMaskAuthor) {
      authorProfile = projectCommunityResourceProfile({
        id: authorProfile.id,
        name: authorProfile.name,
        discriminator: authorProfile.discriminator,
        image: authorProfile.avatar,
        avatarVersion: authorProfile.avatarVersion,
        isBot: true,
        revealBot: false,
        bannerColor: authorProfile.bannerColor ?? null,
      })
    }
    profiles = [authorProfile]
  } else {
    profiles = await readCommunityMessageProfiles(
      db,
      allMessages,
      undefined,
      channel.serverId
        ? { viewerId: "", serverId: channel.serverId }
        : isGroupDmSurface
          ? { viewerId: "", alwaysHideNonFriends: true }
          : undefined,
    )
  }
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
  const { message, channel, contentUserIds, joinedParticipantUserIds } = core
  const excludeBots = (ids: readonly string[]) =>
    audience.browserExcludedBotUserIds.size === 0
      ? [...ids]
      : ids.filter((id) => !audience.browserExcludedBotUserIds.has(id))
  const browserContentUserIds = excludeBots(contentUserIds)
  const browserJoinedParticipantUserIds = excludeBots(joinedParticipantUserIds)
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

  const browserUnreadPassiveUserIds = excludeBots(audience.unreadPassiveUserIds)
  return {
    communityContract: contract,
    messageId: message.id,
    messageEvent,
    contentUserIds: browserContentUserIds,
    unreadPlainUserIds: excludeBots(audience.unreadPlainUserIds),
    unreadMentionUserIds: excludeBots(audience.unreadMentionUserIds),
    ...(browserUnreadPassiveUserIds.length > 0
      ? { unreadPassiveUserIds: browserUnreadPassiveUserIds }
      : {}),
    mentionUserIds: excludeBots(audience.mentionUserIds),
    ...(joinedParticipantUserIds.length
      ? {
          joinedParticipantUserIds: browserJoinedParticipantUserIds,
          rosterRefreshUserId: joinedParticipantUserIds[0]!,
        }
      : {}),
    ...(parentProjection ? { parentProjection, parentProjectionUserIds } : {}),
  }
}
