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

export const LazyBotApprovalCard = botApprovalCardLazy.Component
export const LazyBotCreationRequestCard = botCreationRequestCardLazy.Component
export const LazyServerSetupRequestCard = serverSetupRequestCardLazy.Component
export const LazyBotTriggerRequestCard = botTriggerRequestCardLazy.Component
export const LazyEmailSendApprovalCard = emailSendApprovalCardLazy.Component
export const LazyDecisionCard = decisionCardLazy.Component

export function preloadMessageRichBlocks(): Promise<void> {
  return Promise.all([
    botApprovalCardLazy.preload(),
    botCreationRequestCardLazy.preload(),
    serverSetupRequestCardLazy.preload(),
    botTriggerRequestCardLazy.preload(),
    emailSendApprovalCardLazy.preload(),
    decisionCardLazy.preload(),
  ]).then(() => undefined, () => undefined)
}
