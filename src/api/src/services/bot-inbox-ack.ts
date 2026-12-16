import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { WS_EVENTS, type CommunityAgentCursor, type CommunityCliAckResponse } from "@alook/shared"
import { broadcastToUserSafe, type ApiFanoutDeps } from "./fanout"
import {
  requireChannelMember,
  requireDMAccess,
  requireMessageSurfaceAccess,
} from "./permissions"
import { resolveTargetForMember } from "./resolve-ref"

const ACK_CONCURRENCY = 6

type InboxAckFailure = CommunityCliAckResponse["failed"][number]
type AckCursorOutcome =
  | { ok: true; channel: string; channelId: string; seq: number }
  | { ok: false; failure: InboxAckFailure }
type ChannelAuthResolution =
  | { ok: true; channelId: string }
  | { ok: false; code: "unresolvable" | "forbidden" | "transient_error"; error: string }

const failOutcome = (
  cursor: { channel: string; channelId?: string; seq: number },
  code: InboxAckFailure["code"],
  error: string,
): AckCursorOutcome => ({
  ok: false,
  failure: {
    channel: cursor.channel,
    ...(cursor.channelId ? { channelId: cursor.channelId } : {}),
    seq: cursor.seq,
    code,
    error,
  },
})

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++
        await worker(items[current]!)
      }
    }),
  )
}

export function mergeAckCursorResults(
  ...results: ReadonlyArray<CommunityCliAckResponse | null | undefined>
): CommunityCliAckResponse {
  const keyFor = (cursor: { channel: string; channelId?: string }) =>
    cursor.channelId ? `id:${cursor.channelId}` : `ref:${cursor.channel.trim().toLowerCase()}`
  const appliedByKey = new Map<string, CommunityAgentCursor>()
  const failed: InboxAckFailure[] = []

  for (const result of results) {
    if (!result) continue
    for (const cursor of result.applied) {
      const key = keyFor(cursor)
      const existing = appliedByKey.get(key)
      if (!existing || cursor.seq > existing.seq) {
        appliedByKey.set(key, {
          channel: cursor.channel,
          ...(cursor.channelId ? { channelId: cursor.channelId } : {}),
          seq: cursor.seq,
        })
      }
    }
    failed.push(...result.failed)
  }

  const seenFailed = new Set<string>()
  const filteredFailed = failed.filter((item) => {
    const key = keyFor(item)
    const appliedSeq = appliedByKey.get(key)?.seq ?? 0
    if (item.code === "transient_error" && appliedSeq >= item.seq) return false
    const dedupKey = `${key}\0${item.seq}\0${item.code}`
    if (seenFailed.has(dedupKey)) return false
    seenFailed.add(dedupKey)
    return true
  })
  return {
    ok: filteredFailed.length === 0,
    applied: [...appliedByKey.values()],
    failed: filteredFailed,
  }
}

async function resolveTargetAuth(
  db: Database,
  botUserId: string,
  target: { channel: string; channelId?: string },
  isolateTransientErrors: boolean,
  callerKind: "bot" | "human",
): Promise<ChannelAuthResolution> {
  try {
    if (target.channelId) {
      const access = await requireMessageSurfaceAccess(db, target.channelId, botUserId)
      return access.ok
        ? { ok: true, channelId: target.channelId }
        : {
            ok: false,
            code: access.status === 404 ? "unresolvable" : "forbidden",
            error: access.error,
          }
    }
    const resolved = await resolveTargetForMember(db, botUserId, target.channel, {
      createDmIfMissing: false,
      createThreadIfMissing: false,
      callerKind,
    })
    if ("error" in resolved) {
      return { ok: false, code: "unresolvable", error: resolved.message }
    }
    const accessGate =
      resolved.kind === "dm"
        ? await requireDMAccess(db, resolved.channelId, botUserId)
        : await requireChannelMember(db, resolved.channelId, botUserId)
    return accessGate.ok
      ? { ok: true, channelId: resolved.channelId }
      : { ok: false, code: "forbidden", error: accessGate.error }
  } catch (err) {
    if (!isolateTransientErrors) throw err
    return {
      ok: false,
      code: "transient_error",
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

async function syncOwnerAckReadState(
  db: Database,
  userId: string,
  fanoutDeps: ApiFanoutDeps,
  targets: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
): Promise<boolean> {
  if (
    targets.length === 0
    || typeof db.batch !== "function"
    || typeof queries.communityReadState?.readStateAdvancesAnyTargetCondition !== "function"
    || typeof queries.communityReadState?.advanceReadStateRevisionWhenAnyBuilder !== "function"
    || typeof queries.communityReadState?.markReadToExistingMessageBuilder !== "function"
    || typeof queries.communityReadState?.accountReadStateRevisionBuilder !== "function"
    || typeof queries.communityMention?.unreadChannelMentionThroughSeqCondition !== "function"
    || typeof queries.communityMention?.markChannelMentionsReadBuilder !== "function"
  ) {
    return false
  }
  const readAdvances = queries.communityReadState.readStateAdvancesAnyTargetCondition(
    db,
    userId,
    targets.map((target) => ({ channelId: target.channelId, targetSeq: target.seq })),
  )
  const mentionConditions = targets.map((target) =>
    queries.communityMention.unreadChannelMentionThroughSeqCondition(
      db,
      userId,
      target.channelId,
      target.seq,
    ),
  )
  const revisionCondition = queries.communityReadState.advanceReadStateRevisionWhenAnyBuilder(
    db,
    userId,
    [readAdvances, mentionConditions[0]!, ...mentionConditions.slice(1)],
  )
  const results = (await withD1Retry(
    () =>
      db.batch([
        revisionCondition,
        ...targets.map((target) =>
          queries.communityReadState.markReadToExistingMessageBuilder(db, {
            userId,
            channelId: target.channelId,
            message: target,
          }),
        ),
        ...targets.map((target) =>
          queries.communityMention.markChannelMentionsReadBuilder(
            db,
            userId,
            target.channelId,
            target.seq,
          ),
        ),
        queries.communityReadState.accountReadStateRevisionBuilder(db, userId),
      ] as never),
    { route: "community/users/me/inbox/ack:owner-sync" },
  )) as unknown as unknown[][]
  const changed = (results[0] as Array<{ revision: number }> | undefined)?.length
    ? (results[0] as Array<{ revision: number }>).length > 0
    : false
  const revision =
    (results.at(-1) as Array<{ revision: number }> | undefined)?.[0]?.revision ?? 0
  if (changed) {
    await broadcastToUserSafe(fanoutDeps, userId, {
      type: WS_EVENTS.READ_STATE_ADVANCED,
      revision,
      inboxChanged: true,
    })
  }
  return true
}

export async function applyBotAckCursors(
  db: Database,
  botUserId: string,
  cursors: readonly CommunityAgentCursor[],
  options: {
    isolateTransientErrors?: boolean
    callerKind?: "bot" | "human"
    syncOwnerReadState?: { fanoutDeps: ApiFanoutDeps }
  } = {},
): Promise<CommunityCliAckResponse> {
  const isolateTransientErrors = options.isolateTransientErrors === true
  const callerKind = options.callerKind ?? "bot"
  const ownerSyncDeps = options.syncOwnerReadState?.fanoutDeps
  if (cursors.length === 0) return { ok: true, applied: [], failed: [] }

  const resolutionKeyFor = (cursor: { channel: string; channelId?: string }) =>
    cursor.channelId ? `id:${cursor.channelId}` : `ref:${cursor.channel.trim().toLowerCase()}`
  const uniqueTargets = new Map<string, { channel: string; channelId?: string }>()
  for (const cursor of cursors) {
    const key = resolutionKeyFor(cursor)
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { channel: cursor.channel, channelId: cursor.channelId })
    }
  }
  const channelResolutionByKey = new Map<string, ChannelAuthResolution>()

  const canBatchDb = typeof (db as unknown as { select?: unknown })?.select === "function"
  const idTargets: Array<[string, { channel: string; channelId: string }]> = []
  const refTargets: Array<[string, { channel: string; channelId?: string }]> = []
  for (const [key, target] of uniqueTargets.entries()) {
    if (target.channelId) idTargets.push([key, { channel: target.channel, channelId: target.channelId }])
    else refTargets.push([key, target])
  }

  let unresolvedIdTargets: Array<[string, { channel: string; channelId?: string }]> = idTargets
  if (canBatchDb && idTargets.length > 1) {
    try {
      const uniqueIds = idTargets.map(([, target]) => target.channelId)
      const readableRows = await withD1Retry(
        () => queries.communityChannel.listReadableMessageChannelsForUser(db, botUserId, uniqueIds),
        { route: "community/users/me/inbox/ack:auth-batch" },
      )
      const readableIds = new Set(readableRows.map((row) => row.id))
      const remaining: Array<[string, { channel: string; channelId?: string }]> = []
      for (const [key, target] of idTargets) {
        if (readableIds.has(target.channelId)) {
          channelResolutionByKey.set(key, { ok: true, channelId: target.channelId })
        } else {
          // Denied targets fall through to resolveTargetAuth -> requireMessageSurfaceAccess
          // to preserve exact 404/403 existence-hiding and blocked-DM error parity.
          remaining.push([key, target])
        }
      }
      unresolvedIdTargets = remaining
    } catch (err) {
      if (!isolateTransientErrors) throw err
    }
  }

  const serialAuthTargets = [...unresolvedIdTargets, ...refTargets]
  await runWithConcurrency(serialAuthTargets, ACK_CONCURRENCY, async ([key, target]) => {
    channelResolutionByKey.set(
      key,
      await resolveTargetAuth(db, botUserId, target, isolateTransientErrors, callerKind),
    )
  })

  const outcomes: Array<AckCursorOutcome | undefined> = new Array(cursors.length)
  const cursorsByChannelId = new Map<
    string,
    Array<{ index: number; channel: string; seq: number }>
  >()

  let authorizedCursorCount = 0
  for (let index = 0; index < cursors.length; index += 1) {
    const cursor = cursors[index]!
    const resolution = channelResolutionByKey.get(resolutionKeyFor(cursor))!
    if (!resolution.ok) {
      outcomes[index] = failOutcome(cursor, resolution.code, resolution.error)
      continue
    }
    const group = cursorsByChannelId.get(resolution.channelId) ?? []
    group.push({ index, channel: cursor.channel, seq: cursor.seq })
    cursorsByChannelId.set(resolution.channelId, group)
    authorizedCursorCount += 1
  }

  let batchedBumpDone = false
  if (canBatchDb && authorizedCursorCount > 1) {
    try {
      const pairs: Array<{ channelId: string; seq: number }> = []
      for (const [channelId, group] of cursorsByChannelId.entries()) {
        for (const entry of group) pairs.push({ channelId, seq: entry.seq })
      }
      const foundRows = await withD1Retry(
        () => queries.communityReadState.listMessagesByChannelAndSeqPairs(db, pairs),
        { route: "community/users/me/inbox/ack:lookup-batch" },
      )
      const foundByKey = new Map(
        foundRows.map((row) => [`${row.channelId}\0${row.seq}`, row] as const),
      )
      const maxMessageByChannel = new Map<
        string,
        { id: string; channelId: string; createdAt: string; seq: number }
      >()
      const pendingOutcomes: Array<{ index: number; outcome: AckCursorOutcome }> = []
      for (const [channelId, group] of cursorsByChannelId.entries()) {
        for (const entry of group) {
          const found = foundByKey.get(`${channelId}\0${entry.seq}`)
          if (!found) {
            pendingOutcomes.push({
              index: entry.index,
              outcome: failOutcome(
                { ...entry, channelId },
                "no_such_seq",
                `no message with seq #${entry.seq} in ${entry.channel}`,
              ),
            })
            continue
          }
          pendingOutcomes.push({
            index: entry.index,
            outcome: { ok: true, channel: entry.channel, channelId, seq: entry.seq },
          })
          const prev = maxMessageByChannel.get(channelId)
          if (!prev || found.seq > prev.seq) maxMessageByChannel.set(channelId, found)
        }
      }
      if (maxMessageByChannel.size > 0) {
        const targets = [...maxMessageByChannel.values()]
        const synced = ownerSyncDeps
          ? await syncOwnerAckReadState(db, botUserId, ownerSyncDeps, targets)
          : false
        if (!synced) {
          await withD1Retry(
            () => queries.communityReadState.bumpReadCursorsBatch(db, botUserId, targets),
            { route: "community/users/me/inbox/ack:bump-batch" },
          )
        }
      }
      for (const item of pendingOutcomes) outcomes[item.index] = item.outcome
      batchedBumpDone = true
    } catch (err) {
      if (!isolateTransientErrors) throw err
    }
  }

  if (!batchedBumpDone) {
    await runWithConcurrency(
      [...cursorsByChannelId.entries()],
      ACK_CONCURRENCY,
      async ([channelId, group]) => {
        const scopeTarget = { channelId }
        for (const entry of group) {
          try {
            if (ownerSyncDeps && typeof db.batch === "function") {
              const found = await withD1Retry(
                () => queries.communityMessage.getMessageByChannelAndSeq(db, scopeTarget, entry.seq),
                { route: "community/users/me/inbox/ack:lookup-one" },
              )
              if (!found) {
                outcomes[entry.index] = failOutcome(
                  { ...entry, channelId },
                  "no_such_seq",
                  `no message with seq #${entry.seq} in ${entry.channel}`,
                )
                continue
              }
              const synced = await syncOwnerAckReadState(db, botUserId, ownerSyncDeps, [
                {
                  id: found.id,
                  channelId: found.channelId,
                  createdAt: found.createdAt,
                  seq: found.seq,
                },
              ])
              if (!synced) {
                await withD1Retry(
                  () => queries.communityReadState.bumpReadCursor(db, botUserId, scopeTarget, entry.seq),
                  { route: "community/users/me/inbox/ack:bump" },
                )
              }
              outcomes[entry.index] = { ok: true, channel: entry.channel, channelId, seq: entry.seq }
              continue
            }
            const bumped = await withD1Retry(
              () => queries.communityReadState.bumpReadCursor(db, botUserId, scopeTarget, entry.seq),
              { route: "community/users/me/inbox/ack:bump" },
            )
            outcomes[entry.index] = bumped
              ? { ok: true, channel: entry.channel, channelId, seq: entry.seq }
              : failOutcome(
                  { ...entry, channelId },
                  "no_such_seq",
                  `no message with seq #${entry.seq} in ${entry.channel}`,
                )
          } catch (err) {
            if (!isolateTransientErrors) throw err
            outcomes[entry.index] = failOutcome(
              { ...entry, channelId },
              "transient_error",
              err instanceof Error ? err.message : String(err),
            )
          }
        }
      },
    )
  }

  const applied: CommunityAgentCursor[] = []
  const failed: InboxAckFailure[] = []
  for (const outcome of outcomes) {
    if (!outcome) continue
    if (outcome.ok) {
      applied.push({ channel: outcome.channel, channelId: outcome.channelId, seq: outcome.seq })
    } else {
      failed.push(outcome.failure)
    }
  }
  return { ok: failed.length === 0, applied, failed }
}
