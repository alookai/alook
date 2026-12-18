import { useEffect, useMemo, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import type { MachineCapacitySummary } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { CommunityShellLayout } from "../../../web/src/components/community/shell/community-shell-layout"
import { createThemeScope } from "../../../web/src/lib/theme/pack-contract"
import { ServerRail } from "../../../web/src/components/community/shell/rail/server-rail"
import { DmSidebar } from "../../../web/src/components/community/channels/dm/dm-sidebar"
import { UserBar } from "../../../web/src/components/community/shell/user-bar/user-bar"
import { InboxDockTrigger } from "../../../web/src/components/community/shell/inbox/inbox-dock-trigger"
import { COMMUNITY_USER_BAR_BASE_HEIGHT } from "../../../web/src/components/community/shell/shell-frame-geometry"
import { DesktopOnboardingDialog } from "../../../web/src/components/community/shell/desktop-onboarding-dialog"
import type {
  DesktopOnboardingAgent,
  DesktopOnboardingViewState,
} from "../../../web/src/lib/community/desktop-onboarding"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { communityKeys } from "../../../web/src/lib/query-keys"

const DAY = 86_400_000
const FRESH = { updatedAt: Date.now() + 365 * DAY }

const STORY_USER = {
  id: "demo-new-desktop",
  email: "new-desktop@example.com",
  name: "Maya",
  discriminator: "4208",
  avatar: "/landing/people/lin.webp",
}

const FREE_CAPACITY: MachineCapacitySummary = {
  isFounder: false,
  plan: { id: "free", displayName: "Free" },
  limit: 1,
  ownedCount: 0,
  onlineCount: 0,
}

const FOUR_AGENTS: DesktopOnboardingAgent[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex-app", label: "Codex" },
  { id: "gemini", label: "Gemini" },
  { id: "antigravity", label: "Antigravity" },
]

type CommunityQueryClient = NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>["queryClient"]

function seedEmptyAccountFixtures(client: CommunityQueryClient) {
  client.setQueryData(
    communityKeys.machines(),
    { machines: [], complete: true, observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(
    [...communityKeys.machines(), "observations"],
    { quotas: [], machineCapacity: FREE_CAPACITY },
    FRESH,
  )
  client.setQueryData(
    communityKeys.bots(),
    { bots: [], observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(["community", "latest-daemon-version"], { version: "0.1.95" }, FRESH)
}

function SeededEmptyAccountScope({ children }: { children: ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  const client = registry?.queryClient
  useState(() => {
    if (client) seedEmptyAccountFixtures(client)
    return true
  })
  useEffect(() => {
    if (client) seedEmptyAccountFixtures(client)
  }, [client])
  return <>{children}</>
}

function DesktopOnboardingShell({
  state,
  themeMode = "light",
}: {
  state: DesktopOnboardingViewState
  themeMode?: "light" | "dark"
}) {
  const [startingAgentId, setStartingAgentId] = useState<string | null>(
    state.kind === "pick-agent" ? (state.startingAgentId ?? null) : null,
  )
  const clearancePx = COMMUNITY_USER_BAR_BASE_HEIGHT
  const shellThemeScope = useMemo(
    () =>
      createThemeScope({
        scopeId: `storybook-desktop-onboarding-${themeMode}`,
        packId: "technostalgia",
        mode: themeMode,
      }),
    [themeMode],
  )

  const resolvedState: DesktopOnboardingViewState =
    state.kind === "pick-agent"
      ? { ...state, startingAgentId }
      : state

  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededEmptyAccountScope>
            <div className="relative flex h-screen w-screen overflow-hidden">
              <CommunityShellLayout
                breakpoint="desktop"
                surface="list"
                shellThemeScope={shellThemeScope}
                userBarClearancePx={clearancePx}
                rail={(
                  <ServerRail
                    servers={[]}
                    folders={[]}
                    activeServerId=""
                    view="dm"
                    bottomInset={clearancePx}
                    onHome={fn()}
                    onThreads={fn()}
                    onServer={fn()}
                    onServerNavigate={fn()}
                  />
                )}
                sidebar={(
                  <DmSidebar
                    dms={[]}
                    activeDm={null}
                    machinesActive
                    onPickDm={fn()}
                    onCreateGroupDm={fn()}
                    onShowFriends={fn()}
                    onShowMachines={fn()}
                    onShowBots={fn()}
                    onShowSchedule={fn()}
                    onShowPrivacy={fn()}
                  />
                )}
                main={(
                  <AppSurface className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <MachineList />
                  </AppSurface>
                )}
                userBar={(
                  <UserBar
                    breakpoint="desktop"
                    user={{
                      id: STORY_USER.id,
                      name: STORY_USER.name,
                      avatar: STORY_USER.avatar,
                      presence: "online",
                      runningBotCount: 0,
                    }}
                    inboxBar={(
                      <InboxDockTrigger
                        breakpoint="desktop"
                        hasUnread={false}
                        unreadCount={0}
                        todoCount={0}
                        open={false}
                        onOpenChange={fn()}
                      />
                    )}
                    hasUnread={false}
                    inboxOpen={false}
                    onInboxOpenChange={fn()}
                  />
                )}
                overlays={(
                  <DesktopOnboardingDialog
                    open
                    state={resolvedState}
                    onPickAgent={(agent) => setStartingAgentId(agent.id)}
                    onRefresh={fn()}
                    onRetry={fn()}
                    onSkip={fn()}
                  />
                )}
              />
            </div>
          </SeededEmptyAccountScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/Desktop Onboarding",
  component: DesktopOnboardingShell,
  parameters: {
    layout: "fullscreen",
  },
  render: (args, context) => (
    <DesktopOnboardingShell
      {...args}
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
} satisfies Meta<typeof DesktopOnboardingShell>

export default meta
type Story = StoryObj<typeof meta>

export const PickAgent: Story = {
  args: {
    state: {
      kind: "pick-agent",
      agents: FOUR_AGENTS,
    },
  },
}

export const Connecting: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.22,
      stage: "initial",
    },
  },
}

export const Connecting20s: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.72,
      stage: "patient",
    },
  },
}

export const Connecting30sSkip: Story = {
  args: {
    state: {
      kind: "connecting",
      progress: 0.8,
      stage: "skip-ready",
    },
  },
}

export const NoAgents: Story = {
  args: {
    state: {
      kind: "no-agents",
    },
  },
}

export const ConnectionError: Story = {
  args: {
    state: {
      kind: "error",
      message: "Node.js 22.12+ and npm 10+ are required to connect this computer.",
    },
  },
}
