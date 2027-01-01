import { constantTimeStringEqual } from "../bot-webhook-crypto"
import {
  asNumber,
  asString,
  extFromContentType,
  isRecord,
  readBoundedResponseBytes,
  type ApiParsedInboundImMedia,
  type ApiParsedInboundImMessage,
} from "./bot-im-shared"

export function verifyTelegramSecretToken(headerValue: string | null, expectedSecret: string): boolean {
  const provided = headerValue?.trim() ?? ""
  if (!provided) return false
  return constantTimeStringEqual(provided, expectedSecret)
}

export async function telegramApiCall<
  T extends { ok?: boolean; description?: string; error_code?: number },
>(
  botToken: string,
  method: string,
  init: RequestInit | undefined,
  label: string,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; json: T } | { ok: false; error: string; status: number; errorCode?: number }> {
  const res = await fetchImpl(
    `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`,
    init,
  )
  const json = (await res.json().catch(() => null)) as T | null
  if (!res.ok || !json?.ok) {
    return {
      ok: false,
      error: json?.description || `Telegram ${label} failed (${res.status})`,
      status: res.status,
      ...(typeof json?.error_code === "number" ? { errorCode: json.error_code } : {}),
    }
  }
  return { ok: true, json }
}

export function parseTelegramInboundUpdate(
  payload: unknown,
  botUsername?: string | null,
): { kind: "message"; message: ApiParsedInboundImMessage } | { kind: "ignore"; reason: string } {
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
  const media: ApiParsedInboundImMedia[] = []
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

  const forwarded = extractTelegramForwarded(msg)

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
      ...(forwarded ? { forwarded } : {}),
      replyTarget: {
        platform: "telegram",
        chatId,
        ...(messageId !== undefined ? { replyToMessageId: messageId } : {}),
        ...(messageThreadId !== undefined ? { messageThreadId } : {}),
      },
    },
  }
}

function formatTelegramUnixIso(value: unknown): string | null {
  const sec = asNumber(value)
  return sec !== null && sec > 0 ? new Date(sec * 1000).toISOString() : null
}

function formatTelegramUserLabel(user: unknown): string | null {
  if (!isRecord(user)) return null
  const fullName = [asString(user.first_name), asString(user.last_name)].filter(Boolean).join(" ")
  const username = asString(user.username)
  if (fullName && username) return `${fullName} (@${username})`
  if (fullName) return fullName
  if (username) return `@${username}`
  const idNum = asNumber(user.id)
  const id = idNum !== null ? String(idNum) : asString(user.id)
  return id ? `user:${id}` : null
}

function formatTelegramChatLabel(
  chat: unknown,
  prefix: "chat" | "channel",
  signature?: string | null,
): string | null {
  const obj = isRecord(chat) ? chat : null
  const title = asString(obj?.title)
  const username = asString(obj?.username)
  const idNum = asNumber(obj?.id)
  const id = idNum !== null ? String(idNum) : asString(obj?.id)
  const base = title ?? (username ? `@${username}` : id ? `${prefix}:${id}` : null)
  if (base && signature) return `${base} (${signature})`
  return base ?? signature ?? null
}

function extractTelegramForwarded(
  msg: Record<string, unknown>,
): ApiParsedInboundImMessage["forwarded"] {
  if (isRecord(msg.forward_origin)) {
    const origin = msg.forward_origin
    const type = asString(origin.type)
    const originalDate = formatTelegramUnixIso(origin.date)
    const sig = asString(origin.author_signature)
    let originType: NonNullable<ApiParsedInboundImMessage["forwarded"]>["originType"] = "unknown"
    let from: string | null = null
    if (type === "user") {
      originType = "user"
      from = formatTelegramUserLabel(origin.sender_user)
    } else if (type === "hidden_user") {
      originType = "hidden_user"
      from = asString(origin.sender_user_name)
    } else if (type === "chat") {
      originType = "chat"
      from = formatTelegramChatLabel(origin.sender_chat, "chat", sig)
    } else if (type === "channel") {
      originType = "channel"
      from = formatTelegramChatLabel(origin.chat, "channel", sig)
    }
    return {
      originType,
      ...(from ? { from } : {}),
      ...(originalDate ? { originalDate } : {}),
    }
  }

  const originalDate = formatTelegramUnixIso(msg.forward_date)
  if (isRecord(msg.forward_from)) {
    const from = formatTelegramUserLabel(msg.forward_from)
    return {
      originType: "user",
      ...(from ? { from } : {}),
      ...(originalDate ? { originalDate } : {}),
    }
  }
  if (isRecord(msg.forward_from_chat)) {
    const isChannel = asString(msg.forward_from_chat.type) === "channel"
    const originType = isChannel ? "channel" : "chat"
    const from = formatTelegramChatLabel(msg.forward_from_chat, originType, asString(msg.forward_signature))
    return {
      originType,
      ...(from ? { from } : {}),
      ...(originalDate ? { originalDate } : {}),
    }
  }
  const hiddenName = asString(msg.forward_sender_name)
  if (hiddenName) {
    return {
      originType: "hidden_user",
      from: hiddenName,
      ...(originalDate ? { originalDate } : {}),
    }
  }
  if (originalDate || msg.is_automatic_forward === true) {
    return {
      originType: "unknown",
      ...(originalDate ? { originalDate } : {}),
    }
  }
  return undefined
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
      await fileRes.body?.cancel().catch(() => undefined)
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
