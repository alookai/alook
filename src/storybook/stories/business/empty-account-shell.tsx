import { useEffect, useMemo, useState, type ReactNode } from "react"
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
import { resolveCommunityUserBarClearancePx } from "../../../web/src/components/community/shell/shell-frame-geometry"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { communityKeys } from "../../../web/src/lib/query-keys"

const DAY = 86_400_000
const FRESH = { updatedAt: Date.now() + 365 * DAY }

const FREE_CAPACITY: MachineCapacitySummary = {
  isFounder: false,
  plan: { id: "free", displayName: "Free" },
  limit: 1,
  ownedCount: 0,
  onlineCount: 0,
}

export interface EmptyAccountStoryUser {
  id: string
  email: string
  name: string
  discriminator: string
  avatar: string
}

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

export function EmptyAccountMachinesSurface({ user }: { user: EmptyAccountStoryUser }) {
  return (
    <Fixtures accountId={user.id}>
      <CurrentUserProvider initialUser={user}>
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

export function EmptyAccountOnboardingShell({
  user,
  scopeId,
  themeMode = "light",
  breakpoint = "desktop",
  machinesActive = true,
  mainExtra,
  overlays,
}: {
  user: EmptyAccountStoryUser
  scopeId: string
  themeMode?: "light" | "dark"
  breakpoint?: "desktop" | "mobile"
  machinesActive?: boolean
  mainExtra?: ReactNode
  overlays?: ReactNode
}) {
  const clearancePx = resolveCommunityUserBarClearancePx(breakpoint)
  const shellThemeScope = useMemo(
    () =>
      createThemeScope({
        scopeId,
        packId: "technostalgia",
        mode: themeMode,
      }),
    [scopeId, themeMode],
  )

  return (
    <Fixtures accountId={user.id}>
      <CurrentUserProvider initialUser={user}>
        <CommunityPreviewNavigation value={false}>
          <SeededEmptyAccountScope>
            <div className={breakpoint === "mobile"
              ? "relative flex h-dvh w-screen overflow-hidden"
              : "relative flex h-screen w-screen overflow-hidden"}
            >
              <CommunityShellLayout
                breakpoint={breakpoint}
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
                    machinesActive={machinesActive}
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
                    <MachineList onBack={breakpoint === "mobile" ? fn() : undefined} />
                    {mainExtra}
                  </AppSurface>
                )}
                userBar={(
                  <UserBar
                    breakpoint={breakpoint}
                    user={{
                      id: user.id,
                      name: user.name,
                      avatar: user.avatar,
                      presence: "online",
                      runningBotCount: 0,
                    }}
                    inboxBar={(
                      <InboxDockTrigger
                        breakpoint={breakpoint}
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
                overlays={overlays}
              />
            </div>
          </SeededEmptyAccountScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}
