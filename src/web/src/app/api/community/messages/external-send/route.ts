import type { NextRequest } from "next/server"
import { BOT_WEBHOOK_SUMMARY_MAX_LENGTH, ExternalSendRequestSchema, MAX_ATTACHMENT_SIZE_BYTES, isFeishuFamilyProvider, parseImReplyRefPlatform, resolveFeishuRegion } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { getPrimaryDb } from "@/lib/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { parseBody, writeError, writeJSON } from "@/lib/middleware/helpers"
import { authorizeAttachment } from "@/lib/community/server/attachment-authorization.server"
import {
  decryptOutboundImCreds,
  sendFeishuAttachments,
  sendFeishuMessage,
  sendSlackAttachments,
  sendSlackMessage,
  sendTelegramAttachments,
  sendTelegramMessage,
  type CloudImReplyTarget,
  type ImOutboundAttachment,
} from "@/lib/community/server/bot-im.server"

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

export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  const botUserId = gate.bot.userId

  const [body, parseErr] = await parseBody(req, ExternalSendRequestSchema)
  if (parseErr) return parseErr

  const platform = parseImReplyRefPlatform(body.externalRef)
  if (!platform) {
    return writeError("Unknown external reply ref", 400)
  }
  if (platform === "wechat") {
    return writeError("WeChat replies must be routed through the local daemon proxy", 400)
  }

  const db = getPrimaryDb(ctx.env.DB)
  const refRow = await queries.communityBotWebhook.getBotImReplyRef(db, botUserId, body.externalRef)
  if (!refRow) {
    return writeError("External reply ref not found", 404)
  }
  if (refRow.expiresAtMs <= Date.now()) {
    return writeError("External reply ref expired", 410)
  }

  const trigger = await queries.communityBotWebhook.getBotWebhookById(
    db,
    refRow.ownerUserId,
    botUserId,
    refRow.triggerId,
  )
  if (!trigger) {
    return writeError("IM trigger no longer exists", 404)
  }
  if (!trigger.enabled) {
    return writeError("IM trigger is paused", 409)
  }

  const creds = await decryptOutboundImCreds(ctx.env, trigger.outboundCredsEnc)
  const credsMatch =
    creds !== null &&
    (creds.platform === refRow.platform ||
      (creds.platform === "feishu" && isFeishuFamilyProvider(refRow.platform)))
  if (!credsMatch) {
    return writeError("Missing outbound IM credentials", 409)
  }

  let target: CloudImReplyTarget
  try {
    target = JSON.parse(refRow.targetJson) as CloudImReplyTarget
  } catch {
    return writeError("Corrupted reply target", 500)
  }

  const attachmentIds = body.attachments ?? []
  const resolvedAttachments: ImOutboundAttachment[] = []
  if (attachmentIds.length > 0) {
    if (!ctx.env.COMMUNITY_MEDIA) {
      return writeError("Attachment storage unavailable", 503)
    }
    for (const attachmentId of attachmentIds) {
      const authz = await authorizeAttachment(ctx.actor, db, attachmentId)
      if (!authz.ok) {
        return writeError(`Attachment not found: ${attachmentId}`, 404)
      }
      const row = authz.row
      if (row.size !== null && row.size > MAX_ATTACHMENT_SIZE_BYTES) {
        return writeError(`Attachment exceeds max size: ${row.filename}`, 413)
      }
      const obj = await ctx.env.COMMUNITY_MEDIA.get(row.r2Key)
      if (!obj) {
        return writeError(`Attachment storage unavailable: ${attachmentId}`, 502)
      }
      const bytes = new Uint8Array(await obj.arrayBuffer())
      if (bytes.byteLength > MAX_ATTACHMENT_SIZE_BYTES) {
        return writeError(`Attachment exceeds max size: ${row.filename}`, 413)
      }
      resolvedAttachments.push({
        bytes,
        filename: row.filename,
        contentType: row.contentType || obj.httpMetadata?.contentType || "application/octet-stream",
        size: bytes.byteLength,
      })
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
            ctx.env,
            trigger.id,
            feishuRegion,
            creds.appId,
            creds.appSecret,
            target,
            body.text,
            resolvedAttachments,
          )
        : await sendFeishuMessage(
            ctx.env,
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
    return writeError("Reply target platform mismatch", 400)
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
    return writeError(`Failed to send ${refRow.platform} reply: ${sendResult.error}`, 502)
  }

  return writeJSON({
    state: "sent",
    externalRef: body.externalRef,
    platform: refRow.platform,
    messageId: sendResult.messageId,
    ...(resolvedAttachments.length > 0 ? { attachmentCount: resolvedAttachments.length } : {}),
  })
})
