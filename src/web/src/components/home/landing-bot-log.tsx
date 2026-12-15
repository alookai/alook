"use client"

import type { Marked } from "@/lib/community/models/inbox"
import { BotMarkStickerView } from "@/components/community/social/bot-mark-sticker"
import { DEMO_CHANNELS, DEMO_MESSAGES, DEMO_PROFILES, DEMO_SERVERS } from "./landing-interactive-shell-data"

const work: Record<string, { marks: [string, string, string][] }> = {
  "demo-alli": {
    marks: [
      ["demo-design-review", "design-review-0", "Split onboarding into “Connect this computer” and “Explore on mobile first” with inline security cues."],
      ["demo-client-launch", "client-launch-0", "Updated Acme’s partner onboarding banner and confirmed mobile + desktop layouts before launch."],
    ],
  },
  "demo-cecilia": {
    marks: [
      ["demo-release-room", "release-room-2", "Q2 onboarding refresh and Slack partner bridge verified; awaiting final launch signal."],
      ["demo-automation", "automation-0", "Stripe failed-payment trigger active and routing clean context into the team room."],
    ],
  },
  "demo-claudette": {
    marks: [
      ["demo-release-room", "release-room-0", "Verified channel permissions, local PII redaction, and desktop + mobile flows with zero regressions."],
      ["demo-automation", "automation-2", "Shared weekly schedule active — open GitHub blockers and Slack escalations post every Monday at 9:00 AM."],
    ],
  },
  "demo-evan": {
    marks: [
      ["demo-automation", "automation-1", "GitHub and Linear triggers connected to post concise release summaries with raw CI logs filtered out."],
      ["demo-dm-evan", "dm-evan-1", "Kept automated release posts scoped to user-facing changes and approval items."],
    ],
  },
  "demo-devin": {
    marks: [
      ["demo-customer-notes", "customer-notes-0", "Synthesized 40 onboarding interviews into three clear priorities: BYO subscriptions, local PII clarity, and mobile preview."],
      ["demo-community-help", "community-help-0", "Answered community security question on local file boundaries and outgoing PII filters."],
    ],
  },
  "demo-maya": {
    marks: [
      ["demo-customer-notes", "customer-notes-1", "Flagged Slack/Telegram/Feishu bridges and Stripe/GitHub triggers as top under-discovered capabilities."],
      ["demo-launch-plan", "launch-plan-4", "Keeping follow-up trial questions collected in the shared project room for Tracy."],
    ],
  },
}

export const DEMO_BOT_LOGS = Object.fromEntries(Object.entries(work).map(([id, item]) => {
  const marks: Marked[] = item.marks.map(([channelId, messageId, note], index) => {
    const server = DEMO_SERVERS.find((server) => DEMO_CHANNELS[server.id].some((group) => group.channels.some((channel) => channel.id === channelId)))
    const channel = server ? DEMO_CHANNELS[server.id].flatMap((group) => group.channels).find((channel) => channel.id === channelId) : undefined
    const source = DEMO_MESSAGES[channelId].find((message) => message.id === messageId)!
    const author = DEMO_PROFILES.get(source.authorId!)
    const m = { ...source, authorName: author?.name, authorAvatar: author?.avatar ?? undefined }
    const timestamp = `2026-10-21T06:${55 + index}:00.000Z`
    return {
      id: `${id}-mark-${m.id}`,
      server: server?.name ?? "DM",
      serverId: server?.id ?? null,
      channel: channel?.name ?? "Gus",
      channelId,
      note,
      markedAt: timestamp,
      noteUpdatedAt: timestamp,
      m,
    }
  })
  return [id, { marks }]
}))

export function LandingBotLog({ botId }: { botId: string }) {
  const log = DEMO_BOT_LOGS[botId]
  if (!log) return null
  return (
    <BotMarkStickerView
      active
      showStop={false}
      stopPending={false}
      onStop={() => {}}
      marks={log.marks}
      isLoading={false}
      isError={false}
    />
  )
}
