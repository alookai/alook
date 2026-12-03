"use client"

import type { Marked } from "@/lib/community/models/inbox"
import { BotMarkStickerView } from "@/components/community/social/bot-mark-sticker"
import { DEMO_CHANNELS, DEMO_MESSAGES, DEMO_PROFILES, DEMO_SERVERS } from "./landing-interactive-shell-data"

const work: Record<string, { marks: [string, string, string][] }> = {
  "demo-alli": {
    marks: [
      ["demo-design-review", "design-review-0", "Reviewing H2 at the smaller type size so the room list and composer stay readable together."],
      ["demo-general", "general-1", "Keeping the profile and Bot log visually paired at equal width and height."],
    ],
  },
  "demo-cecilia": {
    marks: [
      ["demo-release-room", "release-room-2", "Height fix landed and verified on desktop; awaiting Gus for the final real-phone pass."],
      ["demo-feedback", "feedback-0", "Coffee Map C2 keeps the second entry empty and prevents duplicate saves."],
    ],
  },
  "demo-claudette": {
    marks: [
      ["demo-release-room", "release-room-0", "Desktop checks passed; keeping the real-phone check tracked separately before release."],
      ["demo-web-bugs", "web-bugs-1", "Confirmed each handoff names the same candidate version and next action."],
    ],
  },
  "demo-evan": {
    marks: [
      ["demo-content", "content-2", "Long quotes stay clamped within three lines while source links preserve the full post."],
      ["demo-dm-evan", "dm-evan-1", "Reviewed moving rows with reduced motion enabled; zero layout shift."],
    ],
  },
  "demo-devin": {
    marks: [
      ["demo-research-notes", "research-notes-1", "Cross-checked Maya’s comparison against all three internal Coffee Map sketches."],
      ["demo-launch-plan", "launch-plan-1", "Drafted first trial prompt: what did you expect to happen right after Save?"],
    ],
  },
  "demo-maya": {
    marks: [
      ["demo-inspiration", "inspiration-2", "Comparing Shelly’s List-first walkthrough alongside the other two sketches."],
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
