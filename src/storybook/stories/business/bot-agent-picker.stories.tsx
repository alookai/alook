import { useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { http } from "msw"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { CreateBotSheet } from "@/components/community/bots/create-bot-sheet"
import { EditBotSheet } from "@/components/community/bots/edit-bot-sheet"
import type { BotSummary } from "@/hooks/community/use-bots"
import { lastBotAgentStorageKey } from "@/lib/community/bots/machines"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { communityKeys } from "@/lib/query-keys"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"

const MIXED_RUNTIMES = [
  {
    id: "claude",
    version: "1.0.20",
    status: "healthy" as const,
    reasoning: {
      catalogOrigin: "native_report" as const,
      updateMode: "live_next_turn" as const,
      defaultModelId: "claude-sonnet-4-5",
      models: [
        {
          id: "claude-opus-4-5",
          displayName: "Claude Opus 4.5",
          supportedReasoningEfforts: [
            { value: "medium" as const, description: "Balanced reasoning" },
            { value: "high" as const, description: "Deeper analysis" },
          ],
        },
      ],
    },
  },
  {
    id: "codex-cli",
    version: "0.132.0",
    status: "healthy" as const,
    reasoning: {
      catalogOrigin: "native_report" as const,
      updateMode: "live_next_turn" as const,
      defaultModelId: "gpt-5.4",
      models: [
        {
          id: "gpt-5.4",
          displayName: "GPT-5.4",
          supportedReasoningEfforts: [
            { value: "low" as const, description: "Faster responses" },
            { value: "high" as const, description: "Deeper analysis" },
          ],
        },
      ],
    },
  },
  { id: "cursor", version: "0.1.8", status: "unhealthy" as const },
  { id: "agy", version: "0.4.2", status: "unhealthy" as const },
  { id: "opencode", version: "1.4.0", status: "unhealthy" as const },
  { id: "copilot", version: "0.9.1", status: "unhealthy" as const },
]

const ALL_UNAVAILABLE_RUNTIMES = MIXED_RUNTIMES.filter((rt) => rt.status === "unhealthy")

const EDIT_BOT_FIXTURE = {
  id: "bot-demo-edit",
  name: "Scout",
  description: "Reviews daily pull requests, tracks CI regressions, and summarizes release notes for the team.",
  image: null,
  machineId: "m-studio",
  runtime: "cursor",
  modelName: null,
  reasoningEffort: null,
  allowRemoteMachines: true,
  online: true,
  createdAt: "2026-12-01T00:00:00.000Z",
} as unknown as BotSummary

const STORAGE_KEY = lastBotAgentStorageKey("demo-gus")

function seedPreferences() {
  window.localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify({
      lastRuntime: "codex-cli",
      byRuntime: {
        "codex-cli": { model: "gpt-5.4", reasoningEffort: "high" },
        claude: { model: "claude-opus-4-5", reasoningEffort: "medium" },
      },
    }),
  )
}

function MachineSeed({
  runtimes,
  seedPrefs = true,
  children,
}: {
  runtimes: typeof MIXED_RUNTIMES | typeof ALL_UNAVAILABLE_RUNTIMES
  seedPrefs?: boolean
  children: React.ReactNode
}) {
  const registry = useOptionalCommunityDbRegistry()
  const [ready] = useState(() => {
    if (seedPrefs) seedPreferences()
    else window.localStorage.removeItem(STORAGE_KEY)
    const fresh = { updatedAt: Date.now() + 365 * 864e5 }
    registry?.queryClient.setQueryData(
      communityKeys.machines(),
      {
        machines: [
          {
            id: "m-studio",
            displayName: "Studio Mac",
            hostname: "studio-mac.local",
            platform: "darwin",
            arch: "arm64",
            osRelease: "24.0.0",
            daemonVersion: "0.1.125",
            status: "online",
            lastSeenAt: "2027-01-02T00:00:00.000Z",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2027-01-02T00:00:00.000Z",
            availableRuntimes: runtimes,
          },
        ],
        complete: true,
        observed: true,
        source: "network",
      },
      fresh,
    )
    return true
  })
  return ready ? <div className="min-h-screen bg-background">{children}</div> : null
}

function RemountableCreateBot() {
  const [mountId, setMountId] = useState(0)
  return (
    <>
      <button
        type="button"
        data-testid="remount-create-bot"
        className="sr-only"
        onClick={() => setMountId((n) => n + 1)}
      >
        Remount
      </button>
      <CreateBotSheet key={mountId} open onOpenChange={fn()} onOpenMachines={fn()} avatarSeed="picker-story" />
    </>
  )
}

const MSW_HANDLERS = [
  http.post("*/api/community/machines/:id/discover-models", async ({ request }) => {
    const body = (await request.json().catch(() => ({}))) as { runtime?: string }
    const found = MIXED_RUNTIMES.find((rt) => rt.id === body.runtime)
    return communityJson({ runtime: found ?? { id: body.runtime ?? "codex-cli", status: "healthy" } })
  }),
]

const meta: Meta = {
  title: "Web/Business/Bot agent picker",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: MSW_HANDLERS },
  },
}
export default meta
type Story = StoryObj<typeof meta>

export const CreateBotRememberedDesktopLight: Story = {
  globals: { theme: "light" },
  render: () => (
    <AccountFixtures>
      <MachineSeed runtimes={MIXED_RUNTIMES}>
        <RemountableCreateBot />
      </MachineSeed>
    </AccountFixtures>
  ),
  play: async () => {
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="bot-provider-picker"]')).not.toBeNull()
    })
    const picker = document.querySelector<HTMLElement>('[data-testid="bot-provider-picker"]')
    const hint = document.querySelector<HTMLElement>('[data-slot="bot-runtime-hidden-unavailable"]')
    const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')
    await expect(picker).not.toBeNull()
    await expect(hint).not.toBeNull()
    await expect(sheet).not.toBeNull()
    await expect(hint!.textContent).toContain("4 unavailable on this machine")
    await expect(hint!.scrollWidth).toBeLessThanOrEqual(hint!.clientWidth)
    await expect(sheet!.scrollWidth).toBeLessThanOrEqual(sheet!.clientWidth)
    await expect(sheet!.querySelectorAll('hr, [data-slot="separator"]').length).toBe(0)

    const initialLabels = [...picker!.querySelectorAll("label")]
    await expect(initialLabels).toHaveLength(2)
    await expect(initialLabels[0]!.textContent).toContain("Codex CLI")
    await expect(initialLabels[0]!.textContent).toContain("Last used")
    await expect(initialLabels[0]!.getAttribute("data-selected")).toBe("true")
    await expect(document.querySelector('[data-testid="bot-model-select"]')?.textContent).toContain("gpt-5.4")
    await expect(document.querySelector('[data-testid="community-bot-reasoning-effort"]')?.textContent).toContain(
      "High",
    )

    // Switch to Claude -> stays at slot #2 without mid-click jump, restores Claude combo, persists.
    await userEvent.click(initialLabels[1]!)
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="bot-model-select"]')?.textContent).toContain("claude-opus-4-5")
    })
    await expect(document.querySelector('[data-testid="community-bot-reasoning-effort"]')?.textContent).toContain(
      "Medium",
    )
    const afterSwitchLabels = [...picker!.querySelectorAll("label")]
    await expect(afterSwitchLabels[0]!.textContent).toContain("Codex CLI")
    await expect(afterSwitchLabels[1]!.getAttribute("data-selected")).toBe("true")

    // Remount sheet -> Claude is now pinned #1 with Last used and its saved combo.
    const remountButton = document.querySelector<HTMLButtonElement>('[data-testid="remount-create-bot"]')
    await expect(remountButton).not.toBeNull()
    await userEvent.click(remountButton!)
    await waitFor(async () => {
      const remountedFirst = document.querySelector('[data-testid="bot-provider-picker"] label')
      await expect(remountedFirst?.textContent).toContain("Claude")
      await expect(remountedFirst?.textContent).toContain("Last used")
    })
    const remountedLabels = [...document.querySelectorAll('[data-testid="bot-provider-picker"] label')]
    await expect(remountedLabels[0]!.getAttribute("data-selected")).toBe("true")
    await expect(document.querySelector('[data-testid="bot-model-select"]')?.textContent).toContain("claude-opus-4-5")

    // Switch back to Codex CLI -> restores GPT-5.4 / High.
    await userEvent.click(remountedLabels[1]!)
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="bot-model-select"]')?.textContent).toContain("gpt-5.4")
    })
    await expect(document.querySelector('[data-testid="community-bot-reasoning-effort"]')?.textContent).toContain(
      "High",
    )
  },
}

export const CreateBotMobileDark125: Story = {
  globals: { theme: "dark", viewport: { value: "mobile1" } },
  render: () => (
    <AccountFixtures>
      <MachineSeed runtimes={MIXED_RUNTIMES}>
        <CreateBotSheet open onOpenChange={fn()} onOpenMachines={fn()} avatarSeed="picker-mobile-dark" />
      </MachineSeed>
    </AccountFixtures>
  ),
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    const prevFontSize = document.documentElement.style.fontSize
    document.documentElement.style.fontSize = "125%"
    try {
      await waitFor(async () => {
        await expect(document.querySelector('[data-slot="bot-runtime-hidden-unavailable"]')).not.toBeNull()
      })
      const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')
      const hint = document.querySelector<HTMLElement>('[data-slot="bot-runtime-hidden-unavailable"]')
      await expect(sheet).not.toBeNull()
      await expect(hint).not.toBeNull()
      await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth)
      await expect(sheet!.scrollWidth).toBeLessThanOrEqual(sheet!.clientWidth)
      await expect(hint!.scrollWidth).toBeLessThanOrEqual(hint!.clientWidth)
      await expect(sheet!.querySelectorAll('hr, [data-slot="separator"]').length).toBe(0)
    } finally {
      document.documentElement.style.fontSize = prevFontSize
    }
  },
}

export const EditBotUnavailablePreserved: Story = {
  globals: { theme: "light" },
  render: () => (
    <AccountFixtures>
      <MachineSeed runtimes={MIXED_RUNTIMES}>
        <EditBotSheet open bot={EDIT_BOT_FIXTURE} onOpenChange={fn()} onOpenMachines={fn()} />
      </MachineSeed>
    </AccountFixtures>
  ),
  play: async () => {
    await waitFor(async () => {
      await expect(document.querySelector('[data-testid="bot-provider-picker"]')).not.toBeNull()
    })
    const labels = [...document.querySelectorAll('[data-testid="bot-provider-picker"] label')]
    await expect(labels).toHaveLength(3)
    await expect(labels[0]!.textContent).toContain("Codex CLI")
    await expect(labels[0]!.textContent).toContain("Last used")
    await expect(labels[2]!.textContent).toContain("Cursor")
    await expect(labels[2]!.getAttribute("data-selected")).toBe("true")
    const hint = document.querySelector<HTMLElement>('[data-slot="bot-runtime-hidden-unavailable"]')
    await expect(hint).not.toBeNull()
    await expect(hint!.textContent).toContain("3 unavailable on this machine")
    await expect(hint!.scrollWidth).toBeLessThanOrEqual(hint!.clientWidth)
  },
}

export const AllUnavailableMobile: Story = {
  globals: { theme: "light", viewport: { value: "mobile1" } },
  render: () => (
    <AccountFixtures>
      <MachineSeed runtimes={ALL_UNAVAILABLE_RUNTIMES} seedPrefs={false}>
        <CreateBotSheet open onOpenChange={fn()} onOpenMachines={fn()} avatarSeed="picker-all-unavail" />
      </MachineSeed>
    </AccountFixtures>
  ),
  play: async () => {
    await expect(window.innerWidth).toBeLessThanOrEqual(420)
    await waitFor(async () => {
      await expect(document.querySelector('[data-slot="bot-runtime-empty"]')).not.toBeNull()
    })
    const emptyBlock = document.querySelector<HTMLElement>('[data-slot="bot-runtime-empty"]')
    const hint = document.querySelector<HTMLElement>('[data-slot="bot-runtime-hidden-unavailable"]')
    const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')
    await expect(emptyBlock).not.toBeNull()
    await expect(hint).not.toBeNull()
    await expect(sheet).not.toBeNull()
    await expect(hint!.textContent).toContain("4 unavailable on this machine")
    await expect(emptyBlock!.textContent).toContain("Open Machines")
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(document.documentElement.clientWidth)
    await expect(sheet!.scrollWidth).toBeLessThanOrEqual(sheet!.clientWidth)
    await expect(sheet!.querySelectorAll('hr, [data-slot="separator"]').length).toBe(0)
  },
}
