import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, screen, waitFor, render as renderDom } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import type { CommunityMachineSummary } from "@alook/shared"
import type { BotSummary } from "@/hooks/community/use-bots"

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  refetch: vi.fn(),
  copy: vi.fn(),
  machines: [] as CommunityMachineSummary[],
  bots: [] as BotSummary[],
}))

vi.mock("@/lib/api/client", () => ({ apiFetch: mocks.request }))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: mocks.machines, isSuccess: true, refetch: mocks.refetch }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: mocks.bots, isSuccess: true, profilesPending: false }),
}))
vi.mock("../machines/pair-machine-sheet", () => ({
  buildPairCommand: (key: string, id?: string) => (id ? `reconnect ${id} ${key}` : `pair ${key}`),
}))

import { OnboardingAgentDialog } from "./onboarding-agent-dialog"

const pair = () => ({ tokenId: "fixture-pair", expiresAt: new Date(Date.now() + 900_000).toISOString() })
const code = () => ({ secret: "fixture-code", accessCode: { id: "code-1", name: "onboard", expiresAt: new Date(Date.now() + 3_600_000).toISOString() } })
const props = () => ({ harness: "codex", harnessLabel: "Codex", onConnected: vi.fn(), onChooseAgent: vi.fn(), onExit: vi.fn(), onPromptCopied: vi.fn() })

beforeEach(() => {
  vi.clearAllMocks()
  mocks.machines = []
  mocks.bots = []
  mocks.request.mockImplementation(async (path: string) => (path.endsWith("/pair") || path.endsWith("/reconnect") ? pair() : code()))
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: mocks.copy.mockResolvedValue(undefined) } })
})

describe("Agent Setup", () => {
  it("defers automatic setup without consuming its opening and starts once after confirmation", async () => {
    const owner = await createCommunityQueryOwner()
    owner.registry.bindAuthentication(() => undefined, async () => {})
    const input = props()
    const element = () => <CommunityTestProvider client={owner.client} registry={owner.registry}><OnboardingAgentDialog {...input} /></CommunityTestProvider>
    const view = renderDom(element())
    expect(mocks.request).not.toHaveBeenCalled()
    expect(input.onConnected).not.toHaveBeenCalled()
    await act(async () => { owner.registry.bindAuthentication(() => "viewer", async () => {}); owner.registry.confirmAuthentication() })
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request).toHaveBeenCalledTimes(2)
    view.rerender(element())
    expect(mocks.request).toHaveBeenCalledTimes(2)
    expect(input.onConnected).not.toHaveBeenCalled()
  })

  it("prepares least-privilege onboarding permissions (no server.* grants, bot.create=1) and copies the complete handoff", async () => {
    render(<OnboardingAgentDialog {...props()} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request).toHaveBeenCalledTimes(2)
    const call = mocks.request.mock.calls.find(([path]) => path.includes("access-codes"))!
    expect(JSON.parse(call[1].body)).toEqual({
      name: "onboard",
      purpose: "onboarding",
      expiresIn: "1h",
      permissions: [
        { permission: "bot.create", limit: 1, period: "hour" },
        { permission: "message.send", limit: 64, period: "hour" },
        { permission: "machine.read", limit: 64, period: "hour" },
        { permission: "friend.read", limit: 64, period: "hour" },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledOnce())
    expect(mocks.copy.mock.calls[0][0]).toBe([
      `Follow ${location.origin}/onboard.md to set up my Alook assistant.`,
      "Agent: codex",
      "Connector: pair fixture-pair",
      "Access code (1h): fixture-code",
    ].join("\n"))
  })

  it.each([
    ["codex", "Codex"],
    ["antigravity", "Antigravity"],
    ["agy", "Antigravity CLI"],
  ])("waits for copy and newly created butler bot before ending %s setup with an already-online machine", async (harness, harnessLabel) => {
    mocks.machines = [{ id: "machine-1", hostname: "Work Mac", status: "online", availableRuntimes: [{ id: harness, status: "healthy" }] } as CommunityMachineSummary]
    const input = { ...props(), harness, harnessLabel }
    const view = render(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText(`Prompt for ${harnessLabel}`)).toHaveTextContent("Machine: machine-1")
    expect(input.onConnected).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(screen.getByTestId("onboarding-agent-waiting")).toBeInTheDocument())
    expect(screen.getByText("Computer connected")).toBeInTheDocument()
    expect(input.onConnected).not.toHaveBeenCalled()
    expect(mocks.copy).toHaveBeenCalledWith([
      `Follow ${location.origin}/onboard.md to set up my Alook assistant.`,
      `Agent: ${harness}`,
      "Machine: machine-1",
      "Access code (1h): fixture-code",
    ].join("\n"))

    mocks.bots = [{ id: "butler-1", name: "Mireille" } as BotSummary]
    view.rerender(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(input.onConnected).toHaveBeenCalledWith({ botId: "butler-1", botName: "Mireille" }))
  })

  it("reuses an unexpired pair key after an access-code failure", async () => {
    mocks.request.mockImplementationOnce(async () => pair()).mockRejectedValueOnce(new Error("network"))
    render(<OnboardingAgentDialog {...props()} />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t prepare"))
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request.mock.calls.filter(([path]) => path.endsWith("/pair"))).toHaveLength(1)
  })

  it("retires pending generation when changing agent", async () => {
    let resolvePair!: (value: ReturnType<typeof pair>) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { resolvePair = resolve }))
    const input = props()
    render(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(mocks.request).toHaveBeenCalledOnce())
    fireEvent.click(screen.getByRole("button", { name: "Choose another AI agent" }))
    expect(input.onChooseAgent).toHaveBeenCalledOnce()
    await act(async () => resolvePair(pair()))
    expect(mocks.request).toHaveBeenCalledOnce()
    expect(screen.queryByLabelText("Prompt for Codex")).not.toBeInTheDocument()
  })

  it("hides the previous account credentials immediately when the owner changes", async () => {
    const first = await createCommunityQueryOwner("first")
    const second = await createCommunityQueryOwner("second")
    const input = props()
    const view = renderDom(<CommunityTestProvider client={first.client} registry={first.registry} userId="first" retainOwner><OnboardingAgentDialog {...input} /></CommunityTestProvider>)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    mocks.request.mockReturnValue(new Promise(() => undefined))
    view.rerender(<CommunityTestProvider client={second.client} registry={second.registry} userId="second" retainOwner><OnboardingAgentDialog {...input} /></CommunityTestProvider>)
    expect(screen.queryByLabelText("Prompt for Codex")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Copy prompt" })).not.toBeInTheDocument()
    expect(mocks.copy).not.toHaveBeenCalled()
  })

  it("starts fresh credentials while the previous owner pair request is pending", async () => {
    const first = await createCommunityQueryOwner("first")
    const second = await createCommunityQueryOwner("second")
    let finishOld!: (value: ReturnType<typeof pair>) => void
    mocks.request.mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve }))
    const input = props()
    const view = renderDom(<CommunityTestProvider client={first.client} registry={first.registry} userId="first" retainOwner><OnboardingAgentDialog {...input} /></CommunityTestProvider>)
    await waitFor(() => expect(mocks.request).toHaveBeenCalledOnce())
    view.rerender(<CommunityTestProvider client={second.client} registry={second.registry} userId="second" retainOwner><OnboardingAgentDialog {...input} /></CommunityTestProvider>)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request).toHaveBeenCalledTimes(3)
    await act(async () => finishOld({ ...pair(), tokenId: "old-owner-pair" }))
    expect(screen.getByLabelText("Prompt for Codex").textContent).not.toContain("old-owner-pair")
    expect(mocks.request).toHaveBeenCalledTimes(3)
  })

  it("disables copying when credentials expire", async () => {
    mocks.request.mockImplementation(async (path: string) => path.endsWith("/pair") ? { ...pair(), expiresAt: new Date(Date.now() - 1000).toISOString() } : code())
    render(<OnboardingAgentDialog {...props()} />)
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("expired"))
    expect(screen.queryByRole("button", { name: "Copy prompt" })).not.toBeInTheDocument()
    expect(screen.queryByLabelText("Prompt for Codex")).not.toBeInTheDocument()
  })

  it("recovers when an online machine goes offline and transitions machine -> butler bot -> onConnected", async () => {
    mocks.machines = [{ id: "machine-1", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] } as CommunityMachineSummary]
    const input = props()
    const view = render(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    mocks.machines = [{ ...mocks.machines[0], status: "offline" } as CommunityMachineSummary]
    view.rerender(<OnboardingAgentDialog {...input} />)
    expect(screen.getByRole("alert")).toHaveTextContent("went offline")
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(mocks.request.mock.calls.filter(([path]) => path.includes("access-codes"))).toHaveLength(1)
    expect(mocks.request.mock.calls.some(([path]) => path === "/api/community/machines/machine-1/reconnect")).toBe(true)
    expect(screen.getByLabelText("Prompt for Codex").textContent).toContain("reconnect machine-1 fixture-pair")
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(screen.getByTestId("onboarding-agent-waiting")).toBeInTheDocument())
    expect(input.onConnected).not.toHaveBeenCalled()

    mocks.machines = [{ id: "machine-1", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] } as CommunityMachineSummary]
    view.rerender(<OnboardingAgentDialog {...input} />)
    expect(screen.getByText("Computer connected")).toBeInTheDocument()
    expect(input.onConnected).not.toHaveBeenCalled()

    mocks.bots = [{ id: "butler-2", name: "Nora" } as BotSummary]
    view.rerender(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(input.onConnected).toHaveBeenCalledWith({ botId: "butler-2", botName: "Nora" }))
  })

  it("stays on the copy page when the clipboard fails", async () => {
    mocks.copy.mockRejectedValue(new Error("clipboard"))
    const input = props()
    render(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }))
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Copy failed"))
    expect(screen.queryByTestId("onboarding-agent-waiting")).not.toBeInTheDocument()
    expect(input.onConnected).not.toHaveBeenCalled()
  })

  it("handles manual copy, partial copy rejection, Copy again, and Open Alook now fallback", async () => {
    const input = props()
    const view = render(<OnboardingAgentDialog {...input} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())
    expect(screen.getByRole("button", { name: "Is this safe?" })).toBeInTheDocument()
    expect(screen.getByText("1 Copy")).toBeInTheDocument()
    expect(screen.getByText("2 Paste")).toBeInTheDocument()
    expect(screen.getByText("3 Auto-opens")).toBeInTheDocument()

    const promptEl = screen.getByTestId("onboarding-agent-prompt")
    const expectedPrompt = [
      `Follow ${location.origin}/onboard.md to set up my Alook assistant.`,
      "Agent: codex",
      "Connector: pair fixture-pair",
      "Access code (1h): fixture-code",
    ].join("\n")

    const partialRange = document.createRange()
    partialRange.setStart(promptEl.firstChild!, 0)
    partialRange.setEnd(promptEl.firstChild!, 6)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(partialRange)
    const partialSetData = vi.fn()
    fireEvent.copy(promptEl, { clipboardData: { setData: partialSetData } })
    expect(partialSetData).not.toHaveBeenCalled()
    expect(screen.queryByTestId("onboarding-agent-waiting")).not.toBeInTheDocument()

    fireEvent.keyDown(promptEl, { key: "a", metaKey: true })
    const fullSetData = vi.fn()
    fireEvent.copy(promptEl, { clipboardData: { setData: fullSetData } })
    expect(fullSetData).toHaveBeenCalledWith("text/plain", expectedPrompt)
    await waitFor(() => expect(screen.getByTestId("onboarding-agent-waiting")).toBeInTheDocument())
    expect(input.onPromptCopied).toHaveBeenCalledOnce()
    expect(input.onConnected).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Copy again" }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledExactlyOnceWith(expectedPrompt))

    mocks.machines = [{ id: "machine-1", status: "online", availableRuntimes: [{ id: "codex", status: "healthy" }] } as CommunityMachineSummary]
    view.rerender(<OnboardingAgentDialog {...input} />)
    fireEvent.click(screen.getByRole("button", { name: "Open Alook now" }))
    expect(input.onConnected).toHaveBeenCalledExactlyOnceWith({ earlyExit: true })
  })

  it("renders mobile explore action and places open-source daemon details inside the Is this safe? popover", async () => {
    const onExploreDemo = vi.fn()
    render(<OnboardingAgentDialog {...props()} onExploreDemo={onExploreDemo} />)
    await waitFor(() => expect(screen.getByRole("button", { name: "Copy prompt" })).toBeEnabled())

    expect(screen.queryByRole("link", { name: "@alook/daemon" })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Is this safe?" }))
    expect(await screen.findByRole("link", { name: "@alook/daemon" })).toHaveAttribute("href", "https://github.com/alookai/alook")
    expect(screen.getByRole("link", { name: "Security" })).toHaveAttribute("href", "/security")
    expect(screen.getByText(/optional local PII filters/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Explore demo first" }))
    expect(onExploreDemo).toHaveBeenCalledOnce()
  })
})
