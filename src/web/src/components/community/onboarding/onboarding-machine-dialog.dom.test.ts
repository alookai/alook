import React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import type { CommunityMachineSummary } from "@alook/shared"
import { useQueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  refetch: vi.fn(),
  machines: [] as Pick<CommunityMachineSummary, "id" | "hostname" | "status" | "availableRuntimes">[],
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.apiFetch }))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: mocks.machines, isSuccess: true, refetch: mocks.refetch }),
}))
vi.mock("@/components/community/machines/pair-machine-sheet", () => ({
  buildPairCommand: (tokenId: string) => `pair ${tokenId}`,
  PairMachineSteps: vi.fn(() => null),
}))
vi.mock("@/components/ui/button", () => ({
  buttonVariants: () => "",
  Button: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("button", props, children),
}))
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children }: React.PropsWithChildren) => React.createElement("dialog", {}, children),
  DialogContent: ({ children, className }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("section", { className }, children),
  DialogDescription: ({ children }: React.PropsWithChildren) => React.createElement("p", {}, children),
  DialogFooter: ({ children }: React.PropsWithChildren) => React.createElement("footer", {}, children),
  DialogHeader: ({ children }: React.PropsWithChildren) => React.createElement("header", {}, children),
  DialogTitle: ({ children }: React.PropsWithChildren) => React.createElement("h2", {}, children),
}))

import { OnboardingMachineDialog } from "./onboarding-machine-dialog"
import { tid } from "@/lib/community/testids"
import { PairMachineSteps } from "@/components/community/machines/pair-machine-sheet"

const mockedSteps = vi.mocked(PairMachineSteps)

describe("OnboardingMachineDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.apiFetch.mockReset()
    mocks.machines = []
    vi.useFakeTimers()
  })

  afterEach(() => vi.useRealTimers())

  const props = () => ({
    open: true,
    harness: "codex",
    harnessLabel: "Codex",
    onConnected: vi.fn(),
    onChooseAnotherHarness: vi.fn(),
    onManageMachines: vi.fn(),
  })

  it.each([true, false])("waits for account confirmation before automatic machine action, already online=%s", async online => {
    mocks.machines = online ? [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] }] : []
    mocks.apiFetch.mockReturnValue(new Promise(() => undefined))
    let registry!: CommunityDbRegistry
    function PendingAccount({ children }: React.PropsWithChildren) {
      const current = getCommunityDbRegistry(useQueryClient())!
      React.useLayoutEffect(() => { registry = current; current.bindAuthentication(() => undefined, async () => {}) }, [current])
      return children
    }
    const input = props()
    render(React.createElement(PendingAccount, null, React.createElement(OnboardingMachineDialog, input)))
    expect(input.onConnected).not.toHaveBeenCalled()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    await act(async () => { registry.bindAuthentication(() => "viewer", async () => {}); registry.confirmAuthentication(); await vi.advanceTimersByTimeAsync(0) })
    if (online) {
      expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("machine-1")
      expect(mocks.apiFetch).not.toHaveBeenCalled()
    } else {
      expect(input.onConnected).not.toHaveBeenCalled()
      expect(mocks.apiFetch).toHaveBeenCalledOnce()
    }
  })

  it("advances an already online matching machine once without pairing or clicking Continue", () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] }]
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("machine-1")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    view.rerender(React.createElement(OnboardingMachineDialog, { ...input, onConnected: (id) => input.onConnected(id) }))
    expect(input.onConnected).toHaveBeenCalledOnce()
  })

  it("advances when an offline machine becomes online with the selected harness", () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "offline", availableRuntimes: [{ id: "codex", status: "healthy" }] }]
    mocks.apiFetch.mockReturnValue(new Promise(() => undefined))
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).not.toHaveBeenCalled()
    mocks.machines = [{ ...mocks.machines[0], status: "online" }]
    view.rerender(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("machine-1")
  })

  it.each([
    { label: "wrong harness", availableRuntimes: [{ id: "claude-code", status: "healthy" as const }] },
    { label: "unhealthy harness", availableRuntimes: [{ id: "codex", status: "unhealthy" as const, lastError: "ENOENT" }] },
    { label: "missing harness", availableRuntimes: [] },
  ])("waits when the online machine has a $label", ({ availableRuntimes }) => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes }]
    mocks.apiFetch.mockReturnValue(new Promise(() => undefined))
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).not.toHaveBeenCalled()
    expect(view.getByText("Computer is connected")).toBeInTheDocument()
    expect(view.getByRole("heading", { name: "Codex isn’t ready", hidden: true })).toBeInTheDocument()
    expect(view.getByTestId(tid.onboardingRuntimeUnavailable)).toHaveTextContent("Couldn’t find Codex on this computer")
    expect(view.getByRole("button", { name: "Copy fix prompt for your AI agent", hidden: true })).toBeInTheDocument()
    const support = view.getByTestId(tid.onboardingJoinSupport)
    expect(support).toHaveAccessibleName("Need Help")
    const expectedError = availableRuntimes.find((runtime) => runtime.id === "codex")?.lastError
    if (expectedError) {
      expect(view.queryByText(expectedError)).not.toBeInTheDocument()
      const detailsButton = view.getByRole("button", { name: "Technical details", hidden: true })
      expect(detailsButton).toHaveAttribute("aria-expanded", "false")
      fireEvent.click(detailsButton)
      expect(detailsButton).toHaveAttribute("aria-expanded", "true")
      expect(view.getByText(expectedError)).toBeInTheDocument()
    } else {
      expect(view.queryByRole("button", { name: "Technical details", hidden: true })).not.toBeInTheDocument()
    }
    expect(mockedSteps).not.toHaveBeenCalled()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(view.queryByRole("button", { name: "Continue", hidden: true })).not.toBeInTheDocument()
    fireEvent.click(view.getByTestId(tid.onboardingChooseHarness))
    expect(input.onChooseAnotherHarness).toHaveBeenCalledOnce()
  })

  it("exposes actionable mobile Email laptop link and Explore demo first buttons", () => {
    mocks.apiFetch.mockReturnValue(new Promise(() => undefined))
    const onExploreDemo = vi.fn()
    const view = render(React.createElement(OnboardingMachineDialog, {
      ...props(),
      onExploreDemo,
      previewCommand: "npx --yes @alook/daemon@latest daemon start --machine-key preview-key",
    }))

    const mailLink = view.getByRole("link", { name: /Email laptop link/i, hidden: true })
    expect(mailLink.getAttribute("href")).toContain("mailto:")
    expect(mailLink.getAttribute("href")).toContain("alook.ai%2Fc%2Fme%2Fmachines")
    expect(mailLink.getAttribute("href")).not.toContain("preview-key")

    fireEvent.click(view.getByRole("button", { name: "Explore demo first", hidden: true }))
    expect(onExploreDemo).toHaveBeenCalledOnce()
  })

  it("offers one-click switch to healthy alternative AI agents and copies fix prompt", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
    mocks.machines = [{
      id: "machine-1",
      hostname: "Work Mac",
      status: "online",
      availableRuntimes: [
        { id: "codex-app", status: "unhealthy", lastError: "codex CLI missing" },
        { id: "codex", status: "healthy" },
        { id: "antigravity", status: "healthy" },
        { id: "claude", status: "healthy" },
      ],
    }]
    const onSwitchHarness = vi.fn()
    const input = { ...props(), harness: "codex-app", harnessLabel: "Codex App", onSwitchHarness }
    const view = render(React.createElement(OnboardingMachineDialog, input))

    fireEvent.click(view.getByRole("button", { name: "Copy fix prompt for your AI agent", hidden: true }))
    await act(async () => { await Promise.resolve() })
    expect(writeText).toHaveBeenCalledOnce()
    const copied = writeText.mock.calls[0]?.[0] as string
    expect(copied).toContain("Help me fix Codex App (codex-app) on Work Mac")
    expect(copied).toContain("https://alook.ai/agent.md")
    expect(copied).toContain("daemon probe --backend codex-app")
    expect(copied).toContain("Reported error: codex CLI missing")

    expect(view.queryByRole("button", { name: "Use Codex", hidden: true })).not.toBeInTheDocument()
    expect(view.queryByRole("button", { name: "Use Antigravity", hidden: true })).not.toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Use Claude", hidden: true }))
    expect(onSwitchHarness).toHaveBeenCalledExactlyOnceWith("claude")
  })

  it("advances once when an unavailable runtime becomes healthy", () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [{ id: "codex", status: "unhealthy" }] }]
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, input))
    expect(view.getByTestId(tid.onboardingRuntimeUnavailable)).toBeInTheDocument()
    mocks.machines = [{ ...mocks.machines[0], availableRuntimes: [{ id: "codex", status: "healthy" }] }]
    view.rerender(React.createElement(OnboardingMachineDialog, input))
    expect(view.queryByTestId(tid.onboardingRuntimeUnavailable)).not.toBeInTheDocument()
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("machine-1")
    view.rerender(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).toHaveBeenCalledOnce()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it.each([
    { harness: "codex", otherRuntime: "claude" },
    { harness: "antigravity", otherRuntime: "agy" },
    { harness: "agy", otherRuntime: "antigravity" },
  ])("matches $harness on the machine advertising that exact runtime", ({ harness, otherRuntime }) => {
    mocks.machines = [
      { id: "other", hostname: "other", status: "online", availableRuntimes: [{ id: otherRuntime, status: "healthy" }] },
      { id: "matching", hostname: "ready", status: "online", availableRuntimes: [{ id: harness, status: "healthy" }] },
    ]
    const input = { ...props(), harness }
    const view = render(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("matching")
    expect(view.queryByTestId(tid.onboardingRuntimeUnavailable)).not.toBeInTheDocument()
    expect(mockedSteps.mock.calls.at(-1)![0].connectedHostname).toBe("ready")
  })

  it("joins Support directly and opens the joined server without leaving setup", async () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [] }]
    let resolveJoin!: (value: { serverId: string }) => void
    mocks.apiFetch.mockReturnValue(new Promise((resolve) => { resolveJoin = resolve }))
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, input))
    fireEvent.click(view.getByTestId(tid.onboardingJoinSupport))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.apiFetch).toHaveBeenCalledOnce()
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/invites/nC7ax53lwm/join", expect.objectContaining({ method: "POST" }))
    expect(view.getByTestId(tid.onboardingJoinSupport)).toBeDisabled()
    await act(async () => { resolveJoin({ serverId: "support" }); await vi.advanceTimersByTimeAsync(0) })
    expect(view.getByTestId(tid.onboardingOpenSupport)).toHaveAttribute("href", "/c/channels/support")
    expect(view.getByTestId(tid.onboardingOpenSupport)).toHaveAttribute("target", "_blank")
    expect(view.getByTestId(tid.onboardingRuntimeUnavailable)).toBeInTheDocument()
    expect(input.onConnected).not.toHaveBeenCalled()
    expect(input.onManageMachines).not.toHaveBeenCalled()
  })

  it("routes Alook Support in-app via community navigation when running in Tauri", async () => {
    Object.defineProperty(window, "__TAURI__", { configurable: true, value: {} })
    try {
      mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [] }]
      mocks.apiFetch.mockResolvedValueOnce({ serverId: "support" })
      const navigatePath = vi.fn()
      const onExit = vi.fn()
      let registry!: CommunityDbRegistry
      function WireNav({ children }: React.PropsWithChildren) {
        const current = getCommunityDbRegistry(useQueryClient())!
        React.useLayoutEffect(() => {
          registry = current
          registry.runtime.ui.actions.registerUiHandlers({ navigatePath })
        }, [current])
        return children
      }
      const input = { ...props(), onExit }
      const view = render(React.createElement(WireNav, null, React.createElement(OnboardingMachineDialog, input)))
      fireEvent.click(view.getByTestId(tid.onboardingJoinSupport))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      const supportLink = view.getByTestId(tid.onboardingOpenSupport)
      expect(supportLink).toHaveAttribute("href", "/c/channels/support")
      expect(supportLink).not.toHaveAttribute("target")
      fireEvent.click(supportLink)
      expect(onExit).toHaveBeenCalledOnce()
      expect(navigatePath).toHaveBeenCalledExactlyOnceWith("/c/channels/support")
    } finally {
      Reflect.deleteProperty(window, "__TAURI__")
    }
  })

  it("shows a failed Support join and lets the user retry", async () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [] }]
    mocks.apiFetch.mockRejectedValueOnce(new Error("INVITE_EXPIRED")).mockResolvedValueOnce({ serverId: "support" })
    const view = render(React.createElement(OnboardingMachineDialog, props()))
    fireEvent.click(view.getByTestId(tid.onboardingJoinSupport))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(view.getByRole("alert", { hidden: true })).toHaveTextContent("Couldn’t join Alook Support")
    expect(view.getByTestId(tid.onboardingJoinSupport)).toBeEnabled()
    fireEvent.click(view.getByTestId(tid.onboardingJoinSupport))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(view.getByTestId(tid.onboardingOpenSupport)).toBeInTheDocument()
    expect(view.queryByRole("alert", { hidden: true })).not.toBeInTheDocument()
  })

  it("does not advance a closed dialog but advances when opened", () => {
    mocks.machines = [{ id: "machine-1", hostname: "host", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] }]
    const input = props()
    const view = render(React.createElement(OnboardingMachineDialog, { ...input, open: false }))
    expect(input.onConnected).not.toHaveBeenCalled()
    view.rerender(React.createElement(OnboardingMachineDialog, input))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("machine-1")
  })

  it("automatically advances online preview without creating a pairing token", () => {
    const input = props()
    render(React.createElement(OnboardingMachineDialog, { ...input, previewConnectedMachine: { id: "preview-machine", hostname: "Preview" } }))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith("preview-machine")
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("coalesces overlapping command generation attempts", async () => {
    let resolvePair!: (value: { tokenId: string; expiresAt: string }) => void
    mocks.apiFetch.mockReturnValue(new Promise((resolve) => {
      resolvePair = resolve
    }))

    render(React.createElement(OnboardingMachineDialog, {
      open: true,
      harness: "codex",
      harnessLabel: "Codex",
      onConnected: vi.fn(),
      onChooseAnotherHarness: vi.fn(),
      onManageMachines: vi.fn(),
    }))

    act(() => mockedSteps.mock.calls.at(-1)![0].onRetry())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(mocks.apiFetch).toHaveBeenCalledOnce()

    await act(async () => {
      resolvePair({ tokenId: "token-1", expiresAt: "soon" })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(mockedSteps.mock.calls.at(-1)![0].command).toBe("pair token-1")
  })

  it("renders an offline preview command without minting a real pairing token", () => {
    render(React.createElement(OnboardingMachineDialog, {
      open: true,
      harness: "codex",
      harnessLabel: "Codex",
      onConnected: vi.fn(),
      onChooseAnotherHarness: vi.fn(),
      onManageMachines: vi.fn(),
      previewCommand: "pair preview-token",
    }))

    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(mockedSteps.mock.calls.at(-1)![0]).toMatchObject({
      command: "pair preview-token",
      generating: false,
      connectedHostname: null,
    })
  })

  it("turns a machine limit rejection into explicit recovery actions", async () => {
    const onChooseAnotherHarness = vi.fn()
    const onManageMachines = vi.fn()
    mocks.apiFetch.mockRejectedValue(new Error("MACHINE_LIMIT_REACHED"))

    const view = render(React.createElement(OnboardingMachineDialog, {
      open: true,
      harness: "codex",
      harnessLabel: "Codex",
      onConnected: vi.fn(),
      onChooseAnotherHarness,
      onManageMachines,
    }))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(view.getByRole("alert", { hidden: true })).toHaveTextContent("Computer limit reached")
    expect(view.getByRole("alert", { hidden: true })).not.toHaveTextContent("Couldn’t prepare the command")
    expect(mocks.refetch).toHaveBeenCalledOnce()

    fireEvent.click(view.getByRole("button", { name: "Choose another AI agent", hidden: true }))
    fireEvent.click(view.getByRole("button", { name: "Manage machines", hidden: true }))
    expect(onChooseAnotherHarness).toHaveBeenCalledOnce()
    expect(onManageMachines).toHaveBeenCalledOnce()
  })
})
