import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { ChevronRight } from "lucide-react"
import { fn } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { Avatar } from "../../../web/src/components/community/community-avatar"
import { DmSidebarBotTasksFolder } from "../../../web/src/components/community/channels/dm/dm-sidebar-bot-tasks"

const NOW_ISO = new Date().toISOString()

const LOADED_BOT_CHATS = [
  {
    id: "ch_chat_hero",
    purpose: "Fix mobile homepage hero height across iOS Safari",
    status: "working" as const,
    createdAt: NOW_ISO,
    workingSince: NOW_ISO,
    backend: "codex-cli",
    model: "gpt-5.4",
  },
  {
    id: "ch_chat_touch",
    purpose: "Audit GenUI mobile touch interactions",
    status: "idle" as const,
    createdAt: NOW_ISO,
    workingSince: null,
    model: null,
    historical: true,
    unread: true,
  },
  {
    id: "ch_chat_lcov",
    purpose: "Review LCOV patch coverage",
    status: "idle" as const,
    createdAt: NOW_ISO,
    workingSince: null,
    model: null,
    historical: true,
  },
]

type PreviewDmRowProps = {
  label: string
  seed: string
  name: string
  subtitle: string
  active?: boolean
  expandable?: boolean
}

function PreviewDmRow({
  label, seed, name, subtitle, active = false, expandable = true,
}: PreviewDmRowProps) {
  const rowTone = `${active ? "bg-sidebar-accent " : ""}${expandable ? "pr-8" : ""}`
  return (
    <div className="relative flex w-full items-center">
      <div className={`flex w-full items-center gap-3 rounded-md px-2 py-2 text-sm font-medium ${rowTone}`}>
        <Avatar label={label} seed={seed} size={32} presence="online" ringColor="var(--sidebar)" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-foreground">{name}</div>
          <div className="truncate text-xs text-muted-foreground/70">{subtitle}</div>
        </div>
      </div>
      {expandable && (
        <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
          <ChevronRight className="size-3.5 rotate-90" />
        </span>
      )}
    </div>
  )
}

const meta = {
  title: "Web/Business/DmSidebarBotChatsLoading",
  component: DmSidebarBotTasksFolder,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Before/after comparison of cold-expanding an owned bot's DM sidebar chat list.",
      },
    },
  },
} satisfies Meta<typeof DmSidebarBotTasksFolder>

export default meta
type Story = StoryObj<typeof meta>

export const ColdExpandLoadingShowcase: Story = {
  args: { botId: "bot_evan_loading", tasks: [], expanded: true, loading: true },
  render: () => (
    <Fixtures accountId="u_viewer">
      <CommunityPreviewNavigation value={true}>
        <div className="min-h-screen bg-background p-4 text-foreground sm:p-6">
          <div className="mx-auto grid max-w-2xl grid-cols-1 gap-5 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <div className="font-mono text-xs text-muted-foreground">
                Before · Cold expand (blank while fetching)
              </div>
              <aside className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar p-2">
                <PreviewDmRow label="EY" seed="bot_evan" name="Evan You" subtitle="Waiting for chats…" />
                <DmSidebarBotTasksFolder botId="bot_evan_before" tasks={[]} expanded loading={false} />
                <PreviewDmRow label="M" seed="u_maya" name="Maya" subtitle="Looks clean on both themes" expandable={false} />
              </aside>
            </div>
            <div className="flex flex-col gap-2">
              <div className="font-mono text-xs text-muted-foreground">
                After · Cold expand skeleton &amp; loaded chats
              </div>
              <aside className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar p-2">
                <PreviewDmRow label="EY" seed="bot_evan" name="Evan You" subtitle="Fetching chats…" />
                <DmSidebarBotTasksFolder botId="bot_evan_loading" tasks={[]} expanded loading />
                <PreviewDmRow label="RB" seed="bot_idle" name="Review Bot" subtitle="Loaded chats" active />
                <DmSidebarBotTasksFolder
                  botId="bot_idle_loaded"
                  tasks={LOADED_BOT_CHATS}
                  expanded
                  fallbackModelProvider="codex-cli"
                  fallbackModelLabel="gpt-5.4"
                  activeSidechatId="ch_chat_hero"
                  onOpenSidechat={fn()}
                  onDeleteSidechat={async () => {}}
                />
              </aside>
            </div>
          </div>
        </div>
      </CommunityPreviewNavigation>
    </Fixtures>
  ),
}
