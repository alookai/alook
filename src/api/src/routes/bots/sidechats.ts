import {
  BotSidechatCreateRequestSchema,
  formatCanonicalRef,
  formatHandle,
  readBoundedTextRequest,
} from "@alook/shared"
import { sanitizeAnalyticsSlug } from "@alook/shared/analytics"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import { requireCommunityActor } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { pushBotEventToMachine } from "../../services/bot-push"
import {
  createBotSidechatOpenerAndThread,
  restoreArchivedSidechat,
} from "../../services/create-channels"
import { getPrimaryDb } from "../../services/db"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  rateLimitExceededResponse,
} from "../route-helpers"

const SIDECHAT_CREATE_BODY_MAX_BYTES = 4 * 1024

export const botsSidechatRoutes = new Hono<AppEnv>().post(
  "/:botId/sidechats",
  requireCommunityActor(),
  async (c) => {
    const startedAt = Date.now()
    const actor = c.get("actor")!
    let analyticsTarget: "bind" | "create" = "create"
    const emitAnalytics = (outcome: "ok" | "error", errorCode?: string) => {
      recordAnalyticsEvent(c.env, {
        kind: "operation",
        name: "sidechat.open",
        actorId: actor.userId,
        surface: "sidechat",
        target: analyticsTarget,
        outcome,
        ...(errorCode ? { errorCode: sanitizeAnalyticsSlug(errorCode, "error") } : {}),
        durationMs: Date.now() - startedAt,
      })
    }

    if (actor.kind !== "human" || actor.isBot) {
      emitAnalytics("error", "forbidden")
      return c.json({ error: "forbidden" }, 403)
    }

    const botId = c.req.param("botId")
    if (!botId) {
      emitAnalytics("error", "missing_bot_id")
      return c.json({ error: "missing bot id" }, 400)
    }

    const rate = await checkRateLimit(c.env, "community:msgSend", actor.userId)
    if (!rate.allowed) {
      emitAnalytics("error", "rate_limited")
      return rateLimitExceededResponse(rate.retryAfterSec)
    }

    const rawText = await readBoundedTextRequest(c.req.raw, SIDECHAT_CREATE_BODY_MAX_BYTES)
    if (!rawText.ok) {
      emitAnalytics("error", rawText.reason === "oversized" ? "payload_too_large" : "invalid_body")
      return c.json(
        { error: rawText.reason === "oversized" ? "request body too large" : "invalid JSON body" },
        rawText.reason === "oversized" ? 413 : 400,
      )
    }
    let rawJson: unknown = {}
    if (rawText.text.trim().length > 0) {
      try {
        rawJson = JSON.parse(rawText.text)
      } catch {
        emitAnalytics("error", "invalid_json")
        return c.json({ error: "invalid JSON body" }, 400)
      }
    }
    const parsed = BotSidechatCreateRequestSchema.safeParse(rawJson)
    if (!parsed.success) {
      emitAnalytics("error", "invalid_payload")
      return c.json({ error: "invalid payload", details: flattenError(parsed.error) }, 400)
    }

    const cloneId = parsed.data.cloneId?.trim() || undefined
    const title = parsed.data.title?.trim() || "Sidechat"
    const origin: "owner" | "bot" = cloneId ? "bot" : "owner"
    analyticsTarget = cloneId ? "bind" : "create"

    const ownerId = actor.userId
    const db = getPrimaryDb(c.env.DB)
    const bot = await queries.communityBot.getBotOwnedBy(db, botId, ownerId)
    if (!bot) {
      emitAnalytics("error", "forbidden")
      return c.json({ error: "forbidden" }, 403)
    }

    const [blocked, owner] = await Promise.all([
      queries.communityFriendship.isBlocked(db, ownerId, botId),
      queries.user.getUserPublic(db, ownerId),
    ])
    if (blocked) {
      emitAnalytics("error", "blocked")
      return c.json({ error: "blocked" }, 403)
    }
    if (!owner) {
      emitAnalytics("error", "owner_not_found")
      return c.json({ error: "owner not found" }, 404)
    }

    const ownerBotDm = await queries.communityDm.createOrGetDM(db, {
      userId1: ownerId,
      userId2: botId,
    })

    const ownerHandle = formatHandle(owner.name, owner.discriminator)
    const botHandle = formatHandle(bot.name, bot.discriminator)
    const attachAndRespond = async (
      thread: { id: string; name: string | null },
      openerId: string,
      openerSeq: number,
      status: 200 | 201,
    ) => {
      const resolvedTitle = thread.name?.trim() || title
      const ownerChannelRef = formatCanonicalRef({
        type: "thread",
        peerSegment: botHandle,
        rootSeq: openerSeq,
      })!
      const botChannelRef = formatCanonicalRef({
        type: "thread",
        peerSegment: ownerHandle,
        rootSeq: openerSeq,
      })!
      const push = bot.machineId
        ? await pushBotEventToMachine(c.env, bot.machineId, {
            type: "sidechat.attach",
            botId,
            channelId: thread.id,
            channelRef: botChannelRef,
            title: resolvedTitle,
            ...(cloneId ? { cloneId } : {}),
            origin,
          })
        : { sent: 0 }
      emitAnalytics("ok")
      return c.json(
        {
          channelId: thread.id,
          channelRef: ownerChannelRef,
          parentChannelId: ownerBotDm.id,
          parentMessageId: openerId,
          openerSeq,
          name: resolvedTitle,
          cloneId: cloneId ?? null,
          machineOnline: push.sent > 0,
        },
        status,
      )
    }

    const clientNonce = cloneId ? `srv:sidechat:${botId}:${cloneId}` : undefined
    let effectiveNonce = clientNonce
    if (clientNonce) {
      const existingOpener = await queries.communityMessage.getMessageByAuthorAndNonce(
        db,
        ownerId,
        clientNonce,
      )
      if (existingOpener) {
        if (existingOpener.deletedAt) {
          effectiveNonce = undefined
        } else if (existingOpener.channelId === ownerBotDm.id) {
          const existingThread = await queries.communityChannel.getThreadChannelByParentMessage(
            db,
            ownerBotDm.id,
            existingOpener.id,
          )
          if (existingThread) {
            if (existingThread.archived) {
              await restoreArchivedSidechat(db, makeFanoutDeps(c, db), {
                ownerBotDmId: ownerBotDm.id,
                threadId: existingThread.id,
                ownerId,
                botId,
              })
            }
            return attachAndRespond(existingThread, existingOpener.id, existingOpener.seq, 200)
          }
        }
      }
    }

    const created = await createBotSidechatOpenerAndThread(
      makeDispatchDeps(c, db),
      makeFanoutDeps(c, db),
      {
        ownerId,
        botId,
        ownerBotDmId: ownerBotDm.id,
        title,
        cloneId,
        origin,
        clientNonce: effectiveNonce,
      },
    )
    if (!created.ok) {
      emitAnalytics("error", `sidechat_${created.status}`)
      return c.json({ error: created.error }, created.status)
    }

    return attachAndRespond(
      created.thread,
      created.openerId,
      created.openerSeq,
      created.created ? 201 : 200,
    )
  },
)
