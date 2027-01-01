import { createHash, timingSafeEqual } from "node:crypto"
import {
  USER_FEEDBACK_BODY_MAX_BYTES,
  USER_FEEDBACK_MAX_BYTES,
  UserFeedbackReplySchema,
  WS_EVENTS,
  readBoundedJsonRequest,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { maintainAccounts } from "../services/account-maintenance/maintain"
import { broadcastToUser } from "../services/broadcast"
import { getDb, getPrimaryDb } from "../services/db"
import type { ApiEnv, AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const utf8Encoder = new TextEncoder()

function authorizeOpsFeedbackToken(env: ApiEnv, authHeader: string | undefined): Response | null {
  const expected = env.ALOOK_OPS_FEEDBACK_TOKEN?.trim()
  if (!expected) return new Response(null, { status: 404 })
  const match = authHeader?.match(/^Bearer\s+(.+)$/i)
  const provided = match?.[1]?.trim() ?? ""
  if (!provided) return Response.json({ error: "unauthorized" }, { status: 401 })
  const expectedHash = createHash("sha256").update(expected).digest()
  const providedHash = createHash("sha256").update(provided).digest()
  if (!timingSafeEqual(expectedHash, providedHash)) {
    return Response.json({ error: "unauthorized" }, { status: 401 })
  }
  return null
}

export const internalRoutes = new Hono<AppEnv>()
  .post("/account-maintenance", async (c) => {
    if (c.req.header("X-Alook-Internal") !== "1") {
      return new Response(null, { status: 404 })
    }
    await maintainAccounts(c.env, tryGetExecutionCtx(c))
    return Response.json({ ok: true })
  })
  .get("/user-feedback", async (c) => {
    const denied = authorizeOpsFeedbackToken(c.env, c.req.header("Authorization"))
    if (denied) return denied

    const unrepliedParam = c.req.query("unreplied")
    const unrepliedOnly = unrepliedParam === "1" || unrepliedParam === "true"
    const parsedLimit = Number(c.req.query("limit") ?? 20)
    const limit = Number.isFinite(parsedLimit) ? parsedLimit : 20

    const items = await queries.communityFeedback.listUserFeedbackForOps(
      getDb(c.env.DB),
      { unrepliedOnly, limit },
    )
    return Response.json({ items }, { status: 200, headers: { "Cache-Control": "no-store" } })
  })
  .post("/user-feedback/:id/reply", async (c) => {
    const denied = authorizeOpsFeedbackToken(c.env, c.req.header("Authorization"))
    if (denied) return denied

    const feedbackId = c.req.param("id")?.trim() ?? ""
    if (!feedbackId || feedbackId.length > 64) {
      return c.json({ error: "invalid feedback id" }, 400)
    }

    const raw = await readBoundedJsonRequest(c.req.raw, USER_FEEDBACK_BODY_MAX_BYTES)
    if (!raw.ok && raw.reason === "oversized") {
      return c.json({ error: "Reply request is too large", code: "REQUEST_TOO_LARGE" }, 413)
    }
    if (
      raw.ok
      && typeof raw.value === "object"
      && raw.value !== null
      && "text" in raw.value
      && typeof raw.value.text === "string"
      && utf8Encoder.encode(raw.value.text.trim()).byteLength > USER_FEEDBACK_MAX_BYTES
    ) {
      return c.json({ error: "Reply must be at most 10 KiB of UTF-8 text", code: "FEEDBACK_TOO_LARGE" }, 413)
    }
    const parsed = UserFeedbackReplySchema.safeParse(raw.ok ? raw.value : null)
    if (!parsed.success) {
      return c.json({ error: "Provide non-empty reply text only (max 10 KiB UTF-8)" }, 400)
    }

    const updated = await queries.communityFeedback.replyToUserFeedback(
      getPrimaryDb(c.env.DB),
      feedbackId,
      parsed.data,
    )
    if (!updated) return c.json({ error: "feedback not found" }, 404)

    await broadcastToUser(
      { env: c.env, executionCtx: tryGetExecutionCtx(c) },
      updated.userId,
      {
        type: WS_EVENTS.USER_FEEDBACK_REPLY,
        id: updated.id,
        repliedAt: updated.repliedAt,
      },
    ).catch(() => undefined)

    return c.json({ item: updated }, 200)
  })
