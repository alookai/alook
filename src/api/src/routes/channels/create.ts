import { communityChannelResourceFromStorage, readBoundedTextRequest } from "@alook/shared"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireCommunityActor } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { apiErrorResponse } from "../../services/api-error"
import {
  createDmForUser,
  createDmThreadForOwnerBot,
  createServerChannelForUser,
  createThreadForUser,
} from "../../services/create-channels"
import { getPrimaryDb } from "../../services/db"
import { withIdempotency } from "../../services/idempotency"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"
import { makeDispatchDeps, makeFanoutDeps } from "../route-helpers"

const CHANNEL_CREATE_BODY_MAX_BYTES = 256 * 1024

export const channelCreateRoutes = new Hono<AppEnv>().post(
  "/",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    const actorUserId = actor.userId

    const raw = await readBoundedTextRequest(c.req.raw, CHANNEL_CREATE_BODY_MAX_BYTES)
    if (!raw.ok) {
      if (raw.reason === "oversized") {
        await c.req.raw.body?.cancel?.().catch(() => undefined)
        return apiError(c, 413, "payload_too_large", "request body too large")
      }
      return apiError(c, 400, "invalid_request", "invalid request body")
    }

    let body: {
      type?: unknown
      serverId?: unknown
      server?: unknown
      name?: unknown
      categoryId?: unknown
      category?: unknown
      topic?: unknown
      postingPolicy?: unknown
      botDefaultPermission?: unknown
      defaultNotificationLevel?: unknown
      memberIds?: unknown
      members?: unknown
      userId?: unknown
      messageId?: unknown
      parentChannelId?: unknown
      botId?: unknown
    }
    try {
      const parsed: unknown = JSON.parse(raw.text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("invalid body")
      }
      body = parsed as typeof body
    } catch {
      return apiError(c, 400, "invalid_request", "invalid request body")
    }

    if (body.type === "text" || body.type === "forum" || body.type === undefined) {
      if (actor.kind === "human" && actor.isSdk) {
        return apiError(
          c,
          403,
          "channel_create_requires_session",
          "forbidden: creating server channels requires sign-in session",
        )
      }
      if (actor.kind === "bot" && (!actor.ownerUserId || actor.ownerUserId === actorUserId)) {
        return apiError(c, 403, "admin_permission_required", "admin permission required")
      }
      const creatorId = actor.kind === "bot" ? actor.ownerUserId : actorUserId
      const rate = await checkRateLimit(c.env, "community:spaceCreate", creatorId)
      if (!rate.allowed) {
        return apiErrorResponse(
          429,
          "rate_limited",
          "Too many category or channel creations. Please try again later.",
          undefined,
          { "Retry-After": String(rate.retryAfterSec) },
        )
      }
    }

    const idempotencyKey = c.req.raw.headers.get("idempotency-key")
    const idempotencyReq = idempotencyKey !== null
      ? new Request(c.req.raw.url, {
          method: c.req.raw.method,
          headers: { "idempotency-key": idempotencyKey },
          body: raw.text,
        })
      : c.req.raw

    return withIdempotency(
      idempotencyReq,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: actorUserId,
        routeScope: "/api/community/channels",
      },
      async () => {
        const isDmThread =
          body.type === "thread"
          && body.messageId === undefined
          && (body.parentChannelId !== undefined || body.botId !== undefined)

        const db = getPrimaryDb(c.env.DB)
        const fanoutDeps = makeFanoutDeps(c, db)

        switch (body.type) {
          case "text":
          case "forum":
          case undefined: {
            if (actor.kind === "human" && (typeof body.serverId !== "string" || !body.serverId)) {
              return apiErrorResponse(400, "invalid_request", "serverId is required")
            }
            const result = await createServerChannelForUser(fanoutDeps, {
              serverId: typeof body.serverId === "string" ? body.serverId : undefined,
              ...(actor.kind === "bot" && body.server !== undefined
                ? { serverHandle: body.server }
                : {}),
              actorUserId,
              actorKind: actor.kind,
              ...(actor.kind === "bot" ? { ownerUserId: actor.ownerUserId } : {}),
              name: body.name,
              type: body.type,
              categoryId: body.categoryId,
              ...(body.category !== undefined ? { categoryName: body.category } : {}),
              topic: body.topic,
              postingPolicy: body.postingPolicy,
              botDefaultPermission: body.botDefaultPermission,
              defaultNotificationLevel: body.defaultNotificationLevel,
              memberIds: body.memberIds,
              ...(body.members !== undefined ? { memberHandles: body.members } : {}),
            })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            recordAnalyticsEvent(c.env, {
              kind: "feature",
              name: "channel.create",
              actorId: actor.kind === "bot" ? actor.ownerUserId : actor.userId,
              surface: actor.kind === "bot" ? "bot_cli" : "server",
              target: `${result.value.type}_${result.isPrivate ? "private" : "public"}`,
              outcome: "ok",
            })
            if (actor.kind === "bot") {
              return Response.json(
                {
                  channel: result.value,
                  visibility: result.isPrivate ? "private" : "public",
                  ...(result.ref ? { ref: result.ref } : {}),
                  ...(result.categoryName ? { category: result.categoryName } : {}),
                  ...(result.memberHandles ? { members: result.memberHandles } : {}),
                },
                { status: 201 },
              )
            }
            return Response.json({ channel: result.value }, { status: 201 })
          }
          case "dm": {
            if (actor.kind === "bot") {
              return apiErrorResponse(
                403,
                "forbidden",
                "forbidden: creating DMs is not available to bots",
              )
            }
            const result = await createDmForUser({ db }, { actorUserId, peerUserId: body.userId })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            return Response.json({ conversation: result.value }, { status: 201 })
          }
          case "thread": {
            if (isDmThread) {
              const res = await createDmThreadForOwnerBot(makeDispatchDeps(c, db), actor, body)
              if (!res.ok) return Response.json({ error: res.error }, { status: res.status })
              const channel = communityChannelResourceFromStorage(res.value.channel)
              return Response.json(
                {
                  ...channel,
                  openerSeq: res.value.openerSeq,
                  ...(res.value.ref ? { ref: res.value.ref } : {}),
                },
                { status: 201 },
              )
            }
            if (actor.kind === "bot") {
              return apiErrorResponse(
                403,
                "forbidden",
                "forbidden: creating channels is not available to bots",
              )
            }
            if (typeof body.messageId !== "string" || !body.messageId) {
              return apiErrorResponse(400, "invalid_request", "messageId is required")
            }
            const result = await createThreadForUser(fanoutDeps, {
              messageId: body.messageId,
              actorUserId,
              name: body.name,
            })
            if (!result.ok) {
              return Response.json({ error: result.error }, { status: result.status })
            }
            return Response.json(
              {
                ...communityChannelResourceFromStorage(result.value),
                ...(result.value.openerSeq !== undefined
                  ? { openerSeq: result.value.openerSeq }
                  : {}),
              },
              { status: 201 },
            )
          }
          default:
            return apiErrorResponse(
              400,
              "invalid_channel_type",
              "type must be one of 'text', 'forum', 'dm', 'thread'",
            )
        }
      },
    )
  },
)
