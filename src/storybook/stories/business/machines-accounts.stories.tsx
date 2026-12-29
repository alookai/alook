import { useEffect, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import type {
  MachineAccountPoolState,
  MachineAccountsSnapshot,
  MachineCapacitySummary,
  ProviderQuotaObservation,
} from "@alook/shared"
import { Fixtures } from "../../../web/src/app/brand-visual/app-components"
import { CurrentUserProvider } from "../../../web/src/contexts/community/current-user"
import { useOptionalCommunityDbRegistry } from "../../../web/src/lib/community-db/projections"
import { MachineList } from "../../../web/src/components/community/machines/machine-list"
import { MachineRuntimeAccountsSection } from "../../../web/src/components/community/machines/machine-runtime-accounts"
import { AppSurface } from "../../../web/src/components/ui/app-surface"
import { communityKeys } from "../../../web/src/lib/query-keys"
import type { MachineSummary } from "../../../web/src/lib/community/bots/machines"
import type { MachineAccountsCacheEntry } from "../../../web/src/lib/community/ws/machine-accounts-events"
import { tid } from "../../../web/src/lib/community/testids"

const FRESH = { updatedAt: Date.now() + 365 * 86_400_000 }
const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const minsFromNow = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

const STORY_USER = { id: "demo-lin", email: "lin@acme.dev", name: "Lin", discriminator: "1813", avatar: "/landing/people/lin.webp" }
const HOUSE_CAPACITY: MachineCapacitySummary = { isFounder: false, plan: { id: "house", displayName: "House" }, limit: 3, ownedCount: 2, onlineCount: 2 }

const WORK_MACBOOK: MachineSummary = {
  id: "m-work-mbp", displayName: "Work MacBook", hostname: "work-macbook.local",
  platform: "darwin", arch: "arm64", osRelease: "24.2.0", daemonVersion: "0.1.110",
  status: "online", lastSeenAt: minsAgo(0), createdAt: minsAgo(43_200), updatedAt: minsAgo(1),
  availableRuntimes: [
    { id: "claude", version: "1.0.5", status: "healthy", installMethod: "native", updateCapability: "supported" },
    { id: "codex-cli", version: "0.130.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
    { id: "agy", version: "1.5.18", status: "healthy", installMethod: "native", updateCapability: "manual" },
    { id: "devin", version: "0.16.0", status: "healthy", installMethod: "native", updateCapability: "manual" },
    { id: "opencode", version: "2.0.28", status: "healthy", installMethod: "native", updateCapability: "manual" },
  ],
}

const STUDIO_LINUX: MachineSummary = {
  id: "m-studio-linux", displayName: "Studio Linux Box", hostname: "studio-box",
  platform: "linux", arch: "x64", osRelease: "6.8.0", daemonVersion: "0.1.110",
  status: "online", lastSeenAt: minsAgo(1), createdAt: minsAgo(17_280), updatedAt: minsAgo(2),
  availableRuntimes: [
    { id: "claude", version: "1.0.5", status: "healthy", installMethod: "native", updateCapability: "supported" },
    { id: "codex-cli", version: "0.130.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
  ],
}

function quota(remainingPct: number, resetMins: number, planName?: string): ProviderQuotaObservation {
  return {
    status: "available",
    sourceEpoch: `demo-${remainingPct}`,
    ...(planName ? { planName } : {}),
    freshForSeconds: 300,
    limits: [{
      bucket: {
        product: { kind: "reported", id: "claude", displayName: "Claude" },
        model: { kind: "not_applicable" },
        window: { kind: "rolling", durationSeconds: 18_000, displayName: "5h limit" },
        limitId: "five-hour",
      },
      usedPercent: 100 - remainingPct,
      resetsAt: minsFromNow(resetMins),
    }],
  }
}

const SIGN_IN_FLOW: NonNullable<MachineAccountPoolState["loginFlow"]> = {
  flowId: "flow-demo",
  status: "pending",
  verificationUrl: "https://claude.ai/oauth/authorize",
  userCode: "K7M9-4X2P",
}

function buildSnapshots(
  kind: "single" | "single-signin" | "multi-signin" | "multi" | "low-quota",
): Record<string, MachineAccountsSnapshot> {
  const studio: MachineAccountsSnapshot = {
    revision: 1,
    pools: [{
      poolId: "claude",
      activeAccountId: null,
      autoSwitchEnabled: false,
      switchThresholdPercent: 5,
      accounts: [{
        id: "default",
        label: "Default",
        email: "lin@acme.dev",
        isDefault: true,
        order: 0,
        status: "ready",
        quota: quota(81, 211, "Pro"),
      }],
    }],
  }
  if (kind === "single" || kind === "single-signin") {
    return {
      [WORK_MACBOOK.id]: {
        revision: 1,
        pools: [
          {
            poolId: "claude",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [{
              id: "default",
              label: "Default",
              email: "lin@acme.dev",
              isDefault: true,
              order: 0,
              status: "ready",
              quota: quota(74, 121, "Max"),
            }],
            ...(kind === "single-signin" ? { loginFlow: SIGN_IN_FLOW } : {}),
          },
          {
            poolId: "codex",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [{
              id: "default",
              label: "Default",
              email: "lin.codex@acme.dev",
              isDefault: true,
              order: 0,
              status: "ready",
              quota: quota(86, 181, "Plus"),
            }],
          },
          {
            poolId: "agy",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [{
              id: "default",
              label: "Default",
              email: "lin@gmail.com",
              isDefault: true,
              order: 0,
              status: "ready",
              quota: quota(85, 151),
            }],
          },
          {
            poolId: "devin",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
          },
          {
            poolId: "opencode",
            activeAccountId: null,
            autoSwitchEnabled: false,
            switchThresholdPercent: 5,
            accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready" }],
          },
        ],
      },
      [STUDIO_LINUX.id]: studio,
    }
  }
  const claudeAccounts: MachineAccountPoolState["accounts"] = kind === "low-quota"
    ? [
        {
          id: "default",
          label: "Default",
          email: "lin@acme.dev",
          isDefault: true,
          order: 0,
          status: "ready",
          quota: quota(3, 35, "Max"),
        },
        {
          id: "work",
          label: "Work",
          email: "work@acme.dev",
          isDefault: false,
          order: 1,
          status: "ready",
          quota: quota(84, 241, "Pro"),
        },
        {
          id: "personal",
          label: "personal@acme.dev",
          email: "personal@acme.dev",
          isDefault: false,
          order: 2,
          status: "auth_required",
        },
        { id: "studio", label: "Studio", email: "studio.ops@acme.dev", isDefault: false, order: 3, status: "error" },
      ]
    : [
        {
          id: "default",
          label: "Default",
          email: "lin@acme.dev",
          isDefault: true,
          order: 0,
          status: "ready",
          quota: quota(74, 121, "Max"),
        },
        {
          id: "work",
          label: "Work",
          email: "work@acme.dev",
          isDefault: false,
          order: 1,
          status: "ready",
          quota: quota(92, 241, "Pro"),
        },
        {
          id: "personal",
          label: "personal@acme.dev",
          email: "personal@acme.dev",
          isDefault: false,
          order: 2,
          status: "ready",
          quota: quota(48, 181, "Pro"),
        },
      ]
  return {
    [WORK_MACBOOK.id]: {
      revision: 3,
      pools: [
        {
          poolId: "claude",
          activeAccountId: null,
          autoSwitchEnabled: true,
          switchThresholdPercent: 5,
          accounts: claudeAccounts,
          ...(kind === "multi-signin" ? { loginFlow: SIGN_IN_FLOW } : {}),
        },
        {
          poolId: "codex",
          activeAccountId: null,
          autoSwitchEnabled: true,
          switchThresholdPercent: 10,
          accounts: [
            {
              id: "default",
              label: "Default",
              email: "lin.codex@acme.dev",
              isDefault: true,
              order: 0,
              status: "ready",
              quota: quota(61, 181, "Plus"),
            },
            {
              id: "team",
              label: "Team",
              email: "team@acme.dev",
              isDefault: false,
              order: 1,
              status: "ready",
              quota: quota(88, 271, "Pro"),
            },
          ],
        },
        {
          poolId: "agy",
          activeAccountId: null,
          autoSwitchEnabled: false,
          switchThresholdPercent: 5,
          accounts: [{
            id: "default",
            label: "Default",
            email: "lin@gmail.com",
            isDefault: true,
            order: 0,
            status: "ready",
            quota: quota(85, 151),
          }],
        },
        {
          poolId: "devin", activeAccountId: "devin-work", autoSwitchEnabled: true, switchThresholdPercent: 5,
          accounts: [
            { id: "default", label: "Default", isDefault: true, order: 0, status: "ready", cooldownUntil: minsFromNow(15) },
            { id: "devin-work", label: "Work", isDefault: false, order: 1, status: "ready" },
          ],
        },
        {
          poolId: "opencode", activeAccountId: null, autoSwitchEnabled: true, switchThresholdPercent: 5,
          accounts: [
            { id: "default", label: "Default", isDefault: true, order: 0, status: "ready" },
            { id: "oc-team", label: "Team", isDefault: false, order: 1, status: "ready" },
          ],
        },
      ],
    },
    [STUDIO_LINUX.id]: studio,
  }
}

function seedAccountsFixtures(
  client: NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>["queryClient"],
  machines: MachineSummary[],
  snapshots: Record<string, MachineAccountsSnapshot>,
) {
  client.setQueryData(communityKeys.machines(), { machines, complete: true, observed: true, source: "network" }, FRESH)
  client.setQueryData([...communityKeys.machines(), "observations"], { quotas: [], machineCapacity: HOUSE_CAPACITY }, FRESH)
  client.setQueryData(communityKeys.bots(), { bots: [], observed: true, source: "network" }, FRESH)
  client.setQueryData(["community", "latest-daemon-version"], { version: "0.1.110" }, FRESH)
  for (const [machineId, snapshot] of Object.entries(snapshots)) {
    client.setQueryData<MachineAccountsCacheEntry>(communityKeys.machineAccounts(machineId), { snapshot }, FRESH)
  }
}

function SeededAccountsScope({
  machines,
  snapshots,
  children,
}: {
  machines: MachineSummary[]
  snapshots: Record<string, MachineAccountsSnapshot>
  children: ReactNode
}) {
  const registry = useOptionalCommunityDbRegistry()
  const client = registry?.queryClient
  useState(() => {
    if (client) seedAccountsFixtures(client, machines, snapshots)
    return true
  })
  useEffect(() => {
    if (client) seedAccountsFixtures(client, machines, snapshots)
  }, [client, machines, snapshots])
  return <>{children}</>
}

function MachinesAccountsSurface({
  mobile = false,
  machines = [WORK_MACBOOK, STUDIO_LINUX],
  preset = "multi",
}: {
  mobile?: boolean
  machines?: MachineSummary[]
  preset?: "single" | "single-signin" | "multi-signin" | "multi" | "low-quota"
}) {
  const [snapshots] = useState(() => buildSnapshots(preset))
  return (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <SeededAccountsScope machines={machines} snapshots={snapshots}>
          <AppSurface className={mobile ? "flex h-dvh w-full min-w-0 flex-col overflow-hidden" : "flex h-screen min-h-190 w-full min-w-0 flex-col overflow-hidden"}>
            <MachineList onBack={mobile ? fn() : undefined} />
          </AppSurface>
        </SeededAccountsScope>
      </CurrentUserProvider>
    </Fixtures>
  )
}

async function clickTestId(root: { querySelector: ParentNode["querySelector"] }, testId: string) {
  const el = await waitFor(async () => {
    const node = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
    await expect(node).not.toBeNull()
    return node!
  })
  await userEvent.click(el)
}

const meta = {
  title: "Web/Business/Machines Multi-Account",
  component: MachinesAccountsSurface,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component: "Progressive disclosure for Machine multi-account management: zero clutter for single-account users (hidden in MachineCard ⋮ → Manage accounts…), quick-switcher directly on runtime chips once ≥2 accounts are configured.",
      },
    },
  },
} satisfies Meta<typeof MachinesAccountsSurface>

export default meta
type Story = StoryObj<typeof meta>

export const FirstTimeSingleAccountCleanPopover: Story = {
  render: () => <MachinesAccountsSurface preset="single" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineRuntimeChip(WORK_MACBOOK.id, "claude"))
    await waitFor(async () => {
      const popover = document.querySelector(`[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`)
      await expect(popover).not.toBeNull()
      await expect(popover?.textContent).not.toContain("Auto-switch")
      await expect(popover?.textContent).not.toContain("Add account")
    })
  },
}

export const FirstTimeOverflowMenuEntry: Story = {
  render: () => <MachinesAccountsSurface preset="single" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.machineManageAccounts(WORK_MACBOOK.id)}"]`)).not.toBeNull()
    })
  },
}

export const FirstTimeManageAccountsDialogSignIn: Story = {
  render: () => <MachinesAccountsSurface preset="single-signin" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await clickTestId(document, tid.machineManageAccounts(WORK_MACBOOK.id))
    await waitFor(async () => {
      const dialog = document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
      await expect(dialog?.textContent).toContain("Waiting for sign-in")
    })
  },
}

export const PowerUserLightQuickSwitcherSignIn: Story = {
  render: () => <MachinesAccountsSurface preset="multi-signin" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineRuntimeChip(WORK_MACBOOK.id, "claude"))
    await waitFor(async () => {
      const popover = document.querySelector(`[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`)
      await expect(popover?.textContent).toContain("Waiting for sign-in")
    })
  },
}

export const PowerUserDarkMenuAndLowQuota: Story = {
  globals: { theme: "dark" },
  render: () => <MachinesAccountsSurface machines={[STUDIO_LINUX, WORK_MACBOOK]} preset="low-quota" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => { await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark") })
    await clickTestId(canvasElement, tid.machineRuntimeChip(WORK_MACBOOK.id, "claude"))
    await clickTestId(document, tid.machineRuntimeAccountMenu(WORK_MACBOOK.id, "claude", "work"))
    await waitFor(async () => { await expect(document.querySelector('[data-slot="dropdown-menu-content"]')).not.toBeNull() })
  },
}

export const MobileLightManageAccountsSheet: Story = {
  globals: { viewport: { value: "mobile2" } },
  render: () => <MachinesAccountsSurface mobile preset="multi" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await clickTestId(document, tid.machineManageAccounts(WORK_MACBOOK.id))
    const sheet = await waitFor(async () => {
      const node = document.querySelector<HTMLElement>(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
      await expect(node).not.toBeNull()
      return node!
    })
    // Verify real Chromium mobile (< 640px) touch targets: SelectTrigger & TabsTrigger keep compact visual height and expand >= 44px via unclipped ::after.
    await expect(window.innerWidth).toBeLessThan(640)
    const selectTrigger = sheet.querySelector<HTMLElement>('[role="combobox"]')
    const tabList = sheet.querySelector<HTMLElement>('[role="tablist"]')
    const firstTab = sheet.querySelector<HTMLElement>('[role="tab"]')
    await expect(selectTrigger).not.toBeNull()
    await expect(tabList).not.toBeNull()
    await expect(firstTab).not.toBeNull()
    const selectRect = selectTrigger!.getBoundingClientRect()
    const selectAfterHeight = parseFloat(getComputedStyle(selectTrigger!, "::after").height)
    await expect(Math.max(selectRect.height, Number.isFinite(selectAfterHeight) ? selectAfterHeight : 0)).toBeGreaterThanOrEqual(44)
    const selectHitX = selectRect.left + selectRect.width / 2
    await expect(document.elementFromPoint(selectHitX, selectRect.top - 4)?.closest('[role="combobox"]')).toBe(selectTrigger)
    await expect(document.elementFromPoint(selectHitX, selectRect.bottom + 4)?.closest('[role="combobox"]')).toBe(selectTrigger)
    const tabRect = firstTab!.getBoundingClientRect()
    await expect(tabRect.height).toBeLessThan(44)
    await expect(tabList!.getBoundingClientRect().height).toBeLessThanOrEqual(34)
    const scroller = tabList!.parentElement!
    await expect(tabList!.getBoundingClientRect().width).toBeGreaterThanOrEqual(scroller.scrollWidth - 1)
    const afterHeight = parseFloat(getComputedStyle(firstTab!, "::after").height)
    await expect(afterHeight).toBeGreaterThanOrEqual(44)
    const hitX = tabRect.left + tabRect.width / 2
    await expect(document.elementFromPoint(hitX, tabRect.top - 6)?.closest('[role="tab"]')).toBe(firstTab)
    await expect(document.elementFromPoint(hitX, tabRect.bottom + 6)?.closest('[role="tab"]')).toBe(firstTab)
    const tabs = Array.from(sheet.querySelectorAll<HTMLElement>('[role="tab"]'))
    const lastTab = tabs[tabs.length - 1]!
    scroller.scrollLeft = scroller.scrollWidth
    const lastRect = lastTab.getBoundingClientRect()
    const lastHitX = lastRect.left + lastRect.width / 2
    await expect(document.elementFromPoint(lastHitX, lastRect.top - 6)?.closest('[role="tab"]')).toBe(lastTab)
    await expect(document.elementFromPoint(lastHitX, lastRect.bottom + 6)?.closest('[role="tab"]')).toBe(lastTab)
  },
}

export const ReactivePoolsDevinAndOpenCode: Story = {
  render: () => <MachinesAccountsSurface preset="multi" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await clickTestId(document, tid.machineManageAccounts(WORK_MACBOOK.id))
    await waitFor(async () => {
      const dialog = document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
      await expect(dialog?.textContent).toContain("Claude")
      await expect(dialog?.textContent).toContain("Codex")
      await expect(dialog?.textContent).toContain("Antigravity")
      await expect(dialog?.textContent).toContain("Devin")
      await expect(dialog?.textContent).toContain("OpenCode")
    })
    const devinTab = Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) => el.textContent?.includes("Devin"))
    await expect(devinTab).toBeDefined()
    await userEvent.click(devinTab!)
    await waitFor(async () => {
      const dialog = document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
      await expect(dialog?.textContent).toContain("Limit reached")
      await expect(dialog?.textContent).toContain("Ready")
      await expect(dialog?.textContent).toContain("Auto-switch at limit")
      await expect(dialog?.textContent).not.toContain("Below 5%")
    })
  },
}

export const MobileDarkSignInSheet: Story = {
  globals: { theme: "dark" },
  render: () => <MachinesAccountsSurface mobile preset="multi-signin" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => { await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark") })
    await clickTestId(canvasElement, tid.machineRuntimeChip(WORK_MACBOOK.id, "claude"))
    await waitFor(async () => {
      const overlay =
        document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
        ?? document.querySelector(`[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`)
      await expect(overlay?.textContent).toContain("Waiting for sign-in")
    })
  },
}

export const MobileDarkSingleAccountCleanSheet: Story = {
  globals: { theme: "dark" },
  render: () => <MachinesAccountsSurface mobile preset="single" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => { await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark") })
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await clickTestId(document, tid.machineManageAccounts(WORK_MACBOOK.id))
    await waitFor(async () => {
      await expect(document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)).not.toBeNull()
    })
  },
}

export const DesktopMultiAccountSignInDialog: Story = {
  render: () => <MachinesAccountsSurface preset="multi-signin" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineActions(WORK_MACBOOK.id))
    await clickTestId(document, tid.machineManageAccounts(WORK_MACBOOK.id))
    await waitFor(async () => {
      const dialog = document.querySelector(`[data-testid="${tid.machineManageAccountsDialog(WORK_MACBOOK.id)}"]`)
      await expect(dialog?.textContent).toContain("Waiting for sign-in")
    })
  },
}

export const DesktopMultiAccountPopoverClean: Story = {
  render: () => <MachinesAccountsSurface preset="multi" />,
  play: async ({ canvasElement }) => {
    await clickTestId(canvasElement, tid.machineRuntimeChip(WORK_MACBOOK.id, "claude"))
    const popoverSelector = `[data-testid="${tid.machineRuntimePopover(WORK_MACBOOK.id, "claude")}"]`
    await waitFor(async () => {
      const popover = document.querySelector(popoverSelector)
      await expect(popover?.textContent).toContain("Auto-switch")
    })
    const trigger = document.querySelector<HTMLElement>('[role="combobox"][aria-label="Auto-switch threshold: Below 5%"]')
    await expect(trigger).not.toBeNull()
    await userEvent.click(trigger!)
    const option10 = await waitFor(async () => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((el) => el.textContent?.includes("Below 10%"))
      await expect(option).toBeDefined()
      return option!
    })
    // Verify SelectContent (z-70) paints above PopoverContent (z-60) via real hit-testing.
    await waitFor(async () => {
      const rect = option10.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      await expect(hit && option10.contains(hit)).toBe(true)
    })
    await userEvent.click(option10)
    await waitFor(async () => {
      await expect(document.querySelector(popoverSelector)).not.toBeNull()
    })
  },
}

export const AgyCodeSubmitVerifyingState: Story = {
  render: () => (
    <Fixtures accountId={STORY_USER.id}>
      <CurrentUserProvider initialUser={STORY_USER}>
        <AppSurface className="flex min-h-screen w-full items-center justify-center p-6">
          <div className="w-full max-w-md rounded-2xl border border-border bg-popover p-4 shadow-lg">
            <MachineRuntimeAccountsSection
              machineId={WORK_MACBOOK.id}
              runtimeId="agy"
              pool={{
                poolId: "agy",
                activeAccountId: null,
                autoSwitchEnabled: false,
                switchThresholdPercent: 5,
                accounts: [{ id: "default", label: "Default", isDefault: true, order: 0, status: "ready", quota: quota(85, 151) }],
                loginFlow: {
                  flowId: "flow-agy-verify",
                  status: "awaiting_code",
                  verificationUrl: "https://accounts.google.com/o/oauth2/auth",
                },
              }}
              actions={{
                onSubmitLoginCode: () => new Promise(() => {}),
                onCancelLogin: fn(),
              }}
            />
          </div>
        </AppSurface>
      </CurrentUserProvider>
    </Fixtures>
  ),
  play: async ({ canvasElement }) => {
    const input = await waitFor(async () => {
      const el = canvasElement.querySelector<HTMLInputElement>('input[aria-label="Paste verification code"]')
      await expect(el).not.toBeNull()
      return el!
    })
    await userEvent.type(input, "4/0AfrIepDemoAuthCode")
    const submitBtn = canvasElement.querySelector<HTMLButtonElement>('button[type="submit"]')
    await expect(submitBtn).not.toBeNull()
    await userEvent.click(submitBtn!)
    await waitFor(async () => {
      await expect(canvasElement.textContent).toContain("Verifying sign-in…")
      await expect(canvasElement.textContent).toContain("Verifying…")
      await expect(submitBtn!.disabled).toBe(true)
    })
  },
}
