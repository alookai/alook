import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor  } from "@/test/react-dom-harness"
import { render as renderDom } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import type { CommunityOnboardingState } from "@/lib/community-onboarding"
import { isNativeAllowedAppPath } from "@/lib/native-app-routes"
let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
function render(node: React.ReactNode) {
  owner.runtime.ui.setState((state) => ({ ...state, onboardingState: mocks.state as CommunityOnboardingState }))
  owner.runtime.ui.actions.registerUiHandlers({ navigate: mocks.navigate, navigatePath: mocks.navigatePath })
  return renderDom(node, { wrapper: ({ children }) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "user-1", retainOwner: true }, children) })
}

const mocks = vi.hoisted(() => ({
  pathname: "/c/me/machines",
  selectedHarness: "codex",
  capture: vi.fn(async () => {}),
  enter: vi.fn(),
  navigate: vi.fn(),
  navigatePath: vi.fn(),
  apiFetch: vi.fn(),
  initialize: vi.fn(),
  recoverHarness: vi.fn(),
  state: {
    status: "active",
    stage: "initializing",
    machineId: "machine-1",
    harness: "codex",
    identity: "work",
  } as Record<string, unknown>,
}))

vi.mock("@/lib/api/client", () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetch(...args),
}))
vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: (input: unknown) => mocks.capture(input), beginOnboardingAnalytics: (userId: string, serverId: string, assertCurrent?: () => void, context?: { setupMode?: string; harness?: string }) => { mocks.enter(userId, serverId, assertCurrent, context); return mocks.capture({ event: "onboarding_enter_clicked", serverId, ...context }) } }))
vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}))
vi.mock("@/lib/community-onboarding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-onboarding")>()
  return {
    ...actual,
    recoverCommunityOnboardingHarness: (...args: Parameters<typeof actual.recoverCommunityOnboardingHarness>) => { mocks.recoverHarness(...args); return actual.recoverCommunityOnboardingHarness(...args) },
  }
})
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(),
  useCommunityStore: {
    getState: () => ({ uiHandlers: { navigate: mocks.navigate } }),
  },
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "user-1", name: "Ada" }),
}))
vi.mock("./initialize-community-onboarding", () => ({
  initializeCommunityOnboarding: (...args: unknown[]) => mocks.initialize(...args),
}))
vi.mock("./onboarding-machine-dialog", () => ({
  OnboardingMachineDialog: ({ onChooseAnotherHarness, onConnected, onExit }: {
    onExit?: () => void
    onChooseAnotherHarness: () => void
    onConnected: (id: string) => void
  }) => createElement("div", {}, createElement("button", {
    "data-testid": "recover-harness",
    onClick: onChooseAnotherHarness,
  }), createElement("button", { onClick: () => onConnected("machine-1") }, "Machine connected"), createElement("button", { onClick: onExit }, "Exit manual")),
}))
vi.mock("./onboarding-agent-dialog", () => ({
  OnboardingAgentDialog: ({ onExit, onChooseAgent, onConnected, onPromptCopied }: { onExit: () => void; onChooseAgent: () => void; onPromptCopied?: () => void; onConnected: (result?: { botId?: string; botName?: string; earlyExit?: boolean }) => void }) => createElement("div", {},
    createElement("p", {}, "Agent Setup"),
    createElement("button", { onClick: () => onPromptCopied?.() }, "Copy agent prompt"),
    createElement("button", { onClick: () => onConnected({ botId: "butler-1", botName: "Chiara" }) }, "Butler connected"),
    createElement("button", { onClick: () => onConnected({ botId: "existing-bot", botName: "Existing", earlyExit: true }) }, "Open Alook early"),
    createElement("button", { onClick: onChooseAgent }, "Choose another agent"),
    createElement("button", { onClick: onExit }, "Exit agent")),
}))
vi.mock("./onboarding-select-dialog", () => ({
  OnboardingSelectDialog: ({ title, value, onValueChange, onSubmit, advanceOnSelect, secondaryLabel, onSecondaryAction, footerNote }: {
    title?: string
    advanceOnSelect?: boolean
    value: string
    onValueChange: (value: string) => void
    onSubmit: (value: string) => void
    secondaryLabel?: string
    onSecondaryAction?: () => void
    footerNote?: React.ReactNode
  }) => createElement("div", {}, title ? createElement("h2", {}, title) : null, createElement("button", {
    "data-testid": "select-harness",
    "data-value": value,
    onClick: () => { onValueChange(mocks.selectedHarness); if (advanceOnSelect) onSubmit(mocks.selectedHarness) },
  }), secondaryLabel && onSecondaryAction ? createElement("button", { onClick: onSecondaryAction }, secondaryLabel) : null, advanceOnSelect ? null : createElement("button", { onClick: () => onSubmit("developer") }, "Finish setup"), footerNote ?? null),
}))
vi.mock("./onboarding-desktop-connect", () => ({
  OnboardingDesktopConnect: ({
    onChooseAnotherComputer,
    onConnectStart,
    onConnected,
  }: {
    onChooseAnotherComputer: () => void
    onConnectStart?: () => void
    onConnected?: (machine: { id: string; hostname: string }) => void
  }) => createElement("div", { "data-testid": "onboarding-desktop-connect" },
    createElement("button", {
      "data-testid": "machine-pair-desktop-connect",
      onClick: () => onConnectStart?.(),
    }, "Connect this computer"),
    createElement("button", { onClick: () => onConnected?.({ id: "machine-1", hostname: "Studio Mac" }) }, "Simulate desktop connected"),
    createElement("button", { onClick: onChooseAnotherComputer }, "Or connect another computer")),
}))
vi.mock("@/hooks/community/use-machines", () => ({ useMachines: () => ({ machines: [] }) }))
vi.mock("../bots/model-field", () => ({ ModelField: ({ value, onChange }: { value: string | null; onChange: (value: string | null) => void }) => createElement("input", { "aria-label": "Model", value: value ?? "", onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChange(event.target.value || null) }) }))
vi.mock("./onboarding-status-dialog", () => ({
  OnboardingStatusDialog: ({ status, onContinue }: {
    status: string
    onContinue: () => void
  }) => createElement("button", {
    "data-testid": "onboarding-status-dialog",
    "data-status": status,
    onClick: onContinue,
  }),
}))

import { CommunityOnboardingForm } from "./community-onboarding-form"

describe("CommunityOnboardingForm room navigation", () => {
  beforeEach(async () => {
    owner = await createCommunityQueryOwner("user-1")
    mocks.pathname = "/c/me/machines"
    mocks.state = {
      status: "active",
      stage: "initializing",
      machineId: "machine-1",
      harness: "codex",
    }
    mocks.enter.mockReset()
    mocks.capture.mockReset().mockResolvedValue(undefined)
    mocks.navigate.mockClear()
    mocks.navigatePath.mockClear()
    mocks.apiFetch.mockReset().mockResolvedValue({ conversation: { id: "dm-butler" } })
    mocks.recoverHarness.mockClear()
    mocks.initialize.mockReset().mockResolvedValue({
      dmChannelId: "dm-butler",
      botId: "bot-1",
      botName: "Mireille",
    })
  })

  it("preserves an initialization checkpoint until its account confirms", async () => {
    owner.registry.bindAuthentication(() => undefined, async () => {})
    render(createElement(CommunityOnboardingForm))
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ stage: "initializing" })
    expect(mocks.initialize).not.toHaveBeenCalled()
    await act(async () => { owner.registry.bindAuthentication(() => "user-1", async () => {}); owner.registry.confirmAuthentication() })
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalledOnce())
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ stage: "initializing" })
  })

  it.each(["harness", "machine"])("renders in-place without a blocking backdrop during %s and exits cleanly via Exit setup when dismissible", async (stage) => {
    mocks.state = { status: "active", stage, ...(stage === "machine" ? { harness: "codex", setupMode: "manual" } : {}) }
    render(createElement(CommunityOnboardingForm, { dismissible: true }))
    const surface = screen.getByTestId("onboarding-surface")
    expect(document.querySelector('[data-slot="onboarding-backdrop"]')).toBeNull()
    expect(surface.className).not.toContain("fixed")
    expect(surface.className).not.toContain("inset-0")
    await act(async () => {})
    fireEvent.mouseDown(document.body)
    fireEvent.mouseUp(document.body)
    fireEvent.click(document.body)
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ status: "active", stage })
    expect(surface).toBeInTheDocument()
    fireEvent.keyDown(surface, { key: "Escape", code: "Escape" })
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ status: "active", stage })
    expect(surface).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Exit setup" }))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.initialize).not.toHaveBeenCalled()
  })

  it("defaults to Agent Setup and supports Manual and exit without creating a butler", async () => {
    mocks.state = { status: "active", stage: "harness" }
    render(createElement(CommunityOnboardingForm))
    expect(screen.getByText("Connect your first computer")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("select-harness"))
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    expect(mocks.initialize).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("tab", { name: "Manual" }))
    expect(screen.getByRole("button", { name: "Machine connected" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Exit manual" }))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.initialize).not.toHaveBeenCalled()
  })

  it("renders Step 1 in-place when idle onboarding state is non-dismissible and starts lazily on selection", () => {
    mocks.state = null as unknown as Record<string, unknown>
    render(createElement(CommunityOnboardingForm))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(screen.getByTestId("onboarding-surface")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Exit setup" })).toBeNull()
    fireEvent.click(screen.getByTestId("select-harness"))
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({
      status: "active",
      stage: "machine",
      harness: "codex",
      setupMode: "agent",
    })
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Exit setup" })).toBeNull()
  })

  it("surfaces 1-click Connect this computer on Tauri desktop with a toggle for another computer and advances when the desktop machine connects", () => {
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    try {
      mocks.state = { status: "active", stage: "harness" }
      render(createElement(CommunityOnboardingForm))
      expect(screen.getByTestId("onboarding-desktop-connect")).toBeInTheDocument()
      expect(screen.getByRole("button", { name: "Connect this computer" })).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Or connect another computer" }))
      expect(screen.getByTestId("select-harness")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Or connect this computer" }))
      expect(screen.getByTestId("onboarding-desktop-connect")).toBeInTheDocument()
      fireEvent.click(screen.getByRole("button", { name: "Simulate desktop connected" }))
      expect(screen.queryByTestId("onboarding-desktop-connect")).not.toBeInTheDocument()
      expect(screen.getByTestId("select-harness")).toBeInTheDocument()
    } finally {
      Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("activates onboarding on Tauri 1-click connect when onboardingState is null so 0 -> 1 keeps setup mounted and advances into agent setup", () => {
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    try {
      mocks.state = null as unknown as Record<string, unknown>
      const view = render(createElement(CommunityOnboardingForm, { dismissible: false }))
      expect(owner.runtime.ui.get().onboardingState).toBeNull()
      expect(screen.getByTestId("onboarding-desktop-connect")).toBeInTheDocument()

      fireEvent.click(screen.getByTestId("machine-pair-desktop-connect"))
      expect(owner.runtime.ui.get().onboardingState).toEqual({
        status: "active",
        stage: "harness",
      })

      view.rerender(createElement(CommunityOnboardingForm, { dismissible: true }))
      expect(screen.getByTestId("onboarding-surface")).toBeInTheDocument()
      expect(screen.getByTestId("onboarding-desktop-connect")).toBeInTheDocument()

      fireEvent.click(screen.getByRole("button", { name: "Simulate desktop connected" }))
      expect(screen.queryByTestId("onboarding-desktop-connect")).not.toBeInTheDocument()
      expect(screen.getByTestId("select-harness")).toBeInTheDocument()

      fireEvent.click(screen.getByTestId("select-harness"))
      expect(owner.runtime.ui.get().onboardingState).toMatchObject({
        status: "active",
        stage: "machine",
        harness: "codex",
        setupMode: "agent",
      })
      expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    } finally {
      Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("allows the same agent to be selected again after returning", () => {
    mocks.state = { status: "active", stage: "harness" }
    render(createElement(CommunityOnboardingForm))
    fireEvent.click(screen.getByTestId("select-harness"))
    fireEvent.click(screen.getByRole("button", { name: "Choose another agent" }))
    expect(screen.getByTestId("select-harness")).toHaveAttribute("data-value", "")
    fireEvent.click(screen.getByTestId("select-harness"))
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    expect(mocks.initialize).not.toHaveBeenCalled()
  })

  it.each(["machine", "model"])("keeps outer mode controls available from manual %s", (stage) => {
    mocks.state = { status: "active", stage, harness: "opencode", setupMode: "manual", machineId: "machine-1" }
    render(createElement(CommunityOnboardingForm, { dismissible: true }))
    const agent = screen.getByTestId("onboarding-mode-agent")
    expect(agent).toBeEnabled()
    fireEvent.click(agent)
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    expect(screen.getByTestId("onboarding-mode-agent")).toBe(agent)
    fireEvent.click(screen.getByTestId("onboarding-mode-manual"))
    expect(screen.getByRole("button", { name: "Machine connected" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Exit setup" }))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.initialize).not.toHaveBeenCalled()
  })

  it("auto-navigates to the butler DM and completes once the shell commits the DM pathname", async () => {
    const rendered = render(createElement(CommunityOnboardingForm))

    await waitFor(() => expect(screen.getByTestId("onboarding-status-dialog"))
      .toHaveAttribute("data-status", "success"))
    expect(mocks.initialize).toHaveBeenCalledWith(expect.objectContaining({
      machineId: "machine-1",
      runtime: "codex",
    }))

    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-butler"))
    expect(mocks.capture).toHaveBeenCalledWith({ event: "onboarding_enter_clicked", serverId: "dm-butler", setupMode: "manual", harness: "codex" })
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ stage: "initializing" })

    mocks.pathname = "/c/me/dm-butler"
    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.capture).toHaveBeenCalledWith({ event: "community_onboarding_completed", setupMode: "manual", harness: "codex" })
    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(mocks.capture.mock.calls.filter(([input]) => input.event === "community_onboarding_completed")).toHaveLength(1)
    const guard = mocks.enter.mock.calls[0][2]
    expect(guard).toBeTypeOf("function")
    expect(() => guard()).not.toThrow()
    await owner.registry.cleanup()
    expect(() => guard()).toThrow()
  })

  it("counts Enter even when the shell cannot navigate to the butler DM", async () => {
    render(createElement(CommunityOnboardingForm))
    owner.runtime.ui.setState(state => ({ ...state, uiHandlers: { ...state.uiHandlers, navigatePath: undefined } }))
    await waitFor(() => expect(screen.getByTestId("onboarding-status-dialog")).toHaveAttribute("data-status", "success"))
    await waitFor(() => expect(mocks.capture).toHaveBeenCalledWith({ event: "onboarding_enter_clicked", serverId: "dm-butler", setupMode: "manual", harness: "codex" }))
    expect(mocks.navigatePath).not.toHaveBeenCalled()
    expect(owner.runtime.ui.get().onboardingState).toMatchObject({ stage: "initializing" })
  })

  it("clears the local harness choice when recovering from the machine limit", async () => {
    mocks.state = { status: "active", stage: "harness" }
    const rendered = render(createElement(CommunityOnboardingForm))

    fireEvent.click(screen.getByTestId("select-harness"))
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()

    mocks.state = { status: "active", stage: "machine", harness: "codex" }
    await act(async () => { owner.runtime.ui.setState((state) => ({ ...state, onboardingState: mocks.state as CommunityOnboardingState })) })
    rendered.rerender(createElement(CommunityOnboardingForm))
    fireEvent.click(screen.getByTestId("recover-harness"))
    expect(mocks.recoverHarness).toHaveBeenCalledOnce()

    mocks.state = { status: "active", stage: "harness" }
    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(screen.getByTestId("select-harness")).toHaveAttribute("data-value", "")
  })

  it.each(["opencode", "pi-durable", "cursor-sdk"])("blocks %s setup until a model is chosen and passes it directly to butler initialization", async (harness) => {
    mocks.state = { status: "active", stage: "model", machineId: "machine-1", harness }
    render(createElement(CommunityOnboardingForm))
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    expect(mocks.initialize).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole("textbox", { name: "Model" }), { target: { value: "custom/model" } })
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalledWith(expect.objectContaining({ runtime: harness, model: "custom/model" })))
  })

  it.each(["codex", "opencode", "antigravity", "agy", "qoder", "copilot", "cursor-sdk", "pi-durable"])("routes a connected %s machine directly to model or butler initialization without asking identity", (harness) => {
    mocks.state = { status: "active", stage: "machine", harness }
    render(createElement(CommunityOnboardingForm))
    fireEvent.click(screen.getByRole("button", { name: "Machine connected" }))
    expect(owner.runtime.ui.get().onboardingState?.stage).toBe(["opencode", "pi-durable", "cursor-sdk"].includes(harness) ? "model" : "initializing")
    expect(screen.queryByRole("textbox", { name: "Model" }) !== null).toBe(["opencode", "pi-durable", "cursor-sdk"].includes(harness))
  })

  it.each(["antigravity", "agy", "qoder", "copilot", "cursor-sdk", "pi-durable"])("starts %s with a usable setup method", (harness) => {
    mocks.state = { status: "active", stage: "harness" }
    mocks.selectedHarness = harness
    render(createElement(CommunityOnboardingForm))
    fireEvent.click(screen.getByTestId("select-harness"))
    const sdkOnly = harness === "cursor-sdk" || harness === "pi-durable"
    expect(owner.runtime.ui.get().onboardingState?.setupMode).toBe(sdkOnly ? "manual" : "agent")
    // the mode switch is the shared Tabs component, which marks a disabled tab with data-disabled / aria-disabled
    const agentTab = screen.getByTestId("onboarding-mode-agent")
    expect(agentTab.hasAttribute("disabled") || agentTab.hasAttribute("data-disabled") || agentTab.getAttribute("aria-disabled") === "true").toBe(sdkOnly)
    if (sdkOnly) expect(screen.getByRole("button", { name: "Machine connected" })).toBeInTheDocument()
    else expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    mocks.selectedHarness = "codex"
  })

  it("keeps focus on the active onboarding control and leaves the surface non-inert across reconnect rerenders", () => {
    mocks.state = { status: "active", stage: "harness" }
    const rendered = render(createElement(CommunityOnboardingForm))
    const surface = screen.getByTestId("onboarding-surface")
    const control = screen.getByTestId("select-harness")
    control.focus()
    expect(control).toHaveFocus()
    expect(surface.closest("[inert]")).toBeNull()

    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(screen.getByTestId("onboarding-surface")).toBe(surface)
    expect(control).toHaveFocus()
    expect(surface.closest("[inert]")).toBeNull()
  })

  it("creates or fetches the butler DM via POST /api/community/channels, arms onboarding DM analytics, and navigates to /c/me/<dmId>", async () => {
    mocks.state = { status: "active", stage: "machine", harness: "codex", setupMode: "agent" }
    render(createElement(CommunityOnboardingForm))

    fireEvent.click(screen.getByRole("button", { name: "Copy agent prompt" }))
    expect(mocks.capture).toHaveBeenCalledWith({
      event: "community_onboarding_stage_completed",
      stage: "prompt_copied",
      setupMode: "agent",
      harness: "codex",
    })

    fireEvent.click(screen.getByRole("button", { name: "Butler connected" }))

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/channels",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "dm", userId: "butler-1" }),
      }),
    ))
    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-butler"))
    expect(mocks.capture).toHaveBeenCalledWith({ event: "community_onboarding_completed", setupMode: "agent", harness: "codex" })
    expect(mocks.capture).toHaveBeenCalledWith({ event: "onboarding_enter_clicked", serverId: "dm-butler", setupMode: "agent", harness: "codex" })
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
  })

  it("records skipped instead of completed when exiting With agent early via Open Alook now", async () => {
    mocks.state = { status: "active", stage: "machine", harness: "codex", setupMode: "agent" }
    render(createElement(CommunityOnboardingForm))

    fireEvent.click(screen.getByRole("button", { name: "Open Alook early" }))

    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-butler"))
    expect(mocks.capture).toHaveBeenCalledWith({
      event: "community_onboarding_skipped",
      stage: "machine",
      setupMode: "agent",
      harness: "codex",
    })
    expect(mocks.capture.mock.calls.filter(([input]) => input.event === "community_onboarding_completed")).toHaveLength(0)
    expect(mocks.enter).not.toHaveBeenCalled()
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
  })

  it("lets Step 1 users explore an inline /c/demo preview and return to connecting a computer", () => {
    const contract = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../../../desktop/src-tauri/native-webview-iframe-contract.json"),
        "utf8",
      ),
    ) as {
      onboardingDemo: {
        expectedRelativeUrl: string
        allowedProduction: string[]
      }
    }

    mocks.state = { status: "active", stage: "harness" }
    render(createElement(CommunityOnboardingForm))

    fireEvent.click(screen.getByRole("button", { name: "On mobile? Explore demo first" }))
    const preview = screen.getByTestId("onboarding-explore-preview")
    expect(preview).toBeInTheDocument()
    const iframe = preview.querySelector("iframe")
    const iframeSrc = iframe?.getAttribute("src")
    expect(iframeSrc).toBe(contract.onboardingDemo.expectedRelativeUrl)
    const resolvedProd = new URL(iframeSrc!, "https://alook.ai")
    expect(contract.onboardingDemo.allowedProduction).toContain(resolvedProd.href)
    expect(isNativeAllowedAppPath(resolvedProd.pathname)).toBe(true)
    expect(screen.queryByRole("button", { name: "Enter Alook" })).toBeNull()

    fireEvent.click(screen.getByRole("button", { name: "Connect my computer" }))
    expect(screen.queryByTestId("onboarding-explore-preview")).not.toBeInTheDocument()
    expect(screen.getByTestId("select-harness")).toBeInTheDocument()
  })

  it("shows Enter Alook in Explore demo when dismissible and exits onboarding on click", () => {
    mocks.state = { status: "active", stage: "harness" }
    render(createElement(CommunityOnboardingForm, { dismissible: true }))

    fireEvent.click(screen.getByRole("button", { name: "On mobile? Explore demo first" }))
    const enterButton = screen.getByRole("button", { name: "Enter Alook" })
    expect(enterButton).toBeInTheDocument()

    fireEvent.click(enterButton)
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(screen.queryByTestId("onboarding-surface")).toBeNull()
  })

})
