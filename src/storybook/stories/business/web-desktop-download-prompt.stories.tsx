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
import {
  WebDesktopDownloadDialog,
  WebMobileWelcomeDialog,
} from "../../../web/src/components/community/shell/web-desktop-download-dialog"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { Button } from "../../../web/src/components/ui/button"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { DownloadEnvironment, DownloadInstaller } from "../../../web/src/lib/download-platforms"

const DAY = 86_400_000
const FRESH = { updatedAt: Date.now() + 365 * DAY }

const STORY_USER = {
  id: "demo-new-account",
  email: "new-user@example.com",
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

const SAMPLE_INSTALLERS: DownloadInstaller[] = [
  {
    id: "mac-arm",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_aarch64.dmg",
    bytes: 18_400_000,
  },
  {
    id: "mac-intel",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_x64.dmg",
    bytes: 19_200_000,
  },
  {
    id: "windows-exe",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_x64-setup.exe",
    bytes: 14_600_000,
  },
  {
    id: "linux-appimage",
    version: "0.1.95",
    url: "https://github.com/alookai/alook/releases/download/v0.1.95/Alook_0.1.95_amd64.AppImage",
    bytes: 17_800_000,
  },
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

function NewAccountShell({
  showModal = true,
  themeMode = "light",
  environment = { platform: "macos", architecture: "arm64" },
  installers = SAMPLE_INSTALLERS,
}: {
  showModal?: boolean
  themeMode?: "light" | "dark"
  environment?: DownloadEnvironment
  installers?: DownloadInstaller[]
}) {
  const [open, setOpen] = useState(showModal)
  const clearancePx = COMMUNITY_USER_BAR_BASE_HEIGHT
  const shellThemeScope = useMemo(
    () =>
      createThemeScope({
        scopeId: `storybook-web-desktop-prompt-${themeMode}`,
        packId: "technostalgia",
        mode: themeMode,
      }),
    [themeMode],
  )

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
                    {showModal && !open ? (
                      <div className="fixed right-6 bottom-6 z-20">
                        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
                          Reopen Desktop prompt
                        </Button>
                      </div>
                    ) : null}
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
                overlays={showModal ? (
                  <WebDesktopDownloadDialog
                    open={open}
                    onDismiss={() => setOpen(false)}
                    environment={environment}
                    installers={installers}
                  />
                ) : null}
              />
            </div>
          </SeededEmptyAccountScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}

function MobileWebWelcomeSurface({ themeMode = "light" }: { themeMode?: "light" | "dark" }) {
  const [open, setOpen] = useState(true)
  const shellThemeScope = useMemo(
    () =>
      createThemeScope({
        scopeId: `storybook-web-mobile-welcome-${themeMode}`,
        packId: "technostalgia",
        mode: themeMode,
      }),
    [themeMode],
  )
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededEmptyAccountScope>
            <div className="relative flex h-dvh w-screen overflow-hidden">
              <CommunityShellLayout
                breakpoint="mobile"
                surface="list"
                shellThemeScope={shellThemeScope}
                userBarClearancePx={COMMUNITY_USER_BAR_BASE_HEIGHT}
                rail={(
                  <ServerRail
                    servers={[]}
                    folders={[]}
                    activeServerId=""
                    view="dm"
                    bottomInset={COMMUNITY_USER_BAR_BASE_HEIGHT}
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
                    machinesActive={false}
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
                    <MachineList onBack={fn()} />
                  </AppSurface>
                )}
                userBar={(
                  <UserBar
                    breakpoint="mobile"
                    user={{
                      id: STORY_USER.id,
                      name: STORY_USER.name,
                      avatar: STORY_USER.avatar,
                      presence: "online",
                      runningBotCount: 0,
                    }}
                    inboxBar={(
                      <InboxDockTrigger
                        breakpoint="mobile"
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
                  <WebMobileWelcomeDialog
                    open={open}
                    onWantBots={() => setOpen(false)}
                    onJustChat={() => setOpen(false)}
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

function MobileWebMachinesEmptySurface() {
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededEmptyAccountScope>
            <AppSurface className="flex h-dvh w-full min-w-0 flex-col overflow-hidden">
              <MachineList onBack={fn()} />
            </AppSurface>
          </SeededEmptyAccountScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/Web Desktop Download Prompt",
  component: NewAccountShell,
  parameters: {
    layout: "fullscreen",
  },
  render: (args, context) => (
    <NewAccountShell
      {...args}
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
} satisfies Meta<typeof NewAccountShell>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopPromptMacOS: Story = {
  args: {
    showModal: true,
    environment: { platform: "macos", architecture: "arm64" },
    installers: SAMPLE_INSTALLERS,
  },
}

export const DesktopPromptWindows: Story = {
  args: {
    showModal: true,
    environment: { platform: "windows", architecture: "x64" },
    installers: SAMPLE_INSTALLERS,
  },
}

export const DesktopPromptFallback: Story = {
  args: {
    showModal: true,
    environment: { platform: "unknown", architecture: "unknown" },
    installers: [],
  },
}

export const WebMachinesEmptyDesktop: Story = {
  args: {
    showModal: false,
  },
}

export const WebMachinesEmptyMobile: Story = {
  render: () => <MobileWebMachinesEmptySurface />,
}

export const WebMobileWelcome: Story = {
  render: (_args, context) => (
    <MobileWebWelcomeSurface
      themeMode={context.globals.theme === "dark" ? "dark" : "light"}
    />
  ),
}
