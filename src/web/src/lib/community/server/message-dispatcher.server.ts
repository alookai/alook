import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { buildUnreadWakeCommandFromResolved, type WakeAuditInput } from "@alook/shared/wake-dispatch"
import { communityMessageProfileIds, deriveCommunityDeliveryOperationId, validateCommunityWsEvent, reachIsParticipantSet, WS_EVENTS, MAX_LOCAL_WAKE_FRAMES, createLogger, type AgentWakeCommand, type CommunityDeliveryOperationId, type CommunityResourceProfile, type HostCommand, type MessageDeliveryBatch, type CommunityContract, type AlookQueueTask } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { mapMessageForWs, loadApiMessageContext, readCommunityMessageProfiles } from "./message-payload.server"
import { sendMessageDeliveryBatch } from "./message-delivery-transport.server"
import { enqueueQueueTasks } from "./queue-producer.server"
import { recordDirectWakeAudits, sendDirectMachineWakes } from "./wake-delivery-transport.server"
import {
  clearInFlightCommittedDispatch,
  getInFlightCommittedDispatch,
  setInFlightCommittedDispatch,
  type InFlightCommittedDispatch,
} from "../messages/committed-dispatch-cache"

import { collectAttachmentPiiOwners, groupAttachments } from "../messages/messages"

const log = createLogger({ service: "committed-message-dispatcher" })
const DIRECT_WAKE_MACHINE_CONCURRENCY = 6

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

async function resolveRecipients(
  db: Database,
  channel: CommittedMessageCore["channel"],
): Promise<string[]> {
  return queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
    db,
    channel.id,
    (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
    channel,
  )
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

type CommittedMessageCore = {
  message: NonNullable<Awaited<ReturnType<typeof queries.communityMessage.getMessage>>>
  channel: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>>
  attachments: Awaited<ReturnType<typeof queries.communityAttachment.listMessageAttachments>>
  clientNonce: Awaited<ReturnType<typeof queries.communityMessage.getMessageClientNonceForDelivery>>
  authorResourceProfile?: CommunityResourceProfile
  replyTargetPromise: Promise<Awaited<ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>>[number] | null>
  contentUserIds: string[]
  notificationUserIds: string[]
  attentionIds: string[]
  eligibilityUserIds: string[]
  joinedParticipantUserIds: string[]
}

export type CommittedMessageDispatchContext = {
  message?: CommittedMessageCore["message"]
  channel?: CommittedMessageCore["channel"]
  attachments?: CommittedMessageCore["attachments"]
  clientNonce?: CommittedMessageCore["clientNonce"]
  authorResourceProfile?: CommunityResourceProfile
}

type WakeCandidateRow = Awaited<ReturnType<typeof queries.communityBot.findWakeCandidates>>[number]

type AudienceAndWakePlan = {
  unreadPlainUserIds: string[]
  unreadMentionUserIds: string[]
  unreadPassiveUserIds: string[]
  mentionUserIds: string[]
  wakeBotUserIds: string[]
  eligibleWakeCandidates: WakeCandidateRow[]
  candidatePushUserIds: string[]
  browserExcludedBotUserIds: ReadonlySet<string>
}

type CommittedMessageRow = Awaited<ReturnType<typeof queries.communityMessage.getMessage>>

type CommittedMessageDispatchHandle = InFlightCommittedDispatch<
  CommittedMessageCore,
  AudienceAndWakePlan,
  SharedChannelRefOutcome | null,
  CommittedMessageRow
>

async function loadCommittedMessageCore(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome,
  messagePromise?: Promise<CommittedMessageRow>,
  committed?: CommittedMessageDispatchContext,
): Promise<CommittedMessageCore> {
  const knownMessage = committed?.message && committed.message.id === messageId
    ? committed.message
    : undefined
  const knownChannel = knownMessage && committed?.channel && committed.channel.id === knownMessage.channelId
    ? committed.channel
    : undefined

  const attentionTargetsPromise = withD1Retry(
    () => queries.communityMention.listMessageAttentionTargets(db, messageId),
    { route: "message-dispatcher:attention" },
  )
  const attachmentsPromise = committed?.attachments !== undefined
    ? Promise.resolve(committed.attachments)
    : withD1Retry(
        () => queries.communityAttachment.listMessageAttachments(db, messageId),
        { route: "message-dispatcher:attachments" },
      )
  const clientNoncePromise = committed?.clientNonce !== undefined
    ? Promise.resolve(committed.clientNonce)
    : withD1Retry(
        () => queries.communityMessage.getMessageClientNonceForDelivery(db, messageId),
        { route: "message-dispatcher:client-nonce" },
      )

  let message: CommittedMessageCore["message"]
  let channel: CommittedMessageCore["channel"]
  let replyTargetPromise: CommittedMessageCore["replyTargetPromise"]
  let attentionTargets: Awaited<typeof attentionTargetsPromise>
  let attachments: CommittedMessageCore["attachments"]
  let clientNonce: CommittedMessageCore["clientNonce"]
  let contentCandidates: string[]
  let participantCandidates: string[] | null

  if (knownMessage && knownChannel) {
    message = knownMessage
    channel = knownChannel
    replyTargetPromise = message.replyToId
      ? withD1Retry(
          () => queries.communityMessage
            .getMessagesByIdsInScope(db, [message.replyToId!], { channelId: message.channelId })
            .then((rows) => rows[0] ?? null),
          { route: "message-dispatcher:reply" },
        )
      : Promise.resolve(null)
    ;[attentionTargets, attachments, clientNonce, contentCandidates, participantCandidates] = await Promise.all([
      attentionTargetsPromise,
      attachmentsPromise,
      clientNoncePromise,
      resolveRecipients(db, channel),
      reachIsParticipantSet(channel.type)
        ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
            db,
            channel.id,
            (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
            channel,
          )
        : Promise.resolve(null),
    ])
  } else {
    const [loadedMessage, loadedAttentionTargets, loadedAttachments, loadedClientNonce] = await Promise.all([
      messagePromise
        ? messagePromise
        : knownMessage
          ? Promise.resolve(knownMessage)
          : withD1Retry(
              () => queries.communityMessage.getMessage(db, messageId),
              { route: "message-dispatcher:message" },
            ),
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
          () => queries.communityMessage
            .getMessagesByIdsInScope(db, [message.replyToId!], { channelId: message.channelId })
            .then((rows) => rows[0] ?? null),
          { route: "message-dispatcher:reply" },
        )
      : Promise.resolve(null)

    const loadedChannel = committed?.channel && committed.channel.id === message.channelId
      ? committed.channel
      : await withD1Retry(
          () => queries.communityChannel.getChannel(db, message.channelId),
          { route: "message-dispatcher:channel" },
        )
    if (!loadedChannel || loadedChannel.id !== message.channelId) {
      void replyTargetPromise.catch(() => {})
      throw new Error("committed message scope not found")
    }
    channel = loadedChannel

    ;[contentCandidates, participantCandidates] = await Promise.all([
      resolveRecipients(db, channel),
      reachIsParticipantSet(channel.type)
        ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
            db,
            channel.id,
            (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
            channel,
          )
        : Promise.resolve(null),
    ])
  }

  const contentUserIds = unique(contentCandidates)
  const contentSet = new Set(contentUserIds)
  const joinedParticipantUserIds = [...new Set(structural.joinedParticipantUserIds ?? [])]
  if (joinedParticipantUserIds.some((id) => (!channel.serverId && !channel.parentChannelId) || !contentSet.has(id))) {
    void replyTargetPromise.catch(() => {})
    throw new Error("committed participant outcome is outside message scope")
  }

  const notificationCandidates = participantCandidates ?? contentCandidates
  const candidateNotificationUserIds = unique(notificationCandidates).filter((id) => id !== message.authorId)
  const attentionIds = unique(attentionTargets.map((target) => target.userId))
    .filter((id) => id !== message.authorId)
  const eligibilityUserIds = unique([...candidateNotificationUserIds, ...attentionIds])
  const notificationUserIds = candidateNotificationUserIds.filter((id) => contentSet.has(id))

  return {
    message,
    channel,
    attachments,
    clientNonce,
    ...(committed?.authorResourceProfile ? { authorResourceProfile: committed.authorResourceProfile } : {}),
    replyTargetPromise,
    contentUserIds,
    notificationUserIds,
    attentionIds,
    eligibilityUserIds,
    joinedParticipantUserIds,
  }
}

async function resolveAudienceAndWake(
  db: Database,
  core: CommittedMessageCore,
): Promise<AudienceAndWakePlan> {
  const [eligibility, wakeCandidates] = await Promise.all([
    withD1Retry(
      () => queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
        db,
        core.eligibilityUserIds,
        core.message.id,
      ),
      { route: "message-dispatcher:eligibility" },
    ),
    withD1Retry(
      () => queries.communityBot.findWakeCandidates(db, {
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
      )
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
    : core.notificationUserIds.filter(
        (id) => allowed(id) && !unreadMentionSet.has(id),
      )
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
  for (const [userId, state] of eligibility) {
    if (state.isBot) browserExcludedBotUserIds.add(userId)
  }
  const notificationSet = new Set(core.notificationUserIds)
  const seenWakeBotIds = new Set<string>()
  const eligibleWakeCandidates: WakeCandidateRow[] = []
  for (const candidate of wakeCandidates) {
    browserExcludedBotUserIds.add(candidate.botUserId)
    if (seenWakeBotIds.has(candidate.botUserId)) continue
    if (!notificationSet.has(candidate.botUserId) || !allowed(candidate.botUserId)) continue
    seenWakeBotIds.add(candidate.botUserId)
    eligibleWakeCandidates.push(candidate)
  }
  const wakeBotUserIds = eligibleWakeCandidates.map((candidate) => candidate.botUserId)
  const candidatePushUserIds = unique([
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

async function resolvePushTargets(
  db: Database,
  candidatePushUserIds: readonly string[],
): Promise<Array<{ userId: string; installationId: string }>> {
  if (candidatePushUserIds.length === 0) return []
  return withD1Retry(
    () => queries.communityPushDevice.listActivePushTargetsForUsers(db, [...candidatePushUserIds]),
    { route: "message-dispatcher:push-devices" },
  )
}

async function hydrateBrowserMessage(
  db: Database,
  core: CommittedMessageCore,
  contract: CommunityContract,
): Promise<{
  operationId: CommunityDeliveryOperationId
  messageEvent: MessageDeliveryBatch["messageEvent"]
  attachmentPiiOwnerById?: Record<string, string>
}> {
  const { message, channel, attachments, clientNonce, replyTargetPromise } = core
  const canHaveApprovalCards = channel.type === "dm" || channel.type === "work_thread"
  const creationRequestPromise = canHaveApprovalCards && message.type === "bot_creation_request"
    ? queries.communityBotCreation.hydrateCreationRequestsForDmMessages(db, [message.id], message.authorId)
        .then((map) => map.get(message.id))
    : Promise.resolve(undefined)
  const serverSetupRequestPromise = canHaveApprovalCards && message.type === "server_setup_request"
    ? queries.communityServerSetup.hydrateServerSetupRequestsForDmMessages(db, [message.id], message.authorId)
        .then((map) => map.get(message.id))
    : Promise.resolve(undefined)
  const botTriggerRequestPromise = channel.type === "dm" && message.type === "bot_trigger_request"
    ? queries.communityBotTriggerRequest.hydrateBotTriggerRequestsForDmMessages(db, [message.id], message.authorId)
        .then((map) => map.get(message.id))
    : Promise.resolve(undefined)

  const [replyTarget, creationRequest, serverSetupRequest, botTriggerRequest, operationId] = await Promise.all([
    replyTargetPromise,
    creationRequestPromise,
    serverSetupRequestPromise,
    botTriggerRequestPromise,
    deriveCommunityDeliveryOperationId(message.id),
  ])

  const relatedContext = (await loadApiMessageContext(
    db,
    message.authorId,
    [],
    () => Promise.resolve(replyTarget ? [replyTarget] : []),
    { skipEmpty: true, preservePiiMetadataForWsDelivery: true },
  ))(message.channelId)
  const replyMap = relatedContext.replyMap
  const messageInput = {
    type: WS_EVENTS.MESSAGE_CREATE,
    channelId: message.channelId,
    ...(channel.serverId ? { serverId: channel.serverId } : {}),
    ...(channel.parentChannelId ? { parentChannelId: channel.parentChannelId } : {}),
    relatedMessages: relatedContext.relatedMessages,
    message: mapMessageForWs(message, {
      replyMap,
      botCreation: creationRequest,
      serverSetup: serverSetupRequest,
      botTrigger: botTriggerRequest,
      clientNonce: clientNonce ?? undefined,
      resourceAttachments: groupAttachments(attachments)[message.id] ?? [],
    }, contract, message.channelId),
  }
  const allMessages = [messageInput.message, ...(relatedContext.relatedMessages ?? [])]
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  const profiles = core.authorResourceProfile
    && requiredProfileIds.length === 1
    && requiredProfileIds[0] === core.authorResourceProfile.id
    ? [core.authorResourceProfile]
    : await readCommunityMessageProfiles(db, allMessages)
  const messageResult = validateCommunityWsEvent({ ...messageInput, profiles }, contract)
  if (!messageResult.ok || messageResult.event.type !== WS_EVENTS.MESSAGE_CREATE) throw new Error("Invalid committed message event")
  const attachmentPiiOwnerById = collectAttachmentPiiOwners(attachments, relatedContext.attachmentOwnerById)
  return { operationId, messageEvent: messageResult.event, ...(attachmentPiiOwnerById ? { attachmentPiiOwnerById } : {}) }
}

function buildBrowserBatch(
  core: CommittedMessageCore,
  audience: AudienceAndWakePlan,
  messageEvent: MessageDeliveryBatch["messageEvent"],
  contract: CommunityContract,
  attachmentPiiOwnerById?: Record<string, string>,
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

  const browserUnreadPassiveUserIds = excludeBots(audience.unreadPassiveUserIds)
  return {
    communityContract: contract,
    messageId: message.id,
    messageEvent,
    contentUserIds: browserContentUserIds,
    unreadPlainUserIds: excludeBots(audience.unreadPlainUserIds),
    unreadMentionUserIds: excludeBots(audience.unreadMentionUserIds),
    ...(browserUnreadPassiveUserIds.length > 0 ? { unreadPassiveUserIds: browserUnreadPassiveUserIds } : {}),
    mentionUserIds: excludeBots(audience.mentionUserIds),
    ...(joinedParticipantUserIds.length ? { joinedParticipantUserIds: browserJoinedParticipantUserIds, rosterRefreshUserId: joinedParticipantUserIds[0]! } : {}),
    ...(parentProjection
      ? { parentProjection, parentProjectionUserIds }
      : {}),
    ...(attachmentPiiOwnerById ? { attachmentPiiOwnerById } : {}),
  }
}

export async function planCommittedMessage(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome = {},
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
): Promise<MessageDeliveryPlan> {
  const core = await loadCommittedMessageCore(db, messageId, structural)
  const audiencePromise = resolveAudienceAndWake(db, core)
  const browserPromise = hydrateBrowserMessage(db, core, contract)
  const pushTargetsPromise = audiencePromise.then((audience) => resolvePushTargets(db, audience.candidatePushUserIds))
  const [audience, browser, pushTargets] = await Promise.all([
    audiencePromise,
    browserPromise,
    pushTargetsPromise,
  ])
  const pushUserIds = unique(pushTargets.map((target) => target.userId))
  const browserBatch = buildBrowserBatch(core, audience, browser.messageEvent, contract, browser.attachmentPiiOwnerById)

  return {
    ...browserBatch,
    operationId: browser.operationId,
    wakeBotUserIds: audience.wakeBotUserIds,
    pushUserIds,
    pushTargets,
  }
}

type PreparedDirectWake = {
  botUserId: string
  command: HostCommand
  audit: WakeAuditInput
}

type WakeScopeCore = Pick<CommittedMessageCore, "message" | "channel" | "attentionIds">

async function buildWakeCommandsForCandidates(
  db: Database,
  core: WakeScopeCore,
  candidates: readonly WakeCandidateRow[],
  prefetchedChannelRefPromise?: Promise<SharedChannelRefOutcome> | null,
): Promise<{
  byMachine: Map<string, PreparedDirectWake[]>
  fallbackBotIds: string[]
  channelRefFailed: boolean
}> {
  const fallbackBotIds: string[] = []
  const byMachine = new Map<string, PreparedDirectWake[]>()
  if (candidates.length === 0) {
    return { byMachine, fallbackBotIds, channelRefFailed: false }
  }
  const attentionSet = new Set(core.attentionIds)

  let sharedChannelRef: Awaited<ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>> = null
  if (core.channel.type !== "dm") {
    const outcome: SharedChannelRefOutcome = prefetchedChannelRefPromise
      ? await prefetchedChannelRefPromise
      : await withD1Retry(
          () => queries.communityAgentInbox.resolveUnreadNoticeChannel(
            db,
            { channelId: core.channel.id, channel: core.channel },
            candidates[0]!.botUserId,
          ),
          { route: "message-dispatcher:wake-channel-ref" },
        ).then(
          (ref): SharedChannelRefOutcome => ({ ok: true, ref }),
          (err): SharedChannelRefOutcome => ({ ok: false, err }),
        )
    if (!outcome.ok) {
      log.warn("committed_message_direct_wake_fallback", {
        messageId: core.message.id,
        reason: "channel_ref_lookup_failed",
        botCount: candidates.length,
        err: String(outcome.err),
      })
      return {
        byMachine,
        fallbackBotIds: candidates.map((candidate) => candidate.botUserId),
        channelRefFailed: true,
      }
    }
    sharedChannelRef = outcome.ref
    if (!sharedChannelRef) return { byMachine, fallbackBotIds, channelRefFailed: false }
  }

  for (const candidate of candidates) {
    let channelRef = sharedChannelRef
    if (core.channel.type === "dm") {
      try {
        channelRef = await withD1Retry(
          () => queries.communityAgentInbox.resolveUnreadNoticeChannel(
            db,
            { channelId: core.channel.id, channel: core.channel },
            candidate.botUserId,
          ),
          { route: "message-dispatcher:wake-channel-ref" },
        )
      } catch (err) {
        log.warn("committed_message_direct_wake_fallback", {
          messageId: core.message.id,
          machineId: candidate.machineId,
          reason: "channel_ref_lookup_failed",
          botCount: 1,
          err: String(err),
        })
        fallbackBotIds.push(candidate.botUserId)
        continue
      }
      if (!channelRef) continue
    }

    const built = await buildUnreadWakeCommandFromResolved({
      botUserId: candidate.botUserId,
      name: candidate.name,
      discriminator: candidate.discriminator,
      ownerUserId: candidate.ownerUserId ?? null,
      machineId: candidate.machineId,
      runtime: candidate.runtime,
      modelName: candidate.modelName ?? null,
      reasoningEffort: candidate.reasoningEffort ?? null,
      runtimeConfigRevision: candidate.runtimeConfigRevision ?? 0,
      messageId: core.message.id,
      channelId: core.channel.id,
      channel: channelRef!,
      seq: core.message.seq,
      authorId: core.message.authorId,
      isMention: attentionSet.has(candidate.botUserId),
    })

    const group = byMachine.get(built.machineId) ?? []
    group.push({
      botUserId: candidate.botUserId,
      command: built.command,
      audit: built.audit,
    })
    byMachine.set(built.machineId, group)
  }

  return { byMachine, fallbackBotIds, channelRefFailed: false }
}

export async function buildLocalMachineWakeCommands(
  db: Database,
  messageId: string,
  verifiedLocalMachineId: string,
): Promise<AgentWakeCommand[]> {
  const dispatchHandle = getInFlightCommittedDispatch<
    CommittedMessageCore,
    AudienceAndWakePlan,
    SharedChannelRefOutcome | null,
    CommittedMessageRow
  >(db, messageId)
  if (dispatchHandle) {
    const [core, audience, sharedChannelRef] = await Promise.all([
      dispatchHandle.corePromise,
      dispatchHandle.audiencePromise,
      dispatchHandle.sharedChannelRefPromise,
    ])
    const sameMachineEligible = audience.eligibleWakeCandidates
      .filter((candidate) => candidate.machineId === verifiedLocalMachineId)
      .slice(0, MAX_LOCAL_WAKE_FRAMES)
    if (sameMachineEligible.length === 0) return []
    const { byMachine } = await buildWakeCommandsForCandidates(
      db,
      core,
      sameMachineEligible,
      sharedChannelRef ? Promise.resolve(sharedChannelRef) : null,
    )
    const group = byMachine.get(verifiedLocalMachineId) ?? []
    return group
      .map((entry) => entry.command)
      .filter((command): command is AgentWakeCommand => command.type === "agent:wake")
      .slice(0, MAX_LOCAL_WAKE_FRAMES)
  }

  const [message, attentionTargets] = await Promise.all([
    withD1Retry(
      () => queries.communityMessage.getMessage(db, messageId),
      { route: "message-dispatcher:local-wake-message" },
    ),
    withD1Retry(
      () => queries.communityMention.listMessageAttentionTargets(db, messageId),
      { route: "message-dispatcher:local-wake-attention" },
    ),
  ])
  if (!message) return []

  const channel = await withD1Retry(
    () => queries.communityChannel.getChannel(db, message.channelId),
    { route: "message-dispatcher:local-wake-channel" },
  )
  if (!channel || channel.id !== message.channelId) return []

  const [contentCandidates, participantCandidates] = await Promise.all([
    resolveRecipients(db, channel),
    reachIsParticipantSet(channel.type)
      ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
          db,
          channel.id,
          (phase, query) => withD1Retry(query, { route: recipientRetryRoute[phase] }),
          channel,
        )
      : Promise.resolve(null),
  ])
  const contentSet = new Set(unique(contentCandidates))
  const notificationUserIds = unique(participantCandidates ?? contentCandidates)
    .filter((id) => id !== message.authorId && contentSet.has(id))
  if (notificationUserIds.length === 0) return []

  const wakeCandidates = await withD1Retry(
    () => queries.communityBot.findWakeCandidates(db, {
      recipients: notificationUserIds,
      channelId: message.channelId,
      newSeq: message.seq,
    }),
    { route: "message-dispatcher:local-wake-candidates" },
  )
  const notificationSet = new Set(notificationUserIds)
  const seenBotIds = new Set<string>()
  const sameMachineCandidates: WakeCandidateRow[] = []
  for (const candidate of wakeCandidates) {
    if (candidate.machineId !== verifiedLocalMachineId) continue
    if (seenBotIds.has(candidate.botUserId) || !notificationSet.has(candidate.botUserId)) continue
    seenBotIds.add(candidate.botUserId)
    sameMachineCandidates.push(candidate)
  }
  if (sameMachineCandidates.length === 0) return []

  const eligibility = await withD1Retry(
    () => queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
      db,
      sameMachineCandidates.map((candidate) => candidate.botUserId),
      message.id,
    ),
    { route: "message-dispatcher:local-wake-eligibility" },
  )
  const eligible = sameMachineCandidates
    .filter((candidate) => {
      const state = eligibility.get(candidate.botUserId)
      return Boolean(
        state?.isReadable
        && state.isUnread
        && queries.communityNotificationSetting.policyAllows(
          state.currentLevel,
          state.hasAttention,
        ),
      )
    })
    .slice(0, MAX_LOCAL_WAKE_FRAMES)
  if (eligible.length === 0) return []

  const attentionIds = unique(attentionTargets.map((target) => target.userId))
    .filter((id) => id !== message.authorId)
  const { byMachine } = await buildWakeCommandsForCandidates(
    db,
    { message, channel, attentionIds },
    eligible,
  )
  const group = byMachine.get(verifiedLocalMachineId) ?? []
  return group
    .map((entry) => entry.command)
    .filter((command): command is AgentWakeCommand => command.type === "agent:wake")
    .slice(0, MAX_LOCAL_WAKE_FRAMES)
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      await worker(items[index]!)
    }
  })
  await Promise.all(workers)
}

type SharedChannelRefOutcome =
  | { ok: true; ref: Awaited<ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>> }
  | { ok: false; err: unknown }

async function dispatchDirectBotWakes(
  db: Database,
  core: CommittedMessageCore,
  candidates: readonly WakeCandidateRow[],
  executionContext?: ExecutionContext,
  prefetchedChannelRefPromise?: Promise<SharedChannelRefOutcome> | null,
): Promise<number> {
  if (candidates.length === 0) return 0

  const enqueueFallback = async (botIds: readonly string[]) => {
    const uniqueBotIds = unique(botIds)
    if (uniqueBotIds.length === 0) return
    await enqueueQueueTasks(uniqueBotIds.map((botUserId) => ({
      version: 1 as const,
      kind: "bot-wake" as const,
      messageId: core.message.id,
      botUserId,
    })))
  }

  const built = await buildWakeCommandsForCandidates(db, core, candidates, prefetchedChannelRefPromise)
  const fallbackBotIds = [...built.fallbackBotIds]
  if (built.channelRefFailed) {
    await enqueueFallback(fallbackBotIds)
    return candidates.length
  }
  const byMachine = built.byMachine

  const sharedAuditSenderHandles = new Map<string, Promise<string | null>>()
  const machineEntries = [...byMachine.entries()]
  await runWithConcurrency(
    machineEntries,
    DIRECT_WAKE_MACHINE_CONCURRENCY,
    async ([machineId, group]) => {
      try {
        await sendDirectMachineWakes(machineId, group.map((entry) => entry.command))
        const auditWork = recordDirectWakeAudits(
          db,
          group.map((entry) => entry.audit),
          sharedAuditSenderHandles,
        )
          .catch((err) => {
            log.warn("committed_message_direct_wake_audit_failed", {
              messageId: core.message.id,
              machineId,
              err: String(err),
            })
          })
        executionContext?.waitUntil(auditWork)
      } catch (err) {
        log.warn("committed_message_direct_wake_fallback", {
          messageId: core.message.id,
          machineId,
          botCount: group.length,
          err: String(err),
        })
        for (const entry of group) {
          fallbackBotIds.push(entry.botUserId)
        }
      }
    },
  )

  if (fallbackBotIds.length > 0) {
    await enqueueFallback(fallbackBotIds)
  }

  return candidates.length
}

function createCommittedMessageDispatchHandle(
  db: Database,
  messageId: string,
  structural: CommittedMessageStructuralOutcome,
  committed?: CommittedMessageDispatchContext,
): CommittedMessageDispatchHandle {
  const prefetchedMessage = committed?.message && committed.message.id === messageId
    ? committed.message
    : undefined
  const messagePromise = prefetchedMessage
    ? Promise.resolve(prefetchedMessage)
    : withD1Retry(
        () => queries.communityMessage.getMessage(db, messageId),
        { route: "message-dispatcher:message" },
      )
  const corePromise = loadCommittedMessageCore(db, messageId, structural, messagePromise, committed)
  const audiencePromise = corePromise.then((core) => resolveAudienceAndWake(db, core))
  const sharedChannelRefPromise = corePromise.then((core): Promise<SharedChannelRefOutcome | null> | null => {
    if (core.channel.type === "dm" || core.notificationUserIds.length === 0) return null
    return withD1Retry(
      () => queries.communityAgentInbox.resolveUnreadNoticeChannel(
        db,
        { channelId: core.channel.id, channel: core.channel },
      ),
      { route: "message-dispatcher:wake-channel-ref" },
    ).then(
      (ref): SharedChannelRefOutcome => ({ ok: true, ref }),
      (err): SharedChannelRefOutcome => ({ ok: false, err }),
    )
  })
  const handle: CommittedMessageDispatchHandle = {
    messageId,
    messagePromise,
    corePromise,
    audiencePromise,
    sharedChannelRefPromise,
  }
  setInFlightCommittedDispatch(db, handle)
  // Prevent unhandled rejections if a sibling branch throws before a caller
  // awaits one of the shared promises, and evict failed handles so retries do
  // not reuse a rejected read.
  const evictOnReject = () => {
    clearInFlightCommittedDispatch(db, messageId, handle)
  }
  void messagePromise.catch(evictOnReject)
  void corePromise.catch(evictOnReject)
  void audiencePromise.catch(evictOnReject)
  void sharedChannelRefPromise.catch(() => {})
  return handle
}

async function runCommittedMessageDispatch(
  db: Database,
  handle: CommittedMessageDispatchHandle,
  executionContext?: ExecutionContext,
): Promise<void> {
  const startedAt = Date.now()
  const contract = BUSINESS_SCHEMA_VERSION
  const { messageId, corePromise, audiencePromise, sharedChannelRefPromise } = handle
  const core = await corePromise
  const browserHydrationPromise = hydrateBrowserMessage(db, core, contract)
  const resolvedSharedChannelRefPromise: Promise<SharedChannelRefOutcome> | null =
    core.channel.type !== "dm" && core.notificationUserIds.length > 0
      ? sharedChannelRefPromise.then((outcome) => outcome ?? { ok: true, ref: null })
      : null

  const botWake = audiencePromise.then((audience) =>
    dispatchDirectBotWakes(
      db,
      core,
      audience.eligibleWakeCandidates,
      executionContext,
      resolvedSharedChannelRefPromise,
    ),
  )

  const pushDelivery = audiencePromise.then(async (audience) => {
    const pushTargets = await resolvePushTargets(db, audience.candidatePushUserIds)
    const pushTasks: AlookQueueTask[] = pushTargets.map((target) => ({
      version: 1 as const,
      kind: "mobile-push" as const,
      messageId: core.message.id,
      userId: target.userId,
      installationId: target.installationId,
    }))
    await enqueueQueueTasks(pushTasks)
    return unique(pushTargets.map((target) => target.userId)).length
  })

  const browserDelivery = Promise.all([audiencePromise, browserHydrationPromise]).then(async ([audience, browser]) => {
    const browserBatch = buildBrowserBatch(core, audience, browser.messageEvent, contract, browser.attachmentPiiOwnerById)
    await sendMessageDeliveryBatch(browserBatch, browser.operationId)
    return {
      unreadCount: audience.unreadPlainUserIds.length + audience.unreadMentionUserIds.length,
      mentionCount: audience.mentionUserIds.length,
      parentCount: browserBatch.parentProjectionUserIds?.length ?? 0,
    }
  })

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
    contentCount: core.contentUserIds.length,
    unreadCount: browser.status === "fulfilled" ? browser.value.unreadCount : 0,
    mentionCount: browser.status === "fulfilled" ? browser.value.mentionCount : 0,
    wakeCount: wake.status === "fulfilled" ? wake.value : 0,
    pushCount: push.status === "fulfilled" ? push.value : 0,
    parentCount: browser.status === "fulfilled" ? browser.value.parentCount : 0,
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
  committed?: CommittedMessageDispatchContext,
): Promise<void> {
  let executionContext: ExecutionContext | undefined
  try {
    const cloudflare = getCloudflareContext()
    executionContext = cloudflare.ctx
  } catch {
    // Unit tests and non-Cloudflare callers may not expose a request context.
  }
  const handle = createCommittedMessageDispatchHandle(db, messageId, structural, committed)
  const work = runCommittedMessageDispatch(db, handle, executionContext).catch((err) => {
    log.warn("committed_message_dispatch_failed", { messageId, err: String(err) })
  })
  executionContext?.waitUntil(work)
  return work
}
