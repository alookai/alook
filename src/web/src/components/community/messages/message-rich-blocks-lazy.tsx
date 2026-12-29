"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadMessageRichBlocksBundle = () => import("./message-rich-blocks-bundle")

const botApprovalCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotApprovalCard),
  undefined,
  { label: "approval card" },
)

const botCreationRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotCreationRequestCard),
  undefined,
  { label: "bot request" },
)

const serverSetupRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.ServerSetupRequestCard),
  undefined,
  { label: "server setup request" },
)

const botTriggerRequestCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotTriggerRequestCard),
  undefined,
  { label: "trigger request" },
)

const emailSendApprovalCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.LiveEmailSendApprovalCard),
  undefined,
  { label: "email approval" },
)

const decisionCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.DecisionCard),
  undefined,
  { label: "decision card" },
)

const botErrorCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotErrorCard),
  undefined,
  { label: "bot error" },
)

const botErrorFoldRowLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.BotErrorFoldRow),
  undefined,
  { label: "bot errors", silent: true },
)

const forwardedMessageCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.ForwardedMessageCard),
  undefined,
  { label: "forwarded message" },
)

const messageEmbedListLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.MessageEmbedList),
  undefined,
  { label: "attachments", silent: true },
)

const foldedAttachmentsShelfLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.FoldedAttachmentsShelf),
  undefined,
  { label: "folded attachments", silent: true },
)

const attachmentCardLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.AttachmentCard),
  undefined,
  { label: "attachment", silent: true },
)

const messageImageAttachmentLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.MessageImageAttachment),
  undefined,
  { label: "image", silent: true },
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
