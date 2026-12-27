import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { ChevronRight } from "lucide-react"
import { fn } from "storybook/test"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { Avatar } from "../../../web/src/components/community/community-avatar"
import { DmSidebarBotTasksFolder } from "../../../web/src/components/community/channels/dm/dm-sidebar-bot-tasks"

const SHOWCASE_NOW_MS = Date.now()
const minsAgo = (mins: number) => new Date(SHOWCASE_NOW_MS - mins * 60_000).toISOString()

const LOADED_BOT_CHATS = [
  {
    id: "ch_chat_hero",
    purpose: "Fix mobile homepage hero fullscreen height and spacing across iOS Safari viewports",
    status: "working" as const,
    createdAt: minsAgo(4),
    workingSince: minsAgo(2),
    backend: "codex-cli",
    model: "gpt-5.4",
  },
  {
    id: "ch_chat_touch",
    purpose: "Audit GenUI mobile touch interactions",
    status: "idle" as const,
    createdAt: minsAgo(18),
    workingSince: null,
    model: null,
    historical: true,
    unread: true,
  },
  {
    id: "ch_chat_lcov",
    purpose: "Review LCOV patch coverage",
    status: "idle" as const,
    createdAt: minsAgo(45),
    workingSince: null,
    model: null,
    historical: true,
  },
]

const meta = {
  title: "Web/Business/DmSidebarBotChatsLoading",
  component: DmSidebarBotTasksFolder,
  tags: ["autodocs", "ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Before/after comparison of cold-expanding an owned bot's DM sidebar chat list while threads are fetching vs. loaded.",
      },
    },
  },
} satisfies Meta<typeof DmSidebarBotTasksFolder>

export default meta
type Story = StoryObj<typeof meta>

export const ColdExpandLoadingShowcase: Story = {
  args: {
    botId: "bot_evan_loading",
    tasks: [],
    expanded: true,
    loading: true,
  },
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
                <div className="relative flex w-full items-center">
                  <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 pr-8 text-sm font-medium">
                    <Avatar label="EY" seed="bot_evan" size={32} presence="online" ringColor="var(--sidebar)" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-foreground">Evan You</div>
                      <div className="truncate text-xs text-muted-foreground/70">Waiting for chats…</div>
                    </div>
                  </div>
                  <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                    <ChevronRight className="size-3.5 rotate-90" />
                  </span>
                </div>
                <DmSidebarBotTasksFolder
                  botId="bot_evan_before"
                  tasks={[]}
                  expanded
                  loading={false}
                />
                <div className="relative flex w-full items-center">
                  <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-sm font-medium text-muted-foreground">
                    <Avatar label="M" seed="u_maya" size={32} presence="online" ringColor="var(--sidebar)" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-foreground">Maya</div>
                      <div className="truncate text-xs text-muted-foreground/70">Looks clean on both themes</div>
                    </div>
                  </div>
                </div>
              </aside>
            </div>

            <div className="flex flex-col gap-2">
              <div className="font-mono text-xs text-muted-foreground">
                After · Cold expand skeleton &amp; loaded chats
              </div>
              <aside className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-sidebar p-2">
                <div className="relative flex w-full items-center">
                  <div className="flex w-full items-center gap-3 rounded-md px-2 py-2 pr-8 text-sm font-medium">
                    <Avatar label="EY" seed="bot_evan" size={32} presence="online" ringColor="var(--sidebar)" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-foreground">Evan You</div>
                      <div className="truncate text-xs text-muted-foreground/70">Fetching chats…</div>
                    </div>
                  </div>
                  <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                    <ChevronRight className="size-3.5 rotate-90" />
                  </span>
                </div>
                <DmSidebarBotTasksFolder
                  botId="bot_evan_loading"
                  tasks={[]}
                  expanded
                  loading
                />
                <div className="relative flex w-full items-center">
                  <div className="flex w-full items-center gap-3 rounded-md bg-sidebar-accent px-2 py-2 pr-8 text-sm font-medium">
                    <Avatar label="RB" seed="bot_idle" size={32} presence="online" ringColor="var(--sidebar)" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-foreground">Review Bot</div>
                      <div className="truncate text-xs text-muted-foreground/70">Loaded chats</div>
                    </div>
                  </div>
                  <span className="pointer-events-none absolute right-1.5 flex size-4.5 items-center justify-center text-muted-foreground">
                    <ChevronRight className="size-3.5 rotate-90" />
                  </span>
                </div>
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
