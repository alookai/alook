import {
  asNumber,
  asString,
  extFromContentType,
  isRecord,
  readBoundedResponseBytes,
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
  const seenUrls = new Set<string>()
  const pushSlackFiles = (rawFiles: unknown) => {
    if (!Array.isArray(rawFiles)) return
    for (const rawFile of rawFiles) {
      if (!isRecord(rawFile)) continue
      const downloadUrl =
        asString(rawFile.url_private_download) ?? asString(rawFile.url_private)
      if (!downloadUrl || seenUrls.has(downloadUrl)) continue
      seenUrls.add(downloadUrl)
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
  pushSlackFiles(event.files)

  const sharedItems: Array<{ from: string | null; originalDate: string | null; text: string }> = []
  if (Array.isArray(event.attachments)) {
    for (const rawAtt of event.attachments.slice(0, 10)) {
      if (!isRecord(rawAtt)) continue
      if (rawAtt.is_share !== true && rawAtt.is_msg_unfurl !== true) continue
      pushSlackFiles(rawAtt.files)
      const author =
        asString(rawAtt.author_name) ??
        asString(rawAtt.author_subname) ??
        asString(rawAtt.author_id)
      const channelName = asString(rawAtt.channel_name)
      const from =
        author && channelName
          ? `${author} in #${channelName}`
          : author ?? (channelName ? `#${channelName}` : asString(rawAtt.footer))
      const rawTs = asString(rawAtt.ts)
      const attTsSec = Number.parseFloat(rawTs ?? "")
      const originalDate =
        Number.isFinite(attTsSec) && attTsSec > 0
          ? new Date(Math.floor(attTsSec * 1000)).toISOString()
          : null
      const sharedText =
        asString(rawAtt.text) ??
        asString(rawAtt.fallback) ??
        asString(rawAtt.pretext) ??
        ""
      sharedItems.push({ from, originalDate, text: sharedText })
    }
  }

  let effectiveText = text
  let forwarded: ApiParsedInboundImMessage["forwarded"]
  if (sharedItems.length > 0) {
    const first = sharedItems[0]!
    if (!text && sharedItems.length === 1) {
      effectiveText = first.text
      forwarded = {
        originType: "share",
        ...(first.from ? { from: first.from } : {}),
        ...(first.originalDate ? { originalDate: first.originalDate } : {}),
      }
    } else {
      forwarded = {
        originType: "share",
        ...(first.from ? { from: first.from } : {}),
        ...(first.originalDate ? { originalDate: first.originalDate } : {}),
        items: sharedItems.map((item) => ({
          ...(item.from ? { from: item.from } : {}),
          ...(item.originalDate ? { originalDate: item.originalDate } : {}),
          ...(item.text && item.text !== text ? { text: item.text } : {}),
        })),
      }
    }
  }

  if (!senderId || !channel || (!effectiveText && media.length === 0 && !forwarded)) {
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
      text: effectiveText,
      media,
      mentioned,
      timeIso,
      ...(forwarded ? { forwarded } : {}),
      replyTarget: {
        platform: "slack",
        channel,
        ...(threadTs ? { threadTs } : {}),
      },
    },
  }
}

function parseAllowedSlackUrl(rawUrl: string, allowCdn: boolean): URL | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) {
      return null
    }
    const host = parsed.hostname.toLowerCase()
    if (host === "files.slack.com") {
      const path = parsed.pathname
      const allowedPath = path.startsWith("/files-pri/") || path.startsWith("/files-tmb/")
      if (!allowedPath || /%(?:2f|5c|25)|\\|(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(path)) {
        return null
      }
      return parsed
    }
    if (
      allowCdn &&
      !host.startsWith(".") &&
      !host.includes("..") &&
      (host.endsWith(".slack-files.com") || host.endsWith(".slack-edge.com"))
    ) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export async function downloadSlackMedia(
  botToken: string,
  downloadUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; bytes: Uint8Array; contentType: string | null } | { ok: false; error: string }> {
  const initialUrl = parseAllowedSlackUrl(downloadUrl, false)
  if (!initialUrl) {
    return { ok: false, error: "Blocked non-Slack media download URL" }
  }
  try {
    let currentUrl = initialUrl
    let allowAuth = true
    let res: Response | null = null
    for (let hops = 0; hops < 3; hops++) {
      const headers: Record<string, string> =
        allowAuth && currentUrl.hostname.toLowerCase() === "files.slack.com"
          ? { authorization: `Bearer ${botToken}` }
          : {}
      res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
      })
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => undefined)
        const location = res.headers.get("location")
        if (!location) return { ok: false, error: "Slack redirect missing location" }
        const resolved = parseAllowedSlackUrl(new URL(location, currentUrl).toString(), true)
        if (!resolved) {
          return { ok: false, error: "Blocked non-Slack redirect URL" }
        }
        if (resolved.hostname.toLowerCase() !== "files.slack.com") {
          allowAuth = false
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
