import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import type { WorkThreadSummary } from "@alook/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { PresenceStatus } from "@/components/community/presence-status"
import {
  patchWorkLiveTurnMeta,
  resetWorkStreamStore,
  startOptimisticWorkLiveTurn,
} from "@/stores/community/work-stream"
import { formatWorkModelShortLabel } from "@/lib/community/bots/runtime-label"
import { rememberWorkRuntimeDefaults } from "./work-draft-store"
import { formatWorkUsageSummary, WorkMachineLabel } from "./work-running-bars"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"

const mocks = vi.hoisted(() => ({
  isPending: false,
  error: null as string | null,
  onOpenChange: vi.fn(),
  retry: vi.fn(),
}))

vi.mock("@/hooks/community/use-runtime-models", () => ({
  useRuntimeModels: () => ({
    isPending: mocks.isPending,
    error: mocks.error,
    onOpenChange: mocks.onOpenChange,
    retry: mocks.retry,
  }),
}))

const THREAD: WorkThreadSummary = {
  channelId: "ch_wt_1",
  title: "Test thread",
  projectId: null,
  machineId: "m_1",
  cwd: "~/work/alook",
  gitBranch: "main",
  runtime: "codex",
  model: "gpt-5.4",
  effort: "high",
  status: "idle",
  activeTurnId: null,
  lastError: null,
  lastMessageAt: "2026-12-12T08:00:00.000Z",
  createdAt: "2026-12-12T08:00:00.000Z",
  updatedAt: "2026-12-12T08:00:00.000Z",
}

const MACHINES: MachineSummary[] = [
  {
    id: "m_1",
    hostname: "mac-studio.local",
    displayName: "mac-studio",
    status: "online",
    platform: "darwin",
    arch: "arm64",
    osRelease: "24.2.0",
    daemonVersion: "0.24.0",
    lastSeenAt: "2026-12-12T08:00:00.000Z",
    createdAt: "2026-12-12T08:00:00.000Z",
    updatedAt: "2026-12-12T08:00:00.000Z",
    availableRuntimes: [
      {
        id: "codex-app",
        status: "healthy",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "gpt-5.4",
          models: [
            { id: "gpt-5.4", displayName: "gpt-5.4", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
          ],
        },
      },
      {
        id: "claude",
        status: "healthy",
        reasoning: {
          updateMode: "live_next_turn",
          defaultModelId: "claude-sonnet-4-6",
          models: [
            { id: "claude-sonnet-4-6", displayName: "claude-sonnet-4-6", supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }] },
          ],
        },
      },
    ],
  },
]

describe("WorkThreadRuntimeBar (unified Runtime/Model/Effort Popover & compact Steer dropdown)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    resetWorkStreamStore()
    mocks.isPending = false
    mocks.error = null
  })

  it("opens 100% native DropdownMenu with single-line models and Agent/Effort submenus aligned flush to the composer rail", () => {
    const onUpdateThread = vi.fn()
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "claude", model: "claude-sonnet-4-6" }}
        machines={MACHINES}
        canChangeAgent
        onUpdateThread={onUpdateThread}
        onStop={vi.fn()}
      />,
    )

    // Single unified trigger on the left; no separate Effort trigger, no negative left margin, no redundant machine hostname
    expect(view.queryByTestId("work-effort-trigger")).toBeNull()
    expect(view.container.querySelector('[data-slot="work-machine-label"]')).toBeNull()

    const trigger = view.getByTestId("work-runtime-trigger")
    expect(trigger).toHaveTextContent("Claude")
    expect(trigger).toHaveTextContent("Sonnet 4.6")
    expect(trigger).toHaveTextContent("high")
    expect(trigger.querySelector(".font-mono")).toBeNull()
    expect(trigger.classList.contains("min-h-8")).toBe(true)
    expect(trigger.classList.contains("sm:h-7")).toBe(true)
    expect(trigger.classList.contains("-ml-2")).toBe(false)

    fireEvent.click(trigger)
    const popover = view.getByTestId("work-runtime-popover")
    expect(popover.querySelector('button[role="radio"], button[role="option"]')).toBeNull()
    expect(popover).toHaveTextContent("Claude")
    expect(popover).toHaveTextContent("Default")
    expect(popover).toHaveTextContent("Sonnet 4.6")
    // Single-line models only: no raw API slug subtitle
    expect(popover).not.toHaveTextContent("claude-sonnet-4-6")
    expect(mocks.onOpenChange).toHaveBeenCalledWith(true)

    // Agent sub-trigger places the provider logo in the right-side value slot so "Agent" aligns flush with model rows & "Effort"
    const agentSubTrigger = view.getByRole("menuitem", { name: /^Agent/i })
    expect(agentSubTrigger.firstElementChild?.textContent).toBe("Agent")
    expect(agentSubTrigger.children[1]?.querySelector("svg")).not.toBeNull()
    expect(agentSubTrigger.children[1]?.textContent).toContain("Claude")

    fireEvent.click(agentSubTrigger)
    const codexOption = view.getByRole("menuitemradio", { name: /^Codex$/i })
    expect(codexOption.getAttribute("data-slot")).toBe("dropdown-menu-radio-item")
    expect(codexOption).toHaveTextContent("Codex")
    expect(codexOption).not.toHaveTextContent("Codex App")
    fireEvent.click(codexOption)
    expect(onUpdateThread).toHaveBeenCalledWith({ runtime: "codex-app", model: null, effort: null })
    // Selecting an Agent closes only the Agent submenu so the user can immediately pick a model for the new agent
    expect(view.queryByTestId("work-runtime-option-codex-app")).toBeNull()
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()

    // Pick Effort via native submenu while popover is still open; selecting Effort closes both submenu and parent popover
    const effortSubTrigger = view.getByRole("menuitem", { name: /^Effort/i })
    expect(effortSubTrigger.firstElementChild?.textContent).toBe("Effort")
    fireEvent.click(effortSubTrigger)
    const mediumOption = view.getByRole("menuitemradio", { name: /^medium$/i })
    expect(mediumOption.getAttribute("data-slot")).toBe("dropdown-menu-radio-item")
    fireEvent.click(mediumOption)
    expect(onUpdateThread).toHaveBeenCalledWith({ effort: "medium" })
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
  })

  it("keeps work-runtime-popover open when switching Agent so user can pick a model, while closing on Model, Effort, or Steer/Queue selection", () => {
    const onUpdateThread = vi.fn()
    const onChangeSendMode = vi.fn()
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "claude", model: "claude-sonnet-4-6", effort: "high" }}
        machines={MACHINES}
        canChangeAgent
        onUpdateThread={onUpdateThread}
        onChangeSendMode={onChangeSendMode}
        onStop={vi.fn()}
      />,
    )

    const trigger = view.getByTestId("work-runtime-trigger")

    // 1. Selecting a Model closes work-runtime-popover
    fireEvent.click(trigger)
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()
    fireEvent.click(view.getByTestId("work-model-option-default"))
    expect(onUpdateThread).toHaveBeenCalledWith({ model: null })
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()

    // 2. Selecting an Agent inside the Agent > submenu closes only the Agent submenu and keeps work-runtime-popover open
    fireEvent.click(trigger)
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()
    fireEvent.click(view.getByRole("menuitem", { name: /^Agent/i }))
    fireEvent.click(view.getByTestId("work-runtime-option-codex-app"))
    expect(onUpdateThread).toHaveBeenCalledWith({ runtime: "codex-app", model: null, effort: null })
    expect(view.queryByTestId("work-runtime-option-codex-app")).toBeNull()
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()

    // Rerendering with the newly selected agent immediately shows its models inside the still-open popover
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "codex-app", model: null, effort: null }}
        machines={MACHINES}
        canChangeAgent
        onUpdateThread={onUpdateThread}
        onChangeSendMode={onChangeSendMode}
        onStop={vi.fn()}
      />,
    )
    expect(view.getByTestId("work-runtime-popover")).toHaveTextContent("gpt-5.4")
    fireEvent.click(view.getByTestId("work-model-option-gpt-5.4"))
    expect(onUpdateThread).toHaveBeenCalledWith({ model: "gpt-5.4" })
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()

    // 3. Selecting an Effort inside the Effort > submenu closes both submenu and work-runtime-popover
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "claude", model: "claude-sonnet-4-6", effort: "high" }}
        machines={MACHINES}
        canChangeAgent
        onUpdateThread={onUpdateThread}
        onChangeSendMode={onChangeSendMode}
        onStop={vi.fn()}
      />,
    )
    fireEvent.click(trigger)
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()
    fireEvent.click(view.getByRole("menuitem", { name: /^Effort/i }))
    fireEvent.click(view.getByTestId("work-effort-option-low"))
    expect(onUpdateThread).toHaveBeenCalledWith({ effort: "low" })
    expect(view.queryByTestId("work-effort-option-low")).toBeNull()
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()

    // 4. Selecting Steer / Queue closes the send-mode menu
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_close_check" }}
        machines={MACHINES}
        activeSendMode="steer"
        onUpdateThread={onUpdateThread}
        onChangeSendMode={onChangeSendMode}
        onStop={vi.fn()}
      />,
    )
    const sendModeTrigger = view.getByTestId("work-send-mode-select")
    fireEvent.click(sendModeTrigger)
    expect(view.getByTestId("work-send-mode-queue")).toBeInTheDocument()
    fireEvent.click(view.getByTestId("work-send-mode-queue"))
    expect(onChangeSendMode).toHaveBeenCalledWith("queue")
    expect(view.queryByTestId("work-send-mode-queue")).toBeNull()

    fireEvent.click(sendModeTrigger)
    expect(view.getByTestId("work-send-mode-steer")).toBeInTheDocument()
    fireEvent.click(view.getByTestId("work-send-mode-steer"))
    expect(view.queryByTestId("work-send-mode-steer")).toBeNull()
  })

  it("clips >6 model lists inside overflow-hidden ScrollArea with max-h-56 viewport so Agent and Effort submenus stay unobstructed", () => {
    const tenModels = Array.from({ length: 10 }, (_, idx) => ({
      id: idx === 0 ? "anthropic.claude-haiku-4-5-20251001-v1:0" : `openai/gpt-5.${idx}`,
      displayName: idx === 0 ? "anthropic.claude-haiku-4-5-20251001-v1:0" : `openai/gpt-5.${idx}`,
      supportedReasoningEfforts: [{ value: "low" }, { value: "medium" }, { value: "high" }],
    }))
    const machinesTenModels: MachineSummary[] = [
      {
        ...MACHINES[0]!,
        availableRuntimes: [
          {
            id: "codex",
            status: "healthy",
            reasoning: {
              updateMode: "live_next_turn",
              defaultModelId: tenModels[0]!.id,
              models: tenModels,
            },
          },
        ],
      },
    ]

    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "codex", model: tenModels[0]!.id }}
        machines={machinesTenModels}
        canChangeAgent
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    const trigger = view.getByTestId("work-runtime-trigger")
    expect(trigger).toHaveTextContent("Haiku 4.5")
    expect(trigger.querySelector(".font-mono")).toBeNull()

    fireEvent.click(trigger)
    const popover = view.getByTestId("work-runtime-popover")
    const modelGroup = popover.querySelector('[data-slot="dropdown-menu-radio-group"]')!
    const scrollRoot = modelGroup.querySelector('[data-slot="scroll-area"]')!
    const scrollViewport = modelGroup.querySelector('[data-slot="scroll-area-viewport"]')!

    expect(scrollRoot).toBeTruthy()
    expect(scrollRoot.classList.contains("overflow-hidden")).toBe(true)
    expect(scrollRoot.classList.contains("min-w-0")).toBe(true)
    expect(scrollViewport).toBeTruthy()
    expect(scrollViewport.classList.contains("max-h-56")).toBe(true)
    expect(scrollViewport.classList.contains("overflow-y-auto")).toBe(true)
    expect(scrollViewport.classList.contains("overscroll-contain")).toBe(true)
    expect(scrollViewport.classList.contains("scroll-fade-y")).toBe(true)
    expect(scrollViewport.classList.contains("scroll-fade-4")).toBe(true)

    // Bedrock and provider-prefixed slugs are shortened in menu rows while retaining full ID in title
    const bedrockItem = view.getByTestId("work-model-option-anthropic.claude-haiku-4-5-20251001-v1:0")
    expect(bedrockItem).toHaveTextContent("Haiku 4.5")
    expect(bedrockItem.querySelector('[title="anthropic.claude-haiku-4-5-20251001-v1:0"]')).toBeTruthy()
    expect(view.getByTestId("work-model-option-openai/gpt-5.9")).toHaveTextContent("gpt-5.9")

    // Agent > and Effort > stay outside the model ScrollArea
    const agentSub = view.getByTestId("work-runtime-sub-trigger")
    const effortSub = view.getByTestId("work-effort-sub-trigger")
    expect(scrollRoot.contains(agentSub)).toBe(false)
    expect(scrollRoot.contains(effortSub)).toBe(false)

    // Persisted threads lock Agent (canChangeAgent=false by default) while keeping Model & Effort available
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "codex", model: tenModels[0]!.id }}
        machines={machinesTenModels}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.queryByTestId("work-runtime-sub-trigger")).toBeNull()
    expect(view.getByTestId("work-effort-sub-trigger")).toBeInTheDocument()
  })

  it("formats Claude model slugs cleanly and invokes discovered.retry when model discovery fails", () => {
    expect(formatWorkModelShortLabel("claude-sonnet-4-6")).toBe("Sonnet 4.6")
    expect(formatWorkModelShortLabel("claude-opus-4-6")).toBe("Opus 4.6")
    expect(formatWorkModelShortLabel("gpt-5.4")).toBe("gpt-5.4")

    mocks.error = "This machine is offline."
    const machinesNoModels: MachineSummary[] = [
      { ...MACHINES[0]!, availableRuntimes: [{ id: "codex", status: "healthy" }] },
    ]
    const view = render(
      <WorkThreadRuntimeBar
        thread={THREAD}
        machines={machinesNoModels}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    fireEvent.click(view.getByTestId("work-runtime-trigger"))
    const retryItem = view.getByTestId("work-runtime-models-retry")
    fireEvent.click(retryItem)
    expect(mocks.retry).toHaveBeenCalledTimes(1)
  })

  it("truncates long machine hostnames inside WorkMachineLabel without collapsing the status dot", () => {
    const longHost = "Gustavos-MacBook-Pro.local"
    const view = render(<WorkMachineLabel online label={longHost} />)
    const pill = view.container.querySelector('[data-slot="work-machine-label"]')
    expect(pill).toBeTruthy()
    expect(pill?.className).toContain("min-w-0")
    expect(pill?.className).not.toContain("truncate")
    const [dot, label] = Array.from(pill?.children ?? [])
    expect(dot?.className).toContain("shrink-0")
    expect(label?.className).toContain("min-w-0")
    expect(label?.className).toContain("truncate")
    expect(label?.textContent).toBe(longHost)
  })

  it("auto-hides low ctx% (<60%), shows >=60% ctx%, and renders compact Steer/Queue dropdown + Stop (Esc) on active turns", () => {
    const onChangeSendMode = vi.fn()
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_1" }}
        machines={MACHINES}
        activeSendMode="steer"
        sessionPhase="compacting"
        usage={{
          inputTokens: 42_000,
          outputTokens: 3_500,
          contextTokens: 84_000,
          contextWindow: 200_000,
          contextPercent: 42,
        }}
        onChangeSendMode={onChangeSendMode}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    // 42% < 60% -> auto-hidden for calm bar
    expect(view.queryByTestId("work-usage-indicator")).toBeNull()
    expect(view.getByTestId("work-session-phase")).toHaveTextContent("Compacting…")

    // Single compact Steer/Queue dropdown trigger (no wide 2-segment toggle on the bar)
    const modeTrigger = view.getByTestId("work-send-mode-select")
    expect(modeTrigger).toHaveTextContent("Steer")
    expect(modeTrigger.classList.contains("min-h-8")).toBe(true)
    expect(modeTrigger.classList.contains("sm:h-7")).toBe(true)

    fireEvent.click(modeTrigger)
    fireEvent.click(view.getByTestId("work-send-mode-queue"))
    expect(onChangeSendMode).toHaveBeenCalledWith("queue")

    const stopBtn = view.getByTestId("work-thread-stop-button")
    expect(stopBtn.classList.contains("min-h-8")).toBe(true)
    expect(stopBtn.classList.contains("sm:h-7")).toBe(true)
    expect(stopBtn).toHaveAttribute("title", "Stop (Esc)")

    // Offline machine on running turn shows Offline badge, forces Queue mode, and keeps Stop available
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_1" }}
        machines={[{ ...MACHINES[0]!, status: "offline" }]}
        activeSendMode="steer"
        usage={{
          inputTokens: 120_000,
          outputTokens: 12_000,
          contextTokens: 168_000,
          contextWindow: 200_000,
          contextPercent: 84,
        }}
        onChangeSendMode={onChangeSendMode}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.getByTestId("work-runtime-offline-badge")).toHaveTextContent("Offline")
    expect(view.getByTestId("work-usage-indicator")).toHaveTextContent("84%")
    expect(view.getByTestId("work-send-mode-select")).toHaveTextContent("Queue")
    expect(view.getByTestId("work-thread-stop-button")).toBeInTheDocument()

    // Waiting for input hides redundant Waiting phase text and Steer/Queue send mode while keeping Stop available
    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "waiting_input", activeTurnId: "turn_1" }}
        machines={[{ ...MACHINES[0]!, status: "offline" }]}
        activeSendMode="steer"
        usage={{
          inputTokens: 120_000,
          outputTokens: 12_000,
          contextTokens: 168_000,
          contextWindow: 200_000,
          contextPercent: 84,
        }}
        onChangeSendMode={onChangeSendMode}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.getByTestId("work-runtime-offline-badge")).toHaveTextContent("Offline")
    expect(view.queryByTestId("work-session-phase")).toBeNull()
    expect(view.getByTestId("work-usage-indicator")).toHaveTextContent("84%")
    expect(view.queryByTestId("work-send-mode-select")).toBeNull()
    expect(view.getByTestId("work-thread-stop-button")).toBeInTheDocument()
  })

  it("auto-closes an open Runtime/Model/Effort menu when the thread becomes active and stays closed when idle again", () => {
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "idle", activeTurnId: null }}
        machines={MACHINES}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    fireEvent.click(view.getByTestId("work-runtime-trigger"))
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()

    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_active" }}
        machines={MACHINES}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
    expect(view.getByTestId("work-runtime-trigger")).toBeDisabled()

    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "idle", activeTurnId: null }}
        machines={MACHINES}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
  })

  it("calls controlled onOpenChange(false) when thread transitions to active while open", () => {
    const onOpenChange = vi.fn()
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "idle", activeTurnId: null }}
        machines={MACHINES}
        open={true}
        onOpenChange={onOpenChange}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.getByTestId("work-runtime-popover")).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    view.rerender(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_controlled_1" }}
        machines={MACHINES}
        open={true}
        onOpenChange={onOpenChange}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )
    expect(view.queryByTestId("work-runtime-popover")).toBeNull()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("keeps PresenceStatus pill zero-regression (shrink-0, data-slot='presence-status', online/offline states)", () => {
    const view = render(<PresenceStatus online label="Online" />)
    const pill = view.container.querySelector('[data-slot="presence-status"]')!
    expect(pill).toBeTruthy()
    expect(pill.classList.contains("shrink-0")).toBe(true)
    expect(pill).toHaveAttribute("data-online", "true")
    expect(pill).toHaveAttribute("data-presence", "online")

    view.rerender(<PresenceStatus online={false} label="Offline" />)
    expect(pill).not.toHaveAttribute("data-online")
    expect(pill).toHaveAttribute("data-presence", "offline")
  })

  it("subscribes directly to workStreamStore usage (>=60%) and sessionPhase when override props are omitted", () => {
    startOptimisticWorkLiveTurn(THREAD.channelId, "turn_live_bar", { sessionPhase: "starting" })
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, status: "running", activeTurnId: "turn_live_bar" }}
        machines={MACHINES}
        onUpdateThread={vi.fn()}
        onStop={vi.fn()}
      />,
    )

    expect(view.getByTestId("work-session-phase")).toHaveTextContent("Starting…")
    expect(view.queryByTestId("work-usage-indicator")).toBeNull()

    act(() => {
      patchWorkLiveTurnMeta(THREAD.channelId, "turn_live_bar", {
        sessionPhase: "compacting",
        usage: {
          inputTokens: 12_000,
          outputTokens: 1_200,
          contextTokens: 150_000,
          contextWindow: 200_000,
          contextPercent: 75,
        },
      })
    })

    expect(view.getByTestId("work-session-phase")).toHaveTextContent("Compacting…")
    expect(view.getByTestId("work-usage-indicator")).toHaveTextContent("75%")
  })

  it("clamps context percent to [0, 100] and guards non-finite usage numbers", () => {
    expect(
      formatWorkUsageSummary({
        inputTokens: 1000,
        outputTokens: 500,
        contextPercent: 145,
      }).contextPercent,
    ).toBe(100)
    expect(
      formatWorkUsageSummary({
        inputTokens: Number.NaN,
        outputTokens: Number.POSITIVE_INFINITY,
        contextPercent: -12,
      }),
    ).toMatchObject({
      compact: "0% ctx",
      contextPercent: 0,
      highContext: false,
    })
    expect(
      formatWorkUsageSummary({
        inputTokens: 500,
        outputTokens: 500,
        contextTokens: 500,
        contextWindow: 0,
      }),
    ).toMatchObject({
      compact: "1.0k tok",
      contextPercent: null,
      highContext: false,
    })
  })

  it("P1-1c: displays stale/deprecated model ID explicitly in trigger and checked menu item instead of mislabeling it as the default model", () => {
    const onUpdateThread = vi.fn()
    const staleModelId = "claude-sonnet-4-6-20250101"
    const view = render(
      <WorkThreadRuntimeBar
        thread={{ ...THREAD, runtime: "claude", model: staleModelId, effort: "medium" }}
        machines={MACHINES}
        canChangeAgent
        onUpdateThread={onUpdateThread}
        onStop={vi.fn()}
      />,
    )

    // Trigger displays exact stale model ID instead of silently falling back to defaultModelId ("Sonnet 4.6")
    const trigger = view.getByTestId("work-runtime-trigger")
    expect(trigger).toHaveTextContent("Claude")
    expect(trigger).toHaveTextContent(staleModelId)
    expect(trigger).not.toHaveTextContent("Sonnet 4.6")

    // Popover shows the stale model as the checked option and lets user reconcile to a valid catalog model
    fireEvent.click(trigger)
    const staleOption = view.getByTestId(`work-model-option-${staleModelId}`)
    expect(staleOption).toHaveAttribute("aria-checked", "true")
    expect(staleOption).toHaveTextContent(staleModelId)
    const validOption = view.getByTestId("work-model-option-claude-sonnet-4-6")
    expect(validOption).toHaveAttribute("aria-checked", "false")

    fireEvent.click(validOption)
    expect(onUpdateThread).toHaveBeenCalledWith({ model: "claude-sonnet-4-6" })

    // Switching Agent drops a stale cached __runtime__ model that is absent from the target runtime's models list
    rememberWorkRuntimeDefaults(null, {
      runtime: "codex-app",
      model: "gpt-deprecated-0",
      effort: "high",
    })
    fireEvent.click(trigger)
    fireEvent.click(view.getByRole("menuitem", { name: /^Agent/i }))
    fireEvent.click(view.getByTestId("work-runtime-option-codex-app"))
    expect(onUpdateThread).toHaveBeenLastCalledWith({ runtime: "codex-app", model: null, effort: null })
  })
})
