"use client"

import { errors_lazy_target_approval_card } from "#paraglide/messages/errors_lazy_target_approval_card"
import { errors_lazy_target_attachment } from "#paraglide/messages/errors_lazy_target_attachment"
import { errors_lazy_target_attachments } from "#paraglide/messages/errors_lazy_target_attachments"
import { errors_lazy_target_bot_error } from "#paraglide/messages/errors_lazy_target_bot_error"
import { errors_lazy_target_bot_errors } from "#paraglide/messages/errors_lazy_target_bot_errors"
import { errors_lazy_target_bot_request } from "#paraglide/messages/errors_lazy_target_bot_request"
import { errors_lazy_target_decision_card } from "#paraglide/messages/errors_lazy_target_decision_card"
import { errors_lazy_target_email_approval } from "#paraglide/messages/errors_lazy_target_email_approval"
import { errors_lazy_target_folded_attachments } from "#paraglide/messages/errors_lazy_target_folded_attachments"
import { errors_lazy_target_forwarded_message } from "#paraglide/messages/errors_lazy_target_forwarded_message"
import { errors_lazy_target_image } from "#paraglide/messages/errors_lazy_target_image"
import { errors_lazy_target_server_setup_request } from "#paraglide/messages/errors_lazy_target_server_setup_request"
import { errors_lazy_target_trigger_request } from "#paraglide/messages/errors_lazy_target_trigger_request"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadMessageRichBlocksBundle = () => import("./message-rich-blocks-bundle")

const botApprovalCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotApprovalCard),
  undefined,
  { stage: "approval card", displayLabel: errors_lazy_target_approval_card },
)

const botCreationRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotCreationRequestCard),
  undefined,
  { stage: "bot request", displayLabel: errors_lazy_target_bot_request },
)

const serverSetupRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.ServerSetupRequestCard),
  undefined,
  { stage: "server setup request", displayLabel: errors_lazy_target_server_setup_request },
)

const botTriggerRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotTriggerRequestCard),
  undefined,
  { stage: "trigger request", displayLabel: errors_lazy_target_trigger_request },
)

const emailSendApprovalCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.LiveEmailSendApprovalCard),
  undefined,
  { stage: "email approval", displayLabel: errors_lazy_target_email_approval },
)

const decisionCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.DecisionCard),
  undefined,
  { stage: "decision card", displayLabel: errors_lazy_target_decision_card },
)

const botErrorCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotErrorCard),
  undefined,
  { stage: "bot error", displayLabel: errors_lazy_target_bot_error },
)

const botErrorFoldRowLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotErrorFoldRow),
  undefined,
  { stage: "bot errors", displayLabel: errors_lazy_target_bot_errors },
)

const forwardedMessageCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.ForwardedMessageCard),
  undefined,
  { stage: "forwarded message", displayLabel: errors_lazy_target_forwarded_message },
)

const messageEmbedListLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.MessageEmbedList),
  undefined,
  { stage: "attachments", displayLabel: errors_lazy_target_attachments },
)

const foldedAttachmentsShelfLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.FoldedAttachmentsShelf),
  undefined,
  { stage: "folded attachments", displayLabel: errors_lazy_target_folded_attachments },
)

const attachmentCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.AttachmentCard),
  undefined,
  { stage: "attachment", displayLabel: errors_lazy_target_attachment },
)

const messageImageAttachmentLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.MessageImageAttachment),
  undefined,
  { stage: "image", displayLabel: errors_lazy_target_image },
)

export const LazyBotApprovalCard = botApprovalCardLazy.Component
export const LazyBotCreationRequestCard = botCreationRequestCardLazy.Component
export const LazyServerSetupRequestCard = serverSetupRequestCardLazy.Component
export const LazyBotTriggerRequestCard = botTriggerRequestCardLazy.Component
export const LazyEmailSendApprovalCard = emailSendApprovalCardLazy.Component
export const LazyDecisionCard = decisionCardLazy.Component
export const LazyBotErrorCard = botErrorCardLazy.Component
export const LazyBotErrorFoldRow = botErrorFoldRowLazy.Component
export const LazyForwardedMessageCard = forwardedMessageCardLazy.Component
export const LazyMessageEmbedList = messageEmbedListLazy.Component
export const LazyFoldedAttachmentsShelf = foldedAttachmentsShelfLazy.Component
export const LazyAttachmentCard = attachmentCardLazy.Component
export const LazyMessageImageAttachment = messageImageAttachmentLazy.Component

export function preloadMessageRichBlocks(): Promise<void> {
  return Promise.all([
    botApprovalCardLazy.preload(),
    botCreationRequestCardLazy.preload(),
    serverSetupRequestCardLazy.preload(),
    botTriggerRequestCardLazy.preload(),
    emailSendApprovalCardLazy.preload(),
    decisionCardLazy.preload(),
    botErrorCardLazy.preload(),
    botErrorFoldRowLazy.preload(),
    forwardedMessageCardLazy.preload(),
    messageEmbedListLazy.preload(),
    foldedAttachmentsShelfLazy.preload(),
    attachmentCardLazy.preload(),
    messageImageAttachmentLazy.preload(),
  ]).then(() => undefined, () => undefined)
}
