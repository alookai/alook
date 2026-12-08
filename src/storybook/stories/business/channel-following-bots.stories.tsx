import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import {
  FollowingBotsToggleButton,
  FollowingBotsTray,
} from "@/components/community/channels/channel-following-bots"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import {
  sortFollowingBots,
  type ChannelFollowingBot,
  type FollowingBotsFilter,
} from "@/hooks/community/use-channel-following-bots"

const FIXED_NOW_MS = Date.parse("2026-12-04T12:00:00.000Z")

const sampleBots: ChannelFollowingBot[] = sortFollowingBots([
  {
    id: "bot_alli",
    name: "Alli",
    discriminator: "6011",
    avatar: null,
    running: true,
    lastActivityAt: new Date(FIXED_NOW_MS - 14_000).toISOString(),
  },
  {
    id: "bot_cecilia",
    name: "Cecilia",
    discriminator: "7971",
    avatar: null,
    running: true,
    lastActivityAt: new Date(FIXED_NOW_MS - 48_000).toISOString(),
  },
  {
    id: "bot_elwira",
    name: "Elwira",
    discriminator: "8700",
    avatar: null,
    running: false,
    lastActivityAt: new Date(FIXED_NOW_MS - 14 * 60_000).toISOString(),
  },
])

const BOT_NAMES = [
  "Alli", "Cecilia", "Elwira", "Maia", "Aigneis",
  "Sora", "Kestrel", "Bramble", "Vesper", "Linden",
  "Orchid", "Juniper", "Flint", "Sable", "Cinder",
  "Marigold", "Thistle", "Cobalt", "Pebble", "Rowan",
]

const twentyBots: ChannelFollowingBot[] = sortFollowingBots(
  BOT_NAMES.map((name, index) => ({
    id: `bot_scale_${index + 1}`,
    name,
    discriminator: String(2100 + index),
    avatar: null,
    running: index < 5,
    lastActivityAt: new Date(
      FIXED_NOW_MS - (index < 5 ? (index + 1) * 18_000 : (index + 2) * 3 * 60_000),
    ).toISOString(),
  })),
)

function SampleConversationBody() {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end gap-4 px-4 pb-6 pt-16 text-sm text-muted-foreground">
      <div className="rounded-xl border border-border/50 bg-card/60 px-4 py-3">
        <div className="font-medium text-foreground">Gus</div>
        <p className="mt-1">Let&apos;s keep track of every bot following this thread — who is running and when they last did anything.</p>
      </div>
      <div className="rounded-xl border border-border/50 bg-card/60 px-4 py-3">
        <div className="font-medium text-foreground">Alli</div>
        <p className="mt-1">Header toggle opens a hanging shelf directly beneath the channel header with zero layout shift.</p>
      </div>
    </div>
  )
}

function ChannelFollowingScene({
  bots,
  initialOpen = true,
  channel = "gus-issues",
}: {
  bots: readonly ChannelFollowingBot[]
  initialOpen?: boolean
  channel?: string
}) {
  const [open, setOpen] = useState(initialOpen)
  const [filter, setFilter] = useState<FollowingBotsFilter | null>(null)
  const runningCount = bots.filter((bot) => bot.running).length

  return (
    <div className="flex h-135 w-full flex-col bg-background text-foreground">
      <ConversationSurface
        channelId="story-channel"
        subtype="text"
        header={(
          <ChannelHeader
            channel={channel}
            rightPanel={null}
            onToggle={fn()}
            extraActions={(
              <FollowingBotsToggleButton
                open={open}
                totalCount={bots.length}
                runningCount={runningCount}
                onToggle={() => setOpen((value) => !value)}
              />
            )}
          />
        )}
        headerTray={(
          <FollowingBotsTray
            open={open}
            bots={bots}
            runningCount={runningCount}
            filter={filter}
            nowMs={FIXED_NOW_MS}
            onFilterChange={setFilter}
            onClose={() => setOpen(false)}
          />
        )}
        bodyOverride={<SampleConversationBody />}
        footer={null}
      />
    </div>
  )
}

function DmFollowingScene({ bots }: { bots: readonly ChannelFollowingBot[] }) {
  const [open, setOpen] = useState(true)
  const runningCount = bots.filter((bot) => bot.running).length

  return (
    <div className="flex h-115 w-full flex-col bg-background text-foreground">
      <ConversationSurface
        channelId="story-dm"
        subtype="dm"
        header={(
          <DmHeader
            dm={{
              id: "story-dm",
              userId: "bot_alli",
              name: "Alli",
              discriminator: "6011",
              avatar: "A",
              avatarVersion: 0,
              status: "online",
              preview: "Checking the channel header shelf",
            }}
            notifLevel="All Messages"
            onSetNotifLevel={fn()}
            extraActions={(
              <FollowingBotsToggleButton
                open={open}
                totalCount={bots.length}
                runningCount={runningCount}
                showCount={false}
                onToggle={() => setOpen((value) => !value)}
              />
            )}
          />
        )}
        headerTray={(
          <FollowingBotsTray
            open={open}
            bots={bots}
            runningCount={runningCount}
            showCount={false}
            nowMs={FIXED_NOW_MS}
            onClose={() => setOpen(false)}
          />
        )}
        bodyOverride={<SampleConversationBody />}
        footer={null}
      />
    </div>
  )
}

const meta = {
  title: "Web/Business/Channel following bots",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Unified header toggle and hanging status shelf showing bots currently following a channel, thread, DM, or group DM.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const ChannelThreeBots: Story = {
  render: () => <ChannelFollowingScene bots={sampleBots} />,
}

export const TwentyBotsScale: Story = {
  render: () => <ChannelFollowingScene bots={twentyBots} channel="release-war-room" />,
}

export const DmHeaderShelf: Story = {
  render: () => <DmFollowingScene bots={[sampleBots[0]!]} />,
}

export const EmptyFollowingBots: Story = {
  render: () => <ChannelFollowingScene bots={[]} initialOpen={false} channel="general" />,
}
