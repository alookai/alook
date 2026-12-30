import { describe, it, expect, vi, beforeEach } from "vitest"
import React from "react"
import { fireEvent } from "@/test/react-dom-harness"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"
import type { BotSummary } from "@/hooks/community/use-bots"
import { tid } from "@/lib/community/testids"

// BotList pulls in many hooks + portal-heavy children. Mock them to passthroughs
// so we can render just the card meta row and assert the model segment. What we
// assert is the presence/absence of the canonical model test ID and its text.

vi.mock("@/components/community/billing/billing-plan.module.css", () => ({ default: new Proxy({}, { get: (_target, key) => String(key) }) }))

const useBotsMock = vi.fn()
const bugReportDialogMock = vi.fn()

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: [{ id: "mac1", displayName: "Mac", hostname: "mac", status: "online" }] }),
}))
vi.mock("@/hooks/community/use-billing", () => ({
  readBillingReturn: () => null,
  useBilling: () => ({ data: undefined, isPending: true, refresh: vi.fn() }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => useBotsMock(),
  useBotUsage: () => ({ data: undefined, isPending: false, isError: false, refetch: vi.fn() }),
  useSetBotActive: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteBot: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useResetBotSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useResetMachineAgents: () => ({ mutateAsync: vi.fn(), isPending: false }),
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer", name: "Viewer", avatar: "V" }),
  useOptionalCurrentUserId: () => "viewer",
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({ useDmMessageSender: () => ({ accept: vi.fn() }) }))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateOrGetDm: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => new Map(),
}))

function passthrough(name: string) {
  return function P({ children, className, onClick, "data-testid": testId }: React.PropsWithChildren<Record<string, unknown>>) {
    return React.createElement("div", { "data-mock": name, className, onClick, "data-testid": testId }, children)
  }
}
vi.mock("./create-bot-sheet", () => ({ CreateBotSheet: passthrough("create-sheet") }))
vi.mock("./edit-bot-sheet", () => ({ EditBotSheet: passthrough("edit-sheet") }))
vi.mock("./bot-activity-dialog", () => ({ BotActivityModal: passthrough("activity-modal") }))
vi.mock("./bug-report-dialog", () => ({
  BugReportDialog: (props: { bot: Pick<BotSummary, "id" | "name"> }) => {
    bugReportDialogMock(props)
    return React.createElement("div", { "data-mock": "bug-report-dialog" })
  },
}))
vi.mock("@/components/avatar", () => ({ AgentAvatar: () => React.createElement("span", {}) }))
vi.mock("@/components/brand/provider-logo", () => ({ ProviderLogo: () => React.createElement("span", {}) }))
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: passthrough("dm"),
  DropdownMenuContent: passthrough("dmc"),
  DropdownMenuItem: passthrough("dmi"),
  DropdownMenuTrigger: passthrough("dmt"),
}))
// The heatmap's real Tooltip needs `window` (floating-ui) — mock to passthroughs
// so the DOM harness can mount the card. The model-segment assertions don't
// touch the heatmap.
vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: passthrough("tt"),
  TooltipTrigger: ({ render }: { render: React.ReactElement }) => render,
  TooltipContent: passthrough("ttc"),
}))
vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: passthrough("ad"),
  AlertDialogAction: passthrough("ada"),
  AlertDialogCancel: passthrough("adc"),
  AlertDialogContent: passthrough("adco"),
  AlertDialogDescription: passthrough("add"),
  AlertDialogFooter: passthrough("adf"),
  AlertDialogHeader: passthrough("adh"),
  AlertDialogTitle: passthrough("adt"),
}))

import { BotList } from "./bot-list"

function bot(over: Partial<BotSummary>): BotSummary {
  return {
    id: "b1",
    name: "Blake",
    description: "",
    image: null,
    machineId: "mac1",
    runtime: "claude",
    modelName: null,
    runtimeConfigRevision: 0,
    reasoningEffort: null,
    avatarVersion: 0,
    isActive: true,
    lastRefreshContextAt: null,
    ...over,
  }
}

function render() {
  return rtlRender(React.createElement(BotList, {}))
}

function modelSegments(renderer: ReturnType<typeof rtlRender>): string[] {
  return [...renderer.container.querySelectorAll(`[data-testid="${tid.botCardModel}"]`)]
    .map((node) => node.textContent ?? "")
}

describe("BotList — card model segment", () => {
  beforeEach(() => {
    useBotsMock.mockReset()
  })

  it("never presents the previous model after a same-backend change", () => {
    const prior = { agentId: "b1", machineId: "mac1", backendId: "claude", runtimeConfigRevision: 0, sessionInstanceId: "epoch", model: "claude-sonnet-4-6", source: "response" as const, observedAt: "2026-11-17T04:00:00.000Z" }
    useBotsMock.mockReturnValue({ bots: [bot({ modelName: "claude-opus-4-6", runtimeConfigRevision: 1, modelObservation: prior })], isLoading: false })
    expect(modelSegments(render())).toEqual(["opus-4-6 · Applying next"])
  })

  it("renders `opus-4-6` after the runtime when a model is set", () => {
    useBotsMock.mockReturnValue({ bots: [bot({ modelName: "claude-opus-4-6" })], isLoading: false })
    const renderer = render()
    expect(modelSegments(renderer)).toEqual(["opus-4-6"])
  })

  it("shows a `Default` hint when modelName is null", () => {
    useBotsMock.mockReturnValue({ bots: [bot({ modelName: null })], isLoading: false })
    const renderer = render()
    expect(modelSegments(renderer)).toEqual(["Default"])
  })

  it("shows the observed model ahead of defaults and configured models across explicit backends", () => {
    const modelObservation = { agentId: "b1", machineId: "mac1", backendId: "claude", runtimeConfigRevision: 0, sessionInstanceId: "epoch", model: "claude-sonnet-4-6", source: "response" as const, observedAt: "2026-11-17T04:00:00.000Z" }
    useBotsMock.mockReturnValue({ bots: [
      bot({ modelName: null, modelObservation }),
      bot({ id: "b2", modelName: "claude-opus-4-6", modelObservation: { ...modelObservation, agentId: "b2" } }),
      bot({ id: "b3", runtime: "codex-cli", modelObservation: { ...modelObservation, agentId: "b3", backendId: "codex-cli", model: "gpt-5.4" } }),
    ], isLoading: false })
    const renderer = render()
    expect(modelSegments(renderer)).toEqual(["sonnet-4-6", "Using sonnet-4-6 · Selected opus-4-6", "gpt-5.4"])
    const models = renderer.container.querySelectorAll(`[data-testid="${tid.botCardModel}"]`)
    expect(models[0]).toHaveAttribute("title", "claude-sonnet-4-6")
    expect(models[1]).toHaveAttribute(
      "title",
      "Currently using claude-sonnet-4-6 · Switching to claude-opus-4-6 on next reply",
    )
    expect(models[2]).toHaveAttribute("title", "gpt-5.4")
  })

  it("distinguishes pending Default from an ordinary choice and shows a matching confirmation once", () => {
    const modelObservation = { agentId: "b2", machineId: "mac1", backendId: "claude", runtimeConfigRevision: 2, sessionInstanceId: "epoch", model: "claude-sonnet-4-6", source: "session" as const, observedAt: "2026-11-17T04:00:00.000Z" }
    useBotsMock.mockReturnValue({ bots: [
      bot({ modelName: null, modelPending: true, runtimeConfigRevision: 3 }),
      bot({ id: "b2", modelName: "claude-sonnet-4-6", runtimeConfigRevision: 2, modelObservation }),
    ], isLoading: false })
    const renderer = render()
    expect(modelSegments(renderer)).toEqual(["Default · Applying next", "sonnet-4-6"])
    expect(renderer.container.querySelector(`[data-testid="${tid.botCardModel}"]`)).toHaveAttribute(
      "title",
      "Default — Claude chooses the model · Applying next",
    )
  })

  it("treats legacy Antigravity effort-suffixed models as matching while keeping genuine mismatches readable on narrow cards", () => {
    const agyObservation = {
      agentId: "b1",
      machineId: "mac1",
      backendId: "agy",
      runtimeConfigRevision: 1,
      sessionInstanceId: "epoch",
      model: "gemini-4-neon",
      source: "session" as const,
      observedAt: "2026-12-21T04:00:00.000Z",
    }
    useBotsMock.mockReturnValue({
      bots: [
        bot({ id: "b1", runtime: "agy", modelName: "gemini-4-neon-high", reasoningEffort: null, runtimeConfigRevision: 1, modelObservation: agyObservation }),
        bot({ id: "b2", runtime: "agy", modelName: "gemini-4-neon", reasoningEffort: "high", runtimeConfigRevision: 1, modelObservation: { ...agyObservation, agentId: "b2", model: "gemini-4-neon-high" } }),
        bot({ id: "b3", runtime: "agy", modelName: "gemini-4-carbon", reasoningEffort: null, runtimeConfigRevision: 1, modelObservation: { ...agyObservation, agentId: "b3" } }),
      ],
      isLoading: false,
    })
    const renderer = render()
    expect(modelSegments(renderer)).toEqual([
      "gemini-4-neon",
      "gemini-4-neon-high",
      "Using gemini-4-neon · Selected gemini-4-carbon",
    ])
    const models = renderer.container.querySelectorAll(`[data-testid="${tid.botCardModel}"]`)
    expect(models[0]).toHaveAttribute("title", "gemini-4-neon")
    expect(models[1]).toHaveAttribute("title", "gemini-4-neon-high")
    expect(models[2]).toHaveAttribute(
      "title",
      "Currently using gemini-4-neon · Switching to gemini-4-carbon on next reply",
    )
    expect(models[2]).toHaveClass("@max-md:basis-full", "@max-md:flex-wrap")
  })

  it("folds and reopens a machine category from its header", () => {
    useBotsMock.mockReturnValue({ bots: [bot({ modelName: null })], isLoading: false })
    const renderer = render()
    const collapse = renderer.getByRole("button", { name: "Collapse Mac" })

    fireEvent.click(collapse)
    const managePanel = renderer.getByRole("tabpanel")
    expect(managePanel.querySelectorAll("[hidden]")).toHaveLength(1)
    const expand = renderer.getByRole("button", { name: "Expand Mac" })
    expect(expand).toHaveAttribute("aria-expanded", "false")

    fireEvent.click(expand)
    expect(managePanel.querySelectorAll("[hidden]")).toHaveLength(0)
    expect(modelSegments(renderer)).toEqual(["Default"])
  })
})

describe("BotList — bug-report feature entry", () => {
  beforeEach(() => {
    useBotsMock.mockReset()
    bugReportDialogMock.mockReset()
  })

  it("always renders exactly one Report a problem action per bot", () => {
    const bots = [bot({ id: "b1" }), bot({ id: "b2", name: "Maya" })]
    useBotsMock.mockReturnValue({
      bots,
      isLoading: false,
      data: { bots, plan: { id: "free", displayName: "Free" }, limit: 3, ownedCount: 2, activeCount: 2 },
    })

    const renderer = render()
    const reportItems = [...renderer.container.querySelectorAll(
      '[data-testid="bot-report-problem-item"]',
    )]
    expect(reportItems).toHaveLength(2)
    expect([...renderer.container.querySelectorAll(
      '[data-testid="bot-reset-session-item"], [data-testid="bot-report-problem-item"]',
    )].map((node) => node.getAttribute("data-testid")))
      .toEqual([
        "bot-reset-session-item",
        "bot-report-problem-item",
        "bot-reset-session-item",
        "bot-report-problem-item",
      ])
    expect(reportItems.map((item) => item.textContent).join(" ")).toContain("Report a problem")
    expect(bugReportDialogMock).not.toHaveBeenCalled()

    fireEvent.click(reportItems[1]!)
    expect(bugReportDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({ bot: expect.objectContaining({ id: "b2", name: "Maya" }) }),
    )
  })
})
