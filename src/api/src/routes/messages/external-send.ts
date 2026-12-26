import { BOT_WEBHOOK_SUMMARY_MAX_LENGTH, ExternalSendRequestSchema, isFeishuFamilyProvider, MAX_ATTACHMENT_SIZE_BYTES, parseImReplyRefPlatform, resolveFeishuRegion } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor } from "../../middleware/auth"
import { mapWithConcurrency } from "@alook/shared/concurrency"
import {
  sendFeishuAttachments,
  sendFeishuMessage,
  sendSlackAttachments,
  sendSlackMessage,
  sendTelegramAttachments,
  sendTelegramMessage,
  type ApiCloudImReplyTarget,
  type ApiImOutboundAttachment,
} from "../../services/bot-external-send"
import { ATTACHMENT_REUPLOAD_HINT } from "../../services/attachment-upload"
import { decryptOutboundImCreds } from "../../services/bot-im-control"
import { getPrimaryDb } from "../../services/db"
import { isImSenderAllowed } from "../../services/webhooks/bot-im-shared"
import type { AppEnv } from "../../types"
import { parseValidatedJsonBody, requireBotActor } from "../route-helpers"

function summarizeReply(text: string, attachmentFilenames: readonly string[]): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  const base = collapsed
    ? attachmentFilenames.length > 0
      ? `${collapsed} [${attachmentFilenames.join(", ")}]`
      : collapsed
    : attachmentFilenames.length > 0
      ? `[${attachmentFilenames.join(", ")}]`
      : "(attachment)"
  if (base.length <= BOT_WEBHOOK_SUMMARY_MAX_LENGTH) return base
  return `${base.slice(0, BOT_WEBHOOK_SUMMARY_MAX_LENGTH - 1)}…`
}

export const messageExternalSendRoutes = new Hono<AppEnv>().post(
  "/external-send",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    const gate = requireBotActor(actor)
    if (!gate.ok) return gate.response
    const botUserId = gate.bot.userId

    const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, ExternalSendRequestSchema)
    if (bodyErr) return bodyErr

    const platform = parseImReplyRefPlatform(body.externalRef)
    if (!platform) return c.json({ error: "Unknown external reply ref" }, 400)
    if (platform === "wechat") {
      return c.json({ error: "WeChat replies must be routed through the local daemon proxy" }, 400)
    }
    if (platform === "gmail") {
      return c.json({ error: "Email replies must be routed through the local daemon proxy" }, 400)
    }

    const db = getPrimaryDb(c.env.DB)
    const refRow = await queries.communityBotWebhook.getBotImReplyRef(
      db,
      botUserId,
      body.externalRef,
    )
    if (!refRow) return c.json({ error: "External reply ref not found" }, 404)
    if (refRow.expiresAtMs <= Date.now()) {
      return c.json({ error: "External reply ref expired" }, 410)
    }

    const trigger = await queries.communityBotWebhook.getBotWebhookById(
      db,
      refRow.ownerUserId,
      botUserId,
      refRow.triggerId,
    )
    if (!trigger) return c.json({ error: "IM trigger no longer exists" }, 404)
    if (!trigger.enabled) return c.json({ error: "IM trigger is paused" }, 409)

    const creds = await decryptOutboundImCreds(c.env, trigger.outboundCredsEnc)
    const credsMatch =
      creds !== null
      && (creds.platform === refRow.platform
        || (creds.platform === "feishu" && isFeishuFamilyProvider(refRow.platform)))
    if (!credsMatch) return c.json({ error: "Missing outbound IM credentials" }, 409)

    let target: ApiCloudImReplyTarget
    try {
      target = JSON.parse(refRow.targetJson) as ApiCloudImReplyTarget
    } catch {
      return c.json({ error: "Corrupted reply target" }, 500)
    }

    if (
      target.senderId
      && !isImSenderAllowed(trigger.config, target.senderId, target.senderUsername)
    ) {
      return c.json({ error: "IM recipient is no longer allowed by access policy" }, 403)
    }

    const attachmentIds = body.attachments ?? []
    const resolvedAttachments: ApiImOutboundAttachment[] = []
    if (attachmentIds.length > 0) {
      if (!c.env.COMMUNITY_MEDIA) {
        return c.json({ error: "Attachment storage unavailable" }, 503)
      }
      const mediaBucket = c.env.COMMUNITY_MEDIA
      type AttOutcome =
        | { ok: true; att: ApiImOutboundAttachment }
        | { ok: false; status: 403 | 413 | 502; body: Record<string, unknown> }
      const outcomes = await mapWithConcurrency(
        attachmentIds,
        4,
        async (attachmentId): Promise<AttOutcome> => {
          const row = await queries.communityAttachment.getBotAttachableAttachmentById(
            db,
            attachmentId,
            botUserId,
            { ownUploadScope: "bot" },
          )
          if (!row || row.uploadScope === "remote_clone") {
            return {
              ok: false,
              status: 403,
              body: {
                error: `Attachment cannot be forwarded outward: ${attachmentId}`,
                code: "ATTACHMENT_FORWARD_FORBIDDEN",
                hint: ATTACHMENT_REUPLOAD_HINT,
              },
            }
          }
          if (row.size !== null && row.size > MAX_ATTACHMENT_SIZE_BYTES) {
            return { ok: false, status: 413, body: { error: `Attachment exceeds max size: ${row.filename}` } }
          }
          const obj = await mediaBucket.get(row.r2Key)
          if (!obj) {
            return { ok: false, status: 502, body: { error: `Attachment storage unavailable: ${attachmentId}` } }
          }
          const bytes = new Uint8Array(await obj.arrayBuffer())
          if (bytes.byteLength > MAX_ATTACHMENT_SIZE_BYTES) {
            return { ok: false, status: 413, body: { error: `Attachment exceeds max size: ${row.filename}` } }
          }
          const contentType = row.contentType || obj.httpMetadata?.contentType || "application/octet-stream"
          return { ok: true, att: { bytes, filename: row.filename, contentType, size: bytes.byteLength } }
        },
        { shouldStop: (res) => !res.ok },
      )
      for (const outcome of outcomes) {
        if (!outcome) break
        if (!outcome.ok) return c.json(outcome.body, outcome.status)
        resolvedAttachments.push(outcome.att)
      }
    }

    let sendResult: { ok: true; messageId: string | null } | { ok: false; error: string }
    if (creds.platform === "telegram" && target.platform === "telegram") {
      sendResult =
        resolvedAttachments.length > 0
          ? await sendTelegramAttachments(creds.botToken, target, body.text, resolvedAttachments)
          : await sendTelegramMessage(creds.botToken, target, body.text)
    } else if (creds.platform === "feishu" && target.platform === "feishu") {
      const feishuRegion = resolveFeishuRegion(trigger.provider, trigger.config.region)
      sendResult =
        resolvedAttachments.length > 0
          ? await sendFeishuAttachments(
              c.env,
              trigger.id,
              feishuRegion,
              creds.appId,
              creds.appSecret,
              target,
              body.text,
              resolvedAttachments,
            )
          : await sendFeishuMessage(
              c.env,
              trigger.id,
              feishuRegion,
              creds.appId,
              creds.appSecret,
              target,
              body.text,
            )
    } else if (creds.platform === "slack" && target.platform === "slack") {
      sendResult =
        resolvedAttachments.length > 0
          ? await sendSlackAttachments(creds.botToken, target, body.text, resolvedAttachments)
          : await sendSlackMessage(creds.botToken, target, body.text)
    } else {
      return c.json({ error: "Reply target platform mismatch" }, 400)
    }

    const summary = summarizeReply(
      body.text,
      resolvedAttachments.map((att) => att.filename),
    )
    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: trigger.id,
      ownerUserId: trigger.ownerUserId,
      botUserId,
      externalDeliveryId: null,
      direction: "outbound",
      eventType: "im.reply",
      summary,
      promptText: "",
      status: sendResult.ok ? "dispatched" : "failed",
      lastError: sendResult.ok ? null : sendResult.error.slice(0, 240),
    })

    if (!sendResult.ok) {
      return c.json({ error: `Failed to send ${refRow.platform} reply: ${sendResult.error}` }, 502)
    }

    return c.json({
      state: "sent",
      externalRef: body.externalRef,
      platform: refRow.platform,
      messageId: sendResult.messageId,
      ...(resolvedAttachments.length > 0 ? { attachmentCount: resolvedAttachments.length } : {}),
    })
  },
)
