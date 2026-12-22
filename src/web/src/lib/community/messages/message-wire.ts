import { BUSINESS_SCHEMA_VERSION, CommunityMessageResourceSchema, extractBotErrorFromEmbeds, extractBotMemoryUpdateFromEmbeds, extractBotTriggerRequestEmbed, extractDecisionCardFromEmbeds, extractEmailSendApprovalEmbed, extractForwardedMessageFromEmbeds, messagePreview, stripPiiRedactionEmbeds, type CommunityMessageResource } from "@alook/shared"
import { WorkTurnEmbedSchema, type WorkTurnEmbed } from "@alook/shared/community-work-turn-embed"
import { MessageEmbedSchema, type Msg, type CanonicalMessage } from "@/lib/community/models/message"
import { avatarInitial } from "@/lib/community/media/avatar"
import { presentMessageAttachment } from "@/lib/community/media/attachment-presentation"
import { extractAlookPagesFromEmbeds } from "@/lib/community/media/open-artifact"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"

type UiEmbed = NonNullable<Msg["embeds"]>[number]
const richContentSchema = CommunityMessageResourceSchema.pick({ attachments: true, embeds: true }).strip()

export type PostedMessage = CommunityMessageResource

function omitUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(omitUndefined) as T
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)
    .map(([key, field]) => [key, omitUndefined(field)])) as T
}

function projectEmbed(value: unknown): UiEmbed | undefined {
  const parsed = MessageEmbedSchema.safeParse(value)
  return parsed.success ? omitUndefined(parsed.data) : undefined
}

function extractWorkTurnFromEmbeds(embeds: readonly unknown[]): { workTurn?: WorkTurnEmbed; otherEmbeds: unknown[] } {
  let workTurn: WorkTurnEmbed | undefined
  const otherEmbeds: unknown[] = []
  for (const entry of embeds) {
    if (!workTurn && entry && typeof entry === "object" && (entry as { kind?: unknown }).kind === "work_turn") {
      const parsed = WorkTurnEmbedSchema.safeParse(entry)
      if (parsed.success) {
        workTurn = parsed.data
        continue
      }
    }
    otherEmbeds.push(entry)
  }
  return { workTurn, otherEmbeds }
}

type RichContentProjection = Pick<Msg, "attachments" | "embeds" | "pages" | "botTrigger" | "emailSendApproval" | "decisionCard" | "botError" | "botMemoryUpdate" | "forwarded" | "workTurn">
const NO_REPLY_TARGET: object = {}
const richContentCache = new WeakMap<CommunityMessageResource, RichContentProjection>()
const presentedMessageCache = new WeakMap<CommunityMessageResource, WeakMap<object, Msg>>()

export function projectMessageRichContent(value: Pick<CommunityMessageResource, "attachments" | "embeds">): RichContentProjection {
  const cached = richContentCache.get(value as CommunityMessageResource)
  if (cached) return cached
  const { attachments, embeds } = richContentSchema.parse(value)
  const extracted = extractDecisionCardFromEmbeds(embeds)
  const extractedPages = extractAlookPagesFromEmbeds(extracted.otherEmbeds)
  const extractedBotError = extractBotErrorFromEmbeds(extractedPages.otherEmbeds)
  const extractedBotMemory = extractBotMemoryUpdateFromEmbeds(extractedBotError.otherEmbeds)
  const extractedForward = extractForwardedMessageFromEmbeds(extractedBotMemory.otherEmbeds)
  const extractedWorkTurn = extractWorkTurnFromEmbeds(extractedForward.otherEmbeds)
  const extractedBotTrigger = extractBotTriggerRequestEmbed(embeds)
  const extractedEmailApproval = extractEmailSendApprovalEmbed(embeds)
  const remainingEmbeds = stripPiiRedactionEmbeds(extractedWorkTurn.otherEmbeds) ?? []
  const genericEmbeds = remainingEmbeds.flatMap((entry) => {
    const embed = projectEmbed(entry)
    return embed ? [embed] : []
  })
  const projected: RichContentProjection = {
    ...(attachments ? { attachments: attachments.map(presentMessageAttachment) } : {}),
    ...(embeds
      ? { embeds: genericEmbeds }
      : {}),
    ...(extractedPages.pages.length > 0 ? { pages: extractedPages.pages } : {}),
    ...(extractedBotTrigger ? { botTrigger: extractedBotTrigger } : {}),
    ...(extractedEmailApproval ? { emailSendApproval: extractedEmailApproval } : {}),
    ...(extracted.card ? { decisionCard: extracted.card } : {}),
    ...(extractedBotError.card ? { botError: extractedBotError.card } : {}),
    ...(extractedBotMemory.card ? { botMemoryUpdate: extractedBotMemory.card } : {}),
    ...(extractedForward.card ? { forwarded: extractedForward.card } : {}),
    ...(extractedWorkTurn.workTurn ? { workTurn: extractedWorkTurn.workTurn } : {}),
  }
  richContentCache.set(value as CommunityMessageResource, projected)
  return projected
}

export function presentCanonicalMessage(message: CommunityMessageResource, replyTarget?: CommunityMessageResource): Msg {
  const replyId = message.replyTo?.id ?? message.replyToId
  const resolvedReply = replyId && replyTarget?.id === replyId && replyTarget.channelId === message.channelId ? replyTarget : undefined
  const replyKey: object = resolvedReply ?? NO_REPLY_TARGET
  let byReply = presentedMessageCache.get(message)
  const cached = byReply?.get(replyKey)
  if (cached) return cached

  const resolvedReplyWorkTurn = resolvedReply ? projectMessageRichContent(resolvedReply).workTurn : undefined
  const resolvedReplyText = resolvedReply
    ? (messagePreview(resolvedReply) || (resolvedReplyWorkTurn ? formatWorkTurnFallbackText(resolvedReplyWorkTurn) : ""))
    : ""
  const { channelId: _channelId, replyToId, clientNonce, authorAvatar, attachments: _attachments, embeds: _embeds, thread, replyTo, ...fields } = message
  const presentedReply: Msg["replyTo"] = replyTo
    ? replyTo.deleted
      ? { ...replyTo, text: "" }
      : resolvedReply?.deletedAt
        ? {
            id: replyTo.id,
            authorName: "Deleted user",
            deleted: true,
            text: "",
          }
        : {
            ...replyTo,
            ...(resolvedReplyWorkTurn
              ? { authorId: undefined, authorName: runtimeLabel(resolvedReplyWorkTurn.runtime) }
              : {}),
            text: resolvedReplyText,
            ...(!resolvedReply ? { loading: true } : {}),
          }
    : replyToId
      ? resolvedReply
        ? resolvedReply.deletedAt
          ? {
              id: resolvedReply.id,
              authorName: "Deleted user",
              deleted: true,
              text: "",
            }
          : {
              id: resolvedReply.id,
              ...(resolvedReplyWorkTurn
                ? { authorName: runtimeLabel(resolvedReplyWorkTurn.runtime) }
                : { authorId: resolvedReply.authorId, authorName: resolvedReply.authorName ?? "" }),
              text: resolvedReplyText,
            }
        : {
            id: replyToId,
            authorName: "",
            text: "",
            loading: true,
          }
      : undefined
  const presented: Msg = {
    ...fields,
    ...(presentedReply ? { replyTo: presentedReply } : {}),
    ...(authorAvatar === undefined ? {} : { authorAvatar: authorAvatar ?? avatarInitial(message.authorName ?? "") }),
    ...(clientNonce != null ? { clientNonce } : {}),
    ...(thread ? { thread: presentMessageThread(thread) } : {}),
    ...projectMessageRichContent(message),
  }
  if (!byReply) {
    byReply = new WeakMap()
    presentedMessageCache.set(message, byReply)
  }
  byReply.set(replyKey, presented)
  return presented
}

function presentMessageThread(thread: NonNullable<CommunityMessageResource["thread"]>): NonNullable<Msg["thread"]> {
  const { participants, ...fields } = thread
  return { ...fields,
    ...(participants ? { participants: participants.map((participant) => ({
      ...participant, avatar: participant.avatar ?? avatarInitial(participant.name),
    })) } : {}),
  }
}

export function projectCommunityMessageCreate(message: unknown, channelId: string, contract: number = BUSINESS_SCHEMA_VERSION): CanonicalMessage {
  if (contract !== BUSINESS_SCHEMA_VERSION) throw new Error("Message resource protocol mismatch")
  const full = CommunityMessageResourceSchema.parse(message)
  if (full.channelId !== channelId) throw new Error("Message resource scope mismatch")
  return full
}

export function projectPostedMessage(message: PostedMessage, clientNonce: string, channelId: string): CanonicalMessage {
  const full = CommunityMessageResourceSchema.parse(message)
  if (full.channelId !== channelId || (clientNonce && full.clientNonce !== clientNonce)) throw new Error("Posted message confirmation mismatch")
  return full
}
