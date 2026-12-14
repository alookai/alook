import { withAuth } from "@/lib/middleware/auth-policy"
import type { NextRequest } from "next/server"
import { queries } from "@alook/shared/db"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { parseAuditLogPayload } from "@/lib/community/bots/audit-log-payload"

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100

/**
 * GET /api/community/bots/[id]/audit-log
 *
 * Owner-only. Returns a page of bot activity events, newest first, with
 * composite `(before_created_at, before_id)` cursor pagination — a single
 * timestamp cursor would drop events tied at the same millisecond, so both
 * halves are required and applied together in the query.
 *
 * 404 on: unknown bot, bot not owned by the session user, or bot soft-deleted
 * (per plan §API — the ownership + deletedAt filter is scoped up-front, never
 * fetch-then-check).
 */
export const GET = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const id = ctx.params?.id as string
  const db = getDb(ctx.env.DB)

  const url = new URL(req.url)
  const beforeCreatedAt = url.searchParams.get("beforeCreatedAt") ?? undefined
  const beforeId = url.searchParams.get("beforeId") ?? undefined
  const kind = url.searchParams.get("kind") ?? undefined
  const limitRaw = url.searchParams.get("limit")
  const limit = limitRaw
    ? Math.max(1, Math.min(MAX_LIMIT, Number.parseInt(limitRaw, 10) || DEFAULT_LIMIT))
    : DEFAULT_LIMIT

  const rows = await queries.communityBotAuditLog.listOwnedBotActivityEvents(db, {
    botId: id,
    ownerUserId: ctx.userId,
    beforeCreatedAt,
    beforeId,
    ...(kind !== undefined ? { kind } : {}),
    limit,
  })
  if (rows === null) return writeError("bot not found", 404)

  const events = rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    payload: parseAuditLogPayload(r.kind, r.payload),
    sessionId: r.sessionId,
    launchId: r.launchId,
    createdAt: r.createdAt,
  }))

  const last = rows[rows.length - 1]
  const nextCursor =
    rows.length >= limit && last
      ? { beforeCreatedAt: last.createdAt, beforeId: last.id }
      : null

  return writeJSON({ events, nextCursor })
})
