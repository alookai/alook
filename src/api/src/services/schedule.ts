import {
  expandScheduleOccurrences,
  formatCanonicalMessageRef,
  formatHandle,
  isValidIanaTimeZone,
  messagePreviewCoreText,
  normalizeRecurrence,
  parseFullMessageRef,
  SCHEDULE_DEFAULT_DURATION_MINUTES,
  SCHEDULE_MAX_RANGE_MS,
  type ScheduleActorSummary,
  type ScheduleEvent,
  type ScheduleLastExecution,
  type ScheduleOccurrence,
  type ScheduleOccurrenceRunMeta,
  type ScheduleRecurrence,
  type ScheduleSourceDeliveryStatus,
  type ScheduleSourceMessage,
  type StoredScheduleEvent,
  type StoredScheduleRun,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiCommunityActor } from "../types"
import { requireChannelMember, requireDMAccess } from "./permissions"

export { parseFullMessageRef }

const MAX_FALLBACK_CHANNEL_CONCURRENCY = 6

export function scheduleOwnerUserId(actor: ApiCommunityActor): string {
  return actor.kind === "human" ? actor.userId : actor.ownerUserId
}

export function parseScheduleRange(
  fromParam: string | null,
  toParam: string | null,
): { ok: true; fromMs: number | null; toMs: number | null } | { ok: false; error: string } {
  if (fromParam === null && toParam === null) {
    return { ok: true, fromMs: null, toMs: null }
  }
  if (!fromParam || !toParam) {
    return { ok: false, error: "from and to query parameters must be provided together" }
  }
  const fromMs = Date.parse(fromParam)
  const toMs = Date.parse(toParam)
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    return { ok: false, error: "from and to must be valid ISO timestamps" }
  }
  if (toMs <= fromMs) {
    return { ok: false, error: "to must be after from" }
  }
  if (toMs - fromMs > SCHEDULE_MAX_RANGE_MS) {
    return { ok: false, error: "date range cannot exceed 62 days" }
  }
  return { ok: true, fromMs, toMs }
}

export function normalizeHandleInput(handle: string): string {
  const trimmed = handle.trim()
  return trimmed.startsWith("@") ? trimmed.slice(1) : trimmed
}

export async function listHouseholdCreators(
  db: Database,
  ownerUserId: string,
): Promise<ScheduleActorSummary[]> {
  const botRows = await withD1Retry(() => queries.communityBot.listBotsForOwner(db, ownerUserId), {
    route: "schedule:owner-bots",
  })

  return botRows.map((bot) => ({
    id: bot.id,
    handle: `@${formatHandle(bot.name, bot.discriminator)}`,
    name: bot.name,
    avatarVersion: bot.avatarVersion,
    isBot: true,
  }))
}

function toLastExecution(
  run: StoredScheduleRun | null | undefined,
  redactAckResult = false,
): ScheduleLastExecution | null {
  if (!run) return null
  return {
    scheduledAt: new Date(run.scheduledAtMs).toISOString(),
    status: run.status,
    lastError: run.lastError,
    ackedAt: run.ackedAtMs !== null ? new Date(run.ackedAtMs).toISOString() : null,
    ackResult: redactAckResult ? null : (run.ackResult ?? null),
    updatedAt: new Date(run.updatedAtMs).toISOString(),
  }
}

function summarizeMessagePreview(content: string | null | undefined): string | null {
  if (!content) return null
  return messagePreviewCoreText({ content }, { maxLineLength: 140 }) || null
}

function resolveHydratedSourceMessage(params: {
  event: StoredScheduleEvent
  access: { accessible: boolean; channelRef: string | null; serverId: string | null } | undefined
  msg: { id: string; channelId: string; seq: number; content: string; deletedAt?: string | null } | undefined
  botAccessState: "ready" | "cannot_post" | "lost_access" | undefined
  redactForSiblingBot: boolean
}): ScheduleSourceMessage {
  const { event, access, msg, botAccessState, redactForSiblingBot } = params
  const viewerCanRead = Boolean(access?.accessible)
  const anchorLive = Boolean(msg && msg.channelId === event.sourceChannelId && !msg.deletedAt)

  const makeViewerVisible = (deliveryStatus?: ScheduleSourceDeliveryStatus): ScheduleSourceMessage => {
    const channelRef = access?.channelRef ?? null
    return {
      id: event.sourceMessageId,
      accessible: true,
      status: "accessible",
      ...(deliveryStatus ? { deliveryStatus } : {}),
      ref: channelRef ? formatCanonicalMessageRef(channelRef, msg!.seq) : null,
      channelRef,
      channelId: event.sourceChannelId,
      serverId: access?.serverId ?? null,
      seq: msg!.seq,
      preview: summarizeMessagePreview(msg!.content),
    }
  }

  const makeHidden = (
    status: "inaccessible" | "deleted",
    deliveryStatus?: ScheduleSourceDeliveryStatus,
  ): ScheduleSourceMessage => ({
    id: event.sourceMessageId,
    accessible: false,
    status,
    ...(deliveryStatus ? { deliveryStatus } : {}),
    ref: null,
    channelRef: null,
    seq: null,
    preview: null,
  })

  if (redactForSiblingBot && !viewerCanRead) {
    return makeHidden("inaccessible")
  }

  // Fallback mock-DB path where creator-bot kernel auth was not evaluated.
  if (botAccessState === undefined) {
    if (!viewerCanRead) return makeHidden("inaccessible")
    if (!anchorLive) return makeHidden("deleted")
    return makeViewerVisible()
  }

  // P1: Bot lost access / chat deleted / unfriended / blocked / DM peer deleted.
  if (botAccessState === "lost_access") {
    if (viewerCanRead && anchorLive) return makeViewerVisible("lost_access")
    return makeHidden("inaccessible", "lost_access")
  }

  // P2: Anchor message deleted (soft or hard), including inside viewer-hidden chats.
  if (!anchorLive) {
    return makeHidden("deleted", "message_deleted")
  }

  // P3: Channel/parent archived, bot read-only, or bot effective notification level === "nothing".
  if (botAccessState === "cannot_post") {
    if (viewerCanRead) return makeViewerVisible("cannot_post")
    return makeHidden("inaccessible", "cannot_post")
  }

  // P4: Viewer hidden, bot can still post normally (neutral healthy state).
  if (!viewerCanRead) {
    return makeHidden("inaccessible", "ready")
  }

  // P5: Both viewer and bot can access/post.
  return makeViewerVisible("ready")
}

export async function hydrateScheduleEvents(
  db: Database,
  ownerUserId: string,
  callerUserId: string,
  storedEvents: readonly StoredScheduleEvent[],
  latestRunByEvent: Readonly<Record<string, StoredScheduleRun | null>>,
  knownCreators?: readonly ScheduleActorSummary[],
  opts?: { callerIsBot?: boolean },
): Promise<ScheduleEvent[]> {
  if (storedEvents.length === 0) return []
  const isBotCaller = opts?.callerIsBot ?? (callerUserId !== ownerUserId)

  const creatorMap = new Map<string, ScheduleActorSummary>(
    (knownCreators ?? []).map((creator) => [creator.id, creator]),
  )
  const distinctChannelIds = [...new Set(storedEvents.map((e) => e.sourceChannelId))]
  const distinctMessageIds = [...new Set(storedEvents.map((e) => e.sourceMessageId))]

  const channelAccessMap = new Map<
    string,
    { accessible: boolean; channelRef: string | null; serverId: string | null }
  >()
  const messageMap = new Map<
    string,
    { id: string; channelId: string; seq: number; content: string; deletedAt?: string | null }
  >()
  const botAccessByPairKey = new Map<string, "ready" | "cannot_post" | "lost_access">()

  const missingCreatorIds = (ids: readonly string[]) =>
    [...new Set(ids.filter((id) => Boolean(id) && !creatorMap.has(id)))]
  const addCreatorUsers = (
    users: ReadonlyArray<{ id: string; name: string; discriminator: string; avatarVersion: number }>,
  ) => {
    for (const u of users) {
      creatorMap.set(u.id, {
        id: u.id,
        handle: `@${formatHandle(u.name, u.discriminator)}`,
        name: u.name,
        avatarVersion: u.avatarVersion,
        isBot: u.id !== ownerUserId,
      })
    }
  }
  const eventCreatorIds = storedEvents.map((event) => event.createdByUserId)
  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  if (isRealDb) {
    const preMissing = knownCreators !== undefined ? missingCreatorIds(eventCreatorIds) : []
    const botChannelPairs = storedEvents.map((event) => ({
      key: `${event.sourceChannelId}\0${event.createdByUserId}`,
      channelId: event.sourceChannelId,
      botUserId: event.createdByUserId,
    }))
    const [fetchedCreators, hydrated] = await Promise.all([
      knownCreators === undefined ? listHouseholdCreators(db, ownerUserId) : Promise.resolve(null),
      withD1Retry(
        () =>
          queries.communityScheduleHydration.batchHydrateScheduleSources(db, {
            callerUserId,
            channelIds: distinctChannelIds,
            messageIds: distinctMessageIds,
            botChannelPairs,
            botUserIds: eventCreatorIds,
            extraCreatorUserIds: preMissing,
          }),
        { route: "schedule:hydrate-sources" },
      ),
    ])
    for (const creator of fetchedCreators ?? []) creatorMap.set(creator.id, creator)
    addCreatorUsers(hydrated.extraCreatorUsers)
    const postMissing = knownCreators === undefined ? missingCreatorIds(eventCreatorIds) : []

    const readableById = new Map(hydrated.readableChannels.map((ch) => [ch.id, ch]))
    const accessibleChannelIds = distinctChannelIds.filter((id) => readableById.has(id))
    const [refByChannelId, lateExtraUsers] = await Promise.all([
      accessibleChannelIds.length > 0
        ? withD1Retry(
            () =>
              queries.communityBatchReads.resolveChannelRefsBatch(
                db,
                callerUserId,
                hydrated.readableChannels,
              ),
            { route: "schedule:channel-refs" },
          )
        : Promise.resolve(new Map<string, string>()),
      postMissing.length > 0
        ? withD1Retry(() => queries.user.getUsersByIds(db, postMissing), {
            route: "schedule:extra-creators",
          })
        : Promise.resolve([]),
    ])
    addCreatorUsers(lateExtraUsers)

    for (const channelId of distinctChannelIds) {
      const ch = readableById.get(channelId)
      if (!ch) {
        channelAccessMap.set(channelId, { accessible: false, channelRef: null, serverId: null })
      } else {
        channelAccessMap.set(channelId, {
          accessible: true,
          channelRef: refByChannelId.get(channelId) ?? null,
          serverId: ch.type === "dm" ? null : (ch.serverId ?? null),
        })
      }
    }
    for (const [msgId, row] of hydrated.messagesById) {
      messageMap.set(msgId, row)
    }
    for (const pair of botChannelPairs) {
      if (botAccessByPairKey.has(pair.key)) continue
      const row = hydrated.botAuthRowByPairKey.get(pair.key)
      const notifLookup = hydrated.notifLookupByBotId.get(pair.botUserId)
      botAccessByPairKey.set(
        pair.key,
        queries.communityScheduleHydration.evaluateBotScheduleSourceAccess(
          row,
          pair.botUserId,
          notifLookup,
        ),
      )
    }
  } else {
    if (knownCreators === undefined) {
      for (const creator of await listHouseholdCreators(db, ownerUserId)) {
        creatorMap.set(creator.id, creator)
      }
    }
    const missing = missingCreatorIds(eventCreatorIds)
    if (missing.length > 0) {
      addCreatorUsers(
        await withD1Retry(() => queries.user.getUsersByIds(db, missing), {
          route: "schedule:extra-creators",
        }),
      )
    }

    let next = 0
    await Promise.all(
      Array.from(
        { length: Math.min(MAX_FALLBACK_CHANNEL_CONCURRENCY, distinctChannelIds.length) },
        async () => {
          while (next < distinctChannelIds.length) {
            const channelId = distinctChannelIds[next++]!
            const channelType = await withD1Retry(
              () => queries.communityChannel.getChannelType(db, channelId),
              { route: "schedule:channel-type" },
            )
            if (!channelType) {
              channelAccessMap.set(channelId, {
                accessible: false,
                channelRef: null,
                serverId: null,
              })
              continue
            }
            let serverId: string | null = null
            if (channelType === "dm") {
              const gate = await requireDMAccess(db, channelId, callerUserId)
              if (!gate.ok) {
                channelAccessMap.set(channelId, {
                  accessible: false,
                  channelRef: null,
                  serverId: null,
                })
                continue
              }
            } else {
              const gate = await requireChannelMember(db, channelId, callerUserId)
              if (!gate.ok) {
                channelAccessMap.set(channelId, {
                  accessible: false,
                  channelRef: null,
                  serverId: null,
                })
                continue
              }
              serverId = gate.value.serverId ?? null
            }
            const channelRef = await withD1Retry(
              () =>
                queries.communityAgentInbox.resolveUnreadNoticeChannel(
                  db,
                  { channelId },
                  callerUserId,
                ),
              { route: "schedule:channel-ref" },
            )
            channelAccessMap.set(channelId, { accessible: true, channelRef, serverId })
          }
        },
      ),
    )

    const accessibleChannelIds = distinctChannelIds.filter(
      (id) => channelAccessMap.get(id)?.accessible,
    )
    if (accessibleChannelIds.length > 0) {
      const msgRows = await withD1Retry(
        () =>
          queries.communityMessage.getMessagesByIdsInChannels(
            db,
            distinctMessageIds,
            accessibleChannelIds,
          ),
        { route: "schedule:source-messages" },
      )
      for (const row of msgRows) {
        messageMap.set(row.id, row)
      }
    }
  }

  return storedEvents.map((event) => {
    const creator = creatorMap.get(event.createdByUserId) ?? {
      id: event.createdByUserId,
      handle: "@unknown#0000",
      name: "Unknown",
      avatarVersion: 0,
      isBot: true,
    }

    const pairKey = `${event.sourceChannelId}\0${event.createdByUserId}`
    const redactForSiblingBot = isBotCaller && event.createdByUserId !== callerUserId
    const sourceMessage = resolveHydratedSourceMessage({
      event,
      access: channelAccessMap.get(event.sourceChannelId),
      msg: messageMap.get(event.sourceMessageId),
      botAccessState: isRealDb ? botAccessByPairKey.get(pairKey) : undefined,
      redactForSiblingBot,
    })

    const redactInaccessible = redactForSiblingBot && !sourceMessage.accessible

    return {
      id: event.id,
      title: event.title,
      description: redactInaccessible ? "" : event.description,
      createdBy: creator,
      startAt: new Date(event.startAtMs).toISOString(),
      durationMinutes: event.durationMinutes,
      timeZone: event.timeZone,
      recurrence: event.recurrence,
      nextRunAt: event.nextRunAtMs !== null ? new Date(event.nextRunAtMs).toISOString() : null,
      sourceMessage,
      lastExecution: toLastExecution(latestRunByEvent[event.id], redactInaccessible),
      createdAt: new Date(event.createdAtMs).toISOString(),
      updatedAt: new Date(event.updatedAtMs).toISOString(),
    }
  })
}

export function buildScheduleOccurrences(
  storedEvents: readonly StoredScheduleEvent[],
  runsByEvent: Readonly<Record<string, StoredScheduleRun[]>>,
  fromMs: number | null,
  toMs: number | null,
  redactedEventIds?: ReadonlySet<string>,
): ScheduleOccurrence[] {
  if (fromMs === null || toMs === null) return []
  const all: ScheduleOccurrence[] = []
  for (const event of storedEvents) {
    const runs = runsByEvent[event.id] ?? []
    const redactAck = redactedEventIds?.has(event.id) ?? false
    const runMap = new Map<number, ScheduleOccurrenceRunMeta>()
    for (const run of runs) {
      runMap.set(run.scheduledAtMs, {
        status: run.status,
        ackedAtMs: run.ackedAtMs,
        ackResult: redactAck ? null : run.ackResult,
      })
    }
    const expanded = expandScheduleOccurrences(
      {
        id: event.id,
        startAtMs: event.startAtMs,
        durationMinutes: event.durationMinutes,
        timeZone: event.timeZone,
        recurrence: event.recurrence,
      },
      fromMs,
      toMs,
      runMap,
    )
    all.push(...expanded)
  }
  all.sort((a, b) => a.startAt.localeCompare(b.startAt) || a.eventId.localeCompare(b.eventId))
  return all
}

export function validateScheduleFields(input: {
  timeZone?: string
  startAt?: string
  durationMinutes?: number
  recurrence?: ScheduleRecurrence | null
}):
  | {
      ok: true
      startAtMs?: number
      recurrence?: ScheduleRecurrence | null
      durationMinutes?: number
    }
  | { ok: false; error: string } {
  if (input.timeZone !== undefined && !isValidIanaTimeZone(input.timeZone)) {
    return { ok: false, error: `invalid IANA timeZone: ${input.timeZone}` }
  }
  let startAtMs: number | undefined
  if (input.startAt !== undefined) {
    const parsed = Date.parse(input.startAt)
    if (!Number.isFinite(parsed)) return { ok: false, error: "invalid startAt timestamp" }
    startAtMs = parsed
  }
  const recurrence =
    input.recurrence === undefined ? undefined : normalizeRecurrence(input.recurrence)
  const durationMinutes = input.durationMinutes ?? SCHEDULE_DEFAULT_DURATION_MINUTES
  return { ok: true, startAtMs, recurrence, durationMinutes }
}
