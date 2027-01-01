import { useEffect, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import type { MachineCapacitySummary } from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { CommunityPreviewNavigation } from "../../../web/src/components/community/shell/community-preview-navigation"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { beginLocalMachineReconnect } from "../../../web/src/lib/community/desktop-local-daemon"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { MachineSummary } from "../../../web/src/lib/community/bots/machines"
import type { BotsResourceResponse } from "../../../web/src/lib/community/bots/bots"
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
  "codex-cli": "0.130.0",
  opencode: "1.3.1",
  pi: "2.5.0",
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
      installMethod: "native",
      updateCapability: "supported",
    },
    {
      id: "codex-cli",
      version: "0.126.0",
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
      installMethod: "npm",
      updateCapability: "manual",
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
      installMethod: "native",
      updateCapability: "supported",
    },
  ],
  createdAt: minsAgo(60 * 24 * 12),
  updatedAt: minsAgo(2),
}

const ERROR_MACBOOK: MachineSummary = {
  ...WORK_MACBOOK,
  id: "m-error-mbp",
  displayName: "Build MacBook",
  lastRuntimeError: {
    requested: "claude",
    available: ["codex-cli"],
    at: minsAgo(3),
  },
  availableRuntimes: [
    {
      id: "claude",
      version: "1.0.2",
      status: "unhealthy",
      lastError: "claude CLI exited with status 1",
      installMethod: "native",
      updateCapability: "supported",
    },
    {
      id: "codex-cli",
      version: "0.126.0",
      status: "healthy",
      installMethod: "npm",
      updateCapability: "supported",
    },
  ],
}

type CommunityQueryClient = NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>["queryClient"]

function seedRuntimeUpdateFixtures(
  client: CommunityQueryClient,
  options: {
    machines: MachineSummary[]
    bots?: BotsResourceResponse["bots"]
    capacity?: MachineCapacitySummary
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
}

function SeededScope({
  machines,
  bots,
  capacity,
  children,
}: {
  machines: MachineSummary[]
  bots?: BotsResourceResponse["bots"]
  capacity?: MachineCapacitySummary
  children: ReactNode
}) {
  const registry = useOptionalCommunityDbRegistry()
  const client = registry?.queryClient
  useState(() => {
    if (client) seedRuntimeUpdateFixtures(client, { machines, bots, capacity })
    return true
  })
  useEffect(() => {
    if (client) seedRuntimeUpdateFixtures(client, { machines, bots, capacity })
  }, [client, machines, bots, capacity])
  return <>{children}</>
}

function MachinesCliUpdateSurface({
  mobile = false,
  machines = [WORK_MACBOOK, STUDIO_LINUX],
}: {
  mobile?: boolean
  machines?: MachineSummary[]
}) {
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <CommunityPreviewNavigation value={false}>
          <SeededScope machines={machines} capacity={HOUSE_CAPACITY}>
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

const meta = {
  title: "Web/Business/Machines CLI updates",
  component: MachinesCliUpdateSurface,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Machines runtime pills with dispatch-only self-update popovers for supported CLIs and one-line copyable commands for manual installs.",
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
  globals: { theme: "dark", viewport: { value: "mobile2" } },
  render: () => <MachinesCliUpdateSurface mobile />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    })
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        const hdr = canvasElement.querySelector<HTMLElement>('header[data-slot="community-machines-heading"]')
        await expect(hdr).not.toBeNull()
        await expect(hdr!.scrollWidth - hdr!.clientWidth).toBeLessThanOrEqual(0)
        const usageBtn = hdr!.querySelector<HTMLElement>('[data-slot="community-machines-heading-copy"] button')
        const actionBtns = [...hdr!.querySelectorAll<HTMLElement>('[data-slot="community-machines-heading-action"] button')]
        await expect(usageBtn).not.toBeNull()
        await expect(actionBtns.length).toBeGreaterThanOrEqual(2)
        const heights = actionBtns.map((b) => b.getBoundingClientRect().height)
        await expect(Math.max(...heights) - Math.min(...heights)).toBeLessThanOrEqual(1)
        const centers = [usageBtn!, ...actionBtns].map((el) => {
          const r = el.getBoundingClientRect()
          return r.top + r.height / 2
        })
        await expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(1.5)
      })
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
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

export const MachineRuntimeError: Story = {
  render: () => <MachinesCliUpdateSurface machines={[ERROR_MACBOOK, STUDIO_LINUX]} />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(canvasElement.textContent).toContain("AI agent not ready")
      await expect(canvasElement.textContent).toContain("Copy fix prompt")
    })
  },
}

const OFFLINE_LOCAL_MACBOOK: MachineSummary = {
  ...WORK_MACBOOK,
  status: "offline",
  lastSeenAt: minsAgo(12),
}

const OFFLINE_REMOTE_LINUX: MachineSummary = {
  ...STUDIO_LINUX,
  status: "offline",
  lastSeenAt: minsAgo(45),
}

function LocalReconnectingStorySurface() {
  useEffect(() => {
    const finish = beginLocalMachineReconnect(OFFLINE_LOCAL_MACBOOK.id)
    return () => finish()
  }, [])
  return <MachinesCliUpdateSurface machines={[OFFLINE_LOCAL_MACBOOK, OFFLINE_REMOTE_LINUX]} />
}

export const MachineLocalReconnecting: Story = {
  render: () => <LocalReconnectingStorySurface />,
}
