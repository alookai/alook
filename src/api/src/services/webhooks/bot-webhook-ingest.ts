import { nanoid } from "nanoid"
import { BOT_IM_MAX_ALLOWED_SENDERS, BOT_IM_MAX_ATTACHMENTS, BOT_WEBHOOK_MAX_BODY_BYTES, BOT_WEBHOOK_PROVIDER_META, BOT_WEBHOOK_SUMMARY_MAX_LENGTH, MAX_ATTACHMENT_SIZE_BYTES, buildBotImEventLine, buildBotWebhookEventPrompt, createLogger, formatGenericWebhookEvent, formatGitHubWebhookEvent, formatGitLabWebhookEvent, formatLinearWebhookEvent, formatSentryWebhookEvent, formatStandardWebhookEvent, formatStripeWebhookEvent, formatVercelWebhookEvent, isFeishuFamilyProvider, matchesWebhookEventFilter, matchesWebhookPayloadFilter, resolveFeishuRegion, resolveWebhookCoalesceKey, type BotImAttachmentRef, type FormattedWebhookEvent, type StoredBotWebhook } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiEnv } from "../../types"
import {
  sendFeishuMessage,
  sendSlackMessage,
  sendTelegramMessage,
} from "../bot-external-send"
import { decryptOutboundImCreds } from "../bot-im-control"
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
} from "../bot-webhook-crypto"
import type { ApiExecutionContextLike } from "../broadcast"
import { normalizeRateLimitClientIp } from "../auth-client-ip"
import { getPrimaryDb } from "../db"
import { sha256Hex } from "../native-oauth"
import { checkRateLimit } from "../rate-limit"
import { isProductionMode, resolveTrustedClientIp } from "../request-security"
import {
  decryptFeishuPayload,
  downloadFeishuMedia,
  parseFeishuInboundEvent,
  verifyFeishuSignature,
} from "./bot-im-feishu"
import {
  isImSenderAllowed,
  matchesImPairingCode,
  newImReplyRef,
  type ApiParsedInboundImMessage,
} from "./bot-im-shared"
import {
  downloadSlackMedia,
  parseSlackInboundImEvent,
} from "./bot-im-slack"
import {
  downloadTelegramMedia,
  parseTelegramInboundUpdate,
  verifyTelegramSecretToken,
} from "./bot-im-telegram"
import { storeBotInboundAttachment } from "./bot-inbound-attachment"

const webhookLog = createLogger({ service: "api-bot-webhook-ingest" })
const PENDING_RETRY_DEBOUNCE_MS = 30_000

function jsonResponse(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  })
}

function errorResponse(error: string, status: number, extraHeaders?: Record<string, string>): Response {
  return jsonResponse({ error }, status, extraHeaders)
}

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
  db: Database,
  env: ApiEnv,
  webhook: StoredBotWebhook,
  msg: ApiParsedInboundImMessage,
): Promise<BotImAttachmentRef[]> {
  if (msg.media.length === 0 || !env.COMMUNITY_MEDIA) return []
  const creds = await decryptOutboundImCreds(env, webhook.outboundCredsEnc)
  const credsMatch =
    creds !== null &&
    (creds.platform === msg.platform ||
      (creds.platform === "feishu" && isFeishuFamilyProvider(msg.platform)))
  if (!credsMatch) return []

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
  env: ApiEnv,
  webhook: StoredBotWebhook,
  msg: ApiParsedInboundImMessage,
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

async function respondWithWebhookDispatch(
  db: Database,
  env: ApiEnv,
  executionContext: ApiExecutionContextLike | undefined,
  delivery: Parameters<typeof dispatchBotWebhookDelivery>[2],
  inserted = true,
): Promise<Response> {
  if (typeof executionContext?.waitUntil === "function") {
    if (!inserted && Date.now() - delivery.createdAtMs < PENDING_RETRY_DEBOUNCE_MS) {
      return jsonResponse({ ok: true, queued: true, deliveryId: delivery.id }, 202)
    }
    executionContext.waitUntil(
      dispatchBotWebhookDelivery(db, env, delivery)
        .then(() => undefined)
        .catch((err) => {
          webhookLog.warn("webhook_async_dispatch_failed", { deliveryId: delivery.id, err })
        }),
    )
    return jsonResponse({ ok: true, queued: true, deliveryId: delivery.id }, 202)
  }

  const dispatched = await dispatchBotWebhookDelivery(db, env, delivery)
  if (dispatched.outcome === "dispatched") {
    return jsonResponse({ ok: true, delivered: true, deliveryId: dispatched.delivery.id })
  }
  if (dispatched.outcome === "pending") {
    return jsonResponse({ ok: true, queued: true, deliveryId: dispatched.delivery.id }, 202)
  }
  return jsonResponse(
    { ok: false, error: dispatched.delivery.lastError ?? "bot_unavailable", deliveryId: dispatched.delivery.id },
    202,
  )
}

async function handleCloudImInbound(
  db: Database,
  env: ApiEnv,
  webhook: StoredBotWebhook,
  msg: ApiParsedInboundImMessage,
  executionContext?: ApiExecutionContextLike,
): Promise<Response> {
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
    return jsonResponse({ ok: true, ignored: "mention_required" })
  }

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
      return jsonResponse({ ok: true, paired: true, senderId: msg.senderId })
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
    return jsonResponse({ ok: true, blocked: "pairing_code_expired" })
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
    return jsonResponse({ ok: true, blocked: "sender_not_allowed" })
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
    return jsonResponse({ ok: true, duplicate: true, deliveryId: delivery.id })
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

export async function ingestBotWebhook(
  req: Request,
  env: ApiEnv,
  rawToken: string,
  executionContext?: ApiExecutionContextLike,
): Promise<Response> {
  const token = rawToken.trim()
  if (!token || !token.startsWith("bwh_") || token.length < 16 || token.length > 128) {
    return errorResponse("webhook not found", 404)
  }

  const rawIp = resolveTrustedClientIp(req, isProductionMode(env))
  const ipKey = (await sha256Hex(normalizeRateLimitClientIp(rawIp) ?? rawIp)).slice(0, 32)
  const ipLimit = await checkRateLimit(env, "webhook:ingestIp", ipKey)
  if (!ipLimit.allowed) {
    return errorResponse("rate limit exceeded", 429, {
      "Retry-After": String(ipLimit.retryAfterSec),
    })
  }

  const tokenHash = await hashBotWebhookToken(token)
  const limit = await checkRateLimit(env, "webhook:ingest", tokenHash.slice(0, 32))
  if (!limit.allowed) {
    return errorResponse("rate limit exceeded", 429, {
      "Retry-After": String(limit.retryAfterSec),
    })
  }

  const bodyResult = await readBoundedRawBody(req, BOT_WEBHOOK_MAX_BODY_BYTES)
  if (!bodyResult.ok) {
    return errorResponse("payload too large", 413)
  }

  const db = getPrimaryDb(env.DB)
  const webhook = await queries.communityBotWebhook.getBotWebhookByTokenHash(db, tokenHash)
  if (!webhook) {
    return errorResponse("webhook not found", 404)
  }

  if (webhook.transport === "daemon_poll") {
    return errorResponse("webhook not found", 404)
  }

  if (!webhook.enabled) {
    return jsonResponse({ ok: true, ignored: "disabled" })
  }

  const meta = BOT_WEBHOOK_PROVIDER_META[webhook.provider]

  if (meta.protocol === "telegram") {
    if (!webhook.signingSecretEnc) {
      return errorResponse("Telegram webhook secret is not configured", 503)
    }
    const expectedSecret = await decryptBotWebhookSecret(env, webhook.signingSecretEnc)
    if (!expectedSecret) return errorResponse("webhook secret unavailable", 503)
    if (!verifyTelegramSecretToken(req.headers.get("x-telegram-bot-api-secret-token"), expectedSecret)) {
      return errorResponse("invalid Telegram webhook secret", 401)
    }
    const parsed = parseJsonBody(bodyResult.text)
    if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
    const inbound = parseTelegramInboundUpdate(parsed.value, webhook.config.botUsername)
    if (inbound.kind === "ignore") {
      return jsonResponse({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, env, webhook, inbound.message, executionContext)
  }

  if (meta.protocol === "feishu") {
    const effectivePlatform =
      resolveFeishuRegion(webhook.provider, webhook.config.region) === "global" ? "lark" : "feishu"
    const brandLabel = effectivePlatform === "lark" ? "Lark" : "Feishu"
    const creds = await decryptOutboundImCreds(env, webhook.outboundCredsEnc)
    if (!creds || creds.platform !== "feishu") {
      return errorResponse(`${brandLabel} credentials not configured`, 503)
    }
    let parsedPayload: unknown
    const rawParsed = parseJsonBody(bodyResult.text)
    if (!rawParsed.ok) return errorResponse("invalid JSON payload", 400)

    if (!creds.encryptKey && !creds.verificationToken) {
      return errorResponse(`${brandLabel} webhook verification not configured`, 401)
    }

    const encrypted = getStringField(rawParsed.value, "encrypt")
    let unsignedEncryptedVerification = false
    if (creds.encryptKey) {
      const sig = req.headers.get("x-lark-signature")
      let signatureVerified = false
      if (sig) {
        if (!encrypted) {
          return errorResponse(`encrypted ${brandLabel} payload required`, 401)
        }
        const sigOk = await verifyFeishuSignature(
          req.headers.get("x-lark-request-timestamp"),
          req.headers.get("x-lark-request-nonce"),
          creds.encryptKey,
          bodyResult.text,
          sig,
        )
        if (!sigOk) return errorResponse(`invalid ${brandLabel} signature`, 401)
        signatureVerified = true
      }

      if (!signatureVerified) {
        // Unsigned encrypted payloads are only accepted for initial url_verification
        // before feishuVerifiedAtMs is recorded, and require verificationToken.
        // All failures collapse to one uniform 401 to prevent a CBC padding oracle.
        if (!encrypted || webhook.config.feishuVerifiedAtMs || !creds.verificationToken) {
          return errorResponse("invalid webhook request", 401)
        }
        const decrypted = await decryptFeishuPayload(creds.encryptKey, encrypted)
        if (!decrypted) return errorResponse("invalid webhook request", 401)
        const decParsed = parseJsonBody(decrypted)
        if (!decParsed.ok || getStringField(decParsed.value, "type") !== "url_verification") {
          return errorResponse("invalid webhook request", 401)
        }
        parsedPayload = decParsed.value
        unsignedEncryptedVerification = true
      } else {
        const decrypted = await decryptFeishuPayload(creds.encryptKey, encrypted!)
        if (!decrypted) return errorResponse(`failed to decrypt ${brandLabel} payload`, 401)
        const decParsed = parseJsonBody(decrypted)
        if (!decParsed.ok) return errorResponse(`invalid decrypted ${brandLabel} JSON`, 400)
        parsedPayload = decParsed.value
      }
    } else if (encrypted) {
      return errorResponse(`${brandLabel} encrypt key not configured`, 401)
    } else {
      parsedPayload = rawParsed.value
    }

    const inbound = parseFeishuInboundEvent(parsedPayload, creds.verificationToken)
    if (inbound.kind === "unauthorized") {
      return errorResponse(
        unsignedEncryptedVerification
          ? "invalid webhook request"
          : `invalid ${brandLabel} verification token`,
        401,
      )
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
      return jsonResponse({ challenge: inbound.challenge })
    }
    if (inbound.kind === "ignore") {
      return jsonResponse({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, env, webhook, {
      ...inbound.message,
      platform: effectivePlatform,
    }, executionContext)
  }

  let signingSecret: string | null = null
  if (webhook.signingSecretEnc) {
    signingSecret = await decryptBotWebhookSecret(env, webhook.signingSecretEnc)
    if (!signingSecret) {
      return errorResponse("webhook secret unavailable", 503)
    }
  } else if (meta.secretMode !== "optional") {
    return errorResponse(`${meta.label} signing secret is not configured yet`, 503)
  }

  if (meta.protocol === "slack") {
    if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
    const valid = await verifySlackWebhookSignature(
      bodyResult.text,
      req.headers.get("x-slack-request-timestamp"),
      req.headers.get("x-slack-signature"),
      signingSecret,
    )
    if (!valid) return errorResponse("invalid webhook signature", 401)

    const parsed = parseJsonBody(bodyResult.text)
    if (!parsed.ok) return errorResponse("invalid JSON payload", 400)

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
      return jsonResponse({ challenge: inbound.challenge })
    }
    if (inbound.kind === "ignore") {
      return jsonResponse({ ok: true, ignored: inbound.reason })
    }
    return handleCloudImInbound(db, env, webhook, inbound.message, executionContext)
  }

  let formatted: FormattedWebhookEvent
  let externalDeliveryId: string | null = null
  let parsedPayload: unknown = undefined

  switch (meta.protocol) {
    case "github": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = await verifyGitHubWebhookSignature(
        bodyResult.bytes,
        req.headers.get("x-hub-signature-256"),
        signingSecret,
      )
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const ghEvent = (req.headers.get("x-github-event") ?? "").trim().toLowerCase()
      if (!ghEvent) return errorResponse("missing X-GitHub-Event header", 400)
      externalDeliveryId = req.headers.get("x-github-delivery")?.trim() || null

      const contentType = req.headers.get("content-type")?.toLowerCase() ?? ""
      const jsonSource = contentType.includes("application/x-www-form-urlencoded")
        ? (new URLSearchParams(bodyResult.text).get("payload") ?? "{}")
        : bodyResult.text
      const parsed = parseJsonBody(jsonSource)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value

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
        return jsonResponse({ ok: true, event: "ping" })
      }
      break
    }

    case "linear": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = await verifyLinearWebhookSignature(
        bodyResult.bytes,
        req.headers.get("linear-signature"),
        signingSecret,
      )
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId = req.headers.get("linear-delivery")?.trim() || null
      formatted = formatLinearWebhookEvent(req.headers.get("linear-event"), parsed.value)
      break
    }

    case "sentry": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = await verifySentryWebhookSignature(
        bodyResult.bytes,
        req.headers.get("sentry-hook-signature"),
        signingSecret,
      )
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId = req.headers.get("request-id")?.trim() || null
      formatted = formatSentryWebhookEvent(req.headers.get("sentry-hook-resource"), parsed.value)
      break
    }

    case "stripe": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = await verifyStripeWebhookSignature(
        bodyResult.text,
        req.headers.get("stripe-signature"),
        signingSecret,
      )
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId = getStringField(parsed.value, "id")
      formatted = formatStripeWebhookEvent(parsed.value)
      break
    }

    case "vercel": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = await verifyVercelWebhookSignature(
        bodyResult.bytes,
        req.headers.get("x-vercel-signature"),
        signingSecret,
      )
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId = getStringField(parsed.value, "id")
      formatted = formatVercelWebhookEvent(parsed.value)
      break
    }

    case "gitlab": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const valid = verifyGitLabWebhookToken(req.headers.get("x-gitlab-token"), signingSecret)
      if (!valid) return errorResponse("invalid webhook token", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId =
        req.headers.get("x-gitlab-event-uuid")?.trim() ||
        req.headers.get("x-gitlab-delivery")?.trim() ||
        null
      formatted = formatGitLabWebhookEvent(req.headers.get("x-gitlab-event"), parsed.value)
      break
    }

    case "standard_webhooks": {
      if (!signingSecret) return errorResponse("webhook secret unavailable", 503)
      const msgId = req.headers.get("webhook-id") ?? req.headers.get("svix-id")
      const ts = req.headers.get("webhook-timestamp") ?? req.headers.get("svix-timestamp")
      const sig = req.headers.get("webhook-signature") ?? req.headers.get("svix-signature")
      const valid = await verifyStandardWebhookSignature(bodyResult.text, msgId, ts, sig, signingSecret)
      if (!valid) return errorResponse("invalid webhook signature", 401)

      const parsed = parseJsonBody(bodyResult.text)
      if (!parsed.ok) return errorResponse("invalid JSON payload", 400)
      parsedPayload = parsed.value
      externalDeliveryId = msgId?.trim() || null
      formatted = formatStandardWebhookEvent(meta.label, parsed.value)
      break
    }

    case "generic": {
      if (signingSecret && !verifyGenericWebhookSecret(req, signingSecret)) {
        return errorResponse("invalid webhook secret", 401)
      }
      externalDeliveryId =
        req.headers.get("x-alook-delivery")?.trim() ||
        req.headers.get("idempotency-key")?.trim() ||
        null
      const contentType = req.headers.get("content-type")
      const trimmed = bodyResult.text.trim()
      const looksJson =
        (contentType?.toLowerCase().includes("json") ?? false) ||
        trimmed.startsWith("{") ||
        trimmed.startsWith("[")
      if (looksJson && trimmed.length > 0) {
        const parsed = parseJsonBody(trimmed)
        if (parsed.ok) parsedPayload = parsed.value
      }
      formatted = formatGenericWebhookEvent(
        bodyResult.text,
        contentType,
        req.headers.get("x-webhook-event")?.trim() || null,
        webhook.provider === "generic" ? undefined : meta.label,
      )
      break
    }

    default:
      return errorResponse("unsupported webhook provider", 400)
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
    return jsonResponse({ ok: true, ignored: "event_filtered" })
  }

  if (!matchesWebhookPayloadFilter(parsedPayload, webhook.payloadFilter)) {
    await queries.communityBotWebhook.createBotWebhookDelivery(db, {
      webhookId: webhook.id,
      ownerUserId: webhook.ownerUserId,
      botUserId: webhook.botUserId,
      externalDeliveryId,
      eventType: formatted.eventType,
      summary: formatted.summary,
      promptText: "",
      status: "ignored",
      lastError: "payload_filtered",
    })
    return jsonResponse({ ok: true, ignored: "payload_filtered" })
  }

  if (webhook.coalesce) {
    const coalesceKey = resolveWebhookCoalesceKey(
      parsedPayload,
      formatted.eventType,
      webhook.coalesce.keyPath,
    )
    const keyHash = (await hashBotWebhookToken(coalesceKey)).slice(0, 32)
    const coalesceLimit = await checkRateLimit(
      env,
      "webhook:coalesce",
      `${webhook.id}:${keyHash}`,
      { windowMs: webhook.coalesce.windowSec * 1000 },
    )
    if (!coalesceLimit.allowed) {
      return jsonResponse({
        ok: true,
        ignored: "coalesced",
        retryAfterSec: coalesceLimit.retryAfterSec,
      })
    }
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
    return jsonResponse({ ok: true, duplicate: true, deliveryId: delivery.id })
  }

  return respondWithWebhookDispatch(db, env, executionContext, delivery, inserted)
}
