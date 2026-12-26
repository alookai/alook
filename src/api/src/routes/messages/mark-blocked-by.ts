import {
  formatHandle,
  MAX_MARK_BLOCKED_BY,
  parseNameAndTag,
  type BotTaskEventKind,
} from "@alook/shared"
import { createBatchPlan, queries, withD1Retry, type Database } from "@alook/shared/db"

export type ParsedBlockedByHandle = {
  raw: string
  name: string
  discriminator: string
}

const MAX_BLOCKED_BY_RAW_ENTRIES = 50

export const BLOCKED_BY_HINT =
  'Use {"type":"mark","value":true,"blocked":true,"blockedBy":["@handle#NNNN"],"note":"..."} with 1-10 valid active @handle#NNNN handles.'

export const HOLD_BY_HINT =
  'Use {"type":"mark","value":true,"hold":true,"holdBy":["@handle#NNNN"],"note":"..."} with 1-10 valid active @handle#NNNN handles.'

export type MarkActorField = "blockedBy" | "holdBy"

export function parseBlockedByHandles(
  raw: unknown,
  field: MarkActorField = "blockedBy",
): { ok: true; handles: ParsedBlockedByHandle[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: `${field} must be a non-empty array of @handle#NNNN strings` }
  }
  if (raw.length > MAX_BLOCKED_BY_RAW_ENTRIES) {
    return { ok: false, error: `${field} supports at most ${MAX_MARK_BLOCKED_BY} handles` }
  }
  const seen = new Set<string>()
  const handles: ParsedBlockedByHandle[] = []
  for (const item of raw) {
    if (typeof item !== "string") {
      return { ok: false, error: `${field} entries must be @handle#NNNN strings` }
    }
    const trimmed = item.trim()
    const normalized = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed
    const parsed = parseNameAndTag(normalized)
    if (!parsed) {
      return { ok: false, error: `invalid ${field} handle '${trimmed}'` }
    }
    const dedupeKey = `${parsed.name.toLowerCase()}#${parsed.discriminator}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    handles.push({ raw: trimmed, name: parsed.name, discriminator: parsed.discriminator })
    if (handles.length > MAX_MARK_BLOCKED_BY) {
      return { ok: false, error: `${field} supports at most ${MAX_MARK_BLOCKED_BY} handles` }
    }
  }
  return { ok: true, handles }
}

export async function lookupBlockedByHandleUsers(
  db: Database,
  handles: readonly ParsedBlockedByHandle[],
): Promise<Array<{ raw: string; user: queries.user.HandleLookupUser | null }>> {
  const rows = await withD1Retry(
    () => queries.user.getUsersByHandlesInternal(db, handles),
    { route: "community/messages/properties:lookup-blocked-by" },
  )
  return handles.map((h, i) => ({ raw: h.raw, user: rows[i] ?? null }))
}

export async function authorizeBlockedByCandidates(
  db: Database,
  input: {
    botId: string
    ownerUserId: string | null
    channelId: string
    serverId: string | null
    resolvedRows: ReadonlyArray<{ raw: string; user: queries.user.HandleLookupUser | null }>
    field?: MarkActorField
  },
): Promise<{ ok: true; ids: string[]; handles: string[] } | { ok: false; error: string }> {
  const field = input.field ?? "blockedBy"
  const selfMatch = input.resolvedRows.find((r) => r.user?.id === input.botId)
  if (selfMatch) {
    return { ok: false, error: `${field} cannot include your own handle` }
  }

  const triviallyAllowed = new Set<string>()
  const needsScopeCheck: string[] = []
  for (const r of input.resolvedRows) {
    if (!r.user) continue
    const isOwnerOrSibling =
      input.ownerUserId !== null
      && (r.user.id === input.ownerUserId || r.user.ownerUserId === input.ownerUserId)
    if (isOwnerOrSibling) {
      triviallyAllowed.add(r.user.id)
    } else {
      needsScopeCheck.push(r.user.id)
    }
  }

  const authorized = new Set<string>(triviallyAllowed)
  if (needsScopeCheck.length > 0) {
    const uniqueNeedCheck = [...new Set(needsScopeCheck)]
    const [visibleInChannel, friendshipRelations, serverMembers] = await withD1Retry(
      () => Promise.all([
        queries.communityChannel.filterChannelVisibleUserIds(db, input.channelId, uniqueNeedCheck),
        queries.communityFriendship?.checkFriendshipRelationsBatch
          ? queries.communityFriendship.checkFriendshipRelationsBatch(db, input.botId, uniqueNeedCheck)
          : Promise.resolve({ acceptedTargetIds: new Set<string>() }),
        input.serverId && queries.communityMember?.getMembersByUserIds
          ? queries.communityMember.getMembersByUserIds(db, input.serverId, uniqueNeedCheck)
          : Promise.resolve([]),
      ]),
      { route: "community/messages/properties:authorize-blocked-by" },
    )
    for (const id of visibleInChannel) authorized.add(id)
    for (const id of friendshipRelations.acceptedTargetIds) authorized.add(id)
    for (const member of serverMembers) authorized.add(member.userId)
  }

  // Missing, deleted, and out-of-scope stranger handles MUST collapse into the exact same error
  // (zero stranger enumeration and zero Hide-My-Bots side-channel).
  const unavailable = input.resolvedRows
    .filter((r) => !r.user || !authorized.has(r.user.id))
    .map((r) => r.raw)
  if (unavailable.length > 0) {
    return {
      ok: false,
      error: `unknown or unavailable ${field} handle(s): ${unavailable.join(", ")}`,
    }
  }

  const seenUserIds = new Set<string>()
  const ids: string[] = []
  const handles: string[] = []
  for (const r of input.resolvedRows) {
    const u = r.user!
    if (seenUserIds.has(u.id)) continue
    seenUserIds.add(u.id)
    ids.push(u.id)
    handles.push(`@${formatHandle(u.name, u.discriminator)}`)
  }
  return { ok: true, ids, handles }
}

export function parseStoredBlockedBy(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
  }
  if (typeof raw === "string") {
    return queries.communityMessageMark?.parseBlockedByIds
      ? queries.communityMessageMark.parseBlockedByIds(raw)
      : []
  }
  return []
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

export async function resolveUserHandleMap(
  db: Database,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)]
  if (unique.length === 0 || !queries.user?.getUsersByIdsInternal) return new Map()
  const users = await withD1Retry(
    () => queries.user.getUsersByIdsInternal(db, unique),
    { route: "community/messages/properties:blocked-by-handles" },
  )
  return new Map(
    users
      .filter((u) => u.deletedAt == null && typeof u.discriminator === "string" && u.discriminator.length > 0)
      .map((u) => [u.id, `@${formatHandle(u.name, u.discriminator)}`]),
  )
}

export async function resolveUserIdsToHandles(db: Database, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return []
  const byId = await resolveUserHandleMap(db, ids)
  return ids.map((id) => byId.get(id)).filter((h): h is string => Boolean(h))
}

export function normalizeMarkNote(note: string | null | undefined): string | null {
  if (typeof note !== "string") return null
  const trimmed = note.trim()
  return trimmed.length > 0 ? trimmed : null
}

type BotTaskMutationDerived = {
  kind: BotTaskEventKind | null
  broadcast: boolean
  state: "running" | "blocked"
  note: string | null
  blockedBy: readonly string[] | null
}

export async function executeBatchedMarkOp(
  db: Database,
  args: {
    botId: string
    messageId: string
    scope: { channelId: string; serverId: string | null; forumOpenerMessageId: string | null }
    now: string
    markInput?: queries.communityMessageMark.MarkMessageInput
    willFollow?: boolean
    taskEvent?: Parameters<typeof queries.communityBotTask.buildAppendBotTaskEventStatements>[1] | null
  },
) {
  const plan = createBatchPlan()
  const { botId, messageId, scope, now, markInput } = args
  const writeSlot = plan.add(
    markInput
      ? queries.communityMessageMark.markMessage(db, { ...markInput, updatedAt: now }, { asBatchItem: true })
      : queries.communityMessageMark.unmarkMessage(db, { userId: botId, messageId }, { asBatchItem: true }),
  )
  const wasFollowSlot = plan.add(
    queries.communityBotFollow.buildHasBotChannelFollowQuery(db, { botId, channelId: scope.channelId }),
  )
  const fq = queries.communityMessageMark.buildFollowingMarksInChannelQueries(db, {
    userId: botId, channelId: scope.channelId, forumOpenerMessageId: scope.forumOpenerMessageId,
  })
  const chSlot = plan.add(fq.channelQuery)
  const opSlot = plan.addIf(fq.openerQuery !== null, () => fq.openerQuery!, [])
  const peersSlot = plan.addIf(
    Boolean(markInput),
    () => queries.communityMessageMark.listOtherBotMarks(db, botId, [messageId], { asBatchItem: true }),
    [],
  )
  if (markInput && args.willFollow) {
    plan.add(queries.communityBotFollow.buildSetBotChannelFollowStatement(db, {
      botId, channelId: scope.channelId, serverId: scope.serverId, now,
    }))
  }
  if (markInput && args.taskEvent) {
    for (const stmt of queries.communityBotTask.buildAppendBotTaskEventStatements(db, args.taskEvent).statements) {
      plan.add(stmt)
    }
  }
  const res = await plan.execute(db)
  return {
    changedRow: res.get(writeSlot)[0] ?? null,
    wasFollowing: res.get(wasFollowSlot).length > 0,
    activeMarks: queries.communityMessageMark.mergeFollowingMarkRows(res.get(chSlot), res.get(opSlot), fq.limit),
    otherBotRows: res.get(peersSlot),
  }
}

export function deriveBotTaskMutation(
  prevMark: {
    blocked?: boolean
    blockedBy?: readonly string[]
    hold?: boolean
    holdBy?: readonly string[]
    note?: string | null
  } | null,
  effectiveBlocked: boolean | undefined,
  effectiveHold: boolean | undefined,
  hasNote: boolean,
  normalizedNoteArg: string | null | undefined,
  nextBlockedByArg?: readonly string[] | null,
  nextHoldByArg?: readonly string[] | null,
): BotTaskMutationDerived {
  const prevBlocked = Boolean(prevMark?.blocked)
  const prevHold = Boolean(prevMark?.hold)
  const nextBlocked = effectiveBlocked !== undefined ? effectiveBlocked : prevBlocked
  const nextHold = effectiveHold !== undefined ? effectiveHold : prevHold
  const prevNote = normalizeMarkNote(prevMark?.note)
  const nextNote = hasNote ? normalizeMarkNote(normalizedNoteArg) : prevNote
  const noteChanged = hasNote && nextNote !== prevNote
  const prevBlockedBy = prevMark?.blockedBy ?? []
  const nextBlockedBy = !nextBlocked
    ? []
    : nextBlockedByArg !== undefined
      ? (nextBlockedByArg ?? [])
      : prevBlockedBy
  const prevHoldBy = prevMark?.holdBy ?? []
  const nextHoldBy = !nextHold
    ? []
    : nextHoldByArg !== undefined
      ? (nextHoldByArg ?? [])
      : prevHoldBy
  const blockedByChanged = nextBlocked && prevBlocked && !sameStringList(prevBlockedBy, nextBlockedBy)
  const holdByChanged = nextHold && prevHold && !sameStringList(prevHoldBy, nextHoldBy)
  const kind: BotTaskEventKind | null = !prevMark
    ? (nextBlocked ? "blocked" : nextHold ? "hold" : "marked")
    : !prevHold && nextHold
      ? "hold"
      : !prevBlocked && nextBlocked
        ? "blocked"
        : (prevBlocked || prevHold) && !nextBlocked && !nextHold
          ? "resumed"
          : blockedByChanged
            ? "blocked"
            : holdByChanged
              ? "hold"
              : noteChanged && nextNote !== null
                ? "progress"
                : null
  return {
    kind,
    broadcast: kind !== null || noteChanged,
    // Keep WS enum within locked ("running" | "blocked" | "done" | "sync") to avoid BUSINESS_SCHEMA_VERSION bump;
    // web clients refetch authoritative HTTP /api/community/bots/tasks on any non-"sync" frame.
    state: nextBlocked ? "blocked" : "running",
    note: nextNote,
    blockedBy: kind === "blocked" ? nextBlockedBy : kind === "hold" ? nextHoldBy : null,
  }
}
