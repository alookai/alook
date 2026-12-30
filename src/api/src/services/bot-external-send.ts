import type { BotImFeishuRegion } from "@alook/shared"
import { mapWithConcurrency, pipelineBounded } from "@alook/shared/concurrency"
import { asString } from "./webhooks/bot-im-shared"
import { telegramApiCall } from "./webhooks/bot-im-telegram"

const FEISHU_INVALID_TOKEN_CODES = new Set([99991663, 99991661, 99991664, 99991668])
const FEISHU_REPLY_UNAVAILABLE_CODES = new Set([230002, 230011, 231003])

export interface ApiExternalSendEnv {
  CACHE_KV?: KVNamespace
}

interface ApiCloudImReplySenderMeta {
  senderId?: string
  senderUsername?: string
}

export type ApiCloudImReplyTarget =
  | ({ platform: "telegram"; chatId: string; replyToMessageId?: number; messageThreadId?: number }
      & ApiCloudImReplySenderMeta)
  | ({ platform: "feishu"; chatId: string; messageId?: string } & ApiCloudImReplySenderMeta)
  | ({ platform: "slack"; channel: string; threadTs?: string } & ApiCloudImReplySenderMeta)

export interface ApiImOutboundAttachment {
  bytes: Uint8Array
  filename: string
  contentType: string
  size: number
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function isRasterImageMime(contentType: string): boolean {
  const norm = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  return (
    norm === "image/jpeg"
    || norm === "image/png"
    || norm === "image/webp"
    || norm === "image/gif"
  )
}

export async function sendTelegramMessage(
  botToken: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "telegram" }>,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  try {
    const res = await telegramApiCall<{
      ok?: boolean
      description?: string
      result?: { message_id?: number }
    }>(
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
      messageId:
        res.json.result?.message_id !== undefined ? String(res.json.result.message_id) : null,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Telegram send failed" }
  }
}

export async function sendTelegramAttachments(
  botToken: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "telegram" }>,
  text: string,
  attachments: readonly ApiImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  let lastMessageId: string | null = null
  let remainingCaption = text.trim()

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
      const res = await telegramApiCall<{
        ok?: boolean
        description?: string
        result?: { message_id?: number }
      }>(botToken, method, { method: "POST", body: form }, method, fetchImpl)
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

function feishuApiBase(region: BotImFeishuRegion): string {
  return region === "global" ? "https://open.larksuite.com" : "https://open.feishu.cn"
}

export async function getFeishuTenantAccessToken(
  env: ApiExternalSendEnv,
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

function mapFeishuFileType(filename: string, contentType: string): string {
  const ext = filename.includes(".")
    ? filename.slice(filename.lastIndexOf(".") + 1).toLowerCase()
    : ""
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
  target: Extract<ApiCloudImReplyTarget, { platform: "feishu" }>,
  msgType: string,
  content: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<
  { ok: true; messageId: string | null } | { ok: false; error: string; tokenExpired?: boolean }
> {
  const postOnce = async (useReply: boolean) => {
    const url =
      useReply && target.messageId
        ? `${base}/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`
        : `${base}/open-apis/im/v1/messages?receive_id_type=chat_id`
    const body =
      useReply && target.messageId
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
    target.messageId
    && (!res.ok || !json || json.code !== 0)
    && json?.code !== undefined
    && FEISHU_REPLY_UNAVAILABLE_CODES.has(json.code)
  ) {
    ;({ res, json } = await postOnce(false))
  }
  if (!res.ok || !json || json.code !== 0) {
    const tokenExpired =
      res.status === 401 || (json?.code !== undefined && FEISHU_INVALID_TOKEN_CODES.has(json.code))
    return {
      ok: false,
      error: json?.msg || `Feishu send failed (${res.status})`,
      tokenExpired,
    }
  }
  return { ok: true, messageId: asString(json.data?.message_id) }
}

export async function withFeishuTenantToken<T>(
  env: ApiExternalSendEnv,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  fetchImpl: typeof fetch,
  fallbackError: string,
  unreachableError: string,
  run: (
    base: string,
    token: string,
  ) => Promise<({ ok: true } & T) | { ok: false; error: string; tokenExpired?: boolean }>,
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
  env: ApiExternalSendEnv,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "feishu" }>,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  return withFeishuTenantToken<{ messageId: string | null }>(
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

async function uploadFeishuAttachment(
  base: string,
  token: string,
  att: ApiImOutboundAttachment,
  fetchImpl: typeof fetch,
): Promise<
  | { ok: true; keyField: "image_key" | "file_key"; mediaKey: string; msgType: string }
  | { ok: false; error: string }
> {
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
      headers: { authorization: `Bearer ${token}` },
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
      return { ok: false, error: upJson?.msg || `Feishu ${isImage ? "image" : "file"} upload failed (${upRes.status})` }
    }
    const msgType = isImage ? "image" : fileType === "opus" ? "audio" : fileType === "mp4" ? "media" : "file"
    return { ok: true, keyField, mediaKey, msgType }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Feishu attachment send failed" }
  }
}

export async function sendFeishuAttachments(
  env: ApiExternalSendEnv,
  triggerId: string,
  region: BotImFeishuRegion,
  appId: string,
  appSecret: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "feishu" }>,
  text: string,
  attachments: readonly ApiImOutboundAttachment[],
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

  if (attachments.length === 0) return { ok: true, messageId: lastMessageId }
  const failed = await pipelineBounded(
    attachments,
    4,
    (att) => uploadFeishuAttachment(base, tokenResult.token, att, fetchImpl),
    async (uploaded): Promise<{ ok: false; error: string } | undefined> => {
      if (!uploaded.ok) return uploaded
      try {
        const sent = await sendFeishuTypedMessage(
          base,
          tokenResult.token,
          target,
          uploaded.msgType,
          { [uploaded.keyField]: uploaded.mediaKey },
          fetchImpl,
        )
        if (!sent.ok) return { ok: false, error: sent.error }
        lastMessageId = sent.messageId
        return undefined
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Feishu attachment send failed" }
      }
    },
    { shouldStop: (uploaded) => !uploaded.ok },
  )
  if (failed) return failed

  return { ok: true, messageId: lastMessageId }
}

export async function sendSlackMessage(
  botToken: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "slack" }>,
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

async function uploadSlackAttachment(
  botToken: string,
  att: ApiImOutboundAttachment,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; file: { id: string; title: string } } | { ok: false; error: string }> {
  try {
    const urlRes = await fetchImpl("https://slack.com/api/files.getUploadURLExternal", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Bearer ${botToken}` },
      body: new URLSearchParams({ filename: att.filename, length: String(att.bytes.byteLength) }).toString(),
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
        error: errCode === "missing_scope"
          ? "Slack missing_scope (ensure files:write scope is granted)"
          : `Slack files.getUploadURLExternal failed: ${errCode}`,
      }
    }
    const putRes = await fetchImpl(urlJson.upload_url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: toArrayBuffer(att.bytes),
    })
    void putRes.body?.cancel()
    if (!putRes.ok) return { ok: false, error: `Slack upload_url transfer failed (${putRes.status})` }
    return { ok: true, file: { id: urlJson.file_id, title: att.filename } }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Slack attachment upload failed" }
  }
}

export async function sendSlackAttachments(
  botToken: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "slack" }>,
  text: string,
  attachments: readonly ApiImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; messageId: string | null } | { ok: false; error: string }> {
  const uploaded: Array<{ id: string; title: string }> = []
  try {
    const outcomes = await mapWithConcurrency(
      attachments,
      4,
      (att) => uploadSlackAttachment(botToken, att, fetchImpl),
      { shouldStop: (res) => !res.ok },
    )
    for (const outcome of outcomes) {
      if (!outcome) break
      if (!outcome.ok) return outcome
      uploaded.push(outcome.file)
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
        error:
          completeJson?.error || `Slack files.completeUploadExternal failed (${completeRes.status})`,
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
