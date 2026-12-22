import { ALOOK_FORWARD_EMBED_KIND, ALOOK_PAGE_EMBED_KIND, canonicalCommunityUserImage, COMMUNITY_RESOURCE_CONTRACT_VERSION, extractBotErrorFromEmbeds, extractBotTriggerRequestEmbed, extractDecisionCardFromEmbeds, extractEmailSendApprovalEmbed, extractForwardedMessageFromEmbeds, formatHandle, formatRef, ForwardMessagesRequestSchema, getAlookPageEmbeds, MAX_ATTACHMENTS_PER_MESSAGE, MAX_FORWARDED_ITEM_CONTENT_LENGTH, requestedCommunityContract, type AlookPageEmbed, type ForwardedMessageAttachmentSummary, type ForwardedMessageEmbed, type ForwardedMessageItem } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getPrimaryDb } from "../../services/db"
import { sendHumanForwardedMessage } from "../../services/message-send"
import { checkRateLimit } from "../../services/rate-limit"
import { resolveMessageTarget } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import { makeMessageSendDeps, parseJsonBody } from "../route-helpers"

function truncateForwardedContent(text: string): string {
  if (text.length <= MAX_FORWARDED_ITEM_CONTENT_LENGTH) return text
  return `${text.slice(0, MAX_FORWARDED_ITEM_CONTENT_LENGTH - 1)}…`
}

export const messageForwardRoutes = new Hono<AppEnv>().post(
  "/forward",
  requireHumanAuth(),
  async (c) => {
    const userId = c.get("humanAuth")!.userId
    const contract =
      requestedCommunityContract(c.req.raw.headers) ?? COMMUNITY_RESOURCE_CONTRACT_VERSION
    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr

    const parsed = ForwardMessagesRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ error: "invalid forward request" }, 400)
    }

    const { sourceChannelId, targetChannelId, messageIds, comment, nonce } = parsed.data
    const uniqueMessageIds = [...new Set(messageIds)]
    const db = getPrimaryDb(c.env.DB)

    const [rateLimit, sourceResolved, targetResolved] = await Promise.all([
      checkRateLimit(c.env, "community:msgSend", userId),
      resolveMessageTarget(db, userId, { id: sourceChannelId }, "human", "read"),
      resolveMessageTarget(db, userId, { id: targetChannelId }, "human", "communicate"),
    ])

    if (!rateLimit.allowed) {
      return Response.json(
        { error: "rate limited" },
        { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
      )
    }
    if (!sourceResolved.ok) {
      return Response.json({ error: sourceResolved.error }, { status: sourceResolved.status })
    }
    if (!targetResolved.ok) {
      return Response.json({ error: targetResolved.error }, { status: targetResolved.status })
    }
    if (
      targetResolved.value.target.kind === "forum"
      || targetResolved.value.target.kind === "work_thread"
    ) {
      return c.json(
        {
          error:
            "cannot forward directly into a forum or work thread; choose a channel, thread, or direct message",
        },
        400,
      )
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
      return c.json({ error: "one or more messages were not found" }, 404)
    }

    const orderedMessages = [...sourceMessages].sort((a, b) => a.seq - b.seq)
    for (const message of orderedMessages) {
      if (message.type === "system") {
        return c.json({ error: "system messages cannot be forwarded" }, 400)
      }
      const rawEmbeds = Array.isArray(message.embeds) ? message.embeds : undefined
      if (
        message.type === "bot_trigger_request"
        || extractDecisionCardFromEmbeds(rawEmbeds).card
        || extractBotErrorFromEmbeds(rawEmbeds).card
        || extractEmailSendApprovalEmbed(rawEmbeds)
        || extractBotTriggerRequestEmbed(rawEmbeds)
      ) {
        return c.json({ error: "interactive or system cards cannot be forwarded" }, 400)
      }
    }

    const orderedMessageIds = orderedMessages.map((message) => message.id)
    const [attachments, pageRows] = await Promise.all([
      queries.communityAttachment.listByMessageIds(db, orderedMessageIds),
      queries.communityPage.listByMessageIds(db, orderedMessageIds),
    ])
    const attachmentsByMessageId = new Map<string, ForwardedMessageAttachmentSummary[]>()
    const reusedAttachmentIds: string[] = []
    const seenAttachmentIds = new Set<string>()
    for (const att of attachments) {
      const list = attachmentsByMessageId.get(att.messageId) ?? []
      list.push({
        id: att.id,
        filename: att.filename,
        contentType: att.contentType ?? "application/octet-stream",
        size: att.size ?? 0,
      })
      attachmentsByMessageId.set(att.messageId, list)
      if (!seenAttachmentIds.has(att.id) && reusedAttachmentIds.length < MAX_ATTACHMENTS_PER_MESSAGE) {
        seenAttachmentIds.add(att.id)
        reusedAttachmentIds.push(att.id)
      }
    }

    const excerptByMessageAndPageId = new Map<string, string>()
    if (pageRows.length > 0) {
      for (const message of orderedMessages) {
        const rawEmbeds = Array.isArray(message.embeds) ? message.embeds : undefined
        for (const page of getAlookPageEmbeds(rawEmbeds)) {
          if (page.excerpt) excerptByMessageAndPageId.set(`${message.id}:${page.id}`, page.excerpt)
        }
        const nested = extractForwardedMessageFromEmbeds(rawEmbeds).card
        for (const nestedItem of nested?.items ?? []) {
          for (const page of nestedItem.pages ?? []) {
            if (page.excerpt && !excerptByMessageAndPageId.has(`${message.id}:${page.id}`)) {
              excerptByMessageAndPageId.set(`${message.id}:${page.id}`, page.excerpt)
            }
          }
        }
      }
    }

    const pagesByMessageId = new Map<string, AlookPageEmbed[]>()
    const boundPageIds: string[] = []
    const seenBoundPageIds = new Set<string>()
    for (const page of pageRows) {
      if (!seenBoundPageIds.has(page.id)) {
        if (boundPageIds.length >= MAX_ATTACHMENTS_PER_MESSAGE) continue
        seenBoundPageIds.add(page.id)
        boundPageIds.push(page.id)
      }
      const list = pagesByMessageId.get(page.messageId) ?? []
      if (!list.some((entry) => entry.id === page.id)) {
        const excerpt = excerptByMessageAndPageId.get(`${page.messageId}:${page.id}`)
        list.push({
          kind: ALOOK_PAGE_EMBED_KIND,
          id: page.id,
          type: page.type,
          title: page.title,
          ...(excerpt ? { excerpt } : {}),
        })
        pagesByMessageId.set(page.messageId, list)
      }
    }

    const items: ForwardedMessageItem[] = []
    for (const message of orderedMessages) {
      const nestedForward = extractForwardedMessageFromEmbeds(
        Array.isArray(message.embeds) ? message.embeds : undefined,
      ).card
      const messageAttachments = attachmentsByMessageId.get(message.id)
      const messagePages = pagesByMessageId.get(message.id)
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
      const avatar = canonicalCommunityUserImage(
        message.authorId,
        message.authorImage,
        message.authorAvatarVersion,
      )
      items.push({
        authorName: message.authorName || "Unknown",
        ...(avatar ? { authorAvatar: avatar } : {}),
        ...(message.authorAvatarVersion !== undefined
          ? { authorAvatarVersion: message.authorAvatarVersion }
          : {}),
        authorId: message.authorId,
        content: contentText,
        createdAt: message.createdAt,
        ...(messageAttachments && messageAttachments.length > 0
          ? { attachments: messageAttachments }
          : {}),
        ...(messagePages && messagePages.length > 0
          ? { pages: messagePages }
          : {}),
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
      const sourceIsPrivate = await queries.communityChannel.isChannelPrivate(
        db,
        sourceAccess.channel.id,
      )
      if (!sourceIsPrivate) {
        sourceLabel = `#${sourceAccess.channel.name}`
        if (!sourceAccess.channel.parentChannelId) {
          const serverRow = await queries.communityServer.getServer(
            db,
            sourceAccess.channel.serverId,
          )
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

    return sendHumanForwardedMessage(makeMessageSendDeps(c, db), {
      authorId: userId,
      target: targetResolved.value.target,
      content: comment?.trim() ?? "",
      embeds: JSON.stringify([forwardEmbed]),
      attachmentIds: reusedAttachmentIds.length > 0 ? reusedAttachmentIds : undefined,
      extraStatementsForMessage: boundPageIds.length > 0
        ? (messageId) => boundPageIds.map((id) =>
            queries.communityPage.pageBindingStatement(db, { id, messageId, authorId: userId }),
          )
        : undefined,
      clientNonce: nonce,
      contract,
    })
  },
)
