"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"

const loadMessageRichBlocksBundle = () => import("./message-rich-blocks-bundle")

const workTurnBlocksLazy = createPreloadableLazy(
  () => loadMessageRichBlocksBundle().then((m) => m.WorkTurnBlocks),
  undefined,
  { label: "work turn" },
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

export const LazyWorkTurnBlocks = workTurnBlocksLazy.Component
export const LazyBotTriggerRequestCard = botTriggerRequestCardLazy.Component
export const LazyEmailSendApprovalCard = emailSendApprovalCardLazy.Component

export function preloadMessageRichBlocks(): Promise<void> {
  return Promise.all([
    workTurnBlocksLazy.preload(),
    botTriggerRequestCardLazy.preload(),
    emailSendApprovalCardLazy.preload(),
  ]).then(() => undefined, () => undefined)
}
