import { nanoid } from "nanoid"
import {
  IM_REPLY_REF_PREFIX,
  type BotImConfig,
  type BotImProvider,
} from "@alook/shared"
import type { ApiEnv } from "../../types"
import {
  constantTimeStringEqual,
  decryptBotWebhookSecret,
} from "./bot-webhook-crypto"

export type ApiOutboundImCreds =
  | { platform: "telegram"; botToken: string }
  | {
      platform: "feishu"
      appId: string
      appSecret: string
      verificationToken?: string | null
      encryptKey?: string | null
    }
  | { platform: "slack"; botToken: string }

export type ApiCloudImReplyTarget =
  | { platform: "telegram"; chatId: string; replyToMessageId?: number; messageThreadId?: number }
  | { platform: "feishu"; chatId: string; messageId?: string }
  | { platform: "slack"; channel: string; threadTs?: string }

export type ApiParsedInboundImMedia =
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

export interface ApiParsedInboundImMessage {
  platform: "telegram" | "feishu" | "lark" | "slack"
  externalDeliveryId: string | null
  chatType: "dm" | "group"
  chatId: string
  chatName: string | null
  senderId: string
  senderLabel: string
  senderUsername: string | null
  text: string
  media: ApiParsedInboundImMedia[]
  mentioned: boolean
  timeIso: string
  replyTarget: ApiCloudImReplyTarget
}

export function newImReplyRef(platform: BotImProvider): string {
  return `${IM_REPLY_REF_PREFIX[platform]}${nanoid(12)}`
}

export function matchesImPairingCode(rawText: string, expectedCode: string): boolean {
  const expected = expectedCode.trim()
  if (!/^\d{6}$/.test(expected)) return false
  const stripped = rawText
    .trim()
    .replace(/^(?:<@[A-Z0-9]+>|@[A-Za-z0-9_.-]+)\s+/i, "")
    .trim()
  const match = /^(?:(?:\/(?:pair|start)|pair)(?:\s+|:))?(\d{6})$/i.exec(stripped)
  if (!match || !match[1]) return false
  return constantTimeStringEqual(match[1], expected)
}

export async function decryptOutboundImCreds(
  env: Pick<ApiEnv, "ENCRYPTION_KEY" | "BETTER_AUTH_SECRET">,
  encoded: string | null | undefined,
): Promise<ApiOutboundImCreds | null> {
  if (!encoded) return null
  const raw = await decryptBotWebhookSecret(env, encoded)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as ApiOutboundImCreds
    if (!parsed || typeof parsed !== "object" || typeof parsed.platform !== "string") return null
    return parsed
  } catch {
    return null
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

export function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

export async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined)
    return null
  }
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

export function extFromContentType(contentType: string, fallback = "bin"): string {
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
