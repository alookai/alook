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

export function parseSlackInboundImEvent(
  payload: unknown,
):
  | { kind: "url_verification"; challenge: string }
  | { kind: "message"; message: ApiParsedInboundImMessage }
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
  const media: ApiParsedInboundImMedia[] = []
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
        await res.body?.cancel().catch(() => undefined)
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
      await res?.body?.cancel().catch(() => undefined)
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
