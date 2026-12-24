import React, { StrictMode } from "react"
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { machineResourceFixture } from "@/test/community-resource-fixtures"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import {
  clearDesktopOnboardingSetupTurns,
  completeDesktopOnboardingSetupReply,
  DESKTOP_ONBOARDING_SETUP_PROMPT,
  isDesktopOnboardingCompleted,
  markDesktopOnboardingCompleted,
} from "@/lib/community/desktop-onboarding"
import {
  recordAutoPairedLocalMachine,
  recordAutoPairGuardBlocked,
  resetDesktopLocalDaemonForTest,
} from "@/lib/community/desktop-local-daemon"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import type { MachineSummary } from "@/hooks/community/use-machines"

const mocks = vi.hoisted(() => ({
  tauri: true,
  desktop: true,
  hydrated: true,
  preview: false,
  machines: {
    machines: [] as MachineSummary[],
    isPending: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
    data: { complete: true, source: "network" } as
      | { complete?: boolean; source?: string }
      | undefined,
  },
  bots: {
    bots: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    isFetching: false,
    data: { complete: true, source: "network" } as
      | { complete?: boolean; source?: string }
      | undefined,
  },
  workThreads: {
    isPending: false,
    isError: false,
    data: { threads: [] as Array<{ id: string }> } as { threads: Array<{ id: string }> } | undefined,
  },
  useServersSpy: vi.fn(),
  servers: {
    servers: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    data: [] as string[] | undefined,
  },
  dms: {
    dms: [] as Array<{ id: string }>,
    isPending: false,
    isError: false,
    data: { ids: [] as string[] } as { ids: string[] } | undefined,
  },
  sourceOnline: true,
  pair: {
    runtimeCapability: { available: true, reason: null, nodeVersion: "22.12.0" } as {
      available: boolean
      reason: string | null
      nodeVersion: string | null
    } | null,
    checkingRuntime: false,
    fetchingRuntime: false,
    refetchRuntimeCapability: vi.fn(),
    connecting: false,
    started: false,
    connectTimedOut: false,
    launchError: null as string | null,
    connect: vi.fn(),
  },
  refreshLocalBridgeStatus: vi.fn(),
  createThreadMutateAsync: vi.fn(),
  rememberWorkRuntimeDefaults: vi.fn(),
  acceptMessageIntent: vi.fn(),
  startOptimisticWorkLiveTurn: vi.fn(),
  setLastWorkThreadId: vi.fn(),
  sendWorkTurnLocalFirst: vi.fn(),
  settleWorkOptimisticLiveTurn: vi.fn(),
  rollbackWorkChannelOptimisticSend: vi.fn(),
  toastApiError: vi.fn(),
  routerReplace: vi.fn(),
  replacePath: vi.fn() as ReturnType<typeof vi.fn> | undefined,
}))

vi.mock("@alook/shared", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared")>(),
  isTauri: () => mocks.tauri,
  isDesktop: () => mocks.desktop,
}))

vi.mock("@/hooks/use-hydrated-client", () => ({
  useHydratedClient: () => mocks.hydrated,
}))

vi.mock("./community-preview-navigation", () => ({
  useCommunityPreviewNavigation: () => mocks.preview,
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => mocks.machines,
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => mocks.bots,
}))

vi.mock("@/hooks/community/use-work-threads", () => ({
  useWorkThreads: () => mocks.workThreads,
  useCreateWorkThread: () => ({ mutateAsync: mocks.createThreadMutateAsync }),
}))

vi.mock("@/hooks/community/use-servers", () => ({
  useServers: () => {
    mocks.useServersSpy()
    return mocks.servers
  },
}))

vi.mock("@/hooks/community/use-dms", () => ({
  useDms: () => mocks.dms,
}))

vi.mock("@/hooks/community/use-community-view-source", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-community-view-source")>()
  return {
    ...actual,
    useCommunityViewSource: (...args: Parameters<typeof actual.useCommunityViewSource>) => ({
      ...actual.useCommunityViewSource(...args),
      online: mocks.sourceOnline,
    }),
  }
})

vi.mock("@/hooks/community/use-desktop-machine-pair", () => ({
  useDesktopMachinePair: () => mocks.pair,
}))

vi.mock("@/lib/community/notifications/desktop-local-bridge", () => ({
  refreshLocalBridgeStatus: (...args: unknown[]) => mocks.refreshLocalBridgeStatus(...args),
}))

vi.mock("@/components/community/work/work-draft-store", () => ({
  rememberWorkRuntimeDefaults: (...args: unknown[]) => mocks.rememberWorkRuntimeDefaults(...args),
}))

vi.mock("@/lib/community/messages/message-send-intent", () => ({
  acceptMessageIntent: (...args: unknown[]) => mocks.acceptMessageIntent(...args),
}))

vi.mock("@/stores/community/work-stream", () => ({
  startOptimisticWorkLiveTurn: (...args: unknown[]) => mocks.startOptimisticWorkLiveTurn(...args),
}))

vi.mock("@/lib/community/navigation/last-work-thread", () => ({
  setLastWorkThreadId: (...args: unknown[]) => mocks.setLastWorkThreadId(...args),
}))

vi.mock("@/hooks/community/use-work-local-win", () => ({
  sendWorkTurnLocalFirst: (...args: unknown[]) => mocks.sendWorkTurnLocalFirst(...args),
}))

vi.mock("@/components/community/work/use-work-thread-send", () => ({
  settleWorkOptimisticLiveTurn: (...args: unknown[]) => mocks.settleWorkOptimisticLiveTurn(...args),
  rollbackWorkChannelOptimisticSend: (...args: unknown[]) => mocks.rollbackWorkChannelOptimisticSend(...args),
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  getErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error && err.message ? err.message : fallback,
  toastApiError: (...args: unknown[]) => mocks.toastApiError(...args),
}))

vi.mock("@/lib/community/navigation/navigation", () => ({
  useCommunityHistoryRouter: () => ({ replace: mocks.routerReplace }),
}))

vi.mock("@/stores/community", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/stores/community")>(),
  useUiHandlers: () => ({ replacePath: mocks.replacePath }),
}))

import { DesktopOnboardingDialog, DesktopOnboardingPrompt } from "./desktop-onboarding-dialog"

function wrap(
  client: QueryClient,
  registry: ReturnType<typeof createCommunityDbRegistry>,
  props?: Partial<React.ComponentProps<typeof DesktopOnboardingPrompt>>,
  strict = false,
) {
  const inner = (
    <CommunityTestProvider client={client} registry={registry}>
      <CurrentUserProvider
        initialUser={{ id: props?.accountId ?? "acct-desktop", name: "Maya", avatar: "M", email: "maya@example.test" }}
      >
        <DesktopOnboardingPrompt accountId="acct-desktop" {...props} />
      </CurrentUserProvider>
    </CommunityTestProvider>
  )
  return strict ? <StrictMode>{inner}</StrictMode> : inner
}

function renderPrompt(
  props?: Partial<React.ComponentProps<typeof DesktopOnboardingPrompt>>,
  strict = false,
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, props?.accountId ?? "acct-desktop")
  const view = render(wrap(client, registry, props, strict))
  const rerender = (nextProps?: Partial<React.ComponentProps<typeof DesktopOnboardingPrompt>>) => {
    view.rerender(wrap(client, registry, nextProps ?? props, strict))
  }
  return { view, rerender, client, registry }
}

function resetActivityMocks() {
  mocks.machines = { machines: [], isPending: false, isError: false, isFetching: false, refetch: vi.fn(), data: { complete: true, source: "network" } }
  mocks.bots = { bots: [], isPending: false, isError: false, isFetching: false, data: { complete: true, source: "network" } }
  mocks.workThreads = { isPending: false, isError: false, data: { threads: [] } }
  mocks.servers = { servers: [], isPending: false, isError: false, data: [] }
  mocks.dms = { dms: [], isPending: false, isError: false, data: { ids: [] } }
}

describe("DesktopOnboardingPrompt", () => {
  beforeEach(() => {
    clearAccountLocalStorage()
    localStorage.clear()
    vi.clearAllMocks()
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
        unobserve() {}
      },
    )
    mocks.tauri = true
    mocks.desktop = true
    mocks.hydrated = true
    mocks.preview = false
    resetActivityMocks()
    mocks.sourceOnline = true
    mocks.pair = {
      runtimeCapability: { available: true, reason: null, nodeVersion: "22.12.0" },
      checkingRuntime: false,
      fetchingRuntime: false,
      refetchRuntimeCapability: vi.fn().mockResolvedValue({
        available: true,
        reason: null,
        nodeVersion: "22.12.0",
      }),
      connecting: false,
      started: false,
      connectTimedOut: false,
      launchError: null,
      connect: vi.fn().mockResolvedValue({ key: "pair-token-1" }),
    }
    mocks.createThreadMutateAsync.mockResolvedValue({
      thread: { id: "wt_1", channelId: "ch_wt_1" },
    })
    mocks.sendWorkTurnLocalFirst.mockResolvedValue({
      message: { id: "msg_1" },
      turnId: "turn_1",
      dispatched: true,
    })
    mocks.replacePath = vi.fn()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    clearAccountLocalStorage()
    localStorage.clear()
  })

  it("only opens on Tauri Desktop and never on Web, mobile Tauri, preview, or already-completed accounts", () => {
    mocks.tauri = false
    const webRun = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    webRun.view.unmount()

    mocks.tauri = true
    mocks.desktop = false
    const mobileTauri = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    mobileTauri.view.unmount()

    mocks.desktop = true
    mocks.preview = true
    const previewRun = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    previewRun.view.unmount()

    mocks.preview = false
    markDesktopOnboardingCompleted("acct-desktop")
    const completedRun = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    completedRun.view.unmount()
  })

  it("stays closed until machines, bots, and workThreads all settle empty and no overlay is active", () => {
    mocks.machines.isPending = true
    const { view, rerender } = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()

    mocks.machines.isPending = false
    mocks.bots.bots = [{ id: "bot-1" }]
    rerender()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()

    mocks.bots.bots = []
    mocks.workThreads.data = { threads: [{ id: "wt-existing" }] }
    rerender()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()

    mocks.workThreads.data = { threads: [] }
    rerender({ hasActiveShellOverlay: true })
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    view.unmount()
  })

  it("auto-connects once under StrictMode, stays open across machines 0 -> 1, refreshes local bridge, and launches Ideas thread on 1-click", async () => {
    let resolveConnect!: (value: { key: string } | null) => void
    mocks.pair.connect.mockImplementation(
      () => new Promise<{ key: string } | null>((resolve) => {
        resolveConnect = resolve
      }),
    )

    const { rerender } = renderPrompt({}, true)

    const dialog = screen.getByTestId(tid.desktopOnboardingDialog)
    expect(dialog).toBeVisible()
    expect(dialog).toHaveAttribute("data-state-kind", "connecting")
    expect(screen.getByText("Setting up…")).toBeVisible()
    expect(screen.getByLabelText("Setting up")).toBeVisible()
    expect(mocks.pair.connect).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveConnect({ key: "pair-token-1" })
      await Promise.resolve()
    })

    // Machine comes online (0 -> 1): sessionActive stays locked and bridge status refreshes
    mocks.machines.machines = [
      machineResourceFixture({
        id: "machine-local",
        hostname: "Maya-MBP",
        status: "online",
        availableRuntimes: [
          { id: "claude", status: "healthy" },
          {
            id: "opencode",
            status: "healthy",
            reasoning: {
              updateMode: "unsupported",
              defaultModelId: "openai/gpt-5",
              models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
            },
          },
          { id: "gemini", status: "unhealthy" },
        ],
      }),
    ]
    rerender()

    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "pick-agent")
    expect(screen.getByText("Pick an agent")).toBeVisible()
    expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("claude"))).toHaveTextContent("Claude Code")
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode"))).toHaveTextContent("OpenCode")
    expect(screen.queryByTestId(tid.desktopOnboardingAgentOption("gemini"))).toBeNull()

    // Forced choice: no close button, Escape does not dismiss
    expect(screen.queryByRole("button", { name: /close/i })).toBeNull()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeVisible()

    // 1-click on Claude Code immediately creates Ideas thread, navigates, and sends setup prompt
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))

    await waitFor(() => {
      expect(mocks.createThreadMutateAsync).toHaveBeenCalledWith({
        projectId: null,
        machineId: "machine-local",
        cwd: null,
        title: "Welcome to Alook",
        runtime: "claude",
        model: null,
        effort: null,
      })
    })
    expect(mocks.rememberWorkRuntimeDefaults).toHaveBeenCalledWith(null, {
      runtime: "claude",
      model: null,
      effort: null,
    })
    expect(mocks.acceptMessageIntent).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "dm", id: "ch_wt_1" },
      expect.objectContaining({
        content: DESKTOP_ONBOARDING_SETUP_PROMPT,
        author: expect.objectContaining({ id: "acct-desktop" }),
      }),
    )
    expect(mocks.startOptimisticWorkLiveTurn).toHaveBeenCalledWith(
      "ch_wt_1",
      expect.stringMatching(/^opt-/),
      { sessionPhase: "reading", optimisticPending: true },
    )
    expect(mocks.setLastWorkThreadId).toHaveBeenCalledWith("ch_wt_1")
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(mocks.replacePath).toHaveBeenCalledWith("/c/me/threads/ch_wt_1")
    await waitFor(() => {
      expect(mocks.sendWorkTurnLocalFirst).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          channelId: "ch_wt_1",
          content: DESKTOP_ONBOARDING_SETUP_PROMPT,
          runtime: "claude",
          model: null,
          effort: null,
        }),
        "acct-desktop",
      )
    })
    expect(mocks.settleWorkOptimisticLiveTurn).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("shows no-agents fallback when connected machine has 0 healthy runtimes, supports Refresh and Skip for now", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => {
      await Promise.resolve()
    })

    mocks.machines.machines = [
      machineResourceFixture({
        id: "machine-empty",
        status: "online",
        availableRuntimes: [{ id: "claude", status: "unhealthy" }],
      }),
    ]
    rerender()

    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "no-agents")
    expect(screen.getByText("No coding agent found")).toBeVisible()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
    expect(mocks.machines.refetch).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("renders calm error fallback on runtime unavailable, launch error, and timeout with Try again and Skip for now", () => {
    mocks.pair.runtimeCapability = {
      available: false,
      reason: "Node.js 22.12+ is missing.",
      nodeVersion: null,
    }
    const { rerender } = renderPrompt()

    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "error")
    expect(screen.getByText("Couldn't finish setup")).toBeVisible()
    expect(screen.getByText("Node.js 22.12+ is missing.")).toBeVisible()

    mocks.pair.runtimeCapability = { available: true, reason: null, nodeVersion: "22.12.0" }
    mocks.pair.launchError = "Daemon exited unexpectedly"
    rerender()
    expect(screen.getByText("Daemon exited unexpectedly")).toBeVisible()

    mocks.pair.launchError = null
    mocks.pair.connectTimedOut = true
    rerender()
    expect(screen.getByText("Setup took too long. Try again.")).toBeVisible()

    mocks.pair.connect.mockClear()
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRetry))
    expect(mocks.pair.connect).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("refetches daemon-runtime-capability on Try again when runtimeCapability was unavailable and connects once upon recovery", async () => {
    mocks.pair.runtimeCapability = {
      available: false,
      reason: "Node.js 22.12+ is missing.",
      nodeVersion: null,
    }
    let resolveFirstRefetch!: (
      value: { available: boolean; reason: string | null; nodeVersion: string | null } | null,
    ) => void
    mocks.pair.refetchRuntimeCapability.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirstRefetch = resolve
      }),
    )

    const { rerender } = renderPrompt()
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "error")
    expect(mocks.pair.connect).not.toHaveBeenCalled()

    // First retry: still unavailable -> does not call connect()
    const retryBtn = screen.getByTestId(tid.desktopOnboardingRetry)
    fireEvent.click(retryBtn)
    expect(retryBtn).toBeDisabled()
    expect(retryBtn).toHaveTextContent("Setting up…")
    expect(mocks.pair.refetchRuntimeCapability).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirstRefetch({
        available: false,
        reason: "Node.js 22.12+ is still missing.",
        nodeVersion: null,
      })
      await Promise.resolve()
    })
    expect(mocks.pair.connect).not.toHaveBeenCalled()
    expect(screen.getByTestId(tid.desktopOnboardingRetry)).toBeEnabled()

    // Second retry: capability becomes available -> connects exactly once even when state re-renders
    mocks.pair.refetchRuntimeCapability.mockImplementationOnce(async () => {
      const fresh = { available: true, reason: null, nodeVersion: "22.12.0" }
      mocks.pair.runtimeCapability = fresh
      return fresh
    })
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRetry))
    await waitFor(() => {
      expect(mocks.pair.connect).toHaveBeenCalledTimes(1)
    })
    expect(mocks.pair.connect).toHaveBeenCalledWith({ ignoreCapabilityCheck: true })
    rerender()
    expect(mocks.pair.connect).toHaveBeenCalledTimes(1)
  })

  it("falls back to reasoning.models[0].id when defaultModelId is omitted for explicit-model runtimes", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => {
      await Promise.resolve()
    })

    mocks.machines.machines = [
      machineResourceFixture({
        id: "machine-local",
        status: "online",
        availableRuntimes: [
          {
            id: "cursor-sdk",
            status: "healthy",
            reasoning: {
              updateMode: "unsupported",
              models: [{ id: "cursor-default-model", supportedReasoningEfforts: [] }],
            },
          },
        ],
      }),
    ]
    rerender()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("cursor-sdk")))

    await waitFor(() => {
      expect(mocks.createThreadMutateAsync).toHaveBeenCalledWith({
        projectId: null,
        machineId: "machine-local",
        cwd: null,
        title: "Welcome to Alook",
        runtime: "cursor-sdk",
        model: "cursor-default-model",
        effort: null,
      })
    })
    expect(mocks.rememberWorkRuntimeDefaults).toHaveBeenCalledWith(null, {
      runtime: "cursor-sdk",
      model: "cursor-default-model",
      effort: null,
    })
    await waitFor(() => {
      expect(mocks.sendWorkTurnLocalFirst).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          runtime: "cursor-sdk",
          model: "cursor-default-model",
        }),
        "acct-desktop",
      )
    })
  })

  it("does not fire first_human_message activation when desktop onboarding sends the automated setup prompt", async () => {
    const analytics = await import("@/lib/product-analytics")
    const captureSpy = vi.spyOn(analytics, "captureFirstHumanMessage")
    mocks.pair.connect.mockResolvedValue(null)
    try {
      const { rerender } = renderPrompt()
      await act(async () => {
        await Promise.resolve()
      })
      mocks.machines.machines = [
        machineResourceFixture({
          id: "machine-local",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        }),
      ]
      rerender()
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => expect(mocks.sendWorkTurnLocalFirst).toHaveBeenCalledOnce())
      expect(captureSpy).not.toHaveBeenCalled()
    } finally {
      captureSpy.mockRestore()
    }
  })

  it("shows an inline alert and allows retrying when creating the welcome thread fails, and passes defaultModelId for explicit-model runtimes", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => {
      await Promise.resolve()
    })

    mocks.machines.machines = [
      machineResourceFixture({
        id: "machine-local",
        status: "online",
        availableRuntimes: [
          {
            id: "opencode",
            status: "healthy",
            reasoning: {
              updateMode: "unsupported",
              defaultModelId: "openai/gpt-5",
              models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
            },
          },
        ],
      }),
    ]
    rerender()

    mocks.createThreadMutateAsync.mockRejectedValueOnce(new Error("Temporary thread error"))
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))

    expect(await screen.findByRole("alert")).toHaveTextContent("Temporary thread error")
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(false)
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeVisible()

    // Clicking again succeeds and forwards the explicit defaultModelId
    mocks.createThreadMutateAsync.mockResolvedValueOnce({
      thread: { id: "wt_2", channelId: "ch_wt_2" },
    })
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))

    await waitFor(() => {
      expect(mocks.createThreadMutateAsync).toHaveBeenLastCalledWith({
        projectId: null,
        machineId: "machine-local",
        cwd: null,
        title: "Welcome to Alook",
        runtime: "opencode",
        model: "openai/gpt-5",
        effort: null,
      })
    })
    expect(mocks.replacePath).toHaveBeenCalledWith("/c/me/threads/ch_wt_2")
  })

  it("locks DesktopOnboardingDialog radio selection while startingAgentId is active", () => {
    const onPickAgent = vi.fn()
    render(
      <DesktopOnboardingDialog
        open
        state={{
          kind: "pick-agent",
          agents: [
            { id: "claude", label: "Claude Code" },
            { id: "codex", label: "Codex" },
          ],
          startingAgentId: "claude",
        }}
        onPickAgent={onPickAgent}
      />,
    )
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("claude"))).toHaveAttribute(
      "data-starting",
      "true",
    )
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("codex")))
    expect(onPickAgent).not.toHaveBeenCalled()
  })

  it.each([
    ["machines", () => { mocks.machines.machines = [machineResourceFixture({ id: "machine-existing", status: "online" })] }],
    ["servers", () => { mocks.servers = { servers: [{ id: "srv-1" }], isPending: false, isError: false, data: ["srv-1"] } }],
    ["dms", () => { mocks.dms = { dms: [{ id: "dm-1" }], isPending: false, isError: false, data: { ids: ["dm-1"] } } }],
    ["workThreads", () => { mocks.workThreads = { isPending: false, isError: false, data: { threads: [{ id: "wt-1" }] } } }],
    ["bots", () => { mocks.bots.bots = [{ id: "bot-1" }] }],
  ])("auto-latches completion when existing %s activity settles so later deletion never re-enters setup", (_label, seed) => {
    seed()
    const { rerender } = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)

    resetActivityMocks()
    rerender()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    expect(mocks.pair.connect).not.toHaveBeenCalled()
  })

  it("short-circuits completed returning users before subscribing to useServers", () => {
    markDesktopOnboardingCompleted("acct-returning")
    const { rerender } = renderPrompt({ accountId: "acct-returning" })
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    expect(mocks.useServersSpy).not.toHaveBeenCalled()

    mocks.servers = { servers: [{ id: "srv-unread" }], isPending: false, isError: false, data: ["srv-unread"] }
    rerender({ accountId: "acct-returning" })
    expect(mocks.useServersSpy).not.toHaveBeenCalled()
  })

  it("advances GPU scaleX progress and staged reassurance at 10s/20s/30s and unlocks Skip for now at 30s", () => {
    vi.useFakeTimers()
    mocks.pair.connect.mockImplementation(() => new Promise(() => {}))

    renderPrompt()
    const dialog = screen.getByTestId(tid.desktopOnboardingDialog)
    expect(dialog).toHaveAttribute("data-state-kind", "connecting")
    const progressbar = screen.getByRole("progressbar", { name: "Setup progress" })
    const fill = dialog.querySelector('[data-slot="desktop-onboarding-progress-fill"]') as HTMLElement
    const reassurance = dialog.querySelector('[data-slot="desktop-onboarding-reassurance"]') as HTMLElement

    const steps = [
      { advanceMs: 0, value: "22", scale: "scaleX(0.22)", copy: null, skipVisible: false },
      { advanceMs: 5_000, value: "40", scale: "scaleX(0.4)", copy: null, skipVisible: false },
      { advanceMs: 5_000, value: "56", scale: "scaleX(0.56)", copy: "First-time setup can take a little while…", skipVisible: false, testEscape: true },
      { advanceMs: 10_000, value: "72", scale: "scaleX(0.72)", copy: "Still getting things ready on this computer…", skipVisible: false },
      { advanceMs: 10_000, value: "80", scale: "scaleX(0.8)", copy: "Taking longer than usual. You can keep waiting or skip for now.", skipVisible: true },
    ]
    for (const step of steps) {
      if (step.advanceMs > 0) act(() => { vi.advanceTimersByTime(step.advanceMs) })
      expect(progressbar).toHaveAttribute("aria-valuenow", step.value)
      expect(fill.style.transform).toBe(step.scale)
      if (step.copy) expect(reassurance).toHaveTextContent(step.copy)
      if (step.skipVisible) expect(screen.getByTestId(tid.desktopOnboardingSkip)).toBeVisible()
      else expect(screen.queryByTestId(tid.desktopOnboardingSkip)).toBeNull()
      if (step.testEscape) {
        fireEvent.keyDown(document, { key: "Escape" })
        expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeVisible()
      }
    }

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("recovers from machine disconnect, offline connecting (ignoring offline retry), and silent connect aborts", async () => {
    const expectDismissibleError = (message: string) => {
      expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "error")
      expect(screen.getByText(message)).toBeVisible()
      expect(screen.getByTestId(tid.desktopOnboardingSkip)).toBeVisible()
    }

    mocks.pair.connect.mockResolvedValue({ key: "pair-token-1" })
    const first = renderPrompt()
    await act(async () => { await Promise.resolve() })
    mocks.pair.started = true
    mocks.machines.machines = [machineResourceFixture({ id: "machine-local", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] })]
    first.rerender()
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "pick-agent")

    mocks.machines.machines = [machineResourceFixture({ id: "machine-local", status: "offline", availableRuntimes: [{ id: "claude", status: "healthy" }] })]
    first.rerender()
    expectDismissibleError("Lost connection to this computer. Try again.")
    first.view.unmount()

    mocks.machines.machines = []
    mocks.pair.started = false
    mocks.sourceOnline = false
    mocks.pair.connect.mockClear()
    const second = renderPrompt({ accountId: "acct-offline" })
    expectDismissibleError("You're offline. Check your connection and try again.")
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRetry))
    expect(mocks.pair.connect).not.toHaveBeenCalled()
    expectDismissibleError("You're offline. Check your connection and try again.")
    mocks.sourceOnline = true
    second.rerender({ accountId: "acct-offline" })
    await waitFor(() => { expect(mocks.pair.connect).toHaveBeenCalledTimes(1) })
    second.view.unmount()

    mocks.pair.connect.mockReset().mockResolvedValue(null)
    const third = renderPrompt({ accountId: "acct-abort" })
    await act(async () => { await Promise.resolve() })
    expectDismissibleError("Couldn't finish setup. Try again.")
    third.view.unmount()
  })

  it("emits deduplicated WAE desktop.onboarding lifecycle signals across connect, no-agents -> agents, setup_prompt, and setup_reply without firing first_human_message", async () => {
    clearDesktopOnboardingSetupTurns()
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const analytics = await import("@/lib/product-analytics")
    const firstHumanSpy = vi.spyOn(analytics, "captureFirstHumanMessage")

    try {
      // 1. Timeout -> Retry -> Connected (no_agents) -> Agents found -> Pick agent -> setup_reply dedup
      mocks.pair.connectTimedOut = true
      const { rerender, view } = renderPrompt({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: "lifecycle",
          name: "desktop.onboarding",
          surface: "connect",
          outcome: "timeout",
          errorCode: "timeout",
        }))
      })
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "connect" && e.outcome === "timeout")).toHaveLength(1)

      mocks.pair.connectTimedOut = false
      mocks.pair.connect.mockResolvedValue({ key: "pair-1" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingRetry))
      mocks.machines.machines = [
        machineResourceFixture({ id: "m-local", status: "online", availableRuntimes: [] }),
      ]
      rerender({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: "lifecycle",
          name: "desktop.onboarding",
          surface: "connect",
          outcome: "ok",
        }))
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: "lifecycle",
          name: "desktop.onboarding",
          surface: "agents",
          outcome: "error",
          errorCode: "no_agents",
          value: 0,
        }))
      })

      rerender({ accountId: "acct-wae-flow" })
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "connect" && e.outcome === "ok")).toHaveLength(1)
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "agents" && e.errorCode === "no_agents")).toHaveLength(1)

      mocks.machines.machines = [
        machineResourceFixture({ id: "m-local", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] }),
      ]
      rerender({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: "lifecycle",
          name: "desktop.onboarding",
          surface: "agents",
          outcome: "ok",
          value: 1,
        }))
      })

      mocks.createThreadMutateAsync.mockResolvedValue({ thread: { channelId: "ch-welcome-wae" } })
      mocks.sendWorkTurnLocalFirst.mockResolvedValue({ turnId: "turn-wae-1" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: "lifecycle",
          name: "desktop.onboarding",
          surface: "setup_prompt",
          target: "claude",
          outcome: "ok",
        }))
      })

      expect(completeDesktopOnboardingSetupReply({ channelId: "ch-welcome-wae", turnId: "turn-wae-1", status: "completed", durationMs: 1400 })).toBe(true)
      expect(completeDesktopOnboardingSetupReply({ channelId: "ch-welcome-wae", turnId: "turn-wae-1", status: "completed" })).toBe(false)
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "setup_reply")).toHaveLength(1)
      expect(firstHumanSpy).not.toHaveBeenCalled()
      view.unmount()

      // 2. create_thread_failed & send_failed (cancels pending setup turn)
      trackSpy.mockClear()
      mocks.machines.machines = []
      mocks.createThreadMutateAsync.mockRejectedValueOnce(new Error("thread boom"))
      const errView = renderPrompt({ accountId: "acct-wae-err" })
      mocks.machines.machines = [
        machineResourceFixture({ id: "m-local", status: "online", availableRuntimes: [{ id: "claude", status: "healthy" }] }),
      ]
      errView.rerender({ accountId: "acct-wae-err" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          surface: "setup_prompt",
          target: "claude",
          outcome: "error",
          errorCode: "create_thread_failed",
        }))
      })

      mocks.createThreadMutateAsync.mockResolvedValueOnce({ thread: { channelId: "ch-send-fail" } })
      mocks.sendWorkTurnLocalFirst.mockRejectedValueOnce(new Error("send boom"))
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
          surface: "setup_prompt",
          target: "claude",
          outcome: "error",
          errorCode: "send_failed",
        }))
      })
      expect(completeDesktopOnboardingSetupReply({ channelId: "ch-send-fail", status: "completed" })).toBe(false)
      errView.view.unmount()

      // 3. Skip from no-agents emits stage: "agents", target: "no_agents"; skip from connect error emits connectErrorCode
      trackSpy.mockClear()
      mocks.machines.machines = []
      const skipView = renderPrompt({ accountId: "acct-wae-skip" })
      mocks.machines.machines = [
        machineResourceFixture({ id: "m-local", status: "online", availableRuntimes: [] }),
      ]
      skipView.rerender({ accountId: "acct-wae-skip" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
      expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: "lifecycle",
        name: "desktop.onboarding",
        surface: "agents",
        target: "no_agents",
        outcome: "cancelled",
        errorCode: "skipped",
      }))
      skipView.view.unmount()

      trackSpy.mockClear()
      mocks.machines.machines = []
      mocks.pair.connectTimedOut = true
      const skipErrView = renderPrompt({ accountId: "acct-wae-skip-err" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
      expect(trackSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: "lifecycle",
        name: "desktop.onboarding",
        surface: "connect",
        target: "timeout",
        outcome: "cancelled",
        errorCode: "skipped",
      }))
      skipErrView.view.unmount()
    } finally {
      clearDesktopOnboardingSetupTurns()
      trackSpy.mockRestore()
      firstHumanSpy.mockRestore()
    }
  })

  it("skips connecting and lands straight on pick-agent or no-agents for brand-new accounts auto-paired on the Logo screen, while existing accounts skip onboarding", () => {
    try {
      // Brand-new empty account whose local connector just auto-paired on the Logo screen -> pick-agent directly, zero connect() call.
      recordAutoPairedLocalMachine("acct-logo-new", "cm_logo_auto01")
      mocks.machines.machines = [
        machineResourceFixture({
          id: "cm_logo_auto01",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        }),
      ]
      const pickView = renderPrompt({ accountId: "acct-logo-new" })
      expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "pick-agent")
      expect(mocks.pair.connect).not.toHaveBeenCalled()
      pickView.view.unmount()

      // Brand-new empty account with 0 detected local agents -> no-agents directly, zero connecting spinner.
      recordAutoPairedLocalMachine("acct-logo-empty", "cm_logo_auto02")
      mocks.machines.machines = [
        machineResourceFixture({
          id: "cm_logo_auto02",
          status: "online",
          availableRuntimes: [],
        }),
      ]
      const noAgentView = renderPrompt({ accountId: "acct-logo-empty" })
      expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", "no-agents")
      expect(mocks.pair.connect).not.toHaveBeenCalled()
      noAgentView.view.unmount()

      // Existing account (already has a server) -> enters /c directly with zero onboarding dialog.
      recordAutoPairedLocalMachine("acct-logo-existing", "cm_logo_auto03")
      mocks.machines.machines = [
        machineResourceFixture({
          id: "cm_logo_auto03",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        }),
      ]
      mocks.servers.servers = [{ id: "srv-existing" }]
      mocks.servers.data = ["srv-existing"]
      const existingView = renderPrompt({ accountId: "acct-logo-existing" })
      expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
      existingView.view.unmount()
    } finally {
      resetDesktopLocalDaemonForTest()
    }
  })

  it("P1-2: does not open onboarding or auto-connect when Logo boot recorded pair_guard_blocked for the active account, while isolating other accounts", () => {
    try {
      recordAutoPairGuardBlocked("acct-guarded")
      const guardedView = renderPrompt({ accountId: "acct-guarded" })
      expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
      expect(mocks.pair.connect).not.toHaveBeenCalled()
      guardedView.view.unmount()

      const otherView = renderPrompt({ accountId: "acct-other" })
      expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeInTheDocument()
      otherView.view.unmount()
    } finally {
      resetDesktopLocalDaemonForTest()
    }
  })
})
