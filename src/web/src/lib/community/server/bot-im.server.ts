import { nanoid } from "nanoid"
import {
  IM_REPLY_REF_PREFIX,
  createLogger,
  type BotImConfig,
  type BotImFeishuRegion,
  type BotImProvider,
  type ImConfigSyncCommand,
  type ImQrStartCommand,
  type ImStatusFrame,
} from "@alook/shared"
import { wsDoFetch } from "@/lib/broadcast"
import { decryptBotWebhookSecret, encryptBotWebhookSecret } from "./bot-webhook.server"

const log = createLogger({ service: "community-bot-im" })

export type OutboundImCreds =
  | { platform: "telegram"; botToken: string }
  | {
      platform: "feishu"
      appId: string
      appSecret: string
      verificationToken?: string | null
      encryptKey?: string | null
    }
  | { platform: "slack"; botToken: string }

export type CloudImReplyTarget =
  | { platform: "telegram"; chatId: string; replyToMessageId?: number; messageThreadId?: number }
  | { platform: "feishu"; chatId: string; messageId?: string }
  | { platform: "slack"; channel: string; threadTs?: string }

export interface ImOutboundAttachment {
  bytes: Uint8Array
  filename: string
  contentType: string
  size: number
}

type ParsedInboundImMedia =
  | {
      platform: "telegram"
      kind: "image" | "file" | "audio" | "video"
      fileId: string
      filename: string
      contentType: string
      size: number | null
    }
  | {
      platform: "feishu"
      kind: "image" | "file" | "audio" | "video"
      messageId: string
      fileKey: string
      resourceType: "image" | "file"
      filename: string
      contentType: string
      size: number | null
    }
  | {
      platform: "slack"
      kind: "image" | "file" | "audio" | "video"
      downloadUrl: string
      filename: string
      contentType: string
      size: number | null
    }

export interface ParsedInboundImMessage {
  platform: "telegram" | "feishu" | "lark" | "slack"
  externalDeliveryId: string | null
  chatType: "dm" | "group"
  chatId: string
  chatName: string | null
  senderId: string
  senderLabel: string
  senderUsername: string | null
  text: string
  media: ParsedInboundImMedia[]
  mentioned: boolean
  timeIso: string
  replyTarget: CloudImReplyTarget
}

export function newImReplyRef(platform: BotImProvider): string {
  return `${IM_REPLY_REF_PREFIX[platform]}${nanoid(12)}`
}

export function newImPairingCode(): string {
  const bytes = new Uint32Array(1)
  crypto.getRandomValues(bytes)
  const code = 100_000 + (bytes[0]! % 900_000)
  return String(code)
}

export function matchesImPairingCode(rawText: string, expectedCode: string): boolean {
  const expected = expectedCode.trim()
  if (!/^\d{6}$/.test(expected)) return false
  // Strip optional leading platform @mention tokens (Telegram @bot, Slack <@U...>, Feishu @_user_1).
  const stripped = rawText
    .trim()
    .replace(/^(?:<@[A-Z0-9]+>|@[A-Za-z0-9_.-]+)\s+/i, "")
    .trim()
  const match = /^(?:(?:\/(?:pair|start)|pair)(?:\s+|:))?(\d{6})$/i.exec(stripped)
  if (!match || !match[1]) return false
  return constantTimeStringEqual(match[1], expected)
}

export async function encryptOutboundImCreds(env: Env, creds: OutboundImCreds): Promise<string> {
  return encryptBotWebhookSecret(env, JSON.stringify(creds))
}

export async function decryptOutboundImCreds(
  env: Env,
  encoded: string | null | undefined,
): Promise<OutboundImCreds | null> {
  if (!encoded) return null
  const raw = await decryptBotWebhookSecret(env, encoded)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as OutboundImCreds
    if (!parsed || typeof parsed !== "object" || typeof parsed.platform !== "string") return null
    return parsed
  } catch {
    return null
  }
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  if (ab.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i]! ^ bb[i]!
  }
  return diff === 0
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function base64ToBytes(encoded: string): Uint8Array | null {
  try {
    const bin = atob(encoded.trim())
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > maxBytes) return null
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    return buf.byteLength > 0 && buf.byteLength <= maxBytes ? buf : null
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  if (total === 0) return null
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function extFromContentType(contentType: string, fallback = "bin"): string {
  const norm = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  switch (norm) {
    case "image/jpeg": return "jpg"
    case "image/png": return "png"
    case "image/webp": return "webp"
    case "image/gif": return "gif"
    case "audio/ogg":
    case "audio/opus": return "ogg"
    case "audio/mpeg": return "mp3"
    case "audio/mp4": return "m4a"
    case "video/mp4": return "mp4"
    case "application/pdf": return "pdf"
    case "text/plain": return "txt"
    default: return fallback
  }
}

function isRasterImageMime(contentType: string): boolean {
  const norm = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  return (
    norm === "image/jpeg" ||
    norm === "image/png" ||
    norm === "image/webp" ||
    norm === "image/gif"
  )
}

export function isImSenderAllowed(
  config: BotImConfig,
  senderId: string,
  senderUsername?: string | null,
): boolean {
  if (config.accessPolicy === "anyone") return true
  const candidates = new Set<string>([senderId.trim().toLowerCase()])
  if (senderUsername && senderUsername.trim().length > 0) {
    const clean = senderUsername.trim().replace(/^@/, "").toLowerCase()
    candidates.add(clean)
    candidates.add(`@${clean}`)
  }
  for (const allowed of config.allowedSenders) {
    const norm = allowed.trim().toLowerCase()
    if (!norm) continue
    if (candidates.has(norm) || candidates.has(norm.replace(/^@/, ""))) {
      return true
    }
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Telegram                                                           */
/* ------------------------------------------------------------------ */

export function newTelegramSecretToken(): string {
  // Telegram secret_token allows [A-Za-z0-9_-]{1,256}.
  return `tg_${nanoid(32).replace(/[^A-Za-z0-9_-]/g, "x")}`
}

export function verifyTelegramSecretToken(headerValue: string | null, expectedSecret: string): boolean {
  const provided = headerValue?.trim() ?? ""
  if (!provided) return false
  return constantTimeStringEqual(provided, expectedSecret)
}

async function telegramApiCall<T extends { ok?: boolean; description?: string }>(
  botToken: string,
  method: string,
  init: RequestInit | undefined,
  label: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; json: T } | { ok: false; error: string }> {
  const res = await fetchImpl(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`,
    init,
  )
  const json = (await res.json().catch(() => null)) as T | null
  if (!res.ok || !json?.ok) {
    return { ok: false, error: json?.description || `Telegram ${label} failed (${res.status})` }
  }
  return { ok: true, json }
}

export async function registerTelegramWebhook(
  botToken: string,
  webhookUrl: string,
  secretToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; botUsername: string | null } | { ok: false; error: string }> {
  try {
    const me = await telegramApiCall<{ ok?: boolean; description?: string; result?: { username?: string } }>(
      botToken,
      "getMe",
      undefined,
      "getMe",
      fetchImpl,
    )
    if (!me.ok) return me
    const set = await telegramApiCall<{ ok?: boolean; description?: string }>(
      botToken,
      "setWebhook",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: secretToken,
          allowed_updates: ["message"],
        }),
      },
      "setWebhook",
      fetchImpl,
    )
    if (!set.ok) return set
    return { ok: true, botUsername: asString(me.json.result?.username) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Telegram API unreachable" }
  }
}

export async function deleteTelegramWebhook(
  botToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    await fetchImpl(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/deleteWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ drop_pending_updates: false }),
    })
  } catch {
    // Best-effort cleanup on trigger deletion.
  }
}

export function parseTelegramInboundUpdate(
  payload: unknown,
  botUsername?: string | null,
): { kind: "message"; message: ParsedInboundImMessage } | { kind: "ignore"; reason: string } {
  if (!isRecord(payload)) return { kind: "ignore", reason: "invalid_payload" }
  const updateId = asNumber(payload.update_id)
  const msg = isRecord(payload.message) ? payload.message : null
  if (!msg) return { kind: "ignore", reason: "unsupported_update" }

  const from = isRecord(msg.from) ? msg.from : null
  if (!from) return { kind: "ignore", reason: "missing_sender" }
  if (from.is_bot === true) return { kind: "ignore", reason: "bot_self_message" }

  const chat = isRecord(msg.chat) ? msg.chat : null
  if (!chat) return { kind: "ignore", reason: "missing_chat" }

  const rawText = typeof msg.text === "string"
    ? msg.text
    : typeof msg.caption === "string"
      ? msg.caption
      : ""
  const text = rawText.trim()
  const media: ParsedInboundImMedia[] = []
  const pushTgMedia = (
    item: unknown,
    spec: (obj: Record<string, unknown>) => {
      kind: "image" | "file" | "audio" | "video"
      filename: string
      contentType: string
    },
  ) => {
    if (!isRecord(item)) return
    const fileId = asString(item.file_id)
    if (!fileId) return
    media.push({ platform: "telegram", fileId, size: asNumber(item.file_size), ...spec(item) })
  }

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    pushTgMedia(msg.photo[msg.photo.length - 1], () => ({
      kind: "image",
      filename: "photo.jpg",
      contentType: "image/jpeg",
    }))
  }
  pushTgMedia(msg.document, (d) => {
    const contentType = asString(d.mime_type) ?? "application/octet-stream"
    return {
      kind: contentType.startsWith("image/") ? "image" : "file",
      filename: asString(d.file_name) ?? `document.${extFromContentType(contentType)}`,
      contentType,
    }
  })
  pushTgMedia(msg.voice, (v) => {
    const contentType = asString(v.mime_type) ?? "audio/ogg"
    return { kind: "audio", filename: `voice.${extFromContentType(contentType, "ogg")}`, contentType }
  })
  pushTgMedia(msg.audio, (a) => {
    const contentType = asString(a.mime_type) ?? "audio/mpeg"
    return {
      kind: "audio",
      filename: asString(a.file_name) ?? `audio.${extFromContentType(contentType, "mp3")}`,
      contentType,
    }
  })
  pushTgMedia(msg.video, (v) => {
    const contentType = asString(v.mime_type) ?? "video/mp4"
    return {
      kind: "video",
      filename: asString(v.file_name) ?? `video.${extFromContentType(contentType, "mp4")}`,
      contentType,
    }
  })
  pushTgMedia(msg.video_note, () => ({
    kind: "video",
    filename: "video_note.mp4",
    contentType: "video/mp4",
  }))
  pushTgMedia(msg.animation, (a) => {
    const contentType = asString(a.mime_type) ?? "video/mp4"
    return {
      kind: contentType.startsWith("image/") ? "image" : "video",
      filename: asString(a.file_name) ?? `animation.${extFromContentType(contentType, "mp4")}`,
      contentType,
    }
  })
  pushTgMedia(msg.sticker, (s) => {
    const isAnimated = s.is_animated === true || s.is_video === true
    return {
      kind: isAnimated ? "file" : "image",
      filename: isAnimated ? "sticker.webm" : "sticker.webp",
      contentType: isAnimated ? "video/webm" : "image/webp",
    }
  })

  if (!text && media.length === 0) return { kind: "ignore", reason: "non_text_message" }

  const senderIdNum = asNumber(from.id)
  const senderId = senderIdNum !== null ? String(senderIdNum) : asString(from.id)
  if (!senderId) return { kind: "ignore", reason: "missing_sender_id" }

  const chatIdNum = asNumber(chat.id)
  const chatId = chatIdNum !== null ? String(chatIdNum) : asString(chat.id)
  if (!chatId) return { kind: "ignore", reason: "missing_chat_id" }

  const senderUsername = asString(from.username)
  const fullName = [asString(from.first_name), asString(from.last_name)].filter(Boolean).join(" ")
  const senderLabel = fullName || (senderUsername ? `@${senderUsername}` : senderId)
  const chatTypeRaw = asString(chat.type)
  const chatType: "dm" | "group" = chatTypeRaw === "private" ? "dm" : "group"
  const chatName = chatType === "group" ? asString(chat.title) : null
  const messageId = asNumber(msg.message_id) ?? undefined
  const messageThreadId = asNumber(msg.message_thread_id) ?? undefined
  const dateSec = asNumber(msg.date)
  const timeIso = dateSec !== null ? new Date(dateSec * 1000).toISOString() : new Date().toISOString()

  let mentioned = chatType === "dm"
  if (chatType === "group") {
    const normBot = botUsername?.trim().replace(/^@/, "").toLowerCase()
    const entities = Array.isArray(msg.entities)
      ? msg.entities
      : Array.isArray(msg.caption_entities)
        ? msg.caption_entities
        : []
    if (normBot) {
      for (const entity of entities) {
        if (!isRecord(entity)) continue
        const etype = asString(entity.type)
        const offset = asNumber(entity.offset)
        const length = asNumber(entity.length)
        if (offset === null || length === null) continue
        if (etype === "mention") {
          // Entity offsets are relative to the untrimmed Telegram text/caption.
          const slice = rawText.slice(offset, offset + length).replace(/^@/, "").toLowerCase()
          if (slice === normBot) {
            mentioned = true
            break
          }
        } else if (etype === "bot_command") {
          const slice = rawText.slice(offset, offset + length).toLowerCase()
          const atIdx = slice.indexOf("@")
          if (atIdx !== -1 && slice.slice(atIdx + 1) === normBot) {
            mentioned = true
            break
          }
        }
      }
      if (!mentioned && isRecord(msg.reply_to_message)) {
        const replyFrom = isRecord(msg.reply_to_message.from) ? msg.reply_to_message.from : null
        const replyUsername = asString(replyFrom?.username)?.replace(/^@/, "").toLowerCase()
        if (replyUsername && replyUsername === normBot) {
          mentioned = true
        }
      }
    }
  }

  return {
    kind: "message",
    message: {
      platform: "telegram",
      externalDeliveryId: updateId !== null ? `tg_${updateId}` : messageId !== undefined ? `tg_m_${chatId}_${messageId}` : null,
      chatType,
      chatId,
      chatName,
      senderId,
      senderLabel,
      senderUsername,
      text,
      media,
      mentioned,
      timeIso,
      replyTarget: {
        platform: "telegram",
        chatId,
        ...(messageId !== undefined ? { replyToMessageId: messageId } : {}),
        ...(messageThreadId !== undefined ? { messageThreadId } : {}),
      },
    },
  }
}

export async function sendTelegramMessage(
  botToken: string,
  target: Extract<CloudImReplyTarget, { platform: "telegram" }>,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  try {
    const res = await telegramApiCall<{ ok?: boolean; description?: string; result?: { message_id?: number } }>(
      botToken,
      "sendMessage",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: target.chatId,
          text,
          ...(target.messageThreadId !== undefined
            ? { message_thread_id: target.messageThreadId }
            : {}),
          ...(target.replyToMessageId !== undefined
            ? { reply_to_message_id: target.replyToMessageId, allow_sending_without_reply: true }
            : {}),
        }),
      },
      "sendMessage",
      fetchImpl,
    )
    if (!res.ok) return res
    return {
      ok: true,
      messageId: res.json.result?.message_id !== undefined ? String(res.json.result.message_id) : null,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Telegram send failed" }
  }
}

export async function downloadTelegramMedia(
  botToken: string,
  fileId: string,
  maxBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; bytes: Uint8Array; filename: string | null; contentType: string | null } | { ok: false; error: string }> {
  try {
    const info = await telegramApiCall<{
      ok?: boolean
      description?: string
      result?: { file_path?: string; file_size?: number }
    }>(botToken, `getFile?file_id=${encodeURIComponent(fileId)}`, undefined, "getFile", fetchImpl)
    const filePath = info.ok ? asString(info.json.result?.file_path) : null
    if (!info.ok || !filePath) {
      return { ok: false, error: info.ok ? "Telegram getFile failed (200)" : info.error }
    }
    if (typeof info.json.result?.file_size === "number" && info.json.result.file_size > maxBytes) {
      return { ok: false, error: "Telegram file exceeds max attachment size" }
    }
    const cleanPath = filePath.replace(/^\/+/, "")
    const fileRes = await fetchImpl(
      `https://api.telegram.org/file/bot${encodeURIComponent(botToken)}/${cleanPath}`,
    )
    if (!fileRes.ok) {
      return { ok: false, error: `Telegram file download failed (${fileRes.status})` }
    }
    const bytes = await readBoundedResponseBytes(fileRes, maxBytes)
    if (!bytes) {
      return { ok: false, error: "Telegram file empty or exceeds max size" }
    }
    return {
      ok: true,
      bytes,
      filename: cleanPath.split("/").pop() || null,
      contentType: fileRes.headers.get("content-type"),
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Telegram media download failed" }
  }
}

export async function sendTelegramAttachments(
  botToken: string,
  target: Extract<CloudImReplyTarget, { platform: "telegram" }>,
  text: string,
  attachments: readonly ImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  let lastMessageId: string | null = null
  let remainingCaption = text.trim()

  // Telegram media captions cap at 1024 chars; send long text separately first.
  if (remainingCaption.length > 1024) {
    const textRes = await sendTelegramMessage(botToken, target, remainingCaption, fetchImpl)
    if (!textRes.ok) return textRes
    lastMessageId = textRes.messageId
    remainingCaption = ""
  }

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!
    const mime = att.contentType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream"
    let method = "sendDocument"
    let field = "document"
    if (mime === "image/jpeg" || mime === "image/png" || mime === "image/webp") {
      method = "sendPhoto"
      field = "photo"
    } else if (mime === "image/gif") {
      method = "sendAnimation"
      field = "animation"
    } else if (mime === "audio/ogg" || mime === "audio/opus") {
      method = "sendVoice"
      field = "voice"
    } else if (mime.startsWith("audio/")) {
      method = "sendAudio"
      field = "audio"
    } else if (mime.startsWith("video/")) {
      method = "sendVideo"
      field = "video"
    }

    const form = new FormData()
    form.set("chat_id", target.chatId)
    if (target.messageThreadId !== undefined) {
      form.set("message_thread_id", String(target.messageThreadId))
    }
    if (target.replyToMessageId !== undefined && i === 0) {
      form.set("reply_to_message_id", String(target.replyToMessageId))
      form.set("allow_sending_without_reply", "true")
    }
    if (remainingCaption && i === 0) {
      form.set("caption", remainingCaption)
      remainingCaption = ""
    }
    form.set(field, new Blob([toArrayBuffer(att.bytes)], { type: mime }), att.filename)

    try {
      const res = await telegramApiCall<{ ok?: boolean; description?: string; result?: { message_id?: number } }>(
        botToken,
        method,
        { method: "POST", body: form },
        method,
        fetchImpl,
      )
      if (!res.ok) return res
      if (res.json.result?.message_id !== undefined) {
        lastMessageId = String(res.json.result.message_id)
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : `Telegram ${method} failed` }
    }
  }

  return { ok: true, messageId: lastMessageId }
}

/* ------------------------------------------------------------------ */
/* Feishu / Lark                                                      */
/* ------------------------------------------------------------------ */

function feishuApiBase(region: BotImFeishuRegion): string {
  return region === "global" ? "https://open.larksuite.com" : "https://open.feishu.cn"
}

export async function verifyFeishuSignature(
  timestamp: string | null,
  nonce: string | null,
  encryptKey: string,
  rawBody: string,
  signature: string | null,
): Promise<boolean> {
  if (!timestamp || !nonce || !signature) return false
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${timestamp}${nonce}${encryptKey}${rawBody}`),
  )
  return constantTimeStringEqual(bytesToHex(new Uint8Array(digest)), signature.trim().toLowerCase())
}

export async function decryptFeishuPayload(
  encryptKey: string,
  encryptedBase64: string,
): Promise<string | null> {
  const raw = base64ToBytes(encryptedBase64)
  if (!raw || raw.length <= 16) return null
  try {
    const keyHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(encryptKey))
    const key = await crypto.subtle.importKey("raw", keyHash, { name: "AES-CBC" }, false, ["decrypt"])
    const iv = raw.slice(0, 16)
    const ciphertext = raw.slice(16)
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    )
    return new TextDecoder().decode(decrypted)
  } catch {
    return null
  }
}

export function parseFeishuInboundEvent(
  payload: unknown,
  expectedVerificationToken?: string | null,
):
  | { kind: "url_verification"; challenge: string }
  | { kind: "message"; message: ParsedInboundImMessage }
  | { kind: "unauthorized"; reason: string }
  | { kind: "ignore"; reason: string } {
  if (!isRecord(payload)) return { kind: "ignore", reason: "invalid_payload" }

  const header = isRecord(payload.header) ? payload.header : null
  const token = asString(payload.token) ?? asString(header?.token)
  if (expectedVerificationToken && (!token || !constantTimeStringEqual(token, expectedVerificationToken))) {
    return { kind: "unauthorized", reason: "invalid_verification_token" }
  }

  if (asString(payload.type) === "url_verification") {
    const challenge = asString(payload.challenge)
    if (!challenge) return { kind: "ignore", reason: "missing_challenge" }
    return { kind: "url_verification", challenge }
  }

  const eventType = asString(header?.event_type)
  if (eventType !== "im.message.receive_v1") {
    return { kind: "ignore", reason: eventType ? `unsupported_${eventType}` : "unsupported_event" }
  }

  const event = isRecord(payload.event) ? payload.event : null
  if (!event) return { kind: "ignore", reason: "missing_event" }
  const sender = isRecord(event.sender) ? event.sender : null
  if (asString(sender?.sender_type) === "app") {
    return { kind: "ignore", reason: "bot_self_message" }
  }
  const senderIdObj = isRecord(sender?.sender_id) ? sender.sender_id : null
  const senderId =
    asString(senderIdObj?.open_id) ??
    asString(senderIdObj?.user_id) ??
    asString(senderIdObj?.union_id)
  if (!senderId) return { kind: "ignore", reason: "missing_sender_id" }

  const message = isRecord(event.message) ? event.message : null
  if (!message) return { kind: "ignore", reason: "missing_message" }
  const chatId = asString(message.chat_id)
  if (!chatId) return { kind: "ignore", reason: "missing_chat_id" }
  const messageId = asString(message.message_id)
  const chatTypeRaw = asString(message.chat_type)
  const chatType: "dm" | "group" = chatTypeRaw === "p2p" ? "dm" : "group"

  const messageType = asString(message.message_type) ?? "text"
  const rawContent = asString(message.content)
  let text = ""
  const media: ParsedInboundImMedia[] = []
  const pushFeishuMedia = (
    kind: "image" | "file" | "audio" | "video",
    fileKey: string | null,
    resourceType: "image" | "file",
    filename: string,
    contentType: string,
  ) => {
    if (!messageId || !fileKey) return
    media.push({ platform: "feishu", kind, messageId, fileKey, resourceType, filename, contentType, size: null })
  }
  if (rawContent) {
    try {
      const parsedContent = JSON.parse(rawContent) as unknown
      if (isRecord(parsedContent)) {
        if (messageType === "text") {
          text = asString(parsedContent.text) ?? ""
        } else if (messageType === "image") {
          pushFeishuMedia("image", asString(parsedContent.image_key), "image", "image.png", "image/png")
        } else if (messageType === "file") {
          pushFeishuMedia("file", asString(parsedContent.file_key), "file", asString(parsedContent.file_name) ?? "file.bin", "application/octet-stream")
        } else if (messageType === "audio") {
          pushFeishuMedia("audio", asString(parsedContent.file_key), "file", "voice.opus", "audio/ogg")
        } else if (messageType === "media") {
          pushFeishuMedia("video", asString(parsedContent.file_key), "file", asString(parsedContent.file_name) ?? "video.mp4", "video/mp4")
        } else if (messageType === "post") {
          // Feishu `post` messages may be flat `{ title, content: [...] }` or locale-wrapped
          // `{ zh_cn: { title, content: [...] }, en_us: ... }`.
          let postObj: Record<string, unknown> = parsedContent
          if (!Array.isArray(parsedContent.content)) {
            const localeCandidate =
              (isRecord(parsedContent.zh_cn) ? parsedContent.zh_cn : null) ??
              (isRecord(parsedContent.en_us) ? parsedContent.en_us : null) ??
              (isRecord(parsedContent.ja_jp) ? parsedContent.ja_jp : null) ??
              Object.values(parsedContent).find((v) => isRecord(v) && Array.isArray(v.content))
            if (isRecord(localeCandidate)) {
              postObj = localeCandidate
            }
          }
          const textParts: string[] = []
          const title = asString(postObj.title)
          if (title) textParts.push(title)
          const rows = Array.isArray(postObj.content) ? postObj.content : []
          for (const row of rows) {
            if (!Array.isArray(row)) continue
            const lineParts: string[] = []
            for (const node of row) {
              if (!isRecord(node)) continue
              const tag = asString(node.tag)
              if (tag === "text" || tag === "md") {
                const piece = asString(node.text)
                if (piece) lineParts.push(piece)
              } else if (tag === "a") {
                const label = asString(node.text)
                const href = asString(node.href)
                if (label && href) lineParts.push(`${label} (${href})`)
                else if (label || href) lineParts.push(label ?? href!)
              } else if (tag === "at") {
                const name = asString(node.user_name) ?? asString(node.user_id)
                if (name) lineParts.push(`@${name}`)
              } else if (tag === "img") {
                pushFeishuMedia("image", asString(node.image_key), "image", "image.png", "image/png")
              }
            }
            if (lineParts.length > 0) textParts.push(lineParts.join(" "))
          }
          text = textParts.join("\n").trim()
        } else {
          text = asString(parsedContent.text) ?? ""
        }
      }
    } catch {
      text = rawContent
    }
  }
  if (!text && media.length === 0) return { kind: "ignore", reason: "non_text_message" }

  const mentions = Array.isArray(message.mentions) ? message.mentions : []
  const mentioned = chatType === "dm" || mentions.length > 0
  const createTimeMs = Number.parseInt(asString(message.create_time) ?? "", 10)
  const timeIso = Number.isFinite(createTimeMs) && createTimeMs > 0
    ? new Date(createTimeMs).toISOString()
    : new Date().toISOString()

  return {
    kind: "message",
    message: {
      platform: "feishu",
      externalDeliveryId: asString(header?.event_id) ?? (messageId ? `fs_${messageId}` : null),
      chatType,
      chatId,
      chatName: chatType === "group" ? chatId : null,
      senderId,
      senderLabel: senderId,
      senderUsername: null,
      text,
      media,
      mentioned,
      timeIso,
      replyTarget: {
        platform: "feishu",
        chatId,
        ...(messageId ? { messageId } : {}),
      },
    },
  }
}

const FEISHU_INVALID_TOKEN_CODES = new Set([99991663, 99991661, 99991664, 99991668])
const FEISHU_REPLY_UNAVAILABLE_CODES = new Set([230002, 230011, 231003])

async function getFeishuTenantAccessToken(
  env: Env,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  fetchImpl: typeof fetch = fetch,
  forceRefresh = false,
): Promise<{ ok: true; token: string } | { ok: false; error: string }> {
  const kvKey = `im:feishu:tat:${triggerId}:${region}`
  if (!forceRefresh) {
    try {
      const cached = await env.CACHE_KV?.get(kvKey)
      if (cached) return { ok: true, token: cached }
    } catch {
      // Ignore KV cache read error and fetch live token.
    }
  } else {
    try {
      await env.CACHE_KV?.delete(kvKey)
    } catch {
      // Best-effort KV cache invalidation.
    }
  }

  try {
    const base = feishuApiBase(region)
    const res = await fetchImpl(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    })
    const json = (await res.json().catch(() => null)) as {
      code?: number
      msg?: string
      tenant_access_token?: string
      expire?: number
    } | null
    if (!res.ok || !json || json.code !== 0 || !json.tenant_access_token) {
      return { ok: false, error: json?.msg || `Feishu auth failed (${res.status})` }
    }
    const ttl = Math.max(60, (json.expire ?? 7200) - 300)
    try {
      await env.CACHE_KV?.put(kvKey, json.tenant_access_token, { expirationTtl: ttl })
    } catch {
      // Best-effort KV cache write.
    }
    return { ok: true, token: json.tenant_access_token }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Feishu auth unreachable" }
  }
}

async function withFeishuTenantToken<T>(
  env: Env,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  fetchImpl: typeof fetch,
  fallbackError: string,
  unreachableError: string,
  run: (base: string, token: string) => Promise<({ ok: true } & T) | { ok: false; error: string; tokenExpired?: boolean }>,
): Promise<({ ok: true } & T) | { ok: false; error: string }> {
  const base = feishuApiBase(region)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const tokenResult = await getFeishuTenantAccessToken(
      env,
      triggerId,
      region,
      appId,
      appSecret,
      fetchImpl,
      attempt > 0,
    )
    if (!tokenResult.ok) return tokenResult
    try {
      const result = await run(base, tokenResult.token)
      if (!result.ok && attempt === 0 && result.tokenExpired) continue
      return result.ok ? result : { ok: false, error: result.error }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : unreachableError }
    }
  }
  return { ok: false, error: fallbackError }
}

export async function sendFeishuMessage(
  env: Env,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  target: Extract<CloudImReplyTarget, { platform: "feishu" }>,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  return withFeishuTenantToken(
    env,
    triggerId,
    region,
    appId,
    appSecret,
    fetchImpl,
    "Feishu send failed",
    "Feishu send unreachable",
    (base, token) => sendFeishuTypedMessage(base, token, target, "text", { text }, fetchImpl),
  )
}

export async function downloadFeishuMedia(
  env: Env,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  messageId: string,
  fileKey: string,
  resourceType: "image" | "file",
  maxBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; bytes: Uint8Array; contentType: string | null } | { ok: false; error: string }> {
  return withFeishuTenantToken<{ bytes: Uint8Array; contentType: string | null }>(
    env,
    triggerId,
    region,
    appId,
    appSecret,
    fetchImpl,
    "Feishu media download failed",
    "Feishu media download unreachable",
    async (base, token) => {
      const res = await fetchImpl(
        `${base}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${resourceType}`,
        { method: "GET", headers: { authorization: `Bearer ${token}` } },
      )
      if (!res.ok) {
        return {
          ok: false,
          error: `Feishu media download failed (${res.status})`,
          tokenExpired: res.status === 401,
        }
      }
      const bytes = await readBoundedResponseBytes(res, maxBytes)
      if (!bytes) return { ok: false, error: "Feishu media empty or exceeds max size" }
      return { ok: true, bytes, contentType: res.headers.get("content-type") }
    },
  )
}

function mapFeishuFileType(filename: string, contentType: string): string {
  const ext = filename.includes(".") ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase() : ""
  if (ext === "opus" || contentType.includes("opus") || contentType === "audio/ogg") return "opus"
  if (ext === "mp4" || contentType === "video/mp4") return "mp4"
  if (ext === "pdf" || contentType === "application/pdf") return "pdf"
  if (ext === "doc" || ext === "docx") return "doc"
  if (ext === "xls" || ext === "xlsx") return "xls"
  if (ext === "ppt" || ext === "pptx") return "ppt"
  return "stream"
}

async function sendFeishuTypedMessage(
  base: string,
  token: string,
  target: Extract<CloudImReplyTarget, { platform: "feishu" }>,
  msgType: string,
  content: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string; tokenExpired?: boolean }> {
  const postOnce = async (useReply: boolean) => {
    const url = useReply && target.messageId
      ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`
      : `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`
    const body = useReply && target.messageId
      ? { msg_type: msgType, content: JSON.stringify(content) }
      : { receive_id: target.chatId, msg_type: msgType, content: JSON.stringify(content) }
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    })
    const json = (await res.json().catch(() => null)) as {
      code?: number
      msg?: string
      data?: { message_id?: string }
    } | null
    return { res, json }
  }

  let { res, json } = await postOnce(Boolean(target.messageId))
  if (
    target.messageId &&
    (!res.ok || !json || json.code !== 0) &&
    json?.code !== undefined &&
    FEISHU_REPLY_UNAVAILABLE_CODES.has(json.code)
  ) {
    ;({ res, json } = await postOnce(false))
  }
  if (!res.ok || !json || json.code !== 0) {
    const tokenExpired =
      res.status === 401 ||
      (json?.code !== undefined && FEISHU_INVALID_TOKEN_CODES.has(json.code))
    return {
      ok: false,
      error: json?.msg || `Feishu send failed (${res.status})`,
      tokenExpired,
    }
  }
  return { ok: true, messageId: asString(json.data?.message_id) }
}

export async function sendFeishuAttachments(
  env: Env,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  target: Extract<CloudImReplyTarget, { platform: "feishu" }>,
  text: string,
  attachments: readonly ImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const tokenResult = await getFeishuTenantAccessToken(
    env,
    triggerId,
    region,
    appId,
    appSecret,
    fetchImpl,
  )
  if (!tokenResult.ok) return tokenResult
  const base = feishuApiBase(region)
  let lastMessageId: string | null = null

  if (text.trim()) {
    const textRes = await sendFeishuTypedMessage(
      base,
      tokenResult.token,
      target,
      "text",
      { text: text.trim() },
      fetchImpl,
    )
    if (!textRes.ok) return textRes
    lastMessageId = textRes.messageId
  }

  for (const att of attachments) {
    try {
      const isImage = isRasterImageMime(att.contentType)
      const fileType = isImage ? null : mapFeishuFileType(att.filename, att.contentType)
      const form = new FormData()
      const blob = new Blob([toArrayBuffer(att.bytes)], { type: att.contentType })
      if (isImage) {
        form.set("image_type", "message")
        form.set("image", blob, att.filename)
      } else {
        form.set("file_type", fileType!)
        form.set("file_name", att.filename)
        form.set("file", blob, att.filename)
      }
      const upRes = await fetchImpl(`${base}/open-apis/im/v1/${isImage ? "images" : "files"}`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenResult.token}` },
        body: form,
      })
      const upJson = (await upRes.json().catch(() => null)) as {
        code?: number
        msg?: string
        data?: { image_key?: string; file_key?: string }
      } | null
      const keyField = isImage ? "image_key" : "file_key"
      const mediaKey = asString(upJson?.data?.[keyField])
      if (!upRes.ok || !upJson || upJson.code !== 0 || !mediaKey) {
        return {
          ok: false,
          error: upJson?.msg || `Feishu ${isImage ? "image" : "file"} upload failed (${upRes.status})`,
        }
      }
      const msgType = isImage
        ? "image"
        : fileType === "opus"
          ? "audio"
          : fileType === "mp4"
            ? "media"
            : "file"
      const sent = await sendFeishuTypedMessage(
        base,
        tokenResult.token,
        target,
        msgType,
        { [keyField]: mediaKey },
        fetchImpl,
      )
      if (!sent.ok) return sent
      lastMessageId = sent.messageId
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Feishu attachment send failed" }
    }
  }

  return { ok: true, messageId: lastMessageId }
}

/* ------------------------------------------------------------------ */
/* Slack                                                              */
/* ------------------------------------------------------------------ */

export function parseSlackInboundImEvent(
  payload: unknown,
):
  | { kind: "url_verification"; challenge: string }
  | { kind: "message"; message: ParsedInboundImMessage }
  | { kind: "ignore"; reason: string } {
  if (!isRecord(payload)) return { kind: "ignore", reason: "invalid_payload" }
  const outerType = asString(payload.type)
  if (outerType === "url_verification") {
    const challenge = asString(payload.challenge)
    if (!challenge) return { kind: "ignore", reason: "missing_challenge" }
    return { kind: "url_verification", challenge }
  }
  if (outerType !== "event_callback") {
    return { kind: "ignore", reason: outerType ? `unsupported_${outerType}` : "unsupported_type" }
  }

  const event = isRecord(payload.event) ? payload.event : null
  if (!event) return { kind: "ignore", reason: "missing_event" }
  const eventType = asString(event.type)
  if (eventType !== "app_mention" && eventType !== "message") {
    return { kind: "ignore", reason: `unsupported_${eventType ?? "event"}` }
  }

  // Drop bot-own messages and non-chat system subtypes (channel_join, topic, edits, etc.)
  // while allowing ordinary messages, file shares, and thread broadcasts.
  const subtype = asString(event.subtype)
  if (
    event.bot_id ||
    (subtype !== null && subtype !== "file_share" && subtype !== "thread_broadcast")
  ) {
    return { kind: "ignore", reason: "bot_self_message" }
  }

  const senderId = asString(event.user)
  const channel = asString(event.channel)
  const text = asString(event.text) ?? ""
  const media: ParsedInboundImMedia[] = []
  if (Array.isArray(event.files)) {
    for (const rawFile of event.files) {
      if (!isRecord(rawFile)) continue
      const downloadUrl =
        asString(rawFile.url_private_download) ?? asString(rawFile.url_private)
      if (!downloadUrl) continue
      const contentType = asString(rawFile.mimetype) ?? "application/octet-stream"
      const filename =
        asString(rawFile.name) ??
        asString(rawFile.title) ??
        `file.${extFromContentType(contentType)}`
      const kind: "image" | "file" | "audio" | "video" = contentType.startsWith("image/")
        ? "image"
        : contentType.startsWith("audio/")
          ? "audio"
          : contentType.startsWith("video/")
            ? "video"
            : "file"
      media.push({
        platform: "slack",
        kind,
        downloadUrl,
        filename,
        contentType,
        size: asNumber(rawFile.size),
      })
    }
  }
  if (!senderId || !channel || (!text && media.length === 0)) {
    return { kind: "ignore", reason: "missing_fields" }
  }

  const channelType = asString(event.channel_type)
  const chatType: "dm" | "group" = channelType === "im" || channel.startsWith("D") ? "dm" : "group"
  const mentioned = chatType === "dm" || eventType === "app_mention"
  const eventTs = asString(event.ts)
  // In DMs, only thread when the user already replied inside a thread; in channels/groups,
  // default to threading replies under the triggering message.
  const threadTs = chatType === "dm"
    ? (asString(event.thread_ts) ?? undefined)
    : (asString(event.thread_ts) ?? eventTs ?? undefined)
  const tsSec = Number.parseFloat(eventTs ?? "")
  const timeIso = Number.isFinite(tsSec) && tsSec > 0
    ? new Date(Math.floor(tsSec * 1000)).toISOString()
    : new Date().toISOString()

  return {
    kind: "message",
    message: {
      platform: "slack",
      // Key by channel+ts so paired Slack `app_mention` + `message` callbacks deduplicate cleanly.
      externalDeliveryId: eventTs ? `sl_${channel}_${eventTs}` : asString(payload.event_id),
      chatType,
      chatId: channel,
      chatName: chatType === "group" ? channel : null,
      senderId,
      senderLabel: senderId,
      senderUsername: null,
      text,
      media,
      mentioned,
      timeIso,
      replyTarget: {
        platform: "slack",
        channel,
        ...(threadTs ? { threadTs } : {}),
      },
    },
  }
}

export async function sendSlackMessage(
  botToken: string,
  target: Extract<CloudImReplyTarget, { platform: "slack" }>,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  try {
    const res = await fetchImpl("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${botToken}`,
      },
      body: JSON.stringify({
        channel: target.channel,
        text,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
      }),
    })
    const json = (await res.json().catch(() => null)) as {
      ok?: boolean
      error?: string
      ts?: string
    } | null
    if (!res.ok || !json?.ok) {
      return { ok: false, error: json?.error || `Slack chat.postMessage failed (${res.status})` }
    }
    return { ok: true, messageId: asString(json.ts) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Slack API unreachable" }
  }
}

function isAllowedSlackDownloadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:") return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === "files.slack.com" ||
      host.endsWith(".slack.com") ||
      host.endsWith(".slack-files.com") ||
      host.endsWith(".slack-edge.com")
    )
  } catch {
    return false
  }
}

export async function downloadSlackMedia(
  botToken: string,
  downloadUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; bytes: Uint8Array; contentType: string | null } | { ok: false; error: string }> {
  if (!isAllowedSlackDownloadUrl(downloadUrl)) {
    return { ok: false, error: "Blocked non-Slack media download URL" }
  }
  try {
    let currentUrl = downloadUrl
    let res: Response | null = null
    for (let hops = 0; hops < 3; hops++) {
      res = await fetchImpl(currentUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${botToken}` },
        redirect: "manual",
      })
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location")
        if (!location) return { ok: false, error: "Slack redirect missing location" }
        const resolved = new URL(location, currentUrl).toString()
        if (!isAllowedSlackDownloadUrl(resolved)) {
          return { ok: false, error: "Blocked non-Slack redirect URL" }
        }
        currentUrl = resolved
        continue
      }
      break
    }
    if (!res || !res.ok) {
      return { ok: false, error: `Slack file download failed (${res?.status ?? 0})` }
    }
    const bytes = await readBoundedResponseBytes(res, maxBytes)
    if (!bytes) {
      return { ok: false, error: "Slack file empty or exceeds max size" }
    }
    return { ok: true, bytes, contentType: res.headers.get("content-type") }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Slack media download failed" }
  }
}

export async function sendSlackAttachments(
  botToken: string,
  target: Extract<CloudImReplyTarget, { platform: "slack" }>,
  text: string,
  attachments: readonly ImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const uploaded: Array<{ id: string; title: string }> = []
  try {
    for (const att of attachments) {
      const params = new URLSearchParams({
        filename: att.filename,
        length: String(att.bytes.byteLength),
      })
      const urlRes = await fetchImpl("https://slack.com/api/files.getUploadURLExternal", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Bearer ${botToken}`,
        },
        body: params.toString(),
      })
      const urlJson = (await urlRes.json().catch(() => null)) as {
        ok?: boolean
        error?: string
        upload_url?: string
        file_id?: string
      } | null
      if (!urlRes.ok || !urlJson?.ok || !urlJson.upload_url || !urlJson.file_id) {
        const errCode = urlJson?.error || `HTTP ${urlRes.status}`
        return {
          ok: false,
          error:
            errCode === "missing_scope"
              ? "Slack missing_scope (ensure files:write scope is granted)"
              : `Slack files.getUploadURLExternal failed: ${errCode}`,
        }
      }

      const putRes = await fetchImpl(urlJson.upload_url, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: toArrayBuffer(att.bytes),
      })
      if (!putRes.ok) {
        return { ok: false, error: `Slack upload_url transfer failed (${putRes.status})` }
      }
      uploaded.push({ id: urlJson.file_id, title: att.filename })
    }

    const completeRes = await fetchImpl("https://slack.com/api/files.completeUploadExternal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${botToken}`,
      },
      body: JSON.stringify({
        files: uploaded,
        channel_id: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        ...(text.trim() ? { initial_comment: text.trim() } : {}),
      }),
    })
    const completeJson = (await completeRes.json().catch(() => null)) as {
      ok?: boolean
      error?: string
      files?: Array<{ id?: string }>
    } | null
    if (!completeRes.ok || !completeJson?.ok) {
      return {
        ok: false,
        error: completeJson?.error || `Slack files.completeUploadExternal failed (${completeRes.status})`,
      }
    }
    return {
      ok: true,
      messageId: asString(completeJson.files?.[0]?.id) ?? uploaded[0]?.id ?? null,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Slack attachment upload failed" }
  }
}

/* ------------------------------------------------------------------ */
/* ws-do IM control-plane helpers                                     */
/* ------------------------------------------------------------------ */

async function wsDoImPost(
  env: Env,
  machineId: string,
  query: string,
  command: ImConfigSyncCommand | ImQrStartCommand,
): Promise<Response> {
  return wsDoFetch(
    env,
    `/community-machine/by-id/${encodeURIComponent(machineId)}/im${query}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(command),
    },
    { label: machineId, type: command.type },
  )
}

export async function pushImConfigSyncToMachine(
  env: Env,
  machineId: string,
  command: ImConfigSyncCommand,
): Promise<{ sent: number; unsupported: number }> {
  try {
    const res = await wsDoImPost(env, machineId, "", command)
    if (!res.ok) return { sent: 0, unsupported: 0 }
    const data = (await res.json()) as { sent?: number; unsupported?: number }
    return { sent: data.sent ?? 0, unsupported: data.unsupported ?? 0 }
  } catch (err) {
    log.warn("im:config_sync push failed", { machineId, err: String(err) })
    return { sent: 0, unsupported: 0 }
  }
}

export async function startImQrLoginOnMachine(
  env: Env,
  machineId: string,
  command: ImQrStartCommand,
): Promise<
  | { ok: true; frame: ImStatusFrame }
  | { ok: false; code: "machine_offline" | "unsupported" | "timeout" | "unavailable" }
> {
  try {
    const res = await wsDoImPost(env, machineId, "?wait=1", command)
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean
      code?: "machine_offline" | "unsupported" | "timeout"
      frame?: ImStatusFrame
    } | null
    if (res.ok && data?.ok && data.frame) {
      return { ok: true, frame: data.frame }
    }
    return { ok: false, code: data?.code ?? "unavailable" }
  } catch (err) {
    log.warn("im:qr_start push failed", { machineId, err: String(err) })
    return { ok: false, code: "unavailable" }
  }
}

export async function fetchImQrStatusFromMachine(
  env: Env,
  machineId: string,
  triggerId: string,
): Promise<{
  qrStatus: "idle" | "pending" | "scanned" | "confirmed" | "expired" | "error"
  sessionId: string | null
  qrUrl: string | null
  expiresAt: string | null
  botAccountLabel: string | null
  error: string | null
} | null> {
  try {
    const res = await wsDoFetch(
      env,
      `/community-machine/by-id/${encodeURIComponent(machineId)}/im-qr-status?triggerId=${encodeURIComponent(triggerId)}`,
      { method: "GET" },
      { label: machineId, type: "im:qr_status" },
    )
    if (!res.ok) return null
    const data = (await res.json().catch(() => null)) as {
      state?: {
        qrStatus: "idle" | "pending" | "scanned" | "confirmed" | "expired" | "error"
        sessionId: string | null
        qrUrl: string | null
        expiresAt: string | null
        botAccountLabel: string | null
        error: string | null
      } | null
    } | null
    return data?.state ?? null
  } catch {
    return null
  }
}
