import {
  canonicalCommunityUserImage,
  NOTIFICATION_LEVEL_VALUES,
  WS_EVENTS,
  type Database,
  type queries,
} from "@alook/shared"
import type { Context } from "hono"
import type { ApiExecutionContextLike } from "../services/broadcast"
import { broadcastToUserSafe, type ApiFanoutDeps } from "../services/fanout"
import type { ApiDispatchDeps } from "../services/message-dispatcher"
import type { ApiBotActor, ApiCommunityActor, AppEnv } from "../types"

export function tryGetExecutionCtx(c: Context<AppEnv>): ApiExecutionContextLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

export async function parseJsonBody<T = Record<string, unknown>>(
  req: Request,
  errorMessage = "invalid request body",
): Promise<[T, null] | [null, Response]> {
  try {
    return [(await req.json()) as T, null]
  } catch {
    return [null, Response.json({ error: errorMessage }, { status: 400 })]
  }
}

export function rejectBotResponse(actor: ApiCommunityActor): Response | null {
  if (actor.kind === "bot") {
    return Response.json({ error: "forbidden: not available to bots" }, { status: 403 })
  }
  return null
}

export function requireBotActor(
  actor: ApiCommunityActor,
): { ok: true; bot: ApiBotActor } | { ok: false; response: Response } {
  if (actor.kind !== "bot") {
    return {
      ok: false,
      response: Response.json({ error: "forbidden: bot-only endpoint" }, { status: 403 }),
    }
  }
  return { ok: true, bot: actor }
}

export function makeFanoutDeps(c: Context<AppEnv>, db: Database): ApiFanoutDeps {
  return {
    db,
    env: c.env,
    executionCtx: tryGetExecutionCtx(c),
  }
}

export function makeDispatchDeps(c: Context<AppEnv>, db: Database): ApiDispatchDeps {
  return {
    db,
    env: c.env,
    executionCtx: tryGetExecutionCtx(c),
  }
}

export async function runBoundedTasks(
  tasks: ReadonlyArray<() => Promise<unknown>>,
  maxConcurrency = 6,
): Promise<void> {
  if (tasks.length === 0) return
  let next = 0
  const workers = Array.from({ length: Math.min(maxConcurrency, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++
      await tasks[index]!()
    }
  })
  await Promise.all(workers)
}

export type ApiFollowingBotChannelRow =
  queries.communityBotFollow.FollowingBotPublicProfileRow & {
    channelId: string
    followUpdatedAt: string
  }

export function formatFollowingBotsByChannel(rows: readonly ApiFollowingBotChannelRow[]): {
  channels: Record<
    string,
    Array<{
      id: string
      name: string
      discriminator: string
      avatar: string | null
      lastActivityAt: string
    }>
  >
} {
  const channels: Record<
    string,
    Array<{
      id: string
      name: string
      discriminator: string
      avatar: string | null
      lastActivityAt: string
    }>
  > = {}
  for (const row of rows) {
    const list = channels[row.channelId] ?? (channels[row.channelId] = [])
    list.push({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalCommunityUserImage(row.id, row.image, row.avatarVersion),
      lastActivityAt: row.followUpdatedAt,
    })
  }
  return { channels }
}

export async function parseNotificationLevelBody(
  req: Request,
): Promise<[string, null] | [null, Response]> {
  const [body, err] = await parseJsonBody<{ level?: string }>(req)
  if (err) return [null, err]
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [
      null,
      Response.json(
        { error: `level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}` },
        { status: 400 },
      ),
    ]
  }
  return [body.level, null]
}

export async function broadcastNotificationPolicyRevision(
  deps: ApiFanoutDeps,
  userId: string,
  revision: number | null,
): Promise<void> {
  if (revision === null) return
  await broadcastToUserSafe(deps, userId, {
    type: WS_EVENTS.INBOX_CHANGED,
    revision,
    inboxChanged: true,
    reason: "notification_policy",
  })
}
