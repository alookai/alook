"use client"

import * as m from "#paraglide/messages"
import {
  PublicBotCard,
  PublicChannelHeader,
  PublicComposerPreview,
  PublicMachineCard,
  PublicMessageRow,
} from "@/components/public-preview/public-preview-cards"
import { PublicPreviewShell } from "@/components/public-preview/public-preview-shell"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import type { AgentRuntimePage } from "@/lib/agents"

const HUB_RUNTIMES = [
  ["claude", "Claude"],
  ["codex-cli", "Codex CLI"],
  ["cursor", "Cursor"],
  ["agy", "Antigravity CLI"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["copilot", "GitHub Copilot"],
  ["qoder", "Qoder"],
] as const

const HUB_BOTS = [
  { name: "Nova", seed: "nova", runtime: "claude", subtitle: "Claude · sonnet-4-6" },
  { name: "Milo", seed: "milo", runtime: "codex-cli", subtitle: "Codex CLI · gpt-5.4" },
  { name: "Austina", seed: "austina", runtime: "agy", subtitle: "Antigravity CLI · Default" },
  { name: "Kai", seed: "kai", runtime: "cursor", subtitle: "Cursor · Default" },
] as const

const HUMAN_AVATARS = [
  LANDING_HUMAN_AVATARS.gus,
  LANDING_HUMAN_AVATARS.shelly,
  LANDING_HUMAN_AVATARS.tracy,
  LANDING_HUMAN_AVATARS.ruth,
  LANDING_HUMAN_AVATARS.noah,
] as const

export function AgentsHubPreview() {
  return (
    <PublicPreviewShell
      scene="machine"
      serverBadge={{ initial: "G", bg: "#0d9488", color: "#fff" }}
      ariaHidden
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-hidden p-6">
        <div className="flex flex-col gap-3">
          <div>
            <div className="font-heading text-lg font-medium text-foreground">
              {m.home_preview_machines_heading()}
            </div>
            <p className="text-xs text-muted-foreground">
              {m.agents_preview_machines_subline()}
            </p>
          </div>
          <PublicMachineCard
            machine={{
              id: "hub-machine",
              displayName: "Gus’s MacBook Pro",
              subtitle: "macOS · Apple Silicon · v0.1.71 · Last seen · Nov 24",
              platform: "darwin",
              runtimes: HUB_RUNTIMES,
            }}
          />
        </div>

        <div className="flex flex-col gap-3">
          <div className="font-heading text-lg font-medium text-foreground">
            {m.agents_preview_my_bots()}
          </div>
          <div className="grid grid-cols-2 gap-3">
            {HUB_BOTS.map((bot) => (
              <PublicBotCard key={bot.name} {...bot} />
            ))}
          </div>
        </div>
      </div>
    </PublicPreviewShell>
  )
}

export function AgentChannelPreview({ agent }: { agent: AgentRuntimePage }) {
  const channelName = agent.channelPreview.channelName.replace(/^#/, "")
  const humanAvatars = new Map<string, string>()
  for (const msg of agent.channelPreview.messages) {
    if (msg.isHuman && !humanAvatars.has(msg.author)) {
      humanAvatars.set(msg.author, HUMAN_AVATARS[humanAvatars.size % HUMAN_AVATARS.length])
    }
  }

  return (
    <PublicPreviewShell
      scene="server"
      server
      ariaHidden
      channels={[
        {
          id: "cat-public",
          name: "Public",
          channels: [
            { id: `ch-${channelName}`, name: channelName, active: true },
            { id: "ch-general", name: "general" },
          ],
        },
      ]}
    >
      <PublicChannelHeader channel={channelName} />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex flex-1 flex-col gap-3 overflow-hidden py-3">
          {agent.channelPreview.messages.map((msg, index) => (
            <PublicMessageRow
              key={`${msg.author}-${index}`}
              mentionPattern={/(@[A-Za-z0-9_-]+)/g}
              message={{
                id: `${msg.author}-${index}`,
                authorId: (msg.seed ?? msg.author).toLowerCase(),
                authorName: msg.author,
                authorAvatar: msg.isHuman ? humanAvatars.get(msg.author) : null,
                content: msg.text,
                timeLabel: `Nov 24, 2026, 9:0${index} AM`,
              }}
            />
          ))}
        </div>
        <PublicComposerPreview
          placeholder={m.agents_preview_composer_placeholder({ channel: channelName })}
        />
      </div>
    </PublicPreviewShell>
  )
}
