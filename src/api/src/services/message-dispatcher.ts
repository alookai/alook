import { buildUnreadWakeCommandFromResolved, type WakeAuditInput } from "@alook/shared/wake-dispatch"
import {
  BUSINESS_SCHEMA_VERSION,
  createLogger,
  formatCanonicalRef,
  formatHandle,
  isSystemMessageType,
  mapWithConcurrency,
  MAX_LOCAL_WAKE_FRAMES,
  reachIsParticipantSet,
  type AgentWakeCommand,
  type AlookQueueTask,
  type HostCommand,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiExecutionContextLike } from "./broadcast"
import {
  clearInFlightCommittedDispatch,
  getInFlightCommittedDispatch,
  setInFlightCommittedDispatch,
  type ApiInFlightCommittedDispatch,
} from "./committed-dispatch-cache"
import { sendMessageDeliveryBatch } from "./message-delivery-transport"
import {
  buildBrowserBatch,
  hydrateBrowserMessage,
  loadCommittedMessageCore,
  resolveAudienceAndWake,
  resolvePushTargets,
  uniqueIds,
  type ApiAudienceAndWakePlan,
  type ApiCommittedMessageCore,
  type ApiCommittedMessageDispatchContext,
  type ApiCommittedMessageRow,
  type ApiCommittedMessageStructuralOutcome,
  type ApiWakeCandidateRow,
} from "./message-dispatcher-core"
import { enqueueQueueTasks, type ApiQueueEnv } from "./queue-producer"
import { recordDirectWakeAudits, sendDirectMachineWakes } from "./wake-delivery-transport"
import type { ApiWsDoEnv } from "./ws-do-client"

const log = createLogger({ service: "api-committed-message-dispatcher" })
const DIRECT_WAKE_MACHINE_CONCURRENCY = 6

export interface ApiDispatchEnv extends ApiWsDoEnv, ApiQueueEnv {}

export interface ApiDispatchDeps {
  db: Database
  env: ApiDispatchEnv
  executionCtx?: ApiExecutionContextLike
}

interface PreparedDirectWake {
  botUserId: string
  command: HostCommand
  audit: WakeAuditInput
}

type SharedChannelRefOutcome =
  | {
      ok: true
      ref: Awaited<ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>>
    }
  | { ok: false; err: unknown }

type CommittedDispatchHandle = ApiInFlightCommittedDispatch<
  ApiCommittedMessageCore,
  ApiAudienceAndWakePlan,
  SharedChannelRefOutcome | null,
  ApiCommittedMessageRow
>

type ApiWakeCommandMessage = Omit<ApiCommittedMessageCore["message"], "friendshipId" | "authorRole"> & {
  friendshipId?: string | null
  authorRole?: ApiCommittedMessageCore["message"]["authorRole"] | null
}

const isPerRecipientNoticeChannel = (ch: {
  type?: string | null
  serverId?: string | null
  parentChannelId?: string | null
}) => ch.type === "dm" || (!ch.serverId && ch.type === "thread" && Boolean(ch.parentChannelId))

const isSharedNoticeChannelRef = (
  ch: { type?: string | null },
  ref: string | null | undefined,
): ref is string => ch.type !== "dm" && Boolean(ref && !ref.startsWith("/.dm/"))

async function buildWakeCommandsForCandidates(
  db: Database,
  core: Omit<Pick<ApiCommittedMessageCore, "message" | "channel" | "attentionIds" | "authorResourceProfile">, "message"> & {
    message: ApiWakeCommandMessage
  },
  candidates: readonly ApiWakeCandidateRow[],
  prefetchedChannelRefPromise?: Promise<SharedChannelRefOutcome | null> | null,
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
  const useSharedChannelRef = !isPerRecipientNoticeChannel(core.channel) || Boolean(prefetchedChannelRefPromise)
  const failChannelRefLookup = (err: unknown) => {
    log.warn("committed_message_direct_wake_fallback", {
      messageId: core.message.id,
      reason: "channel_ref_lookup_failed",
      botCount: candidates.length,
      err: String(err),
    })
    return {
      byMachine,
      fallbackBotIds: candidates.map((candidate) => candidate.botUserId),
      channelRefFailed: true,
    }
  }

  let sharedChannelRef: Awaited<
    ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>
  > = null
  if (useSharedChannelRef) {
    const outcome: SharedChannelRefOutcome | null = prefetchedChannelRefPromise
      ? await prefetchedChannelRefPromise
      : await withD1Retry(
          () =>
            queries.communityAgentInbox.resolveUnreadNoticeChannel(
              db,
              { channelId: core.channel.id, channel: core.channel },
              candidates[0]!.botUserId,
            ),
          { route: "message-dispatcher:wake-channel-ref" },
        ).then(
          (ref): SharedChannelRefOutcome => ({ ok: true, ref }),
          (err): SharedChannelRefOutcome => ({ ok: false, err }),
        )
    if (outcome && !outcome.ok) return failChannelRefLookup(outcome.err)
    sharedChannelRef = outcome?.ref ?? null
    if (!sharedChannelRef) return { byMachine, fallbackBotIds, channelRefFailed: false }
  }

  let batchedPerRecipientRefs: Map<
    string,
    Awaited<ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>>
  > | null = null
  const dmFastRef =
    !useSharedChannelRef
    && core.channel.type === "dm"
    && core.authorResourceProfile?.name
    && core.authorResourceProfile.discriminator
      ? formatCanonicalRef({
          type: "dm",
          peerSegment: formatHandle(core.authorResourceProfile.name, core.authorResourceProfile.discriminator),
        })
      : null

  if (!useSharedChannelRef && !dmFastRef && candidates.length > 1) {
    try {
      batchedPerRecipientRefs = await withD1Retry(
        () =>
          queries.communityAgentInbox.resolveUnreadNoticeChannelsBatch(
            db,
            candidates.map((candidate) => ({
              channelId: core.channel.id,
              botUserId: candidate.botUserId,
            })),
          ),
        { route: "message-dispatcher:wake-channel-ref" },
      )
    } catch (err) {
      return failChannelRefLookup(err)
    }
  }

  const resolvedCandidates: Array<{
    candidate: ApiWakeCandidateRow
    channelRef: NonNullable<typeof sharedChannelRef>
  }> = []

  for (const candidate of candidates) {
    let channelRef = sharedChannelRef
    if (!useSharedChannelRef) {
      if (dmFastRef) {
        channelRef = dmFastRef
      } else if (batchedPerRecipientRefs) {
        channelRef =
          batchedPerRecipientRefs.get(
            queries.communityAgentInbox.unreadNoticeChannelKey(core.channel.id, candidate.botUserId),
          ) ?? null
      } else {
        try {
          channelRef = await withD1Retry(
            () =>
              queries.communityAgentInbox.resolveUnreadNoticeChannel(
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
      }
      if (!channelRef) continue
    }
    resolvedCandidates.push({ candidate, channelRef: channelRef! })
  }

  const builtCommands = await Promise.all(
    resolvedCandidates.map(({ candidate, channelRef }) =>
      buildUnreadWakeCommandFromResolved({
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
        channel: channelRef,
        seq: core.message.seq,
        authorId: core.message.authorId,
        isMention: attentionSet.has(candidate.botUserId),
      }).then((built) => ({ candidate, built })),
    ),
  )

  for (const { candidate, built } of builtCommands) {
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

async function dispatchDirectBotWakes(
  deps: ApiDispatchDeps,
  core: ApiCommittedMessageCore,
  candidates: readonly ApiWakeCandidateRow[],
  prefetchedChannelRefPromise?: Promise<SharedChannelRefOutcome | null> | null,
): Promise<number> {
  if (candidates.length === 0) return 0

  const enqueueFallback = async (botIds: readonly string[]) => {
    const uniqueBotIds = uniqueIds(botIds)
    if (uniqueBotIds.length === 0) return
    await enqueueQueueTasks(
      deps.env,
      uniqueBotIds.map((botUserId) => ({
        version: 1 as const,
        kind: "bot-wake" as const,
        messageId: core.message.id,
        botUserId,
      })),
    )
  }

  const built = await buildWakeCommandsForCandidates(
    deps.db,
    core,
    candidates,
    prefetchedChannelRefPromise,
  )
  const fallbackBotIds = [...built.fallbackBotIds]
  if (built.channelRefFailed) {
    await enqueueFallback(fallbackBotIds)
    return candidates.length
  }

  const sharedAuditSenderHandles = new Map<string, Promise<string | null>>()
  const machineEntries = [...built.byMachine.entries()]
  await mapWithConcurrency(
    machineEntries,
    DIRECT_WAKE_MACHINE_CONCURRENCY,
    async ([machineId, group]) => {
      try {
        await sendDirectMachineWakes(
          deps.env,
          machineId,
          group.map((entry) => entry.command),
        )
        const auditWork = recordDirectWakeAudits(
          deps.db,
          deps.env,
          group.map((entry) => entry.audit),
          sharedAuditSenderHandles,
        ).catch((err) => {
          log.warn("committed_message_direct_wake_audit_failed", {
            messageId: core.message.id,
            machineId,
            err: String(err),
          })
        })
        deps.executionCtx?.waitUntil(auditWork)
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
  structural: ApiCommittedMessageStructuralOutcome,
  committed?: ApiCommittedMessageDispatchContext,
  env?: ApiWsDoEnv,
): CommittedDispatchHandle {
  const prefetchedMessage =
    committed?.message && committed.message.id === messageId ? committed.message : undefined
  const messagePromise = prefetchedMessage
    ? Promise.resolve(prefetchedMessage)
    : withD1Retry(() => queries.communityMessage.getMessage(db, messageId), {
        route: "message-dispatcher:message",
      })
  const corePromise = loadCommittedMessageCore(db, messageId, structural, messagePromise, committed, env)
  const audiencePromise = corePromise.then((core) => resolveAudienceAndWake(db, core))
  const sharedChannelRefPromise = corePromise.then(
    (core): Promise<SharedChannelRefOutcome | null> | null => {
      if (core.notificationUserIds.length === 0) return null
      if (isSharedNoticeChannelRef(core.channel, committed?.channelRef)) {
        return Promise.resolve({ ok: true, ref: committed.channelRef })
      }
      if (isPerRecipientNoticeChannel(core.channel)) return null
      return withD1Retry(
        () =>
          queries.communityAgentInbox.resolveUnreadNoticeChannel(db, {
            channelId: core.channel.id,
            channel: core.channel,
          }),
        { route: "message-dispatcher:wake-channel-ref" },
      ).then(
        (ref): SharedChannelRefOutcome => ({ ok: true, ref }),
        (err): SharedChannelRefOutcome => ({ ok: false, err }),
      )
    },
  )
  const handle: CommittedDispatchHandle = {
    messageId,
    messagePromise,
    corePromise,
    audiencePromise,
    sharedChannelRefPromise,
  }
  setInFlightCommittedDispatch(db, handle)
  const evictOnReject = () => {
    clearInFlightCommittedDispatch(db, messageId, handle)
  }
  void messagePromise.catch(evictOnReject)
  void corePromise.catch(evictOnReject)
  void audiencePromise.catch(evictOnReject)
  void sharedChannelRefPromise.catch(() => undefined)
  return handle
}

async function runCommittedMessageDispatch(
  deps: ApiDispatchDeps,
  handle: CommittedDispatchHandle,
): Promise<void> {
  const startedAt = Date.now()
  const contract = BUSINESS_SCHEMA_VERSION
  const { messageId, corePromise, audiencePromise, sharedChannelRefPromise } = handle
  const core = await corePromise
  const browserHydrationPromise = hydrateBrowserMessage(deps.db, core, contract)
  const resolvedSharedChannelRefPromise: Promise<SharedChannelRefOutcome | null> | null =
    !isPerRecipientNoticeChannel(core.channel) && core.notificationUserIds.length > 0
      ? sharedChannelRefPromise.then((outcome) => outcome ?? { ok: true, ref: null })
      : null

  const botWake = audiencePromise.then((audience) =>
    dispatchDirectBotWakes(
      deps,
      core,
      audience.eligibleWakeCandidates,
      resolvedSharedChannelRefPromise,
    ),
  )

  const pushDelivery = audiencePromise.then(async (audience) => {
    const pushTargets =
      audience.prefetchedPushTargets !== undefined
        ? audience.prefetchedPushTargets
        : await resolvePushTargets(deps.db, audience.candidatePushUserIds)
    const pushTasks: AlookQueueTask[] = pushTargets.map((target) => ({
      version: 1 as const,
      kind: "mobile-push" as const,
      messageId: core.message.id,
      userId: target.userId,
      installationId: target.installationId,
    }))
    await enqueueQueueTasks(deps.env, pushTasks)
    return uniqueIds(pushTargets.map((target) => target.userId)).length
  })

  const browserDelivery = Promise.all([audiencePromise, browserHydrationPromise]).then(
    async ([audience, browser]) => {
      const browserBatch = buildBrowserBatch(
        core,
        audience,
        browser.messageEvent,
        contract,
      )
      await sendMessageDeliveryBatch(deps.env, browserBatch, browser.operationId)
      return {
        unreadCount: audience.unreadPlainUserIds.length + audience.unreadMentionUserIds.length,
        mentionCount: audience.mentionUserIds.length,
        parentCount: browserBatch.parentProjectionUserIds?.length ?? 0,
      }
    },
  )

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

const LOCAL_WAKE_RECIPIENT_RETRY_ROUTE = {
  "channel-type": "message-dispatcher:channel-type",
  "thread-participants": "message-dispatcher:thread-participants",
  "dm-members": "message-dispatcher:dm-members",
  "scope-members": "message-dispatcher:scope-members",
  "readable-members": "message-dispatcher:readable-members",
} as const

export interface ApiLocalWakeContext {
  candidateBotIds: readonly string[]
  message: ApiWakeCommandMessage
  channel: ApiCommittedMessageCore["channel"]
  attentionIds: readonly string[]
  dmOtherUserId?: string
  channelRef?: string
  authorResourceProfile?: ApiCommittedMessageCore["authorResourceProfile"]
}

function extractLocalWakeFrames(
  byMachine: ReadonlyMap<string, PreparedDirectWake[]>,
  verifiedLocalMachineId: string,
): AgentWakeCommand[] {
  return (byMachine.get(verifiedLocalMachineId) ?? [])
    .map((entry) => entry.command)
    .filter((command): command is AgentWakeCommand => command.type === "agent:wake")
    .slice(0, MAX_LOCAL_WAKE_FRAMES)
}

export function prefetchLocalMachineBotIds(
  db: Database,
  input: { machineId?: string; ownerUserId?: string; excludeUserId?: string; enabled?: boolean },
): Promise<string[] | null> {
  if (
    !input.machineId
    || input.enabled === false
    || typeof (db as unknown as { select?: unknown })?.select !== "function"
    || typeof queries.communityNotificationEligibility?.listActiveLocalMachineBotIds !== "function"
  ) {
    return Promise.resolve(null)
  }
  return withD1Retry(
    () =>
      queries.communityNotificationEligibility.listActiveLocalMachineBotIds(db, {
        machineId: input.machineId!,
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
        ...(input.excludeUserId ? { excludeUserId: input.excludeUserId } : {}),
      }),
    { route: "community/messages:local-bots" },
  ).catch(() => null)
}

export interface ApiLocalWakePrefetch {
  candidateBotIds: readonly string[]
  context: Omit<ApiLocalWakeContext, "candidateBotIds">
}

export async function scheduleDeferredBroadcast(
  executionCtx: ApiDispatchDeps["executionCtx"],
  messageId: string,
  broadcast: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!broadcast) return
  const run = () =>
    Promise.resolve()
      .then(broadcast)
      .catch((error) => {
        log.warn("post_commit_notification_failed", { messageId, error: String(error) })
      })
  if (executionCtx) {
    executionCtx.waitUntil(run())
    return
  }
  await run()
}

export async function resolvePrefetchedLocalWakes(
  db: Database,
  messageId: string,
  localMachineId: string | undefined,
  prefetched: ApiLocalWakePrefetch | undefined,
  verifyFallback: () => Promise<boolean>,
  warnEvent: string,
): Promise<AgentWakeCommand[] | undefined> {
  if (!localMachineId) return undefined
  try {
    if (prefetched) {
      if (prefetched.candidateBotIds.length === 0) return undefined
      const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId, {
        ...prefetched.context,
        candidateBotIds: prefetched.candidateBotIds,
      })
      return wakes.length > 0 ? wakes : undefined
    }
    if (!(await verifyFallback())) return undefined
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn(warnEvent, { messageId, err: String(err) })
    return undefined
  }
}

export function buildLocalWakePrefetch(
  candidateBotIds: readonly string[] | null,
  channel: ApiCommittedMessageCore["channel"] | undefined,
  input: Omit<ApiLocalWakeContext, "candidateBotIds" | "channel" | "attentionIds" | "channelRef"> & {
    attentionIds?: readonly string[]
    channelRef?: string | null
  },
): ApiLocalWakePrefetch | undefined {
  if (candidateBotIds === null || !channel) return undefined
  return {
    candidateBotIds,
    context: {
      message: input.message,
      channel,
      attentionIds: input.attentionIds ?? [],
      ...(input.dmOtherUserId ? { dmOtherUserId: input.dmOtherUserId } : {}),
      ...(input.channelRef ? { channelRef: input.channelRef } : {}),
      ...(input.authorResourceProfile ? { authorResourceProfile: input.authorResourceProfile } : {}),
    },
  }
}

export async function buildLocalMachineWakeCommands(
  db: Database,
  messageId: string,
  verifiedLocalMachineId: string,
  localContext?: ApiLocalWakeContext,
): Promise<AgentWakeCommand[]> {
  if (localContext) {
    if (isSystemMessageType(localContext.message.type)) return []
    const scopedBotIds = localContext.candidateBotIds.filter(
      (id) =>
        id !== localContext.message.authorId
        && (localContext.channel.type !== "dm" || !localContext.dmOtherUserId || id === localContext.dmOtherUserId),
    )
    if (scopedBotIds.length === 0) return []
    if (
      typeof (db as unknown as { select?: unknown })?.select === "function"
      && typeof queries.communityNotificationEligibility?.batchResolveLocalMachineWakeCandidates === "function"
    ) {
      const { wakeCandidates, eligibility, threadParticipantIds } = await withD1Retry(
        () =>
          queries.communityNotificationEligibility.batchResolveLocalMachineWakeCandidates(db, {
            botUserIds: scopedBotIds,
            messageId,
            channelId: localContext.channel.id,
            newSeq: localContext.message.seq,
            requireThreadParticipant: reachIsParticipantSet(localContext.channel.type),
          }),
        { route: "message-dispatcher:local-wake-batch" },
      )
      const seen = new Set<string>()
      const eligible: ApiWakeCandidateRow[] = []
      for (const candidate of wakeCandidates) {
        if (candidate.machineId !== verifiedLocalMachineId || seen.has(candidate.botUserId)) continue
        if (threadParticipantIds && !threadParticipantIds.has(candidate.botUserId)) continue
        const state = eligibility.get(candidate.botUserId)
        if (!state?.isReadable || !state.isUnread || !queries.communityNotificationSetting.policyAllows(state.currentLevel, state.hasAttention)) {
          continue
        }
        seen.add(candidate.botUserId)
        eligible.push(candidate)
        if (eligible.length >= MAX_LOCAL_WAKE_FRAMES) break
      }
      if (eligible.length === 0) return []
      const resolvedRef =
        (isSharedNoticeChannelRef(localContext.channel, localContext.channelRef) ? localContext.channelRef : undefined)
        ?? (localContext.channel.type === "group_dm"
          ? formatCanonicalRef({ type: "group_dm", groupId: localContext.channel.id }) ?? undefined
          : undefined)
      const { byMachine } = await buildWakeCommandsForCandidates(
        db,
        {
          message: localContext.message,
          channel: localContext.channel,
          attentionIds: [...localContext.attentionIds],
          ...(localContext.authorResourceProfile ? { authorResourceProfile: localContext.authorResourceProfile } : {}),
        },
        eligible,
        resolvedRef ? Promise.resolve({ ok: true as const, ref: resolvedRef }) : null,
      )
      return extractLocalWakeFrames(byMachine, verifiedLocalMachineId)
    }
  }

  const dispatchHandle = getInFlightCommittedDispatch<
    ApiCommittedMessageCore,
    ApiAudienceAndWakePlan,
    SharedChannelRefOutcome | null,
    ApiCommittedMessageRow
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
    return extractLocalWakeFrames(byMachine, verifiedLocalMachineId)
  }

  const [message, attentionTargets] = await Promise.all([
    withD1Retry(() => queries.communityMessage.getMessage(db, messageId), {
      route: "message-dispatcher:local-wake-message",
    }),
    withD1Retry(() => queries.communityMention.listMessageAttentionTargets(db, messageId), {
      route: "message-dispatcher:local-wake-attention",
    }),
  ])
  if (!message || isSystemMessageType(message.type)) return []

  const channel = await withD1Retry(() => queries.communityChannel.getChannel(db, message.channelId), {
    route: "message-dispatcher:local-wake-channel",
  })
  if (!channel || channel.id !== message.channelId) return []

  const [contentCandidates, participantCandidates] = await Promise.all([
    queries.communityMembersResolver.resolveChannelContentRecipientUserIds(
      db,
      channel.id,
      (phase, query) => withD1Retry(query, { route: LOCAL_WAKE_RECIPIENT_RETRY_ROUTE[phase] }),
      channel,
    ),
    reachIsParticipantSet(channel.type)
      ? queries.communityMembersResolver.resolveChannelNotificationRecipientUserIds(
          db,
          channel.id,
          (phase, query) => withD1Retry(query, { route: LOCAL_WAKE_RECIPIENT_RETRY_ROUTE[phase] }),
          channel,
        )
      : Promise.resolve(null),
  ])
  const contentSet = new Set(uniqueIds(contentCandidates))
  const notificationUserIds = uniqueIds(participantCandidates ?? contentCandidates).filter(
    (id) => id !== message.authorId && contentSet.has(id),
  )
  if (notificationUserIds.length === 0) return []

  const wakeCandidates = await withD1Retry(
    () =>
      queries.communityBot.findWakeCandidates(db, {
        recipients: notificationUserIds,
        channelId: message.channelId,
        newSeq: message.seq,
      }),
    { route: "message-dispatcher:local-wake-candidates" },
  )
  const notificationSet = new Set(notificationUserIds)
  const seenBotIds = new Set<string>()
  const sameMachineCandidates: ApiWakeCandidateRow[] = []
  for (const candidate of wakeCandidates) {
    if (candidate.machineId !== verifiedLocalMachineId) continue
    if (seenBotIds.has(candidate.botUserId) || !notificationSet.has(candidate.botUserId)) continue
    seenBotIds.add(candidate.botUserId)
    sameMachineCandidates.push(candidate)
  }
  if (sameMachineCandidates.length === 0) return []

  const eligibility = await withD1Retry(
    () =>
      queries.communityNotificationEligibility.resolveNotificationEligibilityForUsers(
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

  const attentionIds = uniqueIds(attentionTargets.map((target) => target.userId)).filter(
    (id) => id !== message.authorId,
  )
  const { byMachine } = await buildWakeCommandsForCandidates(
    db,
    { message, channel, attentionIds },
    eligible,
  )
  return extractLocalWakeFrames(byMachine, verifiedLocalMachineId)
}

export function dispatchCommittedMessage(
  deps: ApiDispatchDeps,
  messageId: string,
  structural: ApiCommittedMessageStructuralOutcome = {},
  committed?: ApiCommittedMessageDispatchContext,
): Promise<void> {
  const handle = createCommittedMessageDispatchHandle(deps.db, messageId, structural, committed, deps.env)
  const work = runCommittedMessageDispatch(deps, handle).catch((err) => {
    log.warn("committed_message_dispatch_failed", { messageId, err: String(err) })
  })
  deps.executionCtx?.waitUntil(work)
  return work
}
