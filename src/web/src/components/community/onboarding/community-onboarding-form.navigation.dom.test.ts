import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor  } from "@/test/react-dom-harness"
import { render as renderDom } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import type { CommunityOnboardingState } from "@/lib/community-onboarding"
let owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>
function render(node: React.ReactNode) {
  owner.runtime.ui.setState((state) => ({ ...state, onboardingState: mocks.state as CommunityOnboardingState }))
  owner.runtime.ui.actions.registerUiHandlers({ navigate: mocks.navigate, navigatePath: mocks.navigatePath })
  return renderDom(node, { wrapper: ({ children }) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, userId: "user-1", retainOwner: true }, children) })
}

const mocks = vi.hoisted(() => ({
  pathname: "/c/me/machines",
  selectedHarness: "codex",
  complete: vi.fn(),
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
vi.mock("@/lib/product-analytics", () => ({ captureProductAnalytics: (input: unknown) => mocks.capture(input), beginOnboardingAnalytics: (userId: string, serverId: string, assertCurrent?: () => void) => { mocks.enter(userId, serverId, assertCurrent); return mocks.capture({ event: "onboarding_enter_clicked", serverId }) } }))
vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}))
vi.mock("@/lib/community-onboarding", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community-onboarding")>()
  return {
    ...actual,
    completeCommunityOnboarding: (...args: Parameters<typeof actual.completeCommunityOnboarding>) => { mocks.complete(...args); return actual.completeCommunityOnboarding(...args) },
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
  OnboardingAgentDialog: ({ onExit, onChooseAgent, onConnected }: { onExit: () => void; onChooseAgent: () => void; onConnected: (result?: { botId?: string; botName?: string }) => void }) => createElement("div", {},
    createElement("p", {}, "Agent Setup"),
    createElement("button", { onClick: () => onConnected({ botId: "butler-1", botName: "Chiara" }) }, "Butler connected"),
    createElement("button", { onClick: onChooseAgent }, "Choose another agent"),
    createElement("button", { onClick: onExit }, "Exit agent")),
}))
vi.mock("./onboarding-select-dialog", () => ({
  OnboardingSelectDialog: ({ value, onValueChange, onSubmit, advanceOnSelect }: {
    advanceOnSelect?: boolean
    value: string
    onValueChange: (value: string) => void
    onSubmit: (value: string) => void
  }) => createElement("div", {}, createElement("button", {
    "data-testid": "select-harness",
    "data-value": value,
    onClick: () => { onValueChange(mocks.selectedHarness); if (advanceOnSelect) onSubmit(mocks.selectedHarness) },
  }), advanceOnSelect ? null : createElement("button", { onClick: () => onSubmit("developer") }, "Finish setup")),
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
      identity: "work",
    }
    mocks.enter.mockReset()
    mocks.capture.mockReset().mockResolvedValue(undefined)
    mocks.complete.mockClear()
    mocks.navigate.mockClear()
    mocks.navigatePath.mockClear()
    mocks.apiFetch.mockReset().mockResolvedValue({ conversation: { id: "dm-butler" } })
    mocks.recoverHarness.mockClear()
    mocks.initialize.mockReset().mockResolvedValue({
      serverId: "server-1",
      publicChannelId: "channel-1",
      privateChannelId: "channel-2",
      leadBotId: "bot-1",
      bots: [
        { key: "lead", id: "bot-1", name: "Nora" },
        { key: "doer", id: "bot-2", name: "June" },
      ],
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

  it.each(["harness", "machine"])("ignores outside clicks and Escape during %s until Exit setup is clicked", async (stage) => {
    mocks.state = { status: "active", stage, ...(stage === "machine" ? { harness: "codex", setupMode: "manual" } : {}) }
    render(createElement(CommunityOnboardingForm))
    const surface = screen.getByTestId("onboarding-surface")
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

  it("defaults to Agent Setup and supports Terminal and exit without creating a team", async () => {
    mocks.state = { status: "active", stage: "harness" }
    render(createElement(CommunityOnboardingForm))
    expect(screen.getByText("Set up your first bot")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("select-harness"))
    expect(screen.getByText("Agent Setup")).toBeInTheDocument()
    expect(mocks.initialize).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("tab", { name: "Terminal" }))
    expect(screen.getByRole("button", { name: "Machine connected" })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Exit manual" }))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(mocks.initialize).not.toHaveBeenCalled()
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

  it.each(["machine", "model", "identity"])("keeps outer mode controls available from manual %s", (stage) => {
    mocks.state = { status: "active", stage, harness: "opencode", setupMode: "manual", machineId: "machine-1" }
    render(createElement(CommunityOnboardingForm))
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

  it("completes only after the shell commits the public-channel pathname", async () => {
    const rendered = render(createElement(CommunityOnboardingForm))

    await waitFor(() => expect(screen.getByTestId("onboarding-status-dialog"))
      .toHaveAttribute("data-status", "success"))
    expect(mocks.initialize).toHaveBeenCalledWith(expect.objectContaining({
      userName: "Ada",
      userDiscriminator: undefined,
    }))

    fireEvent.click(screen.getByTestId("onboarding-status-dialog"))
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith("server-1", "channel-1"))
    expect(mocks.capture).toHaveBeenCalledWith({ event: "onboarding_enter_clicked", serverId: "server-1" })
    expect(mocks.complete).not.toHaveBeenCalled()

    mocks.pathname = "/c/channels/server-1/channel-1"
    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(mocks.complete).toHaveBeenCalledTimes(1)
    expect(mocks.capture).toHaveBeenCalledWith({ event: "community_onboarding_completed" })
    rendered.rerender(createElement(CommunityOnboardingForm))
    expect(mocks.capture.mock.calls.filter(([input]) => input.event === "community_onboarding_completed")).toHaveLength(1)
    const guard = mocks.enter.mock.calls[0][2]
    expect(guard).toBeTypeOf("function")
    expect(() => guard()).not.toThrow()
    await owner.registry.cleanup()
    expect(() => guard()).toThrow()
  })

  it("counts Enter even when the shell cannot navigate to the room", async () => {
    render(createElement(CommunityOnboardingForm))
    await waitFor(() => expect(screen.getByTestId("onboarding-status-dialog")).toHaveAttribute("data-status", "success"))
    owner.runtime.ui.setState(state => ({ ...state, uiHandlers: { ...state.uiHandlers, navigate: undefined } }))
    fireEvent.click(screen.getByTestId("onboarding-status-dialog"))
    await waitFor(() => expect(mocks.capture).toHaveBeenCalledWith({ event: "onboarding_enter_clicked", serverId: "server-1" }))
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.complete).not.toHaveBeenCalled()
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

  it.each(["opencode", "pi-durable", "cursor-sdk"])("blocks %s setup until a model is chosen and passes it to initialization", async (harness) => {
    mocks.state = { status: "active", stage: "model", machineId: "machine-1", harness }
    render(createElement(CommunityOnboardingForm))
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    expect(mocks.initialize).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole("textbox", { name: "Model" }), { target: { value: "custom/model" } })
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    expect(mocks.initialize).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Finish setup" }))
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalledWith(expect.objectContaining({ runtime: harness, model: "custom/model" })))
  })

  it.each(["codex", "opencode", "antigravity", "agy", "qoder", "copilot", "cursor-sdk", "pi-durable"])("routes a connected %s machine through only its required steps", (harness) => {
    mocks.state = { status: "active", stage: "machine", harness }
    render(createElement(CommunityOnboardingForm))
    fireEvent.click(screen.getByRole("button", { name: "Machine connected" }))
    expect(owner.runtime.ui.get().onboardingState?.stage).toBe(["opencode", "pi-durable", "cursor-sdk"].includes(harness) ? "model" : "identity")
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

  it("creates or fetches the butler DM via POST /api/community/channels, arms the coachmark, and navigates to /c/me/<dmId>", async () => {
    mocks.state = { status: "active", stage: "machine", harness: "codex", setupMode: "agent" }
    render(createElement(CommunityOnboardingForm))

    fireEvent.click(screen.getByRole("button", { name: "Butler connected" }))

    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/channels",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ type: "dm", userId: "butler-1" }),
      }),
    ))
    await waitFor(() => expect(mocks.navigatePath).toHaveBeenCalledWith("/c/me/dm-butler"))
    expect(owner.runtime.ui.get().onboardingState).toBeNull()
    expect(owner.runtime.ui.get().onboardingDmCoachmark).toEqual({ dmId: "dm-butler", botName: "Chiara" })
  })

})
