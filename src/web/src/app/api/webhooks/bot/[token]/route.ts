import type { NextRequest } from "next/server"
import { nanoid } from "nanoid"
import {
  BOT_IM_MAX_ALLOWED_SENDERS,
  BOT_IM_MAX_ATTACHMENTS,
  BOT_WEBHOOK_MAX_BODY_BYTES,
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_SUMMARY_MAX_LENGTH,
  MAX_ATTACHMENT_SIZE_BYTES,
  buildBotImEventLine,
  buildBotWebhookEventPrompt,
  formatGenericWebhookEvent,
  formatGitHubWebhookEvent,
  formatGitLabWebhookEvent,
  formatLinearWebhookEvent,
  formatSentryWebhookEvent,
  formatStandardWebhookEvent,
  formatStripeWebhookEvent,
  formatVercelWebhookEvent,
  isFeishuFamilyProvider,
  matchesWebhookEventFilter,
  resolveFeishuRegion,
  createLogger,
  queries,
  type BotImAttachmentRef,
  type FormattedWebhookEvent,
  type StoredBotWebhook,
} from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { withEnv } from "@/lib/middleware/env"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { checkRateLimit } from "@/lib/rate-limit"
import {
  decryptBotWebhookSecret,
  dispatchBotWebhookDelivery,
  hashBotWebhookToken,
  readBoundedRawBody,
  verifyGenericWebhookSecret,
  verifyGitHubWebhookSignature,
  verifyGitLabWebhookToken,
  verifyLinearWebhookSignature,
  verifySentryWebhookSignature,
  verifySlackWebhookSignature,
  verifyStandardWebhookSignature,
  verifyStripeWebhookSignature,
  verifyVercelWebhookSignature,
} from "@/lib/community/server/bot-webhook.server"
import {
  decryptFeishuPayload,
  decryptOutboundImCreds,
  downloadFeishuMedia,
  downloadSlackMedia,
  downloadTelegramMedia,
  isImSenderAllowed,
  matchesImPairingCode,
  newImReplyRef,
  parseFeishuInboundEvent,
  parseSlackInboundImEvent,
  parseTelegramInboundUpdate,
  sendFeishuMessage,
  sendSlackMessage,
  sendTelegramMessage,
  verifyFeishuSignature,
  verifyTelegramSecretToken,
  type ParsedInboundImMessage,
} from "@/lib/community/server/bot-im.server"
import { storeBotInboundAttachment } from "@/lib/community/server/upload.server"

function parseJsonBody(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: text.length > 0 ? JSON.parse(text) : {} }
  } catch {
    return { ok: false }
  }
}

function getStringField(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const field = (value as Record<string, unknown>)[key]
  return typeof field === "string" && field.trim().length > 0 ? field.trim() : null
}

function summarizeImMessage(text: string, mediaNames: readonly string[]): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  const base = collapsed
    ? mediaNames.length > 0
      ? `${collapsed} [${mediaNames.join(", ")}]`
      : collapsed
    : mediaNames.length > 0
      ? `[${mediaNames.join(", ")}]`
      : "(attachment)"
  if (base.length <= BOT_WEBHOOK_SUMMARY_MAX_LENGTH) return base
  return `${base.slice(0, BOT_WEBHOOK_SUMMARY_MAX_LENGTH - 1)}…`
}

async function ingestCloudImAttachments(
  db: ReturnType<typeof getPrimaryDb>,
  env: Env,
  webhook: StoredBotWebhook,
  msg: ParsedInboundImMessage,
): Promise<BotImAttachmentRef[]> {
  if (msg.media.length === 0 || !env.COMMUNITY_MEDIA) return []
  const creds = await decryptOutboundImCreds(env, webhook.outboundCredsEnc)
  if (!creds || creds.platform !== msg.platform) return []

  const stored: BotImAttachmentRef[] = []
  for (const item of msg.media.slice(0, BOT_IM_MAX_ATTACHMENTS)) {
    if (item.size !== null && item.size > MAX_ATTACHMENT_SIZE_BYTES) continue
    try {
      let bytes: Uint8Array | null = null
      let filename = item.filename
      let contentType = item.contentType

      if (item.platform === "telegram" && creds.platform === "telegram") {
        const dl = await downloadTelegramMedia(creds.botToken, item.fileId, MAX_ATTACHMENT_SIZE_BYTES)
        if (!dl.ok) continue
        bytes = dl.bytes
        if (dl.filename && filename === "photo.jpg") filename = dl.filename
        if (dl.contentType && contentType === "application/octet-stream") {
          contentType = dl.contentType.split(";")[0]?.trim() || contentType
        }
      } else if (item.platform === "feishu" && creds.platform === "feishu") {
        const dl = await downloadFeishuMedia(
          env,
          webhook.id,
          resolveFeishuRegion(webhook.provider, webhook.config.region),
          creds.appId,
          creds.appSecret,
          item.messageId,
          item.fileKey,
          item.resourceType,
          MAX_ATTACHMENT_SIZE_BYTES,
        )
        if (!dl.ok) continue
        bytes = dl.bytes
        if (dl.contentType && contentType === "application/octet-stream") {
          contentType = dl.contentType.split(";")[0]?.trim() || contentType
        }
      } else if (item.platform === "slack" && creds.platform === "slack") {
        const dl = await downloadSlackMedia(creds.botToken, item.downloadUrl, MAX_ATTACHMENT_SIZE_BYTES)
        if (!dl.ok) continue
        bytes = dl.bytes
        if (dl.contentType && contentType === "application/octet-stream") {
          contentType = dl.contentType.split(";")[0]?.trim() || contentType
        }
      }

      if (!bytes) continue
      const saved = await storeBotInboundAttachment(db, env, {
        uploaderId: webhook.botUserId,
        bytes,
        filename,
        contentType,
      })
      if (saved.ok) {
        stored.push({
          id: saved.id,
          filename: saved.filename,
          contentType: saved.contentType,
          size: saved.size,
        })
      }
    } catch {
      // Best-effort per attachment so one failed media fetch never drops the message.
    }
  }
  return stored
}

async function sendImPairingConfirmation(
  env: Env,
  webhook: StoredBotWebhook,
  msg: ParsedInboundImMessage,
): Promise<void> {
  const creds = await decryptOutboundImCreds(env, webhook.outboundCredsEnc)
  const credsMatch =
    creds !== null &&
    (creds.platform === msg.platform ||
      (creds.platform === "feishu" && isFeishuFamilyProvider(msg.platform)))
  if (!credsMatch) return
  const replyText = "Connected to Alook! You're verified and can chat with this bot now."
  if (creds.platform === "telegram" && msg.replyTarget.platform === "telegram") {
    await sendTelegramMessage(creds.botToken, msg.replyTarget, replyText)
  } else if (creds.platform === "feishu" && msg.replyTarget.platform === "feishu") {
    await sendFeishuMessage(
      env,
      webhook.id,
      resolveFeishuRegion(webhook.provider, webhook.config.region),
      creds.appId,
      creds.appSecret,
      msg.replyTarget,
      replyText,
    )
  } else if (creds.platform === "slack" && msg.replyTarget.platform === "slack") {
    await sendSlackMessage(creds.botToken, msg.replyTarget, replyText)
  }
}

type WebhookExecutionContext = { waitUntil?: (promise: Promise<unknown>) => void }

const webhookLog = createLogger({ service: "bot-webhook-ingest" })

const PENDING_RETRY_DEBOUNCE_MS = 30_000

async function respondWithWebhookDispatch(
  db: ReturnType<typeof getPrimaryDb>,
  env: Env,
  executionContext: WebhookExecutionContext | undefined,
  delivery: Parameters<typeof dispatchBotWebhookDelivery>[2],
  inserted = true,
) {
  // The delivery row is already durably persisted as `pending` in D1.
  // When Cloudflare `ctx.waitUntil` is available, dispatch off the critical
  // path and immediately return 202 so slow UserSessionDO/webhook wake RPCs
  // never stall provider webhooks (which typically enforce 3-10s timeouts).
  if (typeof executionContext?.waitUntil === "function") {
    // On a fast provider retry while the initial waitUntil dispatch is still
    // in-flight, return 202 without launching a duplicate wake dispatch.
    if (!inserted && Date.now() - delivery.createdAtMs < PENDING_RETRY_DEBOUNCE_MS) {
      return writeJSON({ ok: true, queued: true, deliveryId: delivery.id }, 202)
    }
    executionContext.waitUntil(
      dispatchBotWebhookDelivery(db, env, delivery)
        .then(() => undefined)
        .catch((err) => {
          webhookLog.warn("webhook_async_dispatch_failed", { deliveryId: delivery.id, err })
        }),
    )
    return writeJSON({ ok: true, queued: true, deliveryId: delivery.id }, 202)
  }

  const dispatched = await dispatchBotWebhookDelivery(db, env, delivery)
  if (dispatched.outcome === "dispatched") {
    return writeJSON({ ok: true, delivered: true, deliveryId: dispatched.delivery.id })
  }
  if (dispatched.outcome === "pending") {
    return writeJSON({ ok: true, queued: true, deliveryId: dispatched.delivery.id }, 202)
  }
  return writeJSON(
    { ok: false, error: dispatched.delivery.lastError ?? "bot_unavailable", deliveryId: dispatched.delivery.id },
    202,
  )
}

async function handleCloudImInbound(
  db: ReturnType<typeof getPrimaryDb>,
  env: Env,
  webhook: StoredBotWebhook,
  msg: ParsedInboundImMessage,
  executionContext?: WebhookExecutionContext,
) {
  const chatLabel = msg.chatType === "group" ? (msg.chatName ?? msg.chatId) : "DM"
  const summary = summarizeImMessage(
    msg.text,
    msg.media.slice(0, BOT_IM_MAX_ATTACHMENTS).map((m) => m.filename),
  )

  if (msg.chatType === "group" && webhook.config.requireMentionInGroups && !msg.mentioned) {
    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      // Leave externalDeliveryId unset on ignored group non-mentions so a paired Slack
      // `app_mention` sharing the same channel+ts is never dedup-dropped behind `message`.
      externalDeliveryId: null,
      direction: "inbound",
      senderId: msg.senderId,
      senderLabel: msg.senderLabel,
      chatLabel,
      eventType: "im.message",
      summary,
      promptText: "",
      status: "ignored",
      lastError: "mention_required",
    })
    return writeJSON({ ok: true, ignored: "mention_required" })
  }

  // One-time registration pairing code check (exact match, single-use, 10m TTL).
  const expectedPairingCode = webhook.config.pairingCode ?? null
  if (
    webhook.config.accessPolicy === "allowlist" &&
    expectedPairingCode &&
    matchesImPairingCode(msg.text, expectedPairingCode)
  ) {
    const nowMs = Date.now()
    const expiresAtMs = webhook.config.pairingExpiresAtMs ?? 0
    if (expiresAtMs > nowMs) {
      const nextAllowed = webhook.config.allowedSenders.includes(msg.senderId)
        ? webhook.config.allowedSenders
        : [...webhook.config.allowedSenders, msg.senderId].slice(0, BOT_IM_MAX_ALLOWED_SENDERS)
      await queries.communityBotWebhook.updateBotWebhook(
        db,
        webhook.ownerUserId,
        webhook.botUserId,
        webhook.id,
        {
          config: {
            ...webhook.config,
            allowedSenders: nextAllowed,
            pairingCode: null,
            pairingExpiresAtMs: null,
          },
          hasConfig: true,
          nowMs,
        },
      )
      await queries.communityBotWebhook.createBotWebhookDelivery(db, {
        webhookId: webhook.id,
        ownerUserId: webhook.ownerUserId,
        botUserId: webhook.botUserId,
        externalDeliveryId: msg.externalDeliveryId,
        direction: "inbound",
        senderId: msg.senderId,
        senderLabel: msg.senderLabel,
        chatLabel,
        eventType: "im.paired",
        summary: `Paired ${msg.senderLabel}`,
        promptText: "",
        status: "dispatched",
        lastError: null,
        nowMs,
      })
      try {
        await sendImPairingConfirmation(env, webhook, msg)
      } catch {
        // Best-effort confirmation reply; pairing is already persisted.
      }
      return writeJSON({ ok: true, paired: true, senderId: msg.senderId })
    }

    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      externalDeliveryId: msg.externalDeliveryId,
      direction: "inbound",
      senderId: msg.senderId,
      senderLabel: msg.senderLabel,
      chatLabel,
      eventType: "im.message",
      summary,
      promptText: "",
      status: "blocked",
      lastError: "pairing_code_expired",
      nowMs,
    })
    return writeJSON({ ok: true, blocked: "pairing_code_expired" })
  }

  if (!isImSenderAllowed(webhook.config, msg.senderId, msg.senderUsername)) {
    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      externalDeliveryId: msg.externalDeliveryId,
      direction: "inbound",
      senderId: msg.senderId,
      senderLabel: msg.senderLabel,
      chatLabel,
      eventType: "im.message",
      summary,
      promptText: "",
      status: "blocked",
      lastError: "sender_not_allowed",
    })
    return writeJSON({ ok: true, blocked: "sender_not_allowed" })
  }

  const attachments = await ingestCloudImAttachments(db, env, webhook, msg)
  const ref = newImReplyRef(msg.platform)
  const promptText = buildBotImEventLine({
    platform: msg.platform,
    triggerName: webhook.name,
    ref,
    chatType: msg.chatType,
    chatName: msg.chatName,
    senderId: msg.senderId,
    senderName: msg.senderLabel,
    text: msg.text,
    attachments,
    mentioned: msg.mentioned,
    time: msg.timeIso,
    instruction: webhook.instruction,
  })

  const deliveryId = `whd_${nanoid(16)}`
  const { inserted, delivery } = await queries.communityBotWebhook.createBotWebhookDelivery(db, {
    id: deliveryId,
    webhookId: webhook.id,
    ownerUserId: webhook.ownerUserId,
    botUserId: webhook.botUserId,
    externalDeliveryId: msg.externalDeliveryId,
    direction: "inbound",
    senderId: msg.senderId,
    senderLabel: msg.senderLabel,
    chatLabel,
    eventType: "im.message",
    summary,
    promptText,
    status: "pending",
  })

  if (!inserted && delivery.status !== "pending") {
    return writeJSON({ ok: true, duplicate: true, deliveryId: delivery.id })
  }

  if (inserted) {
    await queries.communityBotWebhook.upsertBotImReplyRef(db, {
      botUserId: webhook.botUserId,
      ref,
      ownerUserId: webhook.ownerUserId,
      triggerId: webhook.id,
      platform: msg.platform,
      targetJson: JSON.stringify(msg.replyTarget),
    })
  }

  return respondWithWebhookDispatch(db, env, executionContext, delivery, inserted)
}

export const POST = withEnv(async (req: NextRequest, ctx) => {
  const token = typeof ctx.params?.token === "string" ? ctx.params.token.trim() : ""
  if (!token || !token.startsWith("bwh_") || token.length < 16 || token.length > 128) {
    return writeError("webhook not found", 404)
  }

  const tokenHash = await hashBotWebhookToken(token)
  const limit = await checkRateLimit(ctx.env, "webhook:ingest", tokenHash.slice(0, 32))
  if (!limit.allowed) {
    return writeError("rate limit exceeded", 429, {
      "Retry-After": String(limit.retryAfterSec),
    })
  }

  const bodyResult = await readBoundedRawBody(req, BOT_WEBHOOK_MAX_BODY_BYTES)
  if (!bodyResult.ok) {
    return writeError("payload too large", 413)
  }

  const db = getPrimaryDb(ctx.env.DB)
  const webhook = await queries.communityBotWebhook.getBotWebhookByTokenHash(db, tokenHash)
  if (!webhook) {
    return writeError("webhook not found", 404)
  }

  if (webhook.transport === "daemon_poll") {
    return writeError("webhook not found", 404)
  }

  if (!webhook.enabled) {
    return writeJSON({ ok: true, ignored: "disabled" })
  }

  const meta = BOT_WEBHOOK_PROVIDER_META[webhook.provider]

  if (meta.protocol === "telegram") {
    if (!webhook.signingSecretEnc) {
      return writeError("Telegram webhook secret is not configured", 503)
    }
    const expectedSecret = await decryptBotWebhookSecret(ctx.env, webhook.signingSecretEnc)
    if (!expectedSecret) return writeError("webhook secret unavailable", 503)
    if (!verifyTelegramSecretToken(req.headers.get("x-telegram-bot-api-secret-token"), expectedSecret)) {
      return writeError("invalid Telegram webhook secret", 401)
    }
    const parsed = parseJsonBody(bodyResult.text)
    if (!parsed.ok) return writeError("invalid JSON payload", 400)
    const inbound = parseTelegramInboundUpdate(parsed.value, webhook.config.botUsername)
    if (inbound.kind === "ignore") {
      return writeJSON({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, ctx.env, webhook, inbound.message, ctx.executionContext)
  }

  if (meta.protocol === "feishu") {
    const effectivePlatform =
      resolveFeishuRegion(webhook.provider, webhook.config.region) === "global" ? "lark" : "feishu"
    const brandLabel = effectivePlatform === "lark" ? "Lark" : "Feishu"
    const creds = await decryptOutboundImCreds(ctx.env, webhook.outboundCredsEnc)
    if (!creds || creds.platform !== "feishu") {
      return writeError(`${brandLabel} credentials not configured`, 503)
    }
    let parsedPayload: unknown
    const rawParsed = parseJsonBody(bodyResult.text)
    if (!rawParsed.ok) return writeError("invalid JSON payload", 400)

    const encrypted = getStringField(rawParsed.value, "encrypt")
    if (encrypted) {
      if (!creds.encryptKey) {
        return writeError(`${brandLabel} encrypt key not configured`, 401)
      }
      const sig = req.headers.get("x-lark-signature")
      if (sig) {
        const sigOk = await verifyFeishuSignature(
          req.headers.get("x-lark-request-timestamp"),
          req.headers.get("x-lark-request-nonce"),
          creds.encryptKey,
          bodyResult.text,
          sig,
        )
        if (!sigOk) return writeError(`invalid ${brandLabel} signature`, 401)
      }
      const decrypted = await decryptFeishuPayload(creds.encryptKey, encrypted)
      if (!decrypted) return writeError(`failed to decrypt ${brandLabel} payload`, 401)
      const decParsed = parseJsonBody(decrypted)
      if (!decParsed.ok) return writeError(`invalid decrypted ${brandLabel} JSON`, 400)
      parsedPayload = decParsed.value
    } else {
      parsedPayload = rawParsed.value
    }

    const inbound = parseFeishuInboundEvent(parsedPayload, creds.verificationToken)
    if (inbound.kind === "unauthorized") {
      return writeError(`invalid ${brandLabel} verification token`, 401)
    }
    if (inbound.kind === "url_verification") {
      const nowMs = Date.now()
      await queries.communityBotWebhook.updateBotWebhook(
        db,
        webhook.ownerUserId,
        webhook.botUserId,
        webhook.id,
        {
          config: { ...webhook.config, feishuVerifiedAtMs: nowMs },
          hasConfig: true,
          nowMs,
        },
      )
      await queries.communityBotWebhook.createBotWebhookDelivery(db, {
        webhookId: webhook.id,
        ownerUserId: webhook.ownerUserId,
        botUserId: webhook.botUserId,
        externalDeliveryId: null,
        direction: "inbound",
        eventType: "url_verification",
        summary: `${brandLabel} URL verification connected`,
        promptText: "",
        status: "dispatched",
        lastError: null,
        nowMs,
      })
      return writeJSON({ challenge: inbound.challenge })
    }
    if (inbound.kind === "ignore") {
      return writeJSON({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, ctx.env, webhook, {
      ...inbound.message,
      platform: effectivePlatform,
    }, ctx.executionContext)
  }

  let signingSecret: string | null = null
  if (webhook.signingSecretEnc) {
    signingSecret = await decryptBotWebhookSecret(ctx.env, webhook.signingSecretEnc)
    if (!signingSecret) {
      return writeError("webhook secret unavailable", 503)
    }
  } else if (meta.secretMode !== "optional") {
    return writeError(`${meta.label} signing secret is not configured yet`, 503)
  }

  if (meta.protocol === "slack") {
    if (!signingSecret) return writeError("webhook secret unavailable", 503)
    const valid = await verifySlackWebhookSignature(
      bodyResult.text,
      req.headers.get("x-slack-request-timestamp"),
      req.headers.get("x-slack-signature"),
      signingSecret,
    )
    if (!valid) return writeError("invalid webhook signature", 401)

    const parsed = parseJsonBody(bodyResult.text)
    if (!parsed.ok) return writeError("invalid JSON payload", 400)

    const inbound = parseSlackInboundImEvent(parsed.value)
    if (inbound.kind === "url_verification") {
      const nowMs = Date.now()
      await queries.communityBotWebhook.updateBotWebhook(
        db,
        webhook.ownerUserId,
        webhook.botUserId,
        webhook.id,
        {
          config: { ...webhook.config, slackVerifiedAtMs: nowMs },
          hasConfig: true,
          nowMs,
        },
      )
      await queries.communityBotWebhook.createBotWebhookDelivery(db, {
        webhookId: webhook.id,
        ownerUserId: webhook.ownerUserId,
        botUserId: webhook.botUserId,
        externalDeliveryId: null,
        direction: "inbound",
        eventType: "url_verification",
        summary: "Slack URL verification connected",
        promptText: "",
        status: "dispatched",
        lastError: null,
        nowMs,
      })
      return writeJSON({ challenge: inbound.challenge })
    }
    if (inbound.kind === "ignore") {
      return writeJSON({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, ctx.env, webhook, inbound.message, ctx.executionContext)
  }

  let formatted: FormattedWebhookEvent
  let externalDeliveryId: string | null = null

  switch (meta.protocol) {
    case "github": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = await verifyGitHubWebhookSignature(
        bodyResult.bytes,
        req.headers.get("x-hub-signature-256"),
        signingSecret,
      )
      if (!valid) return writeError("invalid webhook signature", 401)

      const ghEvent = (req.headers.get("x-github-event") ?? "").trim().toLowerCase()
      if (!ghEvent) return writeError("missing X-GitHub-Event header", 400)
      externalDeliveryId = req.headers.get("x-github-delivery")?.trim() || null

      const contentType = req.headers.get("content-type")?.toLowerCase() ?? ""
      const jsonSource = contentType.includes("application/x-www-form-urlencoded")
        ? (new URLSearchParams(bodyResult.text).get("payload") ?? "{}")
        : bodyResult.text
      const parsed = parseJsonBody(jsonSource)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)

      formatted = formatGitHubWebhookEvent(ghEvent, parsed.value)
      if (ghEvent === "ping") {
        await queries.communityBotWebhook.createBotWebhookDelivery(db, {
          webhookId: webhook.id,
          ownerUserId: webhook.ownerUserId,
          botUserId: webhook.botUserId,
          externalDeliveryId,
          eventType: "ping",
          summary: formatted.summary,
          promptText: formatted.payloadText,
          status: "ignored",
          lastError: null,
        })
        return writeJSON({ ok: true, event: "ping" })
      }
      break
    }

    case "linear": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = await verifyLinearWebhookSignature(
        bodyResult.bytes,
        req.headers.get("linear-signature"),
        signingSecret,
      )
      if (!valid) return writeError("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId = req.headers.get("linear-delivery")?.trim() || null
      formatted = formatLinearWebhookEvent(req.headers.get("linear-event"), parsed.value)
      break
    }

    case "sentry": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = await verifySentryWebhookSignature(
        bodyResult.bytes,
        req.headers.get("sentry-hook-signature"),
        signingSecret,
      )
      if (!valid) return writeError("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId = req.headers.get("request-id")?.trim() || null
      formatted = formatSentryWebhookEvent(req.headers.get("sentry-hook-resource"), parsed.value)
      break
    }

    case "stripe": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = await verifyStripeWebhookSignature(
        bodyResult.text,
        req.headers.get("stripe-signature"),
        signingSecret,
      )
      if (!valid) return writeError("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId = getStringField(parsed.value, "id")
      formatted = formatStripeWebhookEvent(parsed.value)
      break
    }

    case "vercel": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = await verifyVercelWebhookSignature(
        bodyResult.bytes,
        req.headers.get("x-vercel-signature"),
        signingSecret,
      )
      if (!valid) return writeError("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId = getStringField(parsed.value, "id")
      formatted = formatVercelWebhookEvent(parsed.value)
      break
    }

    case "gitlab": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const valid = verifyGitLabWebhookToken(req.headers.get("x-gitlab-token"), signingSecret)
      if (!valid) return writeError("invalid webhook token", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId =
        req.headers.get("x-gitlab-event-uuid")?.trim() ||
        req.headers.get("x-gitlab-delivery")?.trim() ||
        null
      formatted = formatGitLabWebhookEvent(req.headers.get("x-gitlab-event"), parsed.value)
      break
    }

    case "standard_webhooks": {
      if (!signingSecret) return writeError("webhook secret unavailable", 503)
      const msgId = req.headers.get("webhook-id") ?? req.headers.get("svix-id")
      const ts = req.headers.get("webhook-timestamp") ?? req.headers.get("svix-timestamp")
      const sig = req.headers.get("webhook-signature") ?? req.headers.get("svix-signature")
      const valid = await verifyStandardWebhookSignature(bodyResult.text, msgId, ts, sig, signingSecret)
      if (!valid) return writeError("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return writeError("invalid JSON payload", 400)
      externalDeliveryId = msgId?.trim() || null
      formatted = formatStandardWebhookEvent(meta.label, parsed.value)
      break
    }

    case "generic": {
      if (signingSecret && !verifyGenericWebhookSecret(req, signingSecret)) {
        return writeError("invalid webhook secret", 401)
      }
      externalDeliveryId =
        req.headers.get("x-alook-delivery")?.trim() ||
        req.headers.get("idempotency-key")?.trim() ||
        null
      formatted = formatGenericWebhookEvent(
        bodyResult.text,
        req.headers.get("content-type"),
        req.headers.get("x-webhook-event")?.trim() || null,
        webhook.provider === "generic" ? undefined : meta.label,
      )
      break
    }

    default:
      return writeError("unsupported webhook provider", 400)
  }

  if (!matchesWebhookEventFilter(formatted.eventType, webhook.eventFilter)) {
    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      externalDeliveryId,
      eventType: formatted.eventType,
      summary: formatted.summary,
      promptText: "",
      status: "ignored",
      lastError: "event_filtered",
    })
    return writeJSON({ ok: true, ignored: "event_filtered" })
  }

  const deliveryId = `whd_${nanoid(16)}`
  const promptText = buildBotWebhookEventPrompt({
    webhookName: webhook.name,
    provider: webhook.provider,
    eventType: formatted.eventType,
    deliveryId,
    externalDeliveryId,
    instruction: webhook.instruction,
    payloadText: formatted.payloadText,
  })

  const { inserted, delivery } = await queries.communityBotWebhook.createBotWebhookDelivery(db, {
    id: deliveryId,
    webhookId: webhook.id,
    ownerUserId: webhook.ownerUserId,
    botUserId: webhook.botUserId,
    externalDeliveryId,
    eventType: formatted.eventType,
    summary: formatted.summary,
    promptText,
    status: "pending",
  })

  if (!inserted && delivery.status !== "pending") {
    return writeJSON({ ok: true, duplicate: true, deliveryId: delivery.id })
  }

  return respondWithWebhookDispatch(db, ctx.env, ctx.executionContext, delivery, inserted)
})
