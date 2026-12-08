import type { NextRequest, NextResponse } from "next/server"
import { isDmRef, NOTIFICATION_LEVEL_VALUES, WS_EVENTS } from "@alook/shared"
import type { getDb } from "@/lib/db"
import { isBotActivityActive } from "@/lib/community/bot-activity-status"
import { broadcastToUserSafe } from "@/lib/community/fanout"
import { resolveTargetForMember } from "@/lib/community/resolve-ref"
import { canonicalUserImage } from "@/lib/community/storage"
import { writeError, writeJSON } from "@/lib/middleware/helpers"

const REF_PLACEHOLDER_ID = "resolve"

export async function parseJsonBody<T = Record<string, unknown>>(
  req: Request,
  errorMessage = "invalid request body",
): Promise<[T, null] | [null, NextResponse]> {
  try {
    return [(await req.json()) as T, null]
  } catch {
    return [null, writeError(errorMessage, 400)]
  }
}

export async function parseNotificationLevelBody(
  req: Request,
): Promise<[string, null] | [null, NextResponse]> {
  const [body, err] = await parseJsonBody<{ level?: string }>(req)
  if (err) return [null, err]
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [null, writeError(`level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}`, 400)]
  }
  return [body.level, null]
}

export async function broadcastNotificationPolicyRevision(
  userId: string,
  revision: number | null,
): Promise<void> {
  if (revision === null) return
  await broadcastToUserSafe(userId, {
    type: WS_EVENTS.INBOX_CHANGED,
    revision,
    inboxChanged: true,
    reason: "notification_policy",
  })
}

export interface FollowingBotChannelRow {
  channelId: string
  id: string
  name: string
  discriminator: string
  image: string | null
  avatarVersion: number
  statusEmoji: string | null
  statusText: string | null
  followUpdatedAt: string
}

export function writeFollowingBotsByChannel(rows: readonly FollowingBotChannelRow[]): NextResponse {
  const channels: Record<string, Array<{
    id: string
    name: string
    discriminator: string
    avatar: string | null
    running: boolean
    lastActivityAt: string
  }>> = {}
  for (const row of rows) {
    const list = channels[row.channelId] ?? (channels[row.channelId] = [])
    list.push({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalUserImage(row.id, row.image, row.avatarVersion),
      running: isBotActivityActive(row.statusEmoji, row.statusText),
      lastActivityAt: row.followUpdatedAt,
    })
  }
  const response = writeJSON({ channels })
  response.headers.set("Cache-Control", "private, no-store")
  return response
}

export async function resolveChannelLeaveTarget(
  db: ReturnType<typeof getDb>,
  req: NextRequest,
  actor: { kind: "human" | "bot"; userId: string },
  pathChannelId: string | undefined,
  pathTargetUserId: string | undefined,
): Promise<[{ channelId: string; targetUserId: string }, null] | [null, NextResponse]> {
  if (!pathChannelId || !pathTargetUserId) return [null, writeError("missing params", 400)]
  if (actor.kind !== "bot") {
    return [{ channelId: pathChannelId, targetUserId: pathTargetUserId }, null]
  }
  if (pathChannelId !== REF_PLACEHOLDER_ID || pathTargetUserId !== "self") {
    return [null, writeError("bots may only leave themselves by channel ref", 403)]
  }
  const ref = req.nextUrl.searchParams.get("ref")
  if (!ref) return [null, writeError("channel ref required", 400)]
  if (isDmRef(ref)) return [null, writeError("DMs cannot be left", 400)]
  const resolved = await resolveTargetForMember(db, actor.userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) return [null, writeError(resolved.message, resolved.error)]
  if (resolved.kind === "dm") return [null, writeError("DMs cannot be left", 400)]
  return [{ channelId: resolved.channelId, targetUserId: actor.userId }, null]
}

export function validateWebhookSecretFlags(
  meta: { category: string; secretMode?: string; label: string },
  body: { requireSecret?: boolean; signingSecret?: string | null },
): NextResponse | null {
  if (meta.category !== "webhook") return null
  if (meta.secretMode !== "optional" && body.requireSecret === false) {
    return writeError(`${meta.label} webhooks require a signing secret`, 400)
  }
  if (meta.secretMode === "generated" && body.signingSecret !== undefined) {
    return writeError(`${meta.label} webhooks use a generated signing secret`, 400)
  }
  return null
}
