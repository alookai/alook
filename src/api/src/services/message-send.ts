import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityMessagePostedSchema, communityMessageProfileIds, createLogger, scopeForChannel, type ActorVisibilityScope, type AgentWakeCommand, type CommunityContract, type CommunityMessageResource, type CommunityResourceProfile } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { createMessageWithThread } from "./create-channels"
import {
  createCommunityMessage,
  getCommunityMessageReplay,
  type ApiCreateMessageResult,
  type ApiMessageTarget,
} from "./message-create"
import {
  buildLocalMachineWakeCommands,
  buildLocalWakePrefetch,
  prefetchLocalMachineBotIds,
  type ApiLocalWakeContext,
} from "./message-dispatcher"
import {
  mapPostedMessageForApi,
  readCommunityMessageProfiles,
} from "./message-payload"
import type { ApiMessageSendDeps } from "./message-send-bot-helpers"
import { checkRateLimit } from "./rate-limit"
import {
  resolveMessageTarget,
  type ApiMessageTargetDescriptor,
} from "./resolve-ref"

export { handleBotSend } from "./message-send-bot"
export type { ApiMessageSendDeps } from "./message-send-bot-helpers"

const log = createLogger({ service: "api-community-message-send" })

async function resolveHumanLocalWakes(
  db: Database,
  userId: string,
  messageId: string,
  localMachineId?: string,
  prefetched?: {
    candidateBotIds: readonly string[]
    context: Omit<ApiLocalWakeContext, "candidateBotIds">
  },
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
    const owned = await queries.communityMachine.getMachineByIdForUser(db, userId, localMachineId)
    if (!owned) return undefined
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn("human_local_wakes_failed", { messageId, err: String(err) })
    return undefined
  }
}

async function humanMessageConfirmation(
  db: Database,
  contract: CommunityContract,
  channelId: string,
  payload: {
    message: unknown
    relatedMessages?: CommunityMessageResource[]
    deduped?: boolean
    threadId?: string
    localWakes?: AgentWakeCommand[]
  },
  status: number,
  profileScope: ActorVisibilityScope,
  prefetchedAuthorProfile?: CommunityResourceProfile,
): Promise<Response> {
  const message = CommunityMessagePostedSchema.shape.message.parse(payload.message)
  const allMessages = [message, ...(payload.relatedMessages ?? [])]
  const requiredProfileIds = communityMessageProfileIds(allMessages)
  const profiles =
    prefetchedAuthorProfile
    && requiredProfileIds.length === 1
    && requiredProfileIds[0] === prefetchedAuthorProfile.id
      ? [prefetchedAuthorProfile]
      : await readCommunityMessageProfiles(db, allMessages, profileScope)
  return Response.json(
    CommunityMessagePostedSchema.parse({
      contractVersion: contract,
      channelId,
      ...payload,
      profiles,
      deduped: payload.deduped === true,
    }),
    {
      status,
      headers: { [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_RESOURCE_CONTRACT_VERSION) },
    },
  )
}

export async function handleHumanSend(
  deps: ApiMessageSendDeps,
  userId: string,
  descriptor: ApiMessageTargetDescriptor,
  raw: unknown,
  contract: CommunityContract,
  options: {
    prepare?: () => Promise<{ content: string; attachments: string[] }>
    localMachineId?: string
  } = {},
): Promise<Response> {
  const { db, env } = deps
  const body = raw as { nonce?: unknown; attachments?: unknown; preserveReadState?: unknown }
  const clientNonce = typeof body?.nonce === "string" ? body.nonce : undefined
  const preserveReadState = body?.preserveReadState === true
  const isDirectChannelId = descriptor.ref === undefined
  const canParallelizeTargetResolve =
    isDirectChannelId || (!descriptor.createDmIfMissing && !descriptor.createThreadIfMissing)
  let settledRateLimit: Awaited<ReturnType<typeof checkRateLimit>> | null = null
  const rateLimitPromise = checkRateLimit(env, "community:msgSend", userId).then((rateLimit) => {
    settledRateLimit = rateLimit
    return rateLimit
  })
  void rateLimitPromise.catch(() => undefined)
  const toRateLimitBlocked = (
    rateLimit: Awaited<ReturnType<typeof checkRateLimit>>,
  ): Extract<ApiCreateMessageResult, { ok: false }> | null =>
    rateLimit.allowed
      ? null
      : { ok: false, status: 429, error: "rate limited", retryAfterSec: rateLimit.retryAfterSec }
  const toRateLimitResponse = (
    rateLimit: Awaited<ReturnType<typeof checkRateLimit>>,
  ): Response | null =>
    rateLimit.allowed
      ? null
      : Response.json(
          { error: "rate limited" },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
        )
  const ensureRateLimitAllowed = async (): Promise<Response | null> =>
    toRateLimitResponse(await rateLimitPromise)
  const checkSettledRateLimit = (): Extract<ApiCreateMessageResult, { ok: false }> | null =>
    settledRateLimit ? toRateLimitBlocked(settledRateLimit) : null
  const checkSettledRateLimitResponse = (): Response | null =>
    settledRateLimit ? toRateLimitResponse(settledRateLimit) : null

  const localBotsPromise = prefetchLocalMachineBotIds(db, {
    machineId: options.localMachineId,
    ownerUserId: userId,
  })

  let resolved: Awaited<ReturnType<typeof resolveMessageTarget>>
  let prefetchedReplay: Awaited<ReturnType<typeof getCommunityMessageReplay>> = null
  const prefetchedSeq: number | undefined = undefined
  if (isDirectChannelId) {
    ;[resolved, prefetchedReplay] = await Promise.all([
      resolveMessageTarget(db, userId, descriptor, "human", "communicate"),
      clientNonce !== undefined
        ? getCommunityMessageReplay({
            db,
            authorId: userId,
            channelId: descriptor.id,
            clientNonce,
          })
        : Promise.resolve(null),
    ])
  } else if (canParallelizeTargetResolve) {
    resolved = await resolveMessageTarget(db, userId, descriptor, "human", "communicate")
  } else {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    resolved = await resolveMessageTarget(db, userId, descriptor, "human", "communicate")
  }
  if (!resolved.ok) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    return Response.json({ error: resolved.error }, { status: resolved.status })
  }

  const target = resolved.value.target
  if (target.kind === "work_thread") {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    return Response.json(
      { error: "use /api/work/threads/[id]/send for work threads" },
      { status: 400 },
    )
  }
  if (clientNonce?.startsWith("srv:")) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    return Response.json({ error: "invalid clientNonce" }, { status: 400 })
  }
  let attachmentIds = Array.isArray(body.attachments)
    ? (body.attachments as unknown[]).filter((x): x is string => typeof x === "string")
    : []

  if (target.kind === "forum") {
    const forumBody = raw as { content?: unknown; mentionType?: unknown }
    const content = typeof forumBody.content === "string" ? forumBody.content : ""
    if (!content.trim()) {
      const rateLimited = await ensureRateLimitAllowed()
      if (rateLimited) return rateLimited
      return Response.json({ error: "content is required" }, { status: 400 })
    }
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const created = await createMessageWithThread(deps, {
      authorId: userId,
      authorKind: "human",
      parentChannelId: target.channelId,
      serverId: target.serverId,
      body: { content, mentionType: forumBody.mentionType },
      clientNonce,
      ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
      source: "web",
    })
    if (!created.ok) return Response.json({ error: created.error }, { status: created.status })
    const [mapped, localWakes] = await Promise.all([
      mapPostedMessageForApi(db, target.channelId, { ...created.message, clientNonce }, contract, {
        hasAttachments: created.deduped === true,
      }),
      created.deduped
        ? Promise.resolve(undefined)
        : resolveHumanLocalWakes(db, userId, created.message.id, options.localMachineId),
    ])
    return humanMessageConfirmation(
      db,
      contract,
      target.channelId,
      {
        ...mapped,
        threadId: created.thread.id,
        deduped: created.deduped,
        ...(localWakes ? { localWakes } : {}),
      },
      created.deduped ? 200 : 201,
      { kind: "server", serverId: target.serverId, viewerId: userId },
      created.deduped ? undefined : created.authorResourceProfile,
    )
  }

  if (!isDirectChannelId && clientNonce !== undefined) {
    const rateLimited = checkSettledRateLimitResponse()
    if (rateLimited) return rateLimited
  }
  const replay = isDirectChannelId
    ? prefetchedReplay
    : await getCommunityMessageReplay({
        db,
        authorId: userId,
        channelId: target.channelId,
        clientNonce,
      })
  if (replay) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    if (!replay.ok) return Response.json({ error: replay.error }, { status: replay.status })
    return humanMessageConfirmation(
      db,
      contract,
      target.channelId,
      {
        ...(await mapPostedMessageForApi(
          db,
          target.channelId,
          { ...replay.row, clientNonce },
          contract,
        )),
        deduped: true,
      },
      200,
      scopeForChannel(userId, {
        serverId: resolved.value.access.channel?.serverId ?? null,
        type: resolved.value.access.channel?.type ?? target.kind,
      }),
    )
  }

  if (options.prepare) {
    const rateLimited = await ensureRateLimitAllowed()
    if (rateLimited) return rateLimited
    const prepared = await options.prepare()
    raw = { ...(raw && typeof raw === "object" ? raw : {}), ...prepared }
    attachmentIds = prepared.attachments
  }

  const resolvedChannel = resolved.value.access.channel
  const resolvedChannelAccess =
    resolved.value.access.surface === "channel" ? resolved.value.access : undefined
  const result = await createCommunityMessage(deps, {
    authorId: userId,
    authorKind: "human",
    target,
    body: raw as Record<string, unknown>,
    source: "web",
    clientNonce,
    skipNoncePrecheck: true,
    deferBroadcast: true,
    ...(resolvedChannel ? { resolvedChannel } : {}),
    ...(resolvedChannelAccess?.isPrivate !== undefined
      ? { resolvedChannelIsPrivate: resolvedChannelAccess.isPrivate }
      : {}),
    ...(resolvedChannelAccess?.parentChannel !== undefined
      ? { resolvedParentChannel: resolvedChannelAccess.parentChannel }
      : {}),
    ...(target.kind !== "dm" && resolved.value.canonicalRef
      ? { resolvedChannelRef: resolved.value.canonicalRef }
      : {}),
    ...(resolved.value.dmPeerIsBot !== undefined
      ? { resolvedDmPeerIsBot: resolved.value.dmPeerIsBot }
      : {}),
    ...(resolved.value.prefetchedThreadParticipant
      ? { authorAlreadyThreadParticipant: true }
      : {}),
    beforeHeavyReads: checkSettledRateLimit,
    beforeWrite: async () => toRateLimitBlocked(await rateLimitPromise),
    ...(prefetchedSeq !== undefined ? { initialSeq: prefetchedSeq } : {}),
    attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
    ...(preserveReadState ? { preserveReadState: true } : {}),
  })
  if (!result.ok) {
    if (result.status === 429) {
      return Response.json(
        { error: result.error },
        { status: 429, headers: { "Retry-After": String(result.retryAfterSec ?? 60) } },
      )
    }
    return Response.json({ error: result.error }, { status: result.status })
  }
  const prefetchedLocalBots = await localBotsPromise
  const localWakePrefetch = buildLocalWakePrefetch(prefetchedLocalBots, resolvedChannel, {
    message: result.row,
    attentionIds: result.attentionIds,
    dmOtherUserId: target.kind === "dm" ? target.otherUserId : undefined,
    channelRef: target.kind !== "dm" ? resolved.value.canonicalRef : undefined,
    authorResourceProfile: result.authorResourceProfile,
  })
  const [mapped, localWakes] = await Promise.all([
    mapPostedMessageForApi(db, target.channelId, { ...result.row, clientNonce }, contract, {
      hasAttachments: result.deduped === true || attachmentIds.length > 0,
    }),
    result.deduped
      ? Promise.resolve(undefined)
      : resolveHumanLocalWakes(db, userId, result.row.id, options.localMachineId, localWakePrefetch),
  ])
  const response = await humanMessageConfirmation(
    db,
    contract,
    target.channelId,
    {
      ...mapped,
      deduped: result.deduped,
      ...(localWakes ? { localWakes } : {}),
    },
    201,
    scopeForChannel(userId, {
      serverId: resolvedChannel?.serverId ?? null,
      type: resolvedChannel?.type ?? target.kind,
    }),
    result.deduped ? undefined : result.authorResourceProfile,
  )
  if (result.broadcast) {
    const broadcastFn = result.broadcast
    deps.executionCtx?.waitUntil(
      Promise.resolve().then(broadcastFn).catch((error) => {
        log.warn("post_commit_notification_failed", { messageId: result.row.id, error: String(error) })
      }),
    )
  }
  return response
}

export async function sendHumanForwardedMessage(
  deps: ApiMessageSendDeps,
  params: {
    authorId: string
    target: ApiMessageTarget
    content: string
    embeds: string
    attachmentIds?: string[]
    extraStatementsForMessage?: (messageId: string) => unknown[]
    clientNonce?: string
    contract: CommunityContract
  },
): Promise<Response> {
  if (params.clientNonce?.startsWith("srv:")) {
    return Response.json({ error: "invalid clientNonce" }, { status: 400 })
  }
  const created = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: "human",
    target: params.target,
    body: { content: params.content },
    source: "web",
    clientNonce: params.clientNonce,
    attachmentIds: params.attachmentIds,
    extraStatementsForMessage: params.extraStatementsForMessage,
    embeds: params.embeds,
    allowEmbedOnly: true,
  })
  if (!created.ok) {
    return Response.json({ error: created.error }, { status: created.status })
  }

  const mapped = await mapPostedMessageForApi(
    deps.db,
    params.target.channelId,
    { ...created.row, clientNonce: params.clientNonce },
    params.contract,
    { hasAttachments: created.deduped === true || (params.attachmentIds?.length ?? 0) > 0 },
  )

  return humanMessageConfirmation(
    deps.db,
    params.contract,
    params.target.channelId,
    { ...mapped, deduped: created.deduped },
    created.deduped ? 200 : 201,
    scopeForChannel(params.authorId, {
      serverId: "serverId" in params.target ? params.target.serverId : null,
      type: params.target.kind,
    }),
    created.deduped ? undefined : created.authorResourceProfile,
  )
}
