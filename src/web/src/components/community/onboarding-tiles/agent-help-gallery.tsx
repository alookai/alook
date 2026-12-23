"use client"

import { BotParallelWorkTile } from "./bot-parallel-work-tile"
import { BotPrivacyTile } from "./bot-privacy-tile"
import { BotRichOutputTile } from "./bot-rich-output-tile"
import { BotScheduleTriggerTile } from "./bot-schedule-trigger-tile"
import { HelpGalleryDialog, type HelpGallerySlide } from "./help-gallery-dialog"
import { MemoryTile } from "./memory-tile"

export const AGENT_HELP_SLIDES: readonly HelpGallerySlide[] = [
  {
    key: "memory",
    title: "Remembers what matters",
    tile: MemoryTile,
    body: "Your bot remembers your preferences, rules, and context across chats — even after a restart.",
  },
  {
    key: "parallel",
    title: "Works in parallel",
    tile: BotParallelWorkTile,
    body: "Keep chatting while your bot handles longer work in the background and tracks active tasks.",
  },
  {
    key: "rich-output",
    title: "Interactive cards & Docs",
    tile: BotRichOutputTile,
    body: "Beyond plain text — bots share interactive cards, live Docs, Slides, and shareable Pages right in chat.",
  },
  {
    key: "schedules",
    title: "Schedules & triggers",
    tile: BotScheduleTriggerTile,
    body: "Set recurring schedules or connect email and webhooks so your bot follows up on time.",
  },
  {
    key: "privacy",
    title: "Private & in your control",
    tile: BotPrivacyTile,
    body: "Hide your bots as regular members in servers, block sensitive data locally, and choose where they act.",
  },
] as const

export function AgentHelpGallery({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <HelpGalleryDialog
      open={open}
      onOpenChange={onOpenChange}
      title="How your bots work"
      description="Five things your bots can do for you."
      slides={AGENT_HELP_SLIDES}
      idPrefixBase="agent-help"
      testId="agent-help-gallery"
    />
  )
}
