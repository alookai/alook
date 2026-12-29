import type { CommunityMessageResource } from "../community/resources"
import {
  extractDecisionCardFromEmbeds,
  formatDecisionCardSummary,
  type DecisionCardEmbed,
} from "../community/decision-card"
import {
  extractBotErrorFromEmbeds,
  formatBotErrorFallbackContent,
  type BotErrorEmbed,
} from "../community/bot-error-card"
import {
  extractBotMemoryUpdateFromEmbeds,
  formatBotMemoryUpdateFallbackContent,
  type BotMemoryUpdateEmbed,
} from "../community/bot-memory-update"
import {
  extractForwardedMessageFromEmbeds,
  formatForwardedMessagePreview,
  type ForwardedMessageEmbed,
} from "../community/forward"
import { getAlookPageEmbeds, type AlookPageEmbed } from "../community/page"
import {
  extractEmailSendApprovalEmbed,
  type EmailSendApprovalEmbed,
} from "../contracts/email-trigger-contract"
import { truncateMessagePreview } from "../constants/community"
import {
  finalizePreviewText,
  formatCoreStructuredSummary,
  formatPreviewAttachmentText,
  messagePreviewCoreText,
  renderMarkdownPreviewContent,
  resolvePreviewMode,
  type MessagePreviewAttachment,
  type MessagePreviewEmailSendApproval,
  type MessagePreviewMode,
  type MessagePreviewOptions,
  type MessagePreviewPage,
} from "./message-preview-core"

export type {
  MessagePreviewAttachment,
  MessagePreviewEmailSendApproval,
  MessagePreviewMode,
  MessagePreviewOptions,
  MessagePreviewPage,
}

export type MessagePreviewInput = Partial<Pick<CommunityMessageResource,
  "content" | "type" | "systemKind" | "embeds"
>> & {
  attachments?: readonly MessagePreviewAttachment[]
  pages?: readonly (AlookPageEmbed | MessagePreviewPage)[]
  approval?: Pick<NonNullable<CommunityMessageResource["approval"]>, "friendshipId">
  botCreation?: Pick<NonNullable<CommunityMessageResource["botCreation"]>, "requestId">
  serverSetup?: Pick<NonNullable<CommunityMessageResource["serverSetup"]>, "requestId" | "name">
  botTrigger?: Pick<NonNullable<CommunityMessageResource["botTrigger"]>, "requestId" | "targetName" | "action">
  emailSendApproval?: EmailSendApprovalEmbed | MessagePreviewEmailSendApproval
  decisionCard?: DecisionCardEmbed
  botError?: BotErrorEmbed
  botMemoryUpdate?: BotMemoryUpdateEmbed
  forwarded?: ForwardedMessageEmbed
}

export function messagePreviewText(
  message: MessagePreviewInput,
  options?: MessagePreviewOptions,
): string {
  const emailSendApproval = message.emailSendApproval ?? extractEmailSendApprovalEmbed(message.embeds) ?? undefined
  const structured = formatCoreStructuredSummary({ ...message, emailSendApproval })
  if (structured !== null) return finalizePreviewText(structured, options)

  const decisionCard = message.decisionCard ?? extractDecisionCardFromEmbeds(message.embeds).card
  if (decisionCard) {
    return finalizePreviewText(formatDecisionCardSummary(decisionCard), options)
  }
  const botError = message.botError ?? extractBotErrorFromEmbeds(message.embeds).card
  if (botError) {
    return finalizePreviewText(formatBotErrorFallbackContent(botError), options)
  }
  const botMemoryUpdate = message.botMemoryUpdate ?? extractBotMemoryUpdateFromEmbeds(message.embeds).card
  if (botMemoryUpdate) {
    return finalizePreviewText(formatBotMemoryUpdateFallbackContent(botMemoryUpdate), options)
  }

  const forwarded = message.forwarded ?? extractForwardedMessageFromEmbeds(message.embeds).card
  if (forwarded) {
    const mode = resolvePreviewMode(options)
    const { text } = renderMarkdownPreviewContent(message.content ?? "", message.attachments, mode)
    const cleanComment = finalizePreviewText(text, { ...options, mode: "single-line" })
    const forwardSummary = finalizePreviewText(formatForwardedMessagePreview(forwarded), {
      ...options,
      mode: "single-line",
    })
    return cleanComment ? `${cleanComment} · ${forwardSummary}` : forwardSummary
  }

  const pages = message.pages?.length ? message.pages : getAlookPageEmbeds(message.embeds)
  if (pages.length > 0 && !message.pages?.length) {
    const mode = resolvePreviewMode(options)
    const { text, selected } = renderMarkdownPreviewContent(message.content ?? "", message.attachments, mode)
    const attachments = (message.attachments ?? [])
      .filter((attachment) => !attachment.id || !selected.has(attachment.id))
      .map(formatPreviewAttachmentText)
    const pageTitles = !text.trim() && attachments.length === 0
      ? pages.map((page) => page.title?.trim() ?? "").filter(Boolean)
      : []
    const joined = [text, ...attachments, ...pageTitles]
      .filter(Boolean)
      .join(mode === "multiline" ? "\n" : " ")
    const result = finalizePreviewText(joined, options)
    return result || (message.systemKind === "thread" ? "Thread created" : "")
  }

  return messagePreviewCoreText(message, options)
}

export function messagePreview(
  message: MessagePreviewInput,
  options?: MessagePreviewOptions,
): string {
  return truncateMessagePreview(messagePreviewText(message, options))
}
