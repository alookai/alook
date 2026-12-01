import { withAuth } from "@/lib/middleware/auth-policy"
import { flattenError } from "zod"
import { NextResponse, type NextRequest } from "next/server"
import { queries, withD1Retry, CommunityAgentAckRequestSchema, type CommunityCliAckResponse } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { resolveTargetForMember } from "@/lib/community/resolve-ref"
import { isDmTarget } from "@/lib/community/message-handler"
import { requireChannelMember, requireDMAccess, requireMessageSurfaceAccess } from "@/lib/community/permissions"

const ACK_CONCURRENCY = 8

type AckFailure = {
  channel: string
  seq: number
  code: "unresolvable" | "forbidden" | "no_such_seq"
  error: string
}

type AckCursorOutcome =
  | { ok: true; channel: string; seq: number }
  | { ok: false; failure: AckFailure }

type ChannelAuthResolution =
  | { ok: true; channelId: string }
  | { ok: false; code: "unresolvable" | "forbidden"; error: string }

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = nextIndex
      nextIndex += 1
      if (current >= items.length) return
      await worker(items[current]!)
    }
  })
  await Promise.all(workers)
}

/**
 * Bot ack shares the human read-state row, but uses sequence anchors and does
 * not clear mentions or create targets. Apply valid cursors despite sibling
 * failures, returning failed[] with HTTP200. Unhandled D1 errors remain500
 * so the daemon can retry the batch.
 */
export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  const { userId: botUserId } = gate.bot

  const db = getPrimaryDb(ctx.env.DB)

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const parsed = CommunityAgentAckRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid payload", details: flattenError(parsed.error) }, { status: 400 })
  }

  const cursors = parsed.data.cursors
  const resolutionKeyFor = (cursor: { channel: string; channelId?: string }) =>
    cursor.channelId ? `id:${cursor.channelId}` : `ref:${cursor.channel}`
  const uniqueTargets = new Map<string, { channel: string; channelId?: string }>()
  for (const cursor of cursors) {
    const key = resolutionKeyFor(cursor)
    if (!uniqueTargets.has(key)) uniqueTargets.set(key, { channel: cursor.channel, channelId: cursor.channelId })
  }
  const channelResolutionByKey = new Map<string, ChannelAuthResolution>()

  await runWithConcurrency([...uniqueTargets.entries()], ACK_CONCURRENCY, async ([key, target]) => {
    if (target.channelId) {
      const access = await requireMessageSurfaceAccess(db, target.channelId, botUserId)
      if (!access.ok) {
        channelResolutionByKey.set(key, {
          ok: false,
          code: access.status === 404 ? "unresolvable" : "forbidden",
          error: access.error,
        })
        return
      }
      channelResolutionByKey.set(key, { ok: true, channelId: target.channelId })
      return
    }

    const resolved = await resolveTargetForMember(db, botUserId, target.channel, {
      createDmIfMissing: false,
      createThreadIfMissing: false,
      callerKind: "bot",
    })
    if ("error" in resolved) {
      channelResolutionByKey.set(key, {
        ok: false,
        code: "unresolvable",
        error: resolved.message,
      })
      return
    }

    const accessGate = isDmTarget(resolved)
      ? await requireDMAccess(db, resolved.channelId, botUserId)
      : await requireChannelMember(db, resolved.channelId, botUserId)
    if (!accessGate.ok) {
      channelResolutionByKey.set(key, {
        ok: false,
        code: "forbidden",
        error: accessGate.error,
      })
      return
    }

    channelResolutionByKey.set(key, { ok: true, channelId: resolved.channelId })
  })

  const outcomes: Array<AckCursorOutcome | undefined> = new Array(cursors.length)
  const cursorsByChannelId = new Map<string, Array<{ index: number; channel: string; seq: number }>>()

  for (let index = 0; index < cursors.length; index += 1) {
    const cursor = cursors[index]!
    const resolution = channelResolutionByKey.get(resolutionKeyFor(cursor))!
    if (!resolution.ok) {
      outcomes[index] = {
        ok: false,
        failure: {
          channel: cursor.channel,
          seq: cursor.seq,
          code: resolution.code,
          error: resolution.error,
        },
      }
      continue
    }
    const group = cursorsByChannelId.get(resolution.channelId) ?? []
    group.push({ index, channel: cursor.channel, seq: cursor.seq })
    cursorsByChannelId.set(resolution.channelId, group)
  }

  await runWithConcurrency([...cursorsByChannelId.entries()], ACK_CONCURRENCY, async ([channelId, group]) => {
    const scopeTarget = { channelId }
    for (const entry of group) {
      // Idempotent write — safe to retry a transient D1 blip (same treatment as
      // the human-facing routes). A real "no such seq" is a structured `null`
      // return below, not a thrown error, so it is never retried. A genuine D1
      // exception escaping withD1Retry is NOT caught here — it propagates as a
      // 500 so the daemon retries the whole batch (never swallow infra failures
      // into `failed`).
      const bumped = await withD1Retry(
        () => queries.communityReadState.bumpReadCursor(db, botUserId, scopeTarget, entry.seq),
        { route: "community/users/me/inbox/ack:bump" },
      )
      if (!bumped) {
        outcomes[entry.index] = {
          ok: false,
          failure: {
            channel: entry.channel,
            seq: entry.seq,
            code: "no_such_seq",
            error: `no message with seq #${entry.seq} in ${entry.channel}`,
          },
        }
        continue
      }
      outcomes[entry.index] = { ok: true, channel: entry.channel, seq: entry.seq }
    }
  })

  const applied: Array<{ channel: string; seq: number }> = []
  const failed: AckFailure[] = []
  for (const outcome of outcomes) {
    if (!outcome) continue
    if (outcome.ok) applied.push({ channel: outcome.channel, seq: outcome.seq })
    else failed.push(outcome.failure)
  }

  const response: CommunityCliAckResponse = { ok: failed.length === 0, applied, failed }
  return NextResponse.json(response)
})
