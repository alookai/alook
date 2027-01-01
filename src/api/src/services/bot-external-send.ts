import {
  sanitizeExternalSendErrorReason,
  type BotImFeishuRegion,
  type ExternalSendAttachmentErrorCode,
  type ExternalSendFailedAttachment,
} from "@alook/shared"
import { mapWithConcurrency, pipelineBounded } from "@alook/shared/concurrency"
import { asString } from "./webhooks/bot-im-shared"
import { telegramApiCall } from "./webhooks/bot-im-telegram"

const FEISHU_INVALID_TOKEN_CODES = new Set([99991663, 99991661, 99991664, 99991668])
const FEISHU_REPLY_UNAVAILABLE_CODES = new Set([230002, 230011, 231003])
const FEISHU_FATAL_CODES = new Set([
  99991672, 99991401, 99991660, 10003, 10014,
  230001, 230002, 230011, 230013, 230027, 230035, 232024, 99991429,
])
const FEISHU_MEDIA_TOO_LARGE_CODES = new Set([234006, 234007])
const FEISHU_UNSUPPORTED_MEDIA_CODES = new Set([234001, 234008, 234011, 234037])
const TELEGRAM_CHAT_FATAL_RE =
  /chat not found|chat_id is empty|group chat was upgraded|message thread not found|chat_write_forbidden|not enough rights|have no rights|user is deactivated|peer_id_invalid/i
const SLACK_AUTH_FATAL_ERRORS = new Set([
  "not_authed", "invalid_auth", "account_inactive", "token_revoked",
  "token_expired", "org_login_required", "ekm_access_denied",
  "team_access_not_granted", "not_allowed_token_type",
])
const SLACK_CHANNEL_FATAL_ERRORS = new Set([
  "no_permission", "channel_not_found", "not_in_channel",
  "is_archived", "restricted_action", "cant_post_to_channel",
])

export type ApiExternalSendResult =
  | {
      ok: true
      messageId: string | null
      attachmentCount?: number
      failedAttachments?: ExternalSendFailedAttachment[]
    }
  | { ok: false; error: string }

interface ClassifiedFailure {
  fatal: boolean
  code: ExternalSendAttachmentErrorCode
  tokenExpired?: boolean
}

function classifyFailure(opts: {
  status: number | undefined
  hasApiCode?: boolean
  error: string
  defaultCode: ExternalSendAttachmentErrorCode
  tokenExpired?: boolean
  rateLimited?: boolean
  fatal?: boolean
  tooLarge?: boolean
  unsupported?: boolean
}): ClassifiedFailure {
  if (opts.tokenExpired) return { fatal: true, tokenExpired: true, code: "api_error" }
  if (opts.rateLimited) return { fatal: true, code: "rate_limited" }
  if (opts.fatal) return { fatal: true, code: "api_error" }
  if (opts.tooLarge) return { fatal: false, code: "file_too_large" }
  if (opts.unsupported) return { fatal: false, code: "unsupported_media" }
  if (opts.status === 408 || /timeout|timed out|abort/i.test(opts.error)) {
    return { fatal: false, code: "timeout" }
  }
  if (opts.status === undefined && !opts.hasApiCode) {
    return { fatal: false, code: "network_error" }
  }
  return { fatal: false, code: opts.defaultCode }
}

const TELEGRAM_UNSUPPORTED_RE =
  /invalid_dimensions|photo_ext_invalid|voice_messages_forbidden|wrong file|unsupported|image_process_failed|file must be non-empty/i

function classifyTelegramFailure(
  status: number | undefined,
  errorCode: number | undefined,
  error: string,
): ClassifiedFailure {
  const code = errorCode ?? status
  return classifyFailure({
    status: code,
    error,
    defaultCode: "send_failed",
    rateLimited: code === 429,
    fatal:
      code === 401
      || code === 403
      || code === 404
      || (code === 400 && TELEGRAM_CHAT_FATAL_RE.test(error)),
    tooLarge: code === 413 || /too big|too large|file_size/i.test(error),
    unsupported: code === 415 || TELEGRAM_UNSUPPORTED_RE.test(error),
  })
}

function classifyFeishuFailure(
  status: number | undefined,
  code: number | undefined,
  error: string,
  stage: "upload" | "send",
): ClassifiedFailure {
  return classifyFailure({
    status,
    hasApiCode: code !== undefined,
    error,
    defaultCode: stage === "upload" ? "upload_failed" : "send_failed",
    tokenExpired: status === 401 || (code !== undefined && FEISHU_INVALID_TOKEN_CODES.has(code)),
    rateLimited: status === 429 || code === 99991429,
    fatal: status === 403 || (code !== undefined && FEISHU_FATAL_CODES.has(code)),
    tooLarge: status === 413 || (code !== undefined && FEISHU_MEDIA_TOO_LARGE_CODES.has(code)),
    unsupported: status === 415 || (code !== undefined && FEISHU_UNSUPPORTED_MEDIA_CODES.has(code)),
  })
}

function classifySlackFailure(
  status: number | undefined,
  errCode: string | undefined,
  error: string,
  stage: "upload" | "complete",
): ClassifiedFailure {
  return classifyFailure({
    status,
    hasApiCode: Boolean(errCode),
    error,
    defaultCode: stage === "complete" ? "send_failed" : "upload_failed",
    rateLimited: status === 429 || errCode === "ratelimited",
    fatal:
      status === 401
      || status === 403
      || errCode === "missing_scope"
      || (errCode !== undefined
        && (SLACK_AUTH_FATAL_ERRORS.has(errCode) || SLACK_CHANNEL_FATAL_ERRORS.has(errCode))),
    tooLarge: status === 413 || errCode === "file_too_large",
    unsupported:
      status === 415
      || errCode === "file_type_not_allowed"
      || errCode === "zero_byte_file"
      || errCode === "empty_file",
  })
}

function pushFailedAttachment(
  list: ExternalSendFailedAttachment[],
  index: number,
  filename: string,
  code: ExternalSendAttachmentErrorCode,
  rawReason: string,
  fallback: string,
): void {
  list.push({
    index,
    filename: filename.slice(0, 255) || "attachment",
    code,
    reason: sanitizeExternalSendErrorReason(rawReason, fallback),
  })
}

function appendAbortedRemaining(
  failedAttachments: ExternalSendFailedAttachment[],
  attachments: readonly ApiImOutboundAttachment[],
  startIndex: number,
  code: ExternalSendAttachmentErrorCode,
  rawReason: string,
  fallback: string,
): void {
  for (let j = startIndex; j < attachments.length; j++) {
    pushFailedAttachment(failedAttachments, j, attachments[j]!.filename, code, rawReason, fallback)
  }
}

function finalizeAttachmentSend(
  messageId: string | null,
  succeededCount: number,
  textDelivered: boolean,
  failedAttachments: ExternalSendFailedAttachment[],
  fallbackError: string,
): ApiExternalSendResult {
  if (succeededCount === 0 && !textDelivered) {
    return { ok: false, error: failedAttachments[0]?.reason ?? fallbackError }
  }
  if (failedAttachments.length > 0) {
    return { ok: true, messageId, attachmentCount: succeededCount, failedAttachments }
  }
  return { ok: true, messageId }
}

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
): Promise<ApiExternalSendResult> {
  let lastMessageId: string | null = null
  let remainingCaption = text.trim()
  let textDelivered = false
  let replyAnchorSent = false
  let succeededCount = 0
  const failedAttachments: ExternalSendFailedAttachment[] = []

  if (remainingCaption.length > 1024) {
    const textRes = await sendTelegramMessage(botToken, target, remainingCaption, fetchImpl)
    if (!textRes.ok) return textRes
    lastMessageId = textRes.messageId
    textDelivered = true
    replyAnchorSent = true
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
    if (target.replyToMessageId !== undefined && !replyAnchorSent) {
      form.set("reply_to_message_id", String(target.replyToMessageId))
      form.set("allow_sending_without_reply", "true")
    }
    if (remainingCaption) {
      form.set("caption", remainingCaption)
    }
    form.set(field, new Blob([toArrayBuffer(att.bytes)], { type: mime }), att.filename)

    let rawError: string | null = null
    let status: number | undefined
    let errorCode: number | undefined
    try {
      const res = await telegramApiCall<{
        ok?: boolean
        description?: string
        error_code?: number
        result?: { message_id?: number }
      }>(botToken, method, { method: "POST", body: form }, method, fetchImpl)
      if (res.ok) {
        succeededCount += 1
        if (remainingCaption) {
          textDelivered = true
          remainingCaption = ""
        }
        replyAnchorSent = true
        if (res.json.result?.message_id !== undefined) {
          lastMessageId = String(res.json.result.message_id)
        }
        continue
      }
      rawError = res.error
      status = res.status
      errorCode = res.errorCode
    } catch (err) {
      rawError = err instanceof Error ? err.message : `Telegram ${method} failed`
    }

    const classified = classifyTelegramFailure(status, errorCode, rawError)
    const fallback = `Telegram ${method} failed`
    if (classified.fatal) {
      if (textDelivered || succeededCount > 0) {
        appendAbortedRemaining(failedAttachments, attachments, i, classified.code, rawError, fallback)
        break
      }
      return { ok: false, error: sanitizeExternalSendErrorReason(rawError, fallback) }
    }
    pushFailedAttachment(failedAttachments, i, att.filename, classified.code, rawError, fallback)
  }

  if (remainingCaption) {
    const fallbackRes = await sendTelegramMessage(botToken, target, remainingCaption, fetchImpl)
    if (!fallbackRes.ok) {
      return {
        ok: false,
        error: sanitizeExternalSendErrorReason(fallbackRes.error, "Telegram sendMessage failed"),
      }
    }
    lastMessageId = fallbackRes.messageId
    textDelivered = true
  }

  return finalizeAttachmentSend(
    lastMessageId,
    succeededCount,
    textDelivered,
    failedAttachments,
    "Telegram attachment send failed",
  )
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
  | { ok: true; messageId: string | null }
  | { ok: false; error: string; tokenExpired?: boolean; status?: number; code?: number }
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
      status: res.status,
      ...(typeof json?.code === "number" ? { code: json.code } : {}),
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

type FeishuUploadResult =
  | { ok: true; keyField: "image_key" | "file_key"; mediaKey: string; msgType: string }
  | { ok: false; error: string; fatal: boolean; tokenExpired?: boolean; code: ExternalSendAttachmentErrorCode }

async function uploadFeishuAttachment(
  base: string,
  token: string,
  att: ApiImOutboundAttachment,
  fetchImpl: typeof fetch,
): Promise<FeishuUploadResult> {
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
      const error = upJson?.msg || `Feishu ${isImage ? "image" : "file"} upload failed (${upRes.status})`
      const classified = classifyFeishuFailure(upRes.status, upJson?.code, error, "upload")
      return {
        ok: false,
        error,
        fatal: classified.fatal,
        tokenExpired: classified.tokenExpired,
        code: classified.code,
      }
    }
    const msgType = isImage ? "image" : fileType === "opus" ? "audio" : fileType === "mp4" ? "media" : "file"
    return { ok: true, keyField, mediaKey, msgType }
  } catch (err) {
    const error = err instanceof Error ? err.message : "Feishu attachment send failed"
    const classified = classifyFeishuFailure(undefined, undefined, error, "upload")
    return { ok: false, error, fatal: false, code: classified.code }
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
): Promise<ApiExternalSendResult> {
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
  let token = tokenResult.token
  let refreshPromise: Promise<{ ok: true; token: string } | { ok: false; error: string }> | null = null
  const refreshTokenOnce = () => {
    refreshPromise ??= getFeishuTenantAccessToken(
      env, triggerId, region, appId, appSecret, fetchImpl, true,
    ).then((next) => {
      if (next.ok) token = next.token
      return next
    })
    return refreshPromise
  }
  const withRefresh = async <R extends { ok: true } | { ok: false; tokenExpired?: boolean; error: string }>(
    call: (activeToken: string) => Promise<R>,
    onRefreshError: (error: string) => R,
  ): Promise<R> => {
    const usedToken = token
    const first = await call(usedToken)
    if (first.ok || !first.tokenExpired) return first
    const hadRefresh = refreshPromise !== null
    const refreshed = await refreshTokenOnce()
    if (!refreshed.ok) return onRefreshError(refreshed.error)
    if (hadRefresh && refreshed.token === usedToken) return first
    return call(refreshed.token)
  }

  let lastMessageId: string | null = null
  let textDelivered = false
  let succeededCount = 0
  const failedAttachments: ExternalSendFailedAttachment[] = []

  if (text.trim()) {
    const textRes = await withRefresh(
      (t) => sendFeishuTypedMessage(base, t, target, "text", { text: text.trim() }, fetchImpl),
      (error) => ({ ok: false as const, error }),
    )
    if (!textRes.ok) {
      return { ok: false, error: sanitizeExternalSendErrorReason(textRes.error, "Feishu send failed") }
    }
    lastMessageId = textRes.messageId
    textDelivered = true
  }

  if (attachments.length === 0) return { ok: true, messageId: lastMessageId }

  type FeishuStop = { kind: "fatal"; error: string } | { kind: "partial_abort" }
  const handleFatal = (
    index: number,
    code: ExternalSendAttachmentErrorCode,
    error: string,
    fallback: string,
  ): FeishuStop => {
    if (textDelivered || succeededCount > 0) {
      appendAbortedRemaining(failedAttachments, attachments, index, code, error, fallback)
      return { kind: "partial_abort" }
    }
    return { kind: "fatal", error: sanitizeExternalSendErrorReason(error, fallback) }
  }

  const stop = await pipelineBounded(
    attachments,
    4,
    (att) =>
      withRefresh(
        (t) => uploadFeishuAttachment(base, t, att, fetchImpl),
        (error) => ({ ok: false as const, error, fatal: true, code: "api_error" as const }),
      ),
    async (uploaded, index): Promise<FeishuStop | undefined> => {
      const att = attachments[index]!
      if (!uploaded.ok) {
        if (uploaded.fatal) {
          return handleFatal(index, uploaded.code, uploaded.error, "Feishu attachment upload failed")
        }
        pushFailedAttachment(
          failedAttachments,
          index,
          att.filename,
          uploaded.code,
          uploaded.error,
          "Feishu attachment upload failed",
        )
        return undefined
      }

      try {
        const sent = await withRefresh(
          (t) =>
            sendFeishuTypedMessage(
              base,
              t,
              target,
              uploaded.msgType,
              { [uploaded.keyField]: uploaded.mediaKey },
              fetchImpl,
            ),
          (error) => ({ ok: false as const, error, status: 401 }),
        )
        if (sent.ok) {
          succeededCount += 1
          lastMessageId = sent.messageId
          return undefined
        }
        const classified = classifyFeishuFailure(sent.status, sent.code, sent.error, "send")
        if (classified.fatal) {
          return handleFatal(index, classified.code, sent.error, "Feishu attachment send failed")
        }
        pushFailedAttachment(
          failedAttachments,
          index,
          att.filename,
          classified.code,
          sent.error,
          "Feishu attachment send failed",
        )
        return undefined
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : "Feishu attachment send failed"
        const classified = classifyFeishuFailure(undefined, undefined, rawErr, "send")
        pushFailedAttachment(
          failedAttachments,
          index,
          att.filename,
          classified.code,
          rawErr,
          "Feishu attachment send failed",
        )
        return undefined
      }
    },
    { shouldStop: (uploaded) => !uploaded.ok && uploaded.fatal },
  )

  if (stop?.kind === "fatal") return { ok: false, error: stop.error }
  return finalizeAttachmentSend(
    lastMessageId,
    succeededCount,
    textDelivered,
    failedAttachments,
    "Feishu attachment send failed",
  )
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

type SlackUploadResult =
  | { ok: true; file: { id: string; title: string } }
  | { ok: false; error: string; fatal: boolean; code: ExternalSendAttachmentErrorCode }

async function uploadSlackAttachment(
  botToken: string,
  att: ApiImOutboundAttachment,
  fetchImpl: typeof fetch,
): Promise<SlackUploadResult> {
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
      const apiErr = urlJson?.error
      const errLabel = apiErr || `HTTP ${urlRes.status}`
      const error =
        apiErr === "missing_scope"
          ? "Slack missing_scope (ensure files:write scope is granted)"
          : `Slack files.getUploadURLExternal failed: ${errLabel}`
      const classified = classifySlackFailure(urlRes.status, apiErr, error, "upload")
      return { ok: false, error, fatal: classified.fatal, code: classified.code }
    }
    const putRes = await fetchImpl(urlJson.upload_url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: toArrayBuffer(att.bytes),
    })
    void putRes.body?.cancel()
    if (!putRes.ok) {
      const error = `Slack upload_url transfer failed (${putRes.status})`
      const classified = classifySlackFailure(putRes.status, undefined, error, "upload")
      return { ok: false, error, fatal: classified.fatal, code: classified.code }
    }
    return { ok: true, file: { id: urlJson.file_id, title: att.filename } }
  } catch (err) {
    const error = err instanceof Error ? err.message : "Slack attachment upload failed"
    const classified = classifySlackFailure(undefined, undefined, error, "upload")
    return { ok: false, error, fatal: false, code: classified.code }
  }
}

export async function sendSlackAttachments(
  botToken: string,
  target: Extract<ApiCloudImReplyTarget, { platform: "slack" }>,
  text: string,
  attachments: readonly ApiImOutboundAttachment[],
  fetchImpl: typeof fetch = fetch,
): Promise<ApiExternalSendResult> {
  const uploaded: Array<{ index: number; filename: string; file: { id: string; title: string } }> = []
  const failedAttachments: ExternalSendFailedAttachment[] = []
  const trimmedText = text.trim()

  const outcomes = await mapWithConcurrency(
    attachments,
    4,
    (att) => uploadSlackAttachment(botToken, att, fetchImpl),
    { shouldStop: (res) => !res.ok && res.fatal },
  )
  for (let i = 0; i < outcomes.length; i++) {
    const outcome = outcomes[i]
    if (!outcome) break
    if (!outcome.ok) {
      if (outcome.fatal) {
        return {
          ok: false,
          error: sanitizeExternalSendErrorReason(outcome.error, "Slack attachment upload failed"),
        }
      }
      pushFailedAttachment(
        failedAttachments,
        i,
        attachments[i]!.filename,
        outcome.code,
        outcome.error,
        "Slack attachment upload failed",
      )
      continue
    }
    uploaded.push({ index: i, filename: attachments[i]!.filename, file: outcome.file })
  }

  const fallbackText = async (): Promise<ApiExternalSendResult> => {
    const res = await sendSlackMessage(botToken, target, trimmedText, fetchImpl)
    if (!res.ok) {
      return {
        ok: false,
        error: sanitizeExternalSendErrorReason(res.error, "Slack chat.postMessage failed"),
      }
    }
    return { ok: true, messageId: res.messageId, attachmentCount: 0, failedAttachments }
  }

  if (uploaded.length === 0) {
    if (!trimmedText) {
      return { ok: false, error: failedAttachments[0]?.reason ?? "Slack attachment upload failed" }
    }
    return fallbackText()
  }

  let completeErr: string | null = null
  let completeStatus: number | undefined
  let completeCode: string | undefined
  try {
    const completeRes = await fetchImpl("https://slack.com/api/files.completeUploadExternal", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${botToken}`,
      },
      body: JSON.stringify({
        files: uploaded.map((u) => u.file),
        channel_id: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        ...(trimmedText ? { initial_comment: trimmedText } : {}),
      }),
    })
    const completeJson = (await completeRes.json().catch(() => null)) as {
      ok?: boolean
      error?: string
      files?: Array<{ id?: string }>
    } | null
    if (completeRes.ok && completeJson?.ok) {
      const messageId = asString(completeJson.files?.[0]?.id) ?? uploaded[0]?.file.id ?? null
      return finalizeAttachmentSend(
        messageId,
        uploaded.length,
        Boolean(trimmedText),
        failedAttachments,
        "Slack files.completeUploadExternal failed",
      )
    }
    completeStatus = completeRes.status
    completeCode = completeJson?.error
    completeErr =
      completeJson?.error || `Slack files.completeUploadExternal failed (${completeRes.status})`
  } catch (err) {
    completeErr = err instanceof Error ? err.message : "Slack attachment upload failed"
  }

  const classified = classifySlackFailure(completeStatus, completeCode, completeErr, "complete")
  if (!classified.fatal && trimmedText) {
    for (const item of uploaded) {
      pushFailedAttachment(
        failedAttachments,
        item.index,
        item.filename,
        classified.code,
        completeErr,
        "Slack files.completeUploadExternal failed",
      )
    }
    failedAttachments.sort((a, b) => a.index - b.index)
    return fallbackText()
  }
  return {
    ok: false,
    error: sanitizeExternalSendErrorReason(completeErr, "Slack files.completeUploadExternal failed"),
  }
}
