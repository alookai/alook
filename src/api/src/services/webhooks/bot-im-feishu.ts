import type { BotImFeishuRegion } from "@alook/shared"
import type { ApiEnv } from "../../types"
import { feishuApiBase, getFeishuTenantAccessToken } from "../bot-external-send"
import {
  base64ToBytes,
  bytesToHex,
  constantTimeStringEqual,
  isTimestampWithinTolerance,
} from "../bot-webhook-crypto"
import {
  asString,
  isRecord,
  readBoundedResponseBytes,
  type ApiParsedInboundImMedia,
  type ApiParsedInboundImMessage,
} from "./bot-im-shared"

export async function verifyFeishuSignature(
  timestamp: string | null,
  nonce: string | null,
  encryptKey: string,
  rawBody: string,
  signature: string | null,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!timestamp || !nonce || !signature || !/^\d+$/.test(timestamp)) return false
  const tsSec = Number.parseInt(timestamp, 10)
  if (!isTimestampWithinTolerance(tsSec, nowMs)) return false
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
  | { kind: "message"; message: ApiParsedInboundImMessage }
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
  const media: ApiParsedInboundImMedia[] = []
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

async function withFeishuTenantToken<T>(
  env: Pick<ApiEnv, "CACHE_KV">,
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

export async function downloadFeishuMedia(
  env: Pick<ApiEnv, "CACHE_KV">,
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
        await res.body?.cancel().catch(() => undefined)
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
