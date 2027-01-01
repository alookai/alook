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
  getManualButlerBio,
  getManualButlerWakePrompt,
  clearDesktopOnboardingSetupReplies,
  isDesktopOnboardingCompleted,
  markDesktopOnboardingCompleted,
  observeDesktopOnboardingSetupReplyMessages,
} from "@/lib/community/desktop-onboarding"
import {
  recordAutoPairedLocalMachine,
  recordAutoPairGuardBlocked,
  resetDesktopLocalDaemonForTest,
} from "@/lib/community/desktop-local-daemon"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { ApiError } from "@/lib/errors"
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
  reprobeLocalBridgeRuntimes: vi.fn(),
  isLocalBridgeReprobeUnsupported: vi.fn(() => false),
  createBotMutateAsync: vi.fn(),
  apiFetch: vi.fn(),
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
  useCreateBot: () => ({ mutateAsync: mocks.createBotMutateAsync }),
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
  reprobeLocalBridgeRuntimes: (...args: unknown[]) => mocks.reprobeLocalBridgeRuntimes(...args),
  isLocalBridgeReprobeUnsupported: () => mocks.isLocalBridgeReprobeUnsupported(),
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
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

import {
  AgentInstallDialog,
  DesktopOnboardingDialog,
  DesktopOnboardingPrompt,
} from "./desktop-onboarding-dialog"
import { useDesktopOnboarding } from "@/hooks/community/use-desktop-onboarding"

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

type MachineFixtureInput = NonNullable<Parameters<typeof machineResourceFixture>[0]>

function setOnlineMachine(
  availableRuntimes: MachineFixtureInput["availableRuntimes"],
  id = "machine-local",
  extra?: Partial<MachineFixtureInput>,
) {
  mocks.machines.machines = [
    machineResourceFixture({ id, status: "online", availableRuntimes, ...extra }),
  ]
}

const expectDialogKind = (kind: string) =>
  expect(screen.getByTestId(tid.desktopOnboardingDialog)).toHaveAttribute("data-state-kind", kind)

const expectLifecycleEvent = (
  spy: ReturnType<typeof vi.spyOn>,
  fields: Record<string, unknown>,
) => expect(spy).toHaveBeenCalledWith(expect.objectContaining({ kind: "lifecycle", name: "desktop.onboarding", ...fields }))

function resetActivityMocks() {
  mocks.machines = { machines: [], isPending: false, isError: false, isFetching: false, refetch: vi.fn(), data: { complete: true, source: "network" } }
  mocks.bots = { bots: [], isPending: false, isError: false, isFetching: false, data: { complete: true, source: "network" } }
  mocks.servers = { servers: [], isPending: false, isError: false, data: [] }
  mocks.dms = { dms: [], isPending: false, isError: false, data: { ids: [] } }
}

describe("DesktopOnboardingPrompt", () => {
  beforeEach(() => {
    clearAccountLocalStorage()
    localStorage.clear()
    vi.clearAllMocks()
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
      unobserve() {}
    })
    mocks.tauri = true
    mocks.desktop = true
    mocks.hydrated = true
    mocks.preview = false
    resetActivityMocks()
    mocks.sourceOnline = true
    mocks.reprobeLocalBridgeRuntimes.mockResolvedValue({
      ok: true,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    mocks.isLocalBridgeReprobeUnsupported.mockReturnValue(false)
    mocks.pair = {
      runtimeCapability: { available: true, reason: null, nodeVersion: "22.12.0" },
      checkingRuntime: false,
      fetchingRuntime: false,
      refetchRuntimeCapability: vi.fn().mockResolvedValue({ available: true, reason: null, nodeVersion: "22.12.0" }),
      connecting: false,
      started: false,
      connectTimedOut: false,
      launchError: null,
      connect: vi.fn().mockResolvedValue({ key: "pair-token-1" }),
    }
    mocks.createBotMutateAsync.mockResolvedValue({
      bot: { id: "bot_butler_1", name: "Nova", avatarVersion: 1 },
      dmId: "dm_butler_1",
    })
    mocks.apiFetch.mockImplementation(async (path: string) =>
      path === "/api/community/channels"
        ? { conversation: { id: "dm_fallback_1" } }
        : { message: { id: "msg_wake_1" } },
    )
    mocks.replacePath = vi.fn()
  })

  afterEach(() => {
    clearDesktopOnboardingSetupReplies()
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    clearAccountLocalStorage()
    localStorage.clear()
  })

  it("only opens on Tauri Desktop and never on Web, mobile Tauri, preview, or already-completed accounts", () => {
    for (const mutate of [
      () => {
        mocks.tauri = false
      },
      () => {
        mocks.tauri = true
        mocks.desktop = false
      },
      () => {
        mocks.desktop = true
        mocks.preview = true
      },
      () => {
        mocks.preview = false
        markDesktopOnboardingCompleted("acct-desktop")
      },
    ]) {
      mutate()
      const run = renderPrompt()
      expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
      run.view.unmount()
    }
  })

  it("stays closed until machines and bots settle empty and no overlay is active", () => {
    mocks.machines.isPending = true
    const { view, rerender } = renderPrompt()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()

    mocks.machines.isPending = false
    mocks.bots.bots = [{ id: "bot-1" }]
    rerender()
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()

    mocks.bots.bots = []
    rerender({ hasActiveShellOverlay: true })
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
    view.unmount()
  })

  it("auto-connects once under StrictMode, stays open across machines 0 -> 1, refreshes local bridge, and launches 3-step Butler DM on 1-click", async () => {
    let resolveConnect!: (value: { key: string } | null) => void
    mocks.pair.connect.mockImplementation(
      () => new Promise<{ key: string } | null>((resolve) => {
        resolveConnect = resolve
      }),
    )

    const { rerender } = renderPrompt({}, true)

    const dialog = screen.getByTestId(tid.desktopOnboardingDialog)
    expect(dialog).toBeVisible()
    expectDialogKind("connecting")
    expect(screen.getByRole("status", { name: "Setting up…" })).toBeVisible()
    expect(screen.getAllByText("Setting up…").length).toBeGreaterThanOrEqual(1)
    expect(mocks.pair.connect).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveConnect({ key: "pair-token-1" })
      await Promise.resolve()
    })

    // Machine comes online (0 -> 1): sessionActive stays locked and bridge status refreshes
    setOnlineMachine(
      [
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
      "machine-local",
      { hostname: "Maya-MBP" },
    )
    rerender()

    expectDialogKind("pick-agent")
    expect(screen.getByText("Pick an agent")).toBeVisible()
    expect(mocks.refreshLocalBridgeStatus).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("claude"))).toHaveTextContent("Claude Code")
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode"))).toHaveTextContent("OpenCode")
    expect(screen.queryByTestId(tid.desktopOnboardingAgentOption("gemini"))).toBeNull()

    // Forced choice: no close button, Escape does not dismiss
    expect(screen.queryByRole("button", { name: /close/i })).toBeNull()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeVisible()

    // 1-click on Claude Code creates Butler (greet:false, allowRemoteMachines:true), reuses dmId, wakes w/ nonce, then completes & navigates
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))

    await waitFor(() => {
      expect(mocks.createBotMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        description: getManualButlerBio(),
        machineId: "machine-local",
        runtime: "claude",
        image: expect.stringMatching(/^avatar:beam:/),
        allowRemoteMachines: true,
        greet: false,
      }))
    })
    expect(mocks.createBotMutateAsync.mock.calls[0]![0]).not.toHaveProperty("model")
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/channels/dm_butler_1/messages",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ content: getManualButlerWakePrompt(), nonce: "onboard-butler-wake:bot_butler_1" }),
        }),
      )
    })
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(mocks.replacePath).toHaveBeenCalledWith("/c/me/dm_butler_1")
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("shows 2-step pick-then-install no-agents fallback with radio cards matching Pick an agent, Back reset, Refresh, and Skip for now", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => { await Promise.resolve() })

    setOnlineMachine([{ id: "claude", status: "unhealthy" }], "machine-empty")
    rerender()

    expectDialogKind("no-agents")
    expect(screen.getByText("Pick an agent")).toBeVisible()
    expect(screen.getByText("Choose one to install.")).toBeVisible()
    expect(screen.queryByText(/Gemini/i)).toBeNull()
    expect(screen.getByRole("radiogroup", { name: "Pick an agent" })).toBeVisible()
    expect(screen.getAllByRole("radio")).toHaveLength(4)
    expect(screen.getByTestId(tid.desktopOnboardingInstallCard("claude"))).toBeVisible()
    expect(screen.getByTestId(tid.desktopOnboardingInstallCard("codex"))).toBeVisible()
    expect(screen.getByTestId(tid.desktopOnboardingInstallCard("opencode"))).toBeVisible()
    expect(screen.getByTestId(tid.desktopOnboardingInstallCard("cursor"))).toBeVisible()

    // Step 1 -> Step 2 (Install Claude Code)
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("claude")))
    expect(screen.getByText("Install Claude Code")).toBeVisible()
    expect(screen.queryByTestId(tid.desktopOnboardingInstallCard("codex"))).toBeNull()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingTroubleshoot))
    expect(
      screen.getByText(/Click Refresh below to scan for newly installed agents/i),
    ).toBeVisible()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
    await waitFor(() => {
      expect(mocks.reprobeLocalBridgeRuntimes).toHaveBeenCalledWith("machine-empty")
      expect(mocks.machines.refetch).toHaveBeenCalledTimes(1)
    })
    expect(screen.getByText("No ready agents found yet.")).toBeVisible()

    // Back returns to Step 1 and resets troubleshoot disclosure
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingBack))
    expect(screen.getByText("Choose one to install.")).toBeVisible()
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("claude")))
    expect(screen.getByTestId(tid.desktopOnboardingTroubleshoot)).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingBack))

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
    expect(screen.queryByTestId(tid.desktopOnboardingDialog)).toBeNull()
  })

  it("renders OS-aware single-agent install commands with WAE funnel events (pick, copy, docs, troubleshoot expand, refresh) and resets Step 2 when kind changes", async () => {
    const writeText = vi.fn(async () => {})
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const onRefresh = vi.fn()
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { writeText },
    })
    try {
      const macView = render(
        <DesktopOnboardingDialog
          open
          platform="macos"
          state={{ kind: "no-agents" }}
          onRefresh={onRefresh}
          onSkip={vi.fn()}
        />,
      )
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("claude")))
      expectLifecycleEvent(trackSpy, { surface: "no_agents_pick", target: "claude", outcome: "ok" })
      expect(screen.getByText("curl -fsSL https://claude.ai/install.sh | bash")).toBeVisible()
      const docsLink = screen.getByRole("link", { name: "Docs" })
      expect(docsLink).toHaveAttribute(
        "href",
        "https://support.claude.com/en/articles/14552382-your-first-day-in-claude-code",
      )
      fireEvent.click(docsLink)
      expectLifecycleEvent(trackSpy, { surface: "no_agents_docs", target: "claude", outcome: "ok" })

      const copyBtn = screen.getByTestId(tid.desktopOnboardingInstallCopy("claude"))
      fireEvent.click(copyBtn)
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("curl -fsSL https://claude.ai/install.sh | bash")
        expect(screen.getByText("Copied to clipboard")).toBeVisible()
      })
      writeText.mockRejectedValueOnce(new Error("clipboard denied"))
      fireEvent.click(copyBtn)
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(2)
      })
      expectLifecycleEvent(trackSpy, { surface: "no_agents_copy", target: "claude", outcome: "ok" })

      // Expanding troubleshoot emits once; collapsing does not emit a duplicate event.
      const troubleshootBtn = screen.getByTestId(tid.desktopOnboardingTroubleshoot)
      fireEvent.click(troubleshootBtn)
      expectLifecycleEvent(trackSpy, { surface: "no_agents_troubleshoot", target: "claude", outcome: "ok" })
      fireEvent.click(troubleshootBtn)
      expect(
        trackSpy.mock.calls.filter(([e]) => e.surface === "no_agents_troubleshoot"),
      ).toHaveLength(1)

      fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
      expect(onRefresh).toHaveBeenCalledTimes(1)
      expectLifecycleEvent(trackSpy, { surface: "no_agents_refresh", target: "claude", outcome: "ok" })

      fireEvent.click(screen.getByTestId(tid.desktopOnboardingBack))
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("opencode")))
      expect(screen.getByText("curl -fsSL https://opencode.ai/install | bash")).toBeVisible()

      macView.rerender(
        <DesktopOnboardingDialog
          open
          platform="windows"
          state={{ kind: "no-agents" }}
          onRefresh={onRefresh}
          onSkip={vi.fn()}
        />,
      )
      expect(screen.getByText("npm install -g opencode-ai")).toBeVisible()

      fireEvent.click(screen.getByTestId(tid.desktopOnboardingBack))
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("cursor")))
      expect(screen.getByText("irm 'https://cursor.com/install?win32=true' | iex")).toBeVisible()
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingTroubleshoot))
      expect(screen.getByTestId(tid.desktopOnboardingTroubleshoot)).toHaveAttribute("aria-expanded", "true")

      // Transitioning to pick-agent and back to no-agents resets Step 2 and troubleshoot state cleanly.
      macView.rerender(
        <DesktopOnboardingDialog
          open
          platform="windows"
          state={{ kind: "pick-agent", agents: [{ id: "claude", label: "Claude Code" }] }}
          onRefresh={onRefresh}
          onSkip={vi.fn()}
        />,
      )
      expect(screen.getByText("Pick an agent")).toBeVisible()
      expect(screen.getByText("Choose one to get started.")).toBeVisible()

      macView.rerender(
        <DesktopOnboardingDialog
          open
          platform="windows"
          state={{ kind: "no-agents" }}
          onRefresh={onRefresh}
          onSkip={vi.fn()}
        />,
      )
      expect(screen.getByText("Choose one to install.")).toBeVisible()
      expect(screen.queryByTestId(tid.desktopOnboardingBack)).toBeNull()
    } finally {
      trackSpy.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it("renders calm error fallback on runtime unavailable, launch error, and timeout with Try again and Skip for now", () => {
    mocks.pair.runtimeCapability = { available: false, reason: "Node.js 22.12+ is missing.", nodeVersion: null }
    const { rerender } = renderPrompt()

    expectDialogKind("error")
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
    mocks.pair.runtimeCapability = { available: false, reason: "Node.js 22.12+ is missing.", nodeVersion: null }
    let resolveFirstRefetch!: (
      value: { available: boolean; reason: string | null; nodeVersion: string | null } | null,
    ) => void
    mocks.pair.refetchRuntimeCapability.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirstRefetch = resolve
      }),
    )

    const { rerender } = renderPrompt()
    expectDialogKind("error")
    expect(mocks.pair.connect).not.toHaveBeenCalled()

    // First retry: still unavailable -> does not call connect()
    const retryBtn = screen.getByTestId(tid.desktopOnboardingRetry)
    fireEvent.click(retryBtn)
    expect(retryBtn).toBeDisabled()
    expect(retryBtn).toHaveTextContent("Setting up…")
    expect(mocks.pair.refetchRuntimeCapability).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirstRefetch({ available: false, reason: "Node.js 22.12+ is still missing.", nodeVersion: null })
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
    await waitFor(() => { expect(mocks.pair.connect).toHaveBeenCalledTimes(1) })
    expect(mocks.pair.connect).toHaveBeenCalledWith({ ignoreCapabilityCheck: true })
    rerender()
    expect(mocks.pair.connect).toHaveBeenCalledTimes(1)
  })

  it("falls back to reasoning.models[0].id when defaultModelId is omitted for explicit-model runtimes", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => { await Promise.resolve() })

    setOnlineMachine([{
      id: "cursor-sdk",
      status: "healthy",
      reasoning: {
        updateMode: "unsupported",
        models: [{ id: "cursor-default-model", supportedReasoningEfforts: [] }],
      },
    }])
    rerender()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("cursor-sdk")))

    await waitFor(() => {
      expect(mocks.createBotMutateAsync).toHaveBeenCalledWith(expect.objectContaining({
        machineId: "machine-local",
        runtime: "cursor-sdk",
        model: "cursor-default-model",
        allowRemoteMachines: true,
        greet: false,
      }))
    })
    await waitFor(() => { expect(mocks.replacePath).toHaveBeenCalledWith("/c/me/dm_butler_1") })
  })

  it("does not fire first_human_message activation when desktop onboarding sends the automated butler wake prompt", async () => {
    const analytics = await import("@/lib/product-analytics")
    const captureSpy = vi.spyOn(analytics, "captureFirstHumanMessage")
    mocks.pair.connect.mockResolvedValue(null)
    try {
      const { rerender } = renderPrompt()
      await act(async () => { await Promise.resolve() })
      setOnlineMachine([{ id: "claude", status: "healthy" }])
      rerender()
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
      expect(captureSpy).not.toHaveBeenCalled()
    } finally {
      captureSpy.mockRestore()
    }
  })

  it("checkpoints {botId, dmChannelId} across retries when DM fallback or wake fails, and forwards defaultModelId for explicit-model runtimes", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const { rerender } = renderPrompt()
    await act(async () => { await Promise.resolve() })

    setOnlineMachine([{
      id: "opencode",
      status: "healthy",
      reasoning: {
        updateMode: "unsupported",
        defaultModelId: "openai/gpt-5",
        models: [{ id: "openai/gpt-5", supportedReasoningEfforts: [] }],
      },
    }])
    rerender()

    // Step 1 fails -> dialog stays open, not completed
    mocks.createBotMutateAsync.mockRejectedValueOnce(new Error("Temporary bot error"))
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))

    expect(await screen.findByRole("alert")).toHaveTextContent("Temporary bot error")
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(false)
    expect(screen.getByTestId(tid.desktopOnboardingDialog)).toBeVisible()

    // Retry succeeds Step 1 (dmId: null -> falls back to POST /api/community/channels) then fails Step 3 wake
    mocks.createBotMutateAsync.mockResolvedValueOnce({
      bot: { id: "bot_open_2", name: "Atlas", avatarVersion: 1 },
      dmId: null,
    })
    mocks.apiFetch
      .mockResolvedValueOnce({ conversation: { id: "dm_open_2" } })
      .mockRejectedValueOnce(new Error("Wake 503"))
      .mockResolvedValueOnce({ message: { id: "msg_open_2" } })

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))

    expect(await screen.findByRole("alert")).toHaveTextContent("Wake 503")
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(false)
    expect(mocks.replacePath).not.toHaveBeenCalled()

    // Final retry resumes from checkpoint: does NOT call createBot or openDm again, reuses exact same wake nonce
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))

    await waitFor(() => { expect(mocks.replacePath).toHaveBeenCalledWith("/c/me/dm_open_2") })
    expect(mocks.createBotMutateAsync).toHaveBeenCalledTimes(2)
    expect(mocks.createBotMutateAsync).toHaveBeenLastCalledWith(expect.objectContaining({
      machineId: "machine-local",
      runtime: "opencode",
      model: "openai/gpt-5",
      allowRemoteMachines: true,
      greet: false,
    }))
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
    expect(mocks.apiFetch).toHaveBeenNthCalledWith(
      1,
      "/api/community/channels",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ type: "dm", userId: "bot_open_2" }) }),
    )
    expect(mocks.apiFetch).toHaveBeenNthCalledWith(
      3,
      "/api/community/channels/dm_open_2/messages",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ content: getManualButlerWakePrompt(), nonce: "onboard-butler-wake:bot_open_2" }),
      }),
    )
    expect(isDesktopOnboardingCompleted("acct-desktop")).toBe(true)
  })

  it("locks DesktopOnboardingDialog radio selection while startingAgentId is active", () => {
    const onPickAgent = vi.fn()
    render(
      <DesktopOnboardingDialog
        open
        state={{
          kind: "pick-agent",
          agents: [{ id: "claude", label: "Claude Code" }, { id: "codex", label: "Codex" }],
          startingAgentId: "claude",
        }}
        onPickAgent={onPickAgent}
      />,
    )
    expect(screen.getByTestId(tid.desktopOnboardingAgentOption("claude"))).toHaveAttribute("data-starting", "true")
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("codex")))
    expect(onPickAgent).not.toHaveBeenCalled()
  })

  it.each([
    ["machines", () => { mocks.machines.machines = [machineResourceFixture({ id: "machine-existing", status: "online" })] }],
    ["servers", () => { mocks.servers = { servers: [{ id: "srv-1" }], isPending: false, isError: false, data: ["srv-1"] } }],
    ["dms", () => { mocks.dms = { dms: [{ id: "dm-1" }], isPending: false, isError: false, data: { ids: ["dm-1"] } } }],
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
    expectDialogKind("connecting")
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
      expectDialogKind("error")
      expect(screen.getByText(message)).toBeVisible()
      expect(screen.getByTestId(tid.desktopOnboardingSkip)).toBeVisible()
    }

    mocks.pair.connect.mockResolvedValue({ key: "pair-token-1" })
    const first = renderPrompt()
    await act(async () => { await Promise.resolve() })
    mocks.pair.started = true
    setOnlineMachine([{ id: "claude", status: "healthy" }])
    first.rerender()
    expectDialogKind("pick-agent")

    setOnlineMachine([{ id: "claude", status: "healthy" }], "machine-local", { status: "offline" })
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
    expectDismissibleError("Couldn't finish setup.")
    third.view.unmount()

    const wafErr = new ApiError(
      "Couldn't connect. Try another network.",
      403,
      undefined,
      "/api/community/machines/pair",
      { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
    )
    mocks.pair.connect.mockReset().mockRejectedValueOnce(wafErr)
    const fourth = renderPrompt({ accountId: "acct-waf" })
    await act(async () => { await Promise.resolve() })
    expectDismissibleError("Couldn't connect. Try another network.")
    fourth.view.unmount()
  })

  it("emits deduplicated WAE desktop.onboarding lifecycle signals across connect, no-agents -> agents, and setup_prompt without firing first_human_message", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const analytics = await import("@/lib/product-analytics")
    const firstHumanSpy = vi.spyOn(analytics, "captureFirstHumanMessage")

    try {
      // 1. Timeout -> Retry -> Connected (no_agents) -> Agents found -> Pick agent -> setup_prompt ok
      mocks.pair.connectTimedOut = true
      const { rerender, view } = renderPrompt({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "connect", outcome: "timeout", errorCode: "timeout" })
      })
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "connect" && e.outcome === "timeout")).toHaveLength(1)

      mocks.pair.connectTimedOut = false
      mocks.pair.connect.mockResolvedValue({ key: "pair-1" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingRetry))
      setOnlineMachine([], "m-local")
      rerender({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "connect", outcome: "ok" })
        expectLifecycleEvent(trackSpy, { surface: "agents", outcome: "error", errorCode: "no_agents", value: 0 })
      })

      rerender({ accountId: "acct-wae-flow" })
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "connect" && e.outcome === "ok")).toHaveLength(1)
      expect(trackSpy.mock.calls.filter(([e]) => e.surface === "agents" && e.errorCode === "no_agents")).toHaveLength(1)

      setOnlineMachine([{ id: "claude", status: "healthy" }], "m-local")
      rerender({ accountId: "acct-wae-flow" })
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "agents", outcome: "ok", value: 1 })
      })

      mocks.createBotMutateAsync.mockResolvedValueOnce({ bot: { id: "bot-wae-1" }, dmId: "dm-wae-1" })
      mocks.apiFetch.mockResolvedValueOnce({ message: { id: "msg-wake-wae-1", seq: 1 } })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "setup_prompt", target: "claude", outcome: "ok" })
      })

      expect(observeDesktopOnboardingSetupReplyMessages("dm-wae-1", [
        { id: "msg-wake-wae-1", seq: 1, authorId: "bot-wae-1", type: "default" },
      ])).toBe(false)
      expect(observeDesktopOnboardingSetupReplyMessages("dm-wae-1", [
        { id: "msg-butler-reply-1", seq: 2, authorId: "bot-wae-1", type: "default" },
      ])).toBe(true)
      expectLifecycleEvent(trackSpy, { surface: "setup_reply", target: "claude", outcome: "ok" })

      expect(firstHumanSpy).not.toHaveBeenCalled()
      view.unmount()

      // 2. create_bot_failed, open_dm_failed, and send_failed
      trackSpy.mockClear()
      mocks.machines.machines = []
      mocks.createBotMutateAsync.mockRejectedValueOnce(new Error("bot boom"))
      const errView = renderPrompt({ accountId: "acct-wae-err" })
      setOnlineMachine([{ id: "claude", status: "healthy" }], "m-local")
      errView.rerender({ accountId: "acct-wae-err" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "setup_prompt", target: "claude", outcome: "error", errorCode: "create_bot_failed" })
      })

      mocks.createBotMutateAsync.mockResolvedValueOnce({ bot: { id: "bot-dm-fail" }, dmId: null })
      mocks.apiFetch.mockRejectedValueOnce(new Error("dm boom"))
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "setup_prompt", target: "claude", outcome: "error", errorCode: "open_dm_failed" })
      })

      mocks.apiFetch
        .mockResolvedValueOnce({ conversation: { id: "dm-send-fail" } })
        .mockRejectedValueOnce(new Error("send boom"))
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
      await waitFor(() => {
        expectLifecycleEvent(trackSpy, { surface: "setup_prompt", target: "claude", outcome: "error", errorCode: "send_failed" })
      })
      errView.view.unmount()

      // 3. Skip from no-agents emits stage: "agents", target: "no_agents"; skip from connect error emits connectErrorCode
      trackSpy.mockClear()
      mocks.machines.machines = []
      const skipView = renderPrompt({ accountId: "acct-wae-skip" })
      setOnlineMachine([], "m-local")
      skipView.rerender({ accountId: "acct-wae-skip" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
      expectLifecycleEvent(trackSpy, { surface: "agents", target: "no_agents", outcome: "cancelled", errorCode: "skipped" })
      skipView.view.unmount()

      trackSpy.mockClear()
      mocks.machines.machines = []
      mocks.pair.connectTimedOut = true
      const skipErrView = renderPrompt({ accountId: "acct-wae-skip-err" })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingSkip))
      expectLifecycleEvent(trackSpy, { surface: "connect", target: "timeout", outcome: "cancelled", errorCode: "skipped" })
      skipErrView.view.unmount()
    } finally {
      trackSpy.mockRestore()
      firstHumanSpy.mockRestore()
    }
  })

  it("skips connecting and lands straight on pick-agent or no-agents for brand-new accounts auto-paired on the Logo screen, while existing accounts skip onboarding", () => {
    try {
      // Brand-new empty account whose local connector just auto-paired on the Logo screen -> pick-agent directly, zero connect() call.
      recordAutoPairedLocalMachine("acct-logo-new", "cm_logo_auto01")
      setOnlineMachine([{ id: "claude", status: "healthy" }], "cm_logo_auto01")
      const pickView = renderPrompt({ accountId: "acct-logo-new" })
      expectDialogKind("pick-agent")
      expect(mocks.pair.connect).not.toHaveBeenCalled()
      pickView.view.unmount()

      // Brand-new empty account with 0 detected local agents -> no-agents directly, zero connecting spinner.
      recordAutoPairedLocalMachine("acct-logo-empty", "cm_logo_auto02")
      setOnlineMachine([], "cm_logo_auto02")
      const noAgentView = renderPrompt({ accountId: "acct-logo-empty" })
      expectDialogKind("no-agents")
      expect(mocks.pair.connect).not.toHaveBeenCalled()
      noAgentView.view.unmount()

      // Existing account (already has a server) -> enters /c directly with zero onboarding dialog.
      recordAutoPairedLocalMachine("acct-logo-existing", "cm_logo_auto03")
      setOnlineMachine([{ id: "claude", status: "healthy" }], "cm_logo_auto03")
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

  it("reprobes local bridge single-flight before refetching, surfaces calm detected-failed agent copy, and falls back on unsupported reprobe", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    let resolveReprobe!: (value: {
      ok: boolean
      healthyCount: number
      changed: boolean
      unsupported: boolean
    }) => void
    mocks.reprobeLocalBridgeRuntimes.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveReprobe = resolve
      }),
    )

    const { rerender } = renderPrompt()
    await act(async () => { await Promise.resolve() })

    setOnlineMachine(
      [
        { id: "opencode", status: "unhealthy", lastError: "UNKNOWN_spawn_-4094_exe_direct" },
        { id: "claude", status: "unhealthy", lastError: "not_on_path" },
      ],
      "machine-win-0rt",
    )
    rerender()

    expectDialogKind("no-agents")
    expect(
      screen.getByText(
        "Found OpenCode, but it couldn't start. Check it in Terminal, then click Refresh.",
      ),
    ).toBeVisible()
    // Never leaks raw error codes or internal jargon.
    expect(screen.queryByText(/UNKNOWN_spawn/i)).toBeNull()
    expect(screen.queryByText(/daemon/i)).toBeNull()

    // Clicking Refresh twice coalesces into a single reprobe before refetch.
    const refreshBtn = screen.getByTestId(tid.desktopOnboardingRefresh)
    fireEvent.click(refreshBtn)
    fireEvent.click(refreshBtn)
    expect(refreshBtn).toBeDisabled()
    expect(refreshBtn).toHaveTextContent("Refreshing…")
    expect(mocks.reprobeLocalBridgeRuntimes).toHaveBeenCalledTimes(1)
    expect(mocks.machines.refetch).not.toHaveBeenCalled()

    await act(async () => {
      resolveReprobe({ ok: false, healthyCount: 0, changed: false, unsupported: true })
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(mocks.machines.refetch).toHaveBeenCalledTimes(1)
      expect(screen.getByText("No ready agents found yet.")).toBeVisible()
    })

    // Navigating to Step 2 resets inline feedback and shows reopen fallback copy when unsupported.
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("opencode")))
    expect(screen.queryByText("No ready agents found yet.")).toBeNull()
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingTroubleshoot))
    expect(
      screen.getByText(/reopen Alook and click Refresh/i),
    ).toBeVisible()

    // Plural detected-failed agents notice renders cleanly.
    const pluralView = render(
      <DesktopOnboardingDialog
        open
        platform="windows"
        state={{
          kind: "no-agents",
          detectedFailedAgents: ["OpenCode", "Codex CLI"],
          refreshFeedback: "none-found",
        }}
        onRefresh={vi.fn()}
        onSkip={vi.fn()}
      />,
    )
    expect(
      screen.getByText(
        "Found OpenCode, Codex CLI, but they couldn't start. Check them in Terminal, then click Refresh.",
      ),
    ).toBeVisible()
    pluralView.unmount()
  })

  it("discovers explicit-model default on demand when missing and skips discovery otherwise", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const discoverUrl = "/api/community/machines/machine-local/discover-models?wait=1"
    const discoverCalls = () => mocks.apiFetch.mock.calls.filter(([path]) => path === discoverUrl)
    mocks.apiFetch.mockImplementation(async (path: string, opts?: { body?: string }) => {
      if (path !== discoverUrl) return { message: { id: "msg_wake_1" } }
      const { requestId, runtimeId } = JSON.parse(opts?.body ?? "{}") as { requestId?: string; runtimeId?: string }
      const catalog = runtimeId === "opencode"
        ? { updateMode: "unsupported", defaultModelId: "openai/gpt-5", models: [] }
        : { updateMode: "unsupported", models: [{ id: "cursor-model", supportedReasoningEfforts: [] }] }
      return { requestId, machineId: "machine-local", backendId: runtimeId, result: { status: "complete", catalog } }
    })

    const cachedModel = "anthropic/claude-sonnet-4-6"
    const cachedRuntime = {
      id: "opencode",
      status: "healthy" as const,
      reasoning: { updateMode: "unsupported" as const, defaultModelId: cachedModel, models: [] },
    }
    const scenarios: Array<[string, MachineFixtureInput["availableRuntimes"], string, string | undefined, number]> = [
      ["acct-discover-default", [{ id: "opencode", status: "healthy" }], "opencode", "openai/gpt-5", 1],
      ["acct-discover-first", [{ id: "cursor-sdk", status: "healthy" }], "cursor-sdk", "cursor-model", 1],
      ["acct-discover-cached", [cachedRuntime], "opencode", cachedModel, 0],
      ["acct-non-explicit", [{ id: "claude", status: "healthy" }], "claude", undefined, 0],
    ]

    for (const [accountId, runtimes, agentId, expectedModel, expectedDiscoverCount] of scenarios) {
      mocks.machines.machines = []
      mocks.apiFetch.mockClear()
      mocks.createBotMutateAsync.mockClear()
      const mounted = renderPrompt({ accountId })
      await act(async () => { await Promise.resolve() })
      setOnlineMachine(runtimes)
      mounted.rerender({ accountId })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption(agentId)))
      await waitFor(() => { expect(mocks.createBotMutateAsync).toHaveBeenCalledTimes(1) })
      expect((mocks.createBotMutateAsync.mock.calls[0]![0] as Record<string, unknown>).model).toBe(expectedModel)
      expect(discoverCalls()).toHaveLength(expectedDiscoverCount)
      if (expectedDiscoverCount > 0) {
        expect(JSON.parse(discoverCalls()[0]![1].body as string)).not.toHaveProperty("refresh")
      }
      mounted.view.unmount()
    }
  })

  it("blocks createBot with plain-English error on failed discovery and resets silently on abort", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const parseReqId = (opts?: { body?: string }) =>
      (JSON.parse(opts?.body ?? "{}") as { requestId?: string }).requestId
    const replyFor = (opts: { body?: string } | undefined, result: unknown, requestId = parseReqId(opts)) => ({
      requestId, machineId: "machine-local", backendId: "opencode", result,
    })
    try {
      const { rerender, view } = renderPrompt({ accountId: "acct-discover-fail" })
      await act(async () => { await Promise.resolve() })
      setOnlineMachine([{ id: "opencode", status: "healthy" }])
      rerender({ accountId: "acct-discover-fail" })

      const failures: Array<(path: string, opts?: { body?: string }) => Promise<unknown>> = [
        async (_p, opts) => replyFor(opts, {}, "mismatch"),
        async (_p, opts) => replyFor(opts, { status: "error", code: "DISCOVERY_FAILED", message: "raw daemon stderr" }),
        async (_p, opts) => replyFor(opts, { status: "complete", catalog: { updateMode: "unsupported", models: [] } }),
        async () => { throw new Error("MACHINE_OFFLINE") },
      ]
      for (const reply of failures) {
        mocks.apiFetch.mockImplementationOnce(reply)
        fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))
        expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load a model for this agent. Try again.")
        expect(screen.queryByText(/MACHINE_OFFLINE|daemon/i)).toBeNull()
        expect(mocks.createBotMutateAsync).not.toHaveBeenCalled()
      }
      expectLifecycleEvent(trackSpy, {
        surface: "setup_prompt", target: "opencode", outcome: "error", errorCode: "model_discovery_failed",
      })

      trackSpy.mockClear()
      let capturedSignal: AbortSignal | undefined
      let resolvePending!: (value: unknown) => void
      mocks.apiFetch.mockImplementationOnce((_p: string, opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal
        return new Promise((resolve) => { resolvePending = resolve })
      })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))
      await waitFor(() => { expect(capturedSignal).toBeDefined() })
      view.unmount()
      expect(capturedSignal?.aborted).toBe(true)
      await act(async () => {
        resolvePending(replyFor(undefined, {}, "late"))
        await Promise.resolve()
      })
      expect(mocks.createBotMutateAsync).not.toHaveBeenCalled()
      expect(trackSpy).not.toHaveBeenCalled()
    } finally {
      trackSpy.mockRestore()
    }
  })

  it("retries failed discovery with refresh: true per agent and locks concurrent picks before re-render", async () => {
    mocks.pair.connect.mockResolvedValue(null)
    const discoverUrl = "/api/community/machines/machine-local/discover-models?wait=1"
    const discoverPayloads: Array<{ requestId?: string; runtimeId?: string; refresh?: boolean }> = []
    let resolveDeferred!: (value: unknown) => void
    mocks.apiFetch.mockImplementation(async (path: string, opts?: { body?: string }) => {
      if (path !== discoverUrl) return { message: { id: "msg_wake_1" } }
      const body = JSON.parse(opts?.body ?? "{}") as { requestId?: string; runtimeId?: string; refresh?: boolean }
      discoverPayloads.push(body)
      if (!body.refresh) {
        return {
          requestId: body.requestId,
          machineId: "machine-local",
          backendId: body.runtimeId,
          result: { status: "complete", catalog: { updateMode: "unsupported", models: [] } },
        }
      }
      return new Promise((resolve) => { resolveDeferred = resolve })
    })

    let latestHook!: ReturnType<typeof useDesktopOnboarding>
    function HookProbe() {
      latestHook = useDesktopOnboarding({ accountId: "acct-discover-retry-lock", hasActiveShellOverlay: false })
      return null
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "acct-discover-retry-lock")
    const tree = () => (
      <CommunityTestProvider client={client} registry={registry}>
        <CurrentUserProvider
          initialUser={{ id: "acct-discover-retry-lock", name: "Maya", avatar: "M", email: "maya@example.test" }}
        >
          <HookProbe />
        </CurrentUserProvider>
      </CommunityTestProvider>
    )
    const probeView = render(tree())
    await act(async () => { await Promise.resolve() })
    setOnlineMachine([
      { id: "opencode", status: "healthy" },
      { id: "cursor-sdk", status: "healthy" },
      { id: "claude", status: "healthy" },
    ])
    probeView.rerender(tree())
    const agents = latestHook.viewState.kind === "pick-agent" ? latestHook.viewState.agents : []
    const [openCodeAgent, cursorAgent, claudeAgent] = agents
    expect([openCodeAgent?.id, cursorAgent?.id, claudeAgent?.id]).toEqual(["opencode", "cursor-sdk", "claude"])

    // P1-1: first probe omits refresh; another agent also omits refresh (per-agent tracking).
    await act(async () => { await latestHook.handlePickAgent(openCodeAgent!) })
    await act(async () => { await latestHook.handlePickAgent(cursorAgent!) })
    expect(discoverPayloads).toHaveLength(2)
    expect(discoverPayloads[0]).not.toHaveProperty("refresh")
    expect(discoverPayloads[1]).not.toHaveProperty("refresh")

    // P1-2: retrying opencode + concurrent clicks before React re-renders fire only 1 refresh probe + 1 createBot.
    let picks!: Promise<void>[]
    act(() => {
      picks = [
        latestHook.handlePickAgent(openCodeAgent!),
        latestHook.handlePickAgent(cursorAgent!),
        latestHook.handlePickAgent(claudeAgent!),
      ]
    })
    await waitFor(() => { expect(discoverPayloads).toHaveLength(3) })
    expect(discoverPayloads[2]).toMatchObject({ runtimeId: "opencode", refresh: true })
    expect(mocks.createBotMutateAsync).not.toHaveBeenCalled()

    await act(async () => {
      resolveDeferred({
        requestId: discoverPayloads[2]!.requestId,
        machineId: "machine-local",
        backendId: "opencode",
        result: {
          status: "complete",
          catalog: { updateMode: "unsupported", defaultModelId: "openai/gpt-5", models: [] },
        },
      })
      await Promise.all(picks)
    })
    expect(discoverPayloads).toHaveLength(3)
    expect(mocks.createBotMutateAsync).toHaveBeenCalledTimes(1)
    expect(mocks.createBotMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: "opencode", model: "openai/gpt-5" }),
    )
    probeView.unmount()
  })

  it("enforces 15s discovery timeout without AbortSignal.any/timeout and clears timer on completion", async () => {
    vi.useFakeTimers()
    mocks.pair.connect.mockResolvedValue(null)
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const anyDesc = Object.getOwnPropertyDescriptor(AbortSignal, "any")
    const timeoutDesc = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true })
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true })

    try {
      const { rerender, view } = renderPrompt({ accountId: "acct-discover-timeout" })
      await act(async () => { await Promise.resolve() })
      setOnlineMachine([{ id: "opencode", status: "healthy" }])
      rerender({ accountId: "acct-discover-timeout" })

      let timedOutSignal: AbortSignal | undefined
      mocks.apiFetch.mockImplementationOnce((_p: string, opts?: { signal?: AbortSignal }) => {
        timedOutSignal = opts?.signal
        return new Promise(() => {})
      })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))
      expect(timedOutSignal?.aborted).toBe(false)

      await act(async () => {
        vi.advanceTimersByTime(14_999)
        await Promise.resolve()
      })
      expect(timedOutSignal?.aborted).toBe(false)
      expect(screen.queryByRole("alert")).toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(1)
        await Promise.resolve()
      })
      expect(timedOutSignal?.aborted).toBe(true)
      expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load a model for this agent. Try again.")
      expectLifecycleEvent(trackSpy, {
        surface: "setup_prompt", target: "opencode", outcome: "error", errorCode: "model_discovery_failed",
      })
      expect(mocks.createBotMutateAsync).not.toHaveBeenCalled()

      // UI retry after timeout passes refresh: true and clears its 15s timer cleanly upon fast completion.
      let completedSignal: AbortSignal | undefined
      let retryBody: { refresh?: boolean } | undefined
      mocks.apiFetch.mockImplementation(async (path: string, opts?: { body?: string; signal?: AbortSignal }) => {
        if (!path.includes("discover-models")) return { message: { id: "msg_wake_1" } }
        completedSignal = opts?.signal
        const parsed = JSON.parse(opts?.body ?? "{}") as { requestId?: string; refresh?: boolean }
        retryBody = parsed
        return {
          requestId: parsed.requestId,
          machineId: "machine-local",
          backendId: "opencode",
          result: {
            status: "complete",
            catalog: { updateMode: "unsupported", defaultModelId: "openai/gpt-5", models: [] },
          },
        }
      })
      fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("opencode")))
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(retryBody?.refresh).toBe(true)
      expect(mocks.createBotMutateAsync).toHaveBeenCalledTimes(1)
      expect(completedSignal?.aborted).toBe(false)

      await act(async () => {
        vi.advanceTimersByTime(15_000)
        await Promise.resolve()
      })
      expect(completedSignal?.aborted).toBe(false)
      view.unmount()
    } finally {
      if (anyDesc) Object.defineProperty(AbortSignal, "any", anyDesc)
      else delete (AbortSignal as unknown as Record<string, unknown>).any
      if (timeoutDesc) Object.defineProperty(AbortSignal, "timeout", timeoutDesc)
      else delete (AbortSignal as unknown as Record<string, unknown>).timeout
      trackSpy.mockRestore()
    }
  })

  it("signs desktop onboarding butler wake messages with canonical DM owner-sign context", async () => {
    const { readOwnerSignContext } = await import("@/lib/owner-auth/egress-stub")
    const { resolveCanonicalDmSignSpec } = await import(
      "@/lib/community/messages/owner-message-sign-context"
    )
    const { captureCommunityLiveSnapshotToken, publishCommunityResourceBundle } = await import(
      "@/lib/community-db/sync"
    )
    const { fullResourceBundleFixture } = await import("@/test/community-resource-fixtures")

    expect(resolveCanonicalDmSignSpec(null, "acct-sign", "bot-missing")).toBeNull()

    const { client, registry, rerender, view } = renderPrompt({ accountId: "acct-sign" })
    await registry.ready
    await publishCommunityResourceBundle(
      client,
      fullResourceBundleFixture("acct-sign", [], [], [], [
        { id: "acct-sign", name: "Maya", discriminator: "1813", avatar: null, avatarVersion: 0 },
        { id: "bot-sign-1", name: "Butler", discriminator: "4321", avatar: null, avatarVersion: 0 },
      ]),
      { token: captureCommunityLiveSnapshotToken(client, "dm-sign-1") },
    )
    // Brand-new butler DM is not yet synced into collections.channels -> falls back to profile handles
    expect(registry.collections.channels.get("dm-sign-1")).toBeUndefined()

    setOnlineMachine([{ id: "claude", status: "healthy" }], "m-sign")
    rerender({ accountId: "acct-sign" })

    mocks.createBotMutateAsync.mockResolvedValueOnce({
      bot: { id: "bot-sign-1", name: "Butler", discriminator: "4321" },
      dmId: "dm-sign-1",
    })
    mocks.apiFetch.mockResolvedValueOnce({ message: { id: "msg-wake-sign-1", seq: 1 } })

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingAgentOption("claude")))
    await waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/channels/dm-sign-1/messages",
        expect.anything(),
      )
    })
    const wakeCall = mocks.apiFetch.mock.calls.find(
      ([path]) => path === "/api/community/channels/dm-sign-1/messages",
    )
    expect(readOwnerSignContext(wakeCall?.[1] as RequestInit)).toEqual({
      kind: "message",
      conversationRef: "/.dm/Maya#1813",
      replyToRef: null,
      dmRecipientHandle: "butler#4321",
    })
    view.unmount()
  })
})

describe("AgentInstallDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.tauri = true
    mocks.desktop = true
    mocks.reprobeLocalBridgeRuntimes.mockResolvedValue({
      ok: true,
      healthyCount: 0,
      changed: false,
      unsupported: false,
    })
    mocks.isLocalBridgeReprobeUnsupported.mockReturnValue(false)
  })

  it("opens on Step 2 with initialAgentId, supports Back to Step 1, and closes on healthy Refresh", async () => {
    const onOpenChange = vi.fn()
    const targetMachine = machineResourceFixture({
      id: "m-win",
      status: "online",
      platform: "win32",
      availableRuntimes: [],
    })
    const onRefreshMachines = vi
      .fn()
      .mockResolvedValueOnce([targetMachine])
      .mockResolvedValueOnce([
        {
          ...targetMachine,
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        },
      ])

    const view = render(
      <AgentInstallDialog
        open
        initialAgentId="claude"
        machines={[targetMachine]}
        onOpenChange={onOpenChange}
        onRefreshMachines={onRefreshMachines}
      />,
    )

    expect(screen.getByRole("heading", { name: "Install Claude Code" })).toBeInTheDocument()
    expect(screen.getByText(/irm https:\/\/claude\.ai\/install\.ps1/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Back" }))
    expect(screen.getByRole("heading", { name: "Pick an agent" })).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingInstallCard("cursor")))
    expect(screen.getByRole("heading", { name: "Install Cursor" })).toBeInTheDocument()

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
    await waitFor(() => {
      expect(screen.getByText(/No ready agents found yet/i)).toBeInTheDocument()
    })
    expect(onOpenChange).not.toHaveBeenCalledWith(false)

    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false)
    })
    view.unmount()

    // Handles linux/darwin platforms and refresh error gracefully.
    const linuxMachine = machineResourceFixture({
      id: "m-linux",
      status: "online",
      platform: "linux",
      availableRuntimes: [],
    })
    mocks.reprobeLocalBridgeRuntimes.mockResolvedValueOnce({
      ok: true,
      healthyCount: 0,
      changed: false,
      unsupported: true,
    })
    const failRefresh = vi.fn().mockRejectedValueOnce(new Error("network"))
    const linuxView = render(
      <AgentInstallDialog
        open
        initialAgentId="opencode"
        machines={[linuxMachine]}
        onOpenChange={onOpenChange}
        onRefreshMachines={failRefresh}
      />,
    )
    expect(screen.getByText(/curl -fsSL https:\/\/opencode\.ai\/install/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId(tid.desktopOnboardingRefresh))
    await waitFor(() => {
      expect(screen.getByText(/No ready agents found yet/i)).toBeInTheDocument()
    })
    linuxView.unmount()

    const darwinMachine = machineResourceFixture({
      id: "m-mac",
      status: "online",
      platform: "darwin",
      availableRuntimes: [],
    })
    const darwinView = render(
      <AgentInstallDialog
        open
        initialAgentId="claude"
        machines={[darwinMachine]}
        onOpenChange={onOpenChange}
      />,
    )
    expect(screen.getByText(/curl -fsSL https:\/\/claude\.ai\/install\.sh/)).toBeInTheDocument()
    darwinView.rerender(
      <AgentInstallDialog open initialAgentId="claude" machines={[]} onOpenChange={onOpenChange} />,
    )
    darwinView.unmount()
  })
})
