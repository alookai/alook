import {
  ALOOK_FORWARD_EMBED_KIND,
  ALOOK_PAGE_EMBED_KIND,
  BotForwardMessagesRequestSchema,
  canonicalCommunityUserImage,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  DECISION_CARD_MESSAGE_TYPE,
  extractBotErrorFromEmbeds,
  extractBotMemoryUpdateFromEmbeds,
  extractBotTriggerRequestEmbed,
  extractDecisionCardFromEmbeds,
  extractEmailSendApprovalEmbed,
  extractForwardedMessageFromEmbeds,
  formatHandle,
  formatRef,
  ForwardMessagesRequestSchema,
  getAlookPageEmbeds,
  isSystemMessageType,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_FORWARDED_ITEM_CONTENT_LENGTH,
  parseForwardMessageRefs,
  parseForwardTargetRef,
  requestedCommunityContract,
  type AlookPageEmbed,
  type ForwardedMessageAttachmentSummary,
  type ForwardedMessageEmbed,
  type ForwardedMessageItem,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { Hono } from "hono"
import { flattenError } from "zod"
import { requireCommunityActor } from "../../middleware/auth"
import { ATTACHMENT_REUPLOAD_HINT } from "../../services/attachment-upload"
import { getPrimaryDb } from "../../services/db"
import { sendBotForwardedMessage, sendHumanForwardedMessage } from "../../services/message-send"
import { checkRateLimit } from "../../services/rate-limit"
import { resolveMessageTarget, type ApiDoorTarget } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import { makeMessageSendDeps, parseJsonBody, parseLocalMachineIdHeader } from "../route-helpers"

const DM_FORWARD_FORBIDDEN_HINT =
  "1:1 DM messages cannot be forwarded outward by a bot; keep DM content inside the 1:1 DM "
  + "or summarize explicitly only if your owner authorized sharing."

function truncateForwardedContent(text: string): string {
  if (text.length <= MAX_FORWARDED_ITEM_CONTENT_LENGTH) return text
  return `${text.slice(0, MAX_FORWARDED_ITEM_CONTENT_LENGTH - 1)}…`
}

type SourceMessageRow = Awaited<
  ReturnType<typeof queries.communityMessage.getMessagesByIdsInScope>
>[number]

function validateForwardableMessages(
  orderedMessages: readonly SourceMessageRow[],
): Response | null {
  for (const message of orderedMessages) {
    if (isSystemMessageType(message.type)) {
      return Response.json({ error: "system messages cannot be forwarded" }, { status: 400 })
    }
    const rawEmbeds = Array.isArray(message.embeds) ? message.embeds : undefined
    if (
      message.type === "bot_trigger_request"
      || message.type === "bot_creation_request"
      || message.type === "server_setup_request"
      || message.type === DECISION_CARD_MESSAGE_TYPE
      || Boolean(message.friendshipId)
      || extractDecisionCardFromEmbeds(rawEmbeds).card
      || extractBotErrorFromEmbeds(rawEmbeds).card
      || extractBotMemoryUpdateFromEmbeds(rawEmbeds).card
      || extractEmailSendApprovalEmbed(rawEmbeds)
      || extractBotTriggerRequestEmbed(rawEmbeds)
    ) {
      return Response.json(
        { error: "interactive or system cards cannot be forwarded" },
        { status: 400 },
      )
    }
  }
  return null
}

async function buildForwardPayload(
  db: Database,
  params: {
    actorKind: "human" | "bot"
    actorUserId: string
    orderedMessages: readonly SourceMessageRow[]
    sourceTarget: ApiDoorTarget
    target: ApiDoorTarget
  },
): Promise<
  | {
      ok: true
      forwardEmbed: ForwardedMessageEmbed
      reusedAttachmentIds: string[]
      boundPageIds: string[]
    }
  | { ok: false; response: Response }
> {
  const { actorKind, actorUserId, orderedMessages, sourceTarget, target } = params
  const orderedMessageIds = orderedMessages.map((message) => message.id)
  const [attachments, pageRows] = await Promise.all([
    queries.communityAttachment.listByMessageIds(db, orderedMessageIds),
    queries.communityPage.listByMessageIds(db, orderedMessageIds),
  ])

  const attachmentsByMessageId = new Map<string, ForwardedMessageAttachmentSummary[]>()
  const reusedAttachmentIds: string[] = []
  const seenAttachmentIds = new Set<string>()
  for (const att of attachments) {
    if (!seenAttachmentIds.has(att.id)) {
      if (reusedAttachmentIds.length >= MAX_ATTACHMENTS_PER_MESSAGE) continue
      seenAttachmentIds.add(att.id)
      reusedAttachmentIds.push(att.id)
    }
    const list = attachmentsByMessageId.get(att.messageId) ?? []
    list.push({
      id: att.id,
      filename: att.filename,
      contentType: att.contentType ?? "application/octet-stream",
      size: att.size ?? 0,
    })
    attachmentsByMessageId.set(att.messageId, list)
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

  if (actorKind === "bot") {
    const targetChannelId = target.target.channelId
    const [attachableRows, publishablePages] = await Promise.all([
      reusedAttachmentIds.length > 0
        ? queries.communityAttachment.listBotAttachableAttachmentsByIds(
            db,
            reusedAttachmentIds,
            actorUserId,
            { targetChannelId },
          )
        : Promise.resolve([]),
      boundPageIds.length > 0
        ? queries.communityPage.listBotPublishableHouseholdResources(db, {
            pageIds: boundPageIds,
            botId: actorUserId,
            targetChannelId,
          })
        : Promise.resolve([]),
    ])

    const attachableById = new Map(attachableRows.map((row) => [row.id, row]))
    for (const attId of reusedAttachmentIds) {
      const attachable = attachableById.get(attId)
      if (!attachable || attachable.uploadScope === "remote_clone") {
        return {
          ok: false,
          response: Response.json(
            {
              error: `Attachment cannot be forwarded outward: ${attId}`,
              code: "ATTACHMENT_FORWARD_FORBIDDEN",
              hint: ATTACHMENT_REUPLOAD_HINT,
            },
            { status: 403 },
          ),
        }
      }
    }

    const publishableById = new Map(publishablePages.map((entry) => [entry.page.id, entry]))
    for (const pageId of boundPageIds) {
      const checked = publishableById.get(pageId)
      if (!checked || !checked.canPublish) {
        return {
          ok: false,
          response: Response.json(
            {
              error: queries.communityPage.BOT_PAGE_PUBLISH_FORBIDDEN_ERROR,
              code: "PAGE_FORWARD_FORBIDDEN",
            },
            { status: 403 },
          ),
        }
      }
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
      ...(messagePages && messagePages.length > 0 ? { pages: messagePages } : {}),
    })
  }

  const sourceAccess = sourceTarget.access
  const targetAccess = target.access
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
    const sourceIsPrivate =
      sourceAccess.isPrivate
      ?? (await queries.communityChannel.isChannelPrivate(db, sourceAccess.channel.id))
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

  return {
    ok: true,
    forwardEmbed: {
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind,
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(sourceRef ? { sourceRef } : {}),
      items,
    },
    reusedAttachmentIds,
    boundPageIds,
  }
}

export const messageForwardRoutes = new Hono<AppEnv>().post(
  "/forward",
  requireCommunityActor(),
  async (c) => {
    const actor = c.get("actor")!
    const [rawBody, jsonErr] = await parseJsonBody<unknown>(c.req.raw, "invalid JSON body")
    if (jsonErr) return jsonErr

    const db = getPrimaryDb(c.env.DB)
    let sourceResolved: Extract<Awaited<ReturnType<typeof resolveMessageTarget>>, { ok: true }>
    let targetResolved: Extract<Awaited<ReturnType<typeof resolveMessageTarget>>, { ok: true }>
    let orderedMessages: SourceMessageRow[]
    let comment: string | undefined
    let nonce: string | undefined
    let botDeliveryMeta:
      | {
          targetRef: string
          seenUpToSeq?: number
          ackCursors?: Array<{ channel: string; channelId?: string; seq: number }>
        }
      | undefined
    let humanContract = COMMUNITY_RESOURCE_CONTRACT_VERSION
    const sendDeps = makeMessageSendDeps(c, db)

    if (actor.kind === "bot") {
      const parsed = BotForwardMessagesRequestSchema.safeParse(rawBody)
      if (!parsed.success) {
        return c.json(
          { error: "invalid forward request", details: flattenError(parsed.error) },
          400,
        )
      }
      const { messageRefs, target, seenUpToSeq, ackCursors } = parsed.data
      comment = parsed.data.comment
      nonce = parsed.data.nonce
      const parsedRefs = parseForwardMessageRefs(messageRefs)
      if (!parsedRefs.ok) {
        return c.json({ error: parsedRefs.error, code: parsedRefs.code }, 400)
      }
      const parsedTarget = parseForwardTargetRef(target)
      if (!parsedTarget.ok) {
        return c.json(
          {
            error: parsedTarget.error,
            code: parsedTarget.code,
            ...(parsedTarget.hint ? { hint: parsedTarget.hint } : {}),
          },
          400,
        )
      }

      const [rateLimit, srcRes] = await Promise.all([
        checkRateLimit(c.env, "community:msgSend", actor.userId),
        resolveMessageTarget(db, actor.userId, { ref: parsedRefs.sourceChannelRef }, "bot", "read"),
      ])
      if (!rateLimit.allowed) {
        return Response.json(
          { error: "rate limited" },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
        )
      }
      if (!srcRes.ok) {
        return Response.json(
          { error: srcRes.error, ...(srcRes.hint ? { hint: srcRes.hint } : {}) },
          { status: srcRes.status },
        )
      }
      sourceResolved = srcRes

      const sourceAccess = sourceResolved.value.access
      const isSourceOneToOneDm =
        sourceAccess.surface === "dm"
        || (sourceAccess.surface === "channel" && sourceAccess.parentChannel?.type === "dm")

      let preResolvedSameDmTarget: ApiDoorTarget | undefined
      if (isSourceOneToOneDm) {
        const existingTarget = await resolveMessageTarget(
          db,
          actor.userId,
          { ref: parsedTarget.targetRef, createDmIfMissing: false, createThreadIfMissing: false },
          "bot",
          "communicate",
        )
        if (
          !existingTarget.ok
          || existingTarget.value.target.channelId !== sourceResolved.value.target.channelId
        ) {
          return c.json(
            {
              error: "1:1 DM messages cannot be forwarded outward to another conversation",
              code: "DM_FORWARD_FORBIDDEN",
              hint: DM_FORWARD_FORBIDDEN_HINT,
            },
            403,
          )
        }
        preResolvedSameDmTarget = existingTarget.value
      }

      const sourceMessages = await queries.communityMessage.getMessagesBySeqsInScope(
        db,
        parsedRefs.seqs,
        { channelId: sourceResolved.value.target.channelId },
      )
      if (
        sourceMessages.length === 0
        || sourceMessages.length !== parsedRefs.seqs.length
        || sourceMessages.some((message) => Boolean(message.deletedAt))
      ) {
        return c.json({ error: "one or more messages were not found" }, 404)
      }

      orderedMessages = [...sourceMessages].sort((a, b) => a.seq - b.seq)
      const invalidCardRes = validateForwardableMessages(orderedMessages)
      if (invalidCardRes) return invalidCardRes

      const dstRes = preResolvedSameDmTarget
        ? ({ ok: true as const, value: preResolvedSameDmTarget })
        : await resolveMessageTarget(
            db,
            actor.userId,
            {
              ref: parsedTarget.targetRef,
              createDmIfMissing: true,
              createThreadIfMissing: true,
              fanoutDeps: sendDeps,
            },
            "bot",
            "communicate",
          )
      if (!dstRes.ok) {
        return Response.json(
          { error: dstRes.error, ...(dstRes.hint ? { hint: dstRes.hint } : {}) },
          { status: dstRes.status },
        )
      }
      targetResolved = dstRes
      botDeliveryMeta = { targetRef: parsedTarget.targetRef, seenUpToSeq, ackCursors }
    } else {
      humanContract =
        requestedCommunityContract(c.req.raw.headers) ?? COMMUNITY_RESOURCE_CONTRACT_VERSION
      const parsed = ForwardMessagesRequestSchema.safeParse(rawBody)
      if (!parsed.success) {
        return c.json({ error: "invalid forward request" }, 400)
      }

      const { sourceChannelId, targetChannelId, messageIds } = parsed.data
      comment = parsed.data.comment
      nonce = parsed.data.nonce
      const uniqueMessageIds = [...new Set(messageIds)]

      const [rateLimit, srcRes, dstRes] = await Promise.all([
        checkRateLimit(c.env, "community:msgSend", actor.userId),
        resolveMessageTarget(db, actor.userId, { id: sourceChannelId }, "human", "read"),
        resolveMessageTarget(db, actor.userId, { id: targetChannelId }, "human", "communicate"),
      ])

      if (!rateLimit.allowed) {
        return Response.json(
          { error: "rate limited" },
          { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSec) } },
        )
      }
      if (!srcRes.ok) {
        return Response.json({ error: srcRes.error }, { status: srcRes.status })
      }
      if (!dstRes.ok) {
        return Response.json({ error: dstRes.error }, { status: dstRes.status })
      }
      sourceResolved = srcRes
      targetResolved = dstRes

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

      orderedMessages = [...sourceMessages].sort((a, b) => a.seq - b.seq)
      const invalidCardRes = validateForwardableMessages(orderedMessages)
      if (invalidCardRes) return invalidCardRes
    }

    if (targetResolved.value.target.kind === "forum") {
      return c.json(
        {
          error:
            "cannot forward directly into a forum; choose a channel, thread, or direct message",
        },
        400,
      )
    }

    const built = await buildForwardPayload(db, {
      actorKind: actor.kind,
      actorUserId: actor.userId,
      orderedMessages,
      sourceTarget: sourceResolved.value,
      target: targetResolved.value,
    })
    if (!built.ok) return built.response

    const targetChannelId = targetResolved.value.target.channelId
    const extraStatementsForMessage =
      built.boundPageIds.length > 0
        ? (messageId: string) =>
            built.boundPageIds.map((id) =>
              queries.communityPage.pageBindingStatement(db, {
                id,
                messageId,
                authorId: actor.userId,
                ...(actor.kind === "bot" ? { botPublishTargetChannelId: targetChannelId } : {}),
              }),
            )
        : undefined

    if (actor.kind === "bot") {
      const localMachineId = parseLocalMachineIdHeader(c.req.raw.headers)
      return sendBotForwardedMessage(
        sendDeps,
        actor.userId,
        {
          resolvedTarget: targetResolved.value,
          targetRef: botDeliveryMeta!.targetRef,
          content: comment?.trim() ?? "",
          embeds: JSON.stringify([built.forwardEmbed]),
          attachmentIds:
            built.reusedAttachmentIds.length > 0 ? built.reusedAttachmentIds : undefined,
          extraStatementsForMessage,
          seenUpToSeq: botDeliveryMeta!.seenUpToSeq,
          ackCursors: botDeliveryMeta!.ackCursors,
          nonce,
        },
        {
          ownerUserId: actor.ownerUserId,
          ...(localMachineId
            ? {
                localMachineId,
                verifiedBotBinding: { machineId: actor.machineId, isActive: actor.isActive },
              }
            : {}),
        },
      )
    }

    return sendHumanForwardedMessage(sendDeps, {
      authorId: actor.userId,
      target: targetResolved.value.target,
      content: comment?.trim() ?? "",
      embeds: JSON.stringify([built.forwardEmbed]),
      attachmentIds: built.reusedAttachmentIds.length > 0 ? built.reusedAttachmentIds : undefined,
      extraStatementsForMessage,
      clientNonce: nonce,
      contract: humanContract,
    })
  },
)
