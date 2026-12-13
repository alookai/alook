import { constantTimeStringEqual } from "./bot-webhook-crypto"
import {
  asNumber,
  asString,
  extFromContentType,
  isRecord,
  readBoundedResponseBytes,
  type ApiCloudImReplyTarget,
  type ApiParsedInboundImMedia,
  type ApiParsedInboundImMessage,
} from "./bot-im-shared"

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
  target: Extract<ApiCloudImReplyTarget, { platform: "telegram" }>,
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
