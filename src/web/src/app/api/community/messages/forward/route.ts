import { NextRequest, NextResponse } from "next/server"
import { ALOOK_FORWARD_EMBED_KIND, COMMUNITY_RESOURCE_CONTRACT_VERSION, ForwardMessagesRequestSchema, MAX_ATTACHMENTS_PER_MESSAGE, MAX_FORWARDED_ITEM_CONTENT_LENGTH, extractBotErrorFromEmbeds, extractDecisionCardFromEmbeds, extractForwardedMessageFromEmbeds, formatHandle, formatRef, parsePiiAttachmentFiltersJson, requestedCommunityContract, type ForwardedMessageAttachmentSummary, type ForwardedMessageEmbed, type ForwardedMessageItem } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { withAuth } from "@/lib/middleware/auth-policy"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError } from "@/lib/middleware/helpers"
import { getPrimaryDb } from "@/lib/db"
import { checkRateLimit } from "@/lib/rate-limit"
import { resolveMessageTarget } from "@/lib/community/messages/message-door"
import { sendHumanForwardedMessage } from "@/lib/community/server/message-send.server"
import { canonicalUserImage } from "@/lib/community/storage"

function truncateForwardedContent(text: string): string {
  if (text.length <= MAX_FORWARDED_ITEM_CONTENT_LENGTH) return text
  return `${text.slice(0, MAX_FORWARDED_ITEM_CONTENT_LENGTH - 1)}…`
}

export const POST = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const contract = requestedCommunityContract(req.headers) ?? COMMUNITY_RESOURCE_CONTRACT_VERSION
  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    return writeError("invalid JSON body", 400)
  }

  const parsed = ForwardMessagesRequestSchema.safeParse(rawBody)
  if (!parsed.success) {
    return writeError("invalid forward request", 400)
  }

  const { sourceChannelId, targetChannelId, messageIds, comment, nonce } = parsed.data
  const uniqueMessageIds = [...new Set(messageIds)]
  const db = getPrimaryDb(ctx.env.DB)

  const [rateLimit, sourceResolved, targetResolved] = await Promise.all([
    checkRateLimit(ctx.env, "community:msgSend", ctx.userId),
    resolveMessageTarget(db, ctx.userId, { id: sourceChannelId }, "human", "read"),
    resolveMessageTarget(db, ctx.userId, { id: targetChannelId }, "human", "communicate"),
  ])

  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "rate limited" },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
    )
  }
  if (!sourceResolved.ok) {
    return NextResponse.json({ error: sourceResolved.error }, { status: sourceResolved.status })
  }
  if (!targetResolved.ok) {
    return NextResponse.json({ error: targetResolved.error }, { status: targetResolved.status })
  }
  if (targetResolved.value.target.kind === "forum" || targetResolved.value.target.kind === "work_thread") {
    return writeError("cannot forward directly into a forum or work thread; choose a channel, thread, or direct message", 400)
  }

  const sourceMessages = await queries.communityMessage.getMessagesByIdsInScope(
    db,
    uniqueMessageIds,
    { channelId: sourceResolved.value.target.channelId },
  )
  if (
    sourceMessages.length === 0
    || sourceMessages.length !== uniqueMessageIds.length
    || sourceMessages.some((message) => Boolean(message.deletedAt))
  ) {
    return writeError("one or more messages were not found", 404)
  }

  const orderedMessages = [...sourceMessages].sort((a, b) => a.seq - b.seq)
  for (const message of orderedMessages) {
    if (message.type === "system") {
      return writeError("system messages cannot be forwarded", 400)
    }
    const rawEmbeds = Array.isArray(message.embeds) ? message.embeds : undefined
    if (
      extractDecisionCardFromEmbeds(rawEmbeds).card
      || extractBotErrorFromEmbeds(rawEmbeds).card
    ) {
      return writeError("interactive or system cards cannot be forwarded", 400)
    }
  }

  const attachments = await queries.communityAttachment.listByMessageIds(
    db,
    orderedMessages.map((message) => message.id),
  )
  const attachmentsByMessageId = new Map<string, ForwardedMessageAttachmentSummary[]>()
  const reusedAttachmentIds: string[] = []
  const seenAttachmentIds = new Set<string>()
  for (const att of attachments) {
    const list = attachmentsByMessageId.get(att.messageId) ?? []
    const piiFiltered = Boolean(parsePiiAttachmentFiltersJson(att.piiFilters))
    list.push({
      id: att.id,
      filename: att.filename,
      contentType: att.contentType ?? "application/octet-stream",
      size: att.size ?? 0,
      ...(piiFiltered ? { piiFiltered: true as const } : {}),
    })
    attachmentsByMessageId.set(att.messageId, list)
    if (!seenAttachmentIds.has(att.id) && reusedAttachmentIds.length < MAX_ATTACHMENTS_PER_MESSAGE) {
      seenAttachmentIds.add(att.id)
      reusedAttachmentIds.push(att.id)
    }
  }

  const items: ForwardedMessageItem[] = []
  for (const message of orderedMessages) {
    const nestedForward = extractForwardedMessageFromEmbeds(
      Array.isArray(message.embeds) ? message.embeds : undefined,
    ).card
    const messageAttachments = attachmentsByMessageId.get(message.id)
    const contentText = message.content.trim()
      ? truncateForwardedContent(message.content)
      : nestedForward
        ? truncateForwardedContent(
            nestedForward.items
              .map((item) => item.content.trim())
              .filter(Boolean)
              .join("\n"),
          )
        : ""
    const avatar = canonicalUserImage(message.authorId, message.authorImage, message.authorAvatarVersion)
    items.push({
      authorName: message.authorName || "Unknown",
      ...(avatar ? { authorAvatar: avatar } : {}),
      ...(message.authorAvatarVersion !== undefined ? { authorAvatarVersion: message.authorAvatarVersion } : {}),
      authorId: message.authorId,
      content: contentText,
      createdAt: message.createdAt,
      ...(messageAttachments && messageAttachments.length > 0 ? { attachments: messageAttachments } : {}),
    })
  }

  const sourceAccess = sourceResolved.value.access
  const targetAccess = targetResolved.value.access
  const sourceKind: ForwardedMessageEmbed["sourceKind"] =
    sourceAccess.surface === "dm"
      ? "dm"
      : sourceAccess.surface === "group_dm"
        ? "group_dm"
        : sourceAccess.channel.parentChannelId
          ? "thread"
          : "channel"

  let sourceLabel: string | undefined
  let sourceRef: string | undefined
  if (
    sourceAccess.surface === "channel"
    && targetAccess.surface === "channel"
    && sourceAccess.channel.serverId
    && sourceAccess.channel.serverId === targetAccess.channel.serverId
    && sourceAccess.channel.name
  ) {
    const sourceIsPrivate = await queries.communityChannel.isChannelPrivate(db, sourceAccess.channel.id)
    if (!sourceIsPrivate) {
      sourceLabel = `#${sourceAccess.channel.name}`
      if (!sourceAccess.channel.parentChannelId) {
        const serverRow = await queries.communityServer.getServer(db, sourceAccess.channel.serverId)
        if (serverRow) {
          sourceRef = formatRef({
            server: formatHandle(serverRow.name, serverRow.discriminator),
            channel: sourceAccess.channel.name,
            ...(orderedMessages.length === 1 ? { seq: orderedMessages[0]!.seq } : {}),
          })
        }
      }
    }
  }

  const forwardEmbed: ForwardedMessageEmbed = {
    kind: ALOOK_FORWARD_EMBED_KIND,
    sourceKind,
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(sourceRef ? { sourceRef } : {}),
    items,
  }

  return sendHumanForwardedMessage({
    db,
    authorId: ctx.userId,
    target: targetResolved.value.target,
    content: comment?.trim() ?? "",
    embeds: JSON.stringify([forwardEmbed]),
    attachmentIds: reusedAttachmentIds.length > 0 ? reusedAttachmentIds : undefined,
    clientNonce: nonce,
    contract,
  })
})
