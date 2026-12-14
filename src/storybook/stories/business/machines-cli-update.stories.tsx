import { useEffect, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import type { MachineCapacitySummary } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { ServerRail } from "../../../web/src/components/community/shell/rail/server-rail"
import { OfflineMachineRailAlert } from "../../../web/src/components/community/shell/rail/offline-machine-rail-alert"
import { ChannelSidebarTreeOwner } from "../../../web/src/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_SERVERS } from "../../../web/src/components/home/landing-interactive-shell-data"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { MachineSummary } from "../../../web/src/lib/community/bots/machines"
import type { BotsResourceResponse } from "../../../web/src/lib/community/bots/bots"
import {
  applyRuntimeUpdateStatusEvent,
  getRuntimeUpdateStore,
} from "../../../web/src/lib/community/bots/runtime-updates"
import { tid } from "../../../web/src/lib/community/testids"

const DAY = 86_400_000
const FRESH = { updatedAt: Date.now() + 365 * DAY }
const minsAgo = (mins: number) => new Date(Date.now() - mins * 60_000).toISOString()

const STORY_USER = {
  id: "demo-gus",
  email: "gus@example.com",
  name: "Gus",
  discriminator: "1813",
  avatar: "/landing/people/lin.webp",
}

const LATEST_VERSIONS: Record<string, string | null> = {
  claude: "1.0.5",
  "codex-cli": "0.15.2",
  opencode: "1.3.1",
  pi: "2.4.0",
  cursor: null,
  agy: null,
}

const HOUSE_CAPACITY: MachineCapacitySummary = {
  isFounder: false,
  plan: { id: "house", displayName: "House" },
  limit: 3,
  ownedCount: 2,
  onlineCount: 2,
}

const WORK_MACBOOK: MachineSummary = {
  id: "m-work-mbp",
  displayName: "Work MacBook",
  hostname: "work-macbook.local",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.2.0",
  daemonVersion: "0.1.95",
  status: "online",
  lastSeenAt: minsAgo(0),
  availableRuntimes: [
    {
      id: "claude",
      version: "1.0.2",
      status: "healthy",
      installMethod: "npm",
      updateCapability: "supported",
    },
    {
      id: "codex-cli",
      version: "0.14.0",
      status: "healthy",
      installMethod: "npm",
      updateCapability: "supported",
    },
    {
      id: "opencode",
      version: "1.2.0",
      status: "healthy",
      installMethod: "brew",
      updateCapability: "manual",
    },
    {
      id: "cursor",
      version: "0.49.1",
      status: "healthy",
      installMethod: "app_managed",
      updateCapability: "app_managed",
    },
    {
      id: "pi",
      version: "2.4.0",
      status: "healthy",
      installMethod: "pnpm",
      updateCapability: "supported",
    },
  ],
  createdAt: minsAgo(60 * 24 * 30),
  updatedAt: minsAgo(1),
}

const STUDIO_LINUX: MachineSummary = {
  id: "m-studio-linux",
  displayName: "Studio Linux Box",
  hostname: "studio-box",
  platform: "linux",
  arch: "x64",
  osRelease: "6.8.0",
  daemonVersion: "0.1.95",
  status: "online",
  lastSeenAt: minsAgo(1),
  availableRuntimes: [
    {
      id: "claude",
      version: "1.0.5",
      status: "healthy",
      installMethod: "native",
      updateCapability: "supported",
    },
    {
      id: "opencode",
      version: "1.1.0",
      status: "healthy",
      installMethod: "npm",
      updateCapability: "supported",
    },
  ],
  createdAt: minsAgo(60 * 24 * 12),
  updatedAt: minsAgo(2),
}

const OFFLINE_MINI: MachineSummary = {
  id: "m-render-mini",
  displayName: "Render Mini",
  hostname: "render-mini.local",
  platform: "darwin",
  arch: "arm64",
  osRelease: "24.1.0",
  daemonVersion: "0.1.95",
  status: "offline",
  lastSeenAt: minsAgo(18),
  availableRuntimes: [
    {
      id: "claude",
      version: "1.0.2",
      status: "healthy",
      installMethod: "npm",
      updateCapability: "supported",
    },
  ],
  createdAt: minsAgo(60 * 24 * 60),
  updatedAt: minsAgo(18),
}

const OFFLINE_BOTS: BotsResourceResponse["bots"] = [
  {
    id: "b-render-1",
    machineId: OFFLINE_MINI.id,
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    isActive: true,
  },
  {
    id: "b-render-2",
    machineId: OFFLINE_MINI.id,
    runtime: "claude",
    modelName: null,
    reasoningEffort: null,
    runtimeConfigRevision: 0,
    isActive: true,
  },
]

type CommunityQueryClient = NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>["queryClient"]

function seedRuntimeUpdateFixtures(
  client: CommunityQueryClient,
  options: {
    machines: MachineSummary[]
    bots?: BotsResourceResponse["bots"]
    capacity?: MachineCapacitySummary
    seedUpdating?: boolean
    seedFailed?: boolean
  },
) {
  client.setQueryData(
    communityKeys.machines(),
    { machines: options.machines, complete: true, observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(
    [...communityKeys.machines(), "observations"],
    { quotas: [], ...(options.capacity ? { machineCapacity: options.capacity } : {}) },
    FRESH,
  )
  client.setQueryData(
    communityKeys.bots(),
    { bots: options.bots ?? [], observed: true, source: "network" },
    FRESH,
  )
  client.setQueryData(["community", "latest-daemon-version"], { version: "0.1.95" }, FRESH)
  client.setQueryData(
    communityKeys.runtimeLatestVersions(),
    { versions: LATEST_VERSIONS, fetchedAt: new Date().toISOString() },
    FRESH,
  )
  getRuntimeUpdateStore(client).setState(() => new Map())
  if (options.seedUpdating) {
    applyRuntimeUpdateStatusEvent(client, {
      type: "community:runtime.update_status",
      requestId: "req-codex-updating",
      machineId: WORK_MACBOOK.id,
      runtimeId: "codex-cli",
      status: "updating",
      previousVersion: "0.14.0",
    })
  }
  if (options.seedFailed) {
    applyRuntimeUpdateStatusEvent(client, {
      type: "community:runtime.update_status",
      requestId: "req-opencode-failed",
      machineId: STUDIO_LINUX.id,
      runtimeId: "opencode",
      status: "failed",
      previousVersion: "1.1.0",
      errorCode: "EXIT_NONZERO",
      errorMessage: "npm exited with code 1 (EACCES permission denied)",
    })
  }
}

function SeededScope({
  machines,
  bots,
  capacity,
  seedUpdating = true,
  seedFailed = true,
  children,
}: {
  machines: MachineSummary[]
  bots?: BotsResourceResponse["bots"]
  capacity?: MachineCapacitySummary
  seedUpdating?: boolean
  seedFailed?: boolean
  children: ReactNode
}) {
  const registry = useOptionalCommunityDbRegistry()
  const client = registry?.queryClient
  useState(() => {
    if (client) {
      seedRuntimeUpdateFixtures(client, { machines, bots, capacity, seedUpdating, seedFailed })
    }
    return true
  })
  useEffect(() => {
    if (client) {
      seedRuntimeUpdateFixtures(client, { machines, bots, capacity, seedUpdating, seedFailed })
    }
  }, [client, machines, bots, capacity, seedUpdating, seedFailed])
  return <>{children}</>
}

function MachinesCliUpdateSurface({ mobile = false }: { mobile?: boolean }) {
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededScope
            machines={[WORK_MACBOOK, STUDIO_LINUX]}
            capacity={HOUSE_CAPACITY}
            seedUpdating
            seedFailed
          >
            <AppSurface
              className={
                mobile
                  ? "flex h-dvh w-full min-w-0 flex-col overflow-hidden"
                  : "flex h-screen min-h-190 w-full min-w-0 flex-col overflow-hidden"
              }
            >
              <MachineList onBack={mobile ? fn() : undefined} />
            </AppSurface>
          </SeededScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}

function ServerRailAlertSurface({ includeOffline = false }: { includeOffline?: boolean }) {
  const [server, setServer] = useState(DEMO_SERVERS[0]!.id)
  const [channel, setChannel] = useState("demo-general")
  const machines = includeOffline
    ? [WORK_MACBOOK, STUDIO_LINUX, OFFLINE_MINI]
    : [WORK_MACBOOK, STUDIO_LINUX]

  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededScope
            machines={machines}
            bots={includeOffline ? OFFLINE_BOTS : []}
            capacity={HOUSE_CAPACITY}
            seedUpdating
            seedFailed={false}
          >
            <div className="flex h-screen min-h-180 w-full overflow-hidden bg-(--app-frame)">
              <div className="flex h-full min-h-0 w-14 shrink-0">
                <ServerRail
                  servers={DEMO_SERVERS}
                  folders={[]}
                  activeServerId={server}
                  view="server"
                  bottomInset={0}
                  onHome={fn()}
                  onServer={fn()}
                  onServerNavigate={setServer}
                  footer={
                    <OfflineMachineRailAlert
                      onOpenMachines={fn()}
                      onTriggerRuntimeUpdate={fn()}
                    />
                  }
                />
              </div>
              <div className="w-68 shrink-0 border-r border-border bg-sidebar">
                <ChannelSidebarTreeOwner
                  key={server}
                  scopeKey={`storybook-cli-rail:${server}`}
                  categories={DEMO_CHANNELS[server] ?? []}
                  serverName={DEMO_SERVERS.find((item) => item.id === server)?.name ?? "Studio"}
                  activeChannel={channel}
                  setActiveChannel={setChannel}
                  isAdmin
                  currentUserId={STORY_USER.id}
                  serverId={server}
                  onOpenSettings={fn()}
                  onCreateChannel={fn()}
                  onCreateCategory={fn()}
                  onDeleteChannel={fn()}
                  onDeleteCategory={fn()}
                  onUpdateCategory={fn()}
                  onRenameChannel={fn()}
                  onReorderCategories={fn()}
                  onReorderChannels={fn()}
                />
              </div>
              <AppSurface className="flex min-w-0 flex-1 flex-col p-6">
                <div className="max-w-md space-y-2">
                  <p className="text-sm font-medium text-foreground">Workspace</p>
                  <p className="text-xs text-muted-foreground">
                    Click the bottom-left alert button in the server rail to inspect CLI updates without leaving the current channel.
                  </p>
                </div>
              </AppSurface>
            </div>
          </SeededScope>
        </CommunityPreviewNavigation>
      </CurrentUserProvider>
    </Fixtures>
  )
}

const meta = {
  title: "Web/Business/Machines CLI updates",
  component: MachinesCliUpdateSurface,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Machines runtime pills with one-click CLI update popovers (supported, updating, failed retry, calm installed info for manual/app-managed) and the reused bottom-left ServerRail alert slot showing strictly auto-updatable CLIs.",
      },
    },
  },
} satisfies Meta<typeof MachinesCliUpdateSurface>

export default meta
type Story = StoryObj<typeof meta>

export const MachinesDesktopLight: Story = {
  play: async ({ canvasElement }) => {
    const chip = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLElement>(
        `[data-testid="${tid.machineRuntimeChip(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.click(chip)
    await waitFor(async () => {
      const popover = document.querySelector(
        `[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(popover).not.toBeNull()
    })
  },
}

export const MachinesDesktopDark: Story = {
  globals: { theme: "dark" },
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    })
    const chip = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLElement>(
        `[data-testid="${tid.machineRuntimeChip(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.click(chip)
    await waitFor(async () => {
      const popover = document.querySelector(
        `[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(popover).not.toBeNull()
    })
  },
}

export const MachinesMobileDark: Story = {
  globals: { theme: "dark" },
  render: () => <MachinesCliUpdateSurface mobile />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    })
    const chip = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLElement>(
        `[data-testid="${tid.machineRuntimeChip(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.click(chip)
    await waitFor(async () => {
      const popover = document.querySelector(
        `[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`,
      )
      await expect(popover).not.toBeNull()
    })
  },
}

export const ServerRailCliUpdatesPopoverLight: Story = {
  render: () => <ServerRailAlertSurface includeOffline={false} />,
  play: async ({ canvasElement }) => {
    const trigger = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLElement>(
        `[data-testid="${tid.serverRailRuntimeUpdates}"]`,
      )
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.click(trigger)
    await waitFor(async () => {
      const popover = document.querySelector(
        `[data-testid="${tid.serverRailRuntimeUpdatesPopover}"]`,
      )
      await expect(popover).not.toBeNull()
    })
  },
}

export const ServerRailCombinedOfflineAndUpdates: Story = {
  render: () => <ServerRailAlertSurface includeOffline />,
  play: async ({ canvasElement }) => {
    const trigger = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLElement>(
        `[data-testid="${tid.serverRailOfflineMachines}"]`,
      )
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.click(trigger)
    await waitFor(async () => {
      const popover = document.querySelector(
        `[data-testid="${tid.serverRailOfflineMachinesPopover}"]`,
      )
      await expect(popover).not.toBeNull()
      await expect(popover?.textContent).toContain("Offline machines")
      await expect(popover?.textContent).toContain("CLI updates available")
    })
  },
}
