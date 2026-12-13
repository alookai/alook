import {
  buildUnreadWakeCommandFromResolved,
  BUSINESS_SCHEMA_VERSION,
  createLogger,
  queries,
  withD1Retry,
  type AlookQueueTask,
  type Database,
  type HostCommand,
  type WakeAuditInput,
} from "@alook/shared"
import type { ApiExecutionContextLike } from "./broadcast"
import {
  clearInFlightCommittedDispatch,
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

async function buildWakeCommandsForCandidates(
  db: Database,
  core: Pick<ApiCommittedMessageCore, "message" | "channel" | "attentionIds">,
  candidates: readonly ApiWakeCandidateRow[],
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

  let sharedChannelRef: Awaited<
    ReturnType<typeof queries.communityAgentInbox.resolveUnreadNoticeChannel>
  > = null
  if (core.channel.type !== "dm") {
    const outcome: SharedChannelRefOutcome = prefetchedChannelRefPromise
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

async function dispatchDirectBotWakes(
  deps: ApiDispatchDeps,
  core: ApiCommittedMessageCore,
  candidates: readonly ApiWakeCandidateRow[],
  prefetchedChannelRefPromise?: Promise<SharedChannelRefOutcome> | null,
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
  await runWithConcurrency(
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
): CommittedDispatchHandle {
  const prefetchedMessage =
    committed?.message && committed.message.id === messageId ? committed.message : undefined
  const messagePromise = prefetchedMessage
    ? Promise.resolve(prefetchedMessage)
    : withD1Retry(() => queries.communityMessage.getMessage(db, messageId), {
        route: "message-dispatcher:message",
      })
  const corePromise = loadCommittedMessageCore(db, messageId, structural, messagePromise, committed)
  const audiencePromise = corePromise.then((core) => resolveAudienceAndWake(db, core))
  const sharedChannelRefPromise = corePromise.then(
    (core): Promise<SharedChannelRefOutcome | null> | null => {
      if (core.channel.type === "dm" || core.notificationUserIds.length === 0) return null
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
  const resolvedSharedChannelRefPromise: Promise<SharedChannelRefOutcome> | null =
    core.channel.type !== "dm" && core.notificationUserIds.length > 0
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
    const pushTargets = await resolvePushTargets(deps.db, audience.candidatePushUserIds)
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
        browser.attachmentPiiOwnerById,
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

export function dispatchCommittedMessage(
  deps: ApiDispatchDeps,
  messageId: string,
  structural: ApiCommittedMessageStructuralOutcome = {},
  committed?: ApiCommittedMessageDispatchContext,
): Promise<void> {
  const handle = createCommittedMessageDispatchHandle(deps.db, messageId, structural, committed)
  const work = runCommittedMessageDispatch(deps, handle).catch((err) => {
    log.warn("committed_message_dispatch_failed", { messageId, err: String(err) })
  })
  deps.executionCtx?.waitUntil(work)
  return work
}
