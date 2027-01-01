import { and, eq, exists, inArray, isNull, or, sql, type SQL } from "drizzle-orm"
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { communityMessage } from "../../community-schema"
import { user } from "../../schema"
import type { OwnerApprovalRequestError, OwnerApprovalStatus } from "../../../community/owner-approval"
import { assertValidOwnerApprovalTransition, canTransitionOwnerApproval } from "../../../community/state-machines"
import { createOrGetDM, resolveOwnerDmOrThreadTarget } from "./dm"
import { createMessage } from "./message"
import { jsonTextSet } from "../json-set"

export const ACTOR_PREVIEW_COLUMNS = {
  id: user.id,
  name: user.name,
  discriminator: user.discriminator,
  image: user.image,
  avatarVersion: user.avatarVersion,
}

export type OwnerApprovalActorRow = {
  id: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
}

type ApprovalRowBase = {
  id: string
  requesterId: string
  ownerId: string
  channelId: string
  messageId: string
  status: OwnerApprovalStatus
  decisionNonce: string | null
  createdAt: string
  resolvedAt: string | null
}

type ApprovalTable = SQLiteTable & Record<keyof ApprovalRowBase, SQLiteColumn> & { result?: SQLiteColumn }

type ErrorCtor = new (
  code: string,
  message: string,
  status?: number,
  details?: Record<string, unknown>,
) => OwnerApprovalRequestError

const ownerWhere = (ownerId: string) => and(eq(user.id, ownerId), eq(user.isBot, false), isNull(user.deletedAt))

const requesterWhere = (ownerId: string, requesterId: string) =>
  and(eq(user.id, requesterId), eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt))

const pendingWhere = (table: ApprovalTable, ownerId: string, id: string, ...extra: Array<SQL | undefined>) =>
  and(eq(table.id, id), eq(table.ownerId, ownerId), eq(table.status, "pending"), ...extra)

export const liveMessageExists = (db: Database, messageId: string) =>
  exists(
    db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(and(eq(communityMessage.id, messageId), isNull(communityMessage.deletedAt))),
  )

export function buildValidActorsExists(
  db: Database,
  ownerId: string,
  requesterId: string,
  allowOwnerAsRequester: boolean,
) {
  const validOwner = exists(db.select({ id: user.id }).from(user).where(ownerWhere(ownerId)))
  const validRequester =
    allowOwnerAsRequester && requesterId === ownerId
      ? validOwner
      : exists(db.select({ id: user.id }).from(user).where(requesterWhere(ownerId, requesterId)))
  return { validOwner, validRequester }
}

export async function assertApprovalActors(
  db: Database,
  ownerId: string,
  requesterId: string,
  opts: { allowOwnerAsRequester: boolean; ErrorClass: ErrorCtor },
): Promise<{ owner: OwnerApprovalActorRow; requester: OwnerApprovalActorRow }> {
  const [owner] = await db.select(ACTOR_PREVIEW_COLUMNS).from(user).where(ownerWhere(ownerId)).limit(1)
  if (!owner) throw new opts.ErrorClass("REQUESTER_UNAVAILABLE", "Requesting bot or owner is unavailable", 409)
  if (opts.allowOwnerAsRequester && requesterId === ownerId) return { owner, requester: owner }
  const [requester] = await db
    .select(ACTOR_PREVIEW_COLUMNS)
    .from(user)
    .where(requesterWhere(ownerId, requesterId))
    .limit(1)
  if (!requester) throw new opts.ErrorClass("REQUESTER_UNAVAILABLE", "Requesting bot or owner is unavailable", 409)
  return { owner, requester }
}

export function createOwnerApprovalOps<TTable extends ApprovalTable, TPayload>(cfg: {
  table: TTable
  entity: string
  allowOwnerAsRequester: boolean
  notFoundMessage: string
  ErrorClass: ErrorCtor
  project: (row: TTable["$inferSelect"]) => TPayload
}) {
  type Row = TTable["$inferSelect"]
  const { table, entity, allowOwnerAsRequester, notFoundMessage, ErrorClass, project } = cfg
  const notFound = () => new ErrorClass("REQUEST_NOT_FOUND", notFoundMessage, 404)
  const asBase = (row: Row) => row as unknown as ApprovalRowBase

  const get = async (
    db: Database,
    requestId: string,
    scope: { ownerId: string } | { requesterId: string },
  ): Promise<Row | null> => {
    const scopeClause = "ownerId" in scope ? eq(table.ownerId, scope.ownerId) : eq(table.requesterId, scope.requesterId)
    const rows = await db
      .select({ request: table })
      .from(table)
      .innerJoin(communityMessage, and(eq(communityMessage.id, table.messageId), isNull(communityMessage.deletedAt)))
      .where(and(eq(table.id, requestId), scopeClause))
      .limit(1)
    return (rows[0]?.request as Row | undefined) ?? null
  }

  async function hydrateApprovalRequestsForDmMessages(
    db: Database,
    messageIds: string[],
    viewerId: string,
  ): Promise<Map<string, TPayload>> {
    if (!messageIds.length) return new Map<string, TPayload>()
    // Unary `+` keeps SQLite on the UNIQUE `message_id` index instead of running a
    // MULTI-INDEX OR scan across the viewer's full owner/requester request history.
    const rows = await db
      .select()
      .from(table)
      .where(
        and(
          inArray(table.messageId, jsonTextSet(db, messageIds)),
          or(sql`+${table.ownerId} = ${viewerId}`, sql`+${table.requesterId} = ${viewerId}`),
        ),
      )
    return new Map(rows.map((r) => [asBase(r as Row).messageId, project(r as Row)]))
  }

  async function submitApprovalRequest<TPrepared>(
    db: Database,
    opts: {
      ownerId: string
      requesterId: string
      requestId: string
      targetChannelId?: string
      targetMode: "dm_or_thread" | "dm_only"
      messageType: string
      clientNoncePrefix: string
      authorKind?: "bot" | "human"
      prepare: (actors: { owner: OwnerApprovalActorRow; requester: OwnerApprovalActorRow }) => Promise<TPrepared>
      buildRow: (base: ApprovalRowBase, prepared: TPrepared) => TTable["$inferInsert"]
      summarize: (prepared: TPrepared) => string
    },
  ): Promise<{ row: Row; isNew: boolean }> {
    const existing = await get(db, opts.requestId, { requesterId: opts.requesterId })
    if (existing) return { row: existing, isNew: false }

    const actors = await assertApprovalActors(db, opts.ownerId, opts.requesterId, cfg)
    const prepared = await opts.prepare(actors)
    const channelId =
      opts.targetMode === "dm_or_thread"
        ? await resolveOwnerDmOrThreadTarget(db, opts.ownerId, opts.requesterId, opts.targetChannelId)
        : (await createOrGetDM(db, { userId1: opts.ownerId, userId2: opts.requesterId })).id
    if (!channelId) {
      throw new ErrorClass("INVALID_TARGET_CHANNEL", "Target channel must be your owner DM or one of its threads", 403)
    }

    const messageId = nanoid()
    const row = opts.buildRow(
      {
        id: opts.requestId, requesterId: opts.requesterId, ownerId: opts.ownerId, channelId, messageId,
        status: "pending", decisionNonce: null, createdAt: new Date().toISOString(), resolvedAt: null,
      },
      prepared,
    )
    try {
      await createMessage(db, {
        id: messageId,
        authorId: opts.requesterId,
        ...(opts.authorKind ? { authorKind: opts.authorKind } : {}),
        channelId,
        content: opts.summarize(prepared),
        type: opts.messageType,
        clientNonce: `${opts.clientNoncePrefix}:${opts.requestId}`,
        ...(allowOwnerAsRequester && opts.requesterId === opts.ownerId ? { skipAuthorWatermark: true } : {}),
        extraStatements: [db.insert(table).values(row)],
      })
    } catch (error) {
      const winner = await get(db, opts.requestId, { requesterId: opts.requesterId })
      if (winner) return { row: winner, isNew: false }
      throw error
    }
    return { row: (await get(db, opts.requestId, { requesterId: opts.requesterId }))!, isNew: true }
  }

  const decline = async (db: Database, ownerId: string, requestId: string) => {
    const row = await get(db, requestId, { ownerId })
    if (!row) throw notFound()
    const base = asBase(row)
    if (!canTransitionOwnerApproval(base.status, "declined")) return { row, changed: false }
    assertValidOwnerApprovalTransition(entity, "pending", "declined")

    const changed = await db
      .update(table)
      .set({ status: "declined", resolvedAt: new Date().toISOString() } as Record<string, unknown>)
      .where(
        pendingWhere(table, ownerId, requestId, isNull(table.decisionNonce), liveMessageExists(db, base.messageId)),
      )
      .returning({ id: table.id })

    const latest = await get(db, requestId, { ownerId })
    if (!latest) throw notFound()
    const latestBase = asBase(latest)
    if (changed.length === 0 && latestBase.status === "pending" && latestBase.decisionNonce !== null) {
      throw new ErrorClass("DECISION_IN_PROGRESS", "Approval is already in progress", 409)
    }
    return { row: latest, changed: changed.length > 0 }
  }

  const claim = async (db: Database, ownerId: string, requestId: string) => {
    const row = await get(db, requestId, { ownerId })
    if (!row) throw notFound()
    const base = asBase(row)
    if (!canTransitionOwnerApproval(base.status, "approved")) return { kind: "already_decided" as const, row }
    assertValidOwnerApprovalTransition(entity, "pending", "approved")
    const actors = await assertApprovalActors(db, ownerId, base.requesterId, cfg)

    const decisionNonce = nanoid()
    const { validOwner, validRequester } = buildValidActorsExists(db, ownerId, base.requesterId, allowOwnerAsRequester)
    const claimed = await db
      .update(table)
      .set({ decisionNonce } as Record<string, unknown>)
      .where(
        pendingWhere(
          table, ownerId, requestId, isNull(table.decisionNonce),
          validOwner, validRequester, liveMessageExists(db, base.messageId),
        ),
      )
      .returning({ id: table.id })

    if (claimed.length === 0) {
      const latest = await get(db, requestId, { ownerId })
      if (!latest) throw notFound()
      const latestBase = asBase(latest)
      if (latestBase.status !== "pending") return { kind: "already_decided" as const, row: latest }
      if (latestBase.decisionNonce === null) {
        await assertApprovalActors(db, ownerId, latestBase.requesterId, cfg)
      }
      throw new ErrorClass("DECISION_IN_PROGRESS", "Approval is already in progress", 409)
    }
    return {
      kind: "claimed" as const,
      row: { ...(row as Record<string, unknown>), decisionNonce } as Row,
      decisionNonce,
      actors,
    }
  }

  const release = async (db: Database, ownerId: string, requestId: string, decisionNonce: string) => {
    await db
      .update(table)
      .set({ decisionNonce: null } as Record<string, unknown>)
      .where(pendingWhere(table, ownerId, requestId, eq(table.decisionNonce, decisionNonce)))
  }

  const approvedGuard = (db: Database, ownerId: string, requestId: string, decisionNonce: string) =>
    exists(
      db
        .select({ id: table.id })
        .from(table)
        .where(
          and(
            eq(table.id, requestId), eq(table.ownerId, ownerId),
            eq(table.status, "approved"), eq(table.decisionNonce, decisionNonce),
          ),
        ),
    )

  const buildFinalize = <TResult>(
    db: Database,
    ownerId: string,
    requestId: string,
    decisionNonce: string,
    result: TResult,
    resolvedAt: string,
    messageId?: string,
  ) =>
    db
      .update(table)
      .set({ status: "approved", result, resolvedAt } as Record<string, unknown>)
      .where(
        pendingWhere(
          table, ownerId, requestId, eq(table.decisionNonce, decisionNonce),
          messageId ? liveMessageExists(db, messageId) : undefined,
        ),
      )
      .returning({ id: table.id })

  const finalize = async <TResult>(
    db: Database,
    ownerId: string,
    requestId: string,
    decisionNonce: string,
    result: TResult,
    messageId?: string,
  ) => {
    const updated = await buildFinalize(
      db, ownerId, requestId, decisionNonce, result, new Date().toISOString(), messageId,
    )
    const latest = await get(db, requestId, { ownerId })
    if (!latest) throw notFound()
    return { row: latest, changed: updated.length > 0 }
  }

  return {
    get,
    hydrate: hydrateApprovalRequestsForDmMessages,
    submit: submitApprovalRequest,
    decline,
    claim,
    release,
    approvedGuard,
    buildFinalize,
    finalize,
  }
}
