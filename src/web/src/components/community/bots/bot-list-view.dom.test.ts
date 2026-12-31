import { renderToString } from "react-dom/server"
import MeBotsPage from "@/components/community/bots/me-bots-route"
import React from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { BotListController } from "./bot-list-types"
import { fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"

const mocks = vi.hoisted(() => ({
  group: vi.fn(),
  goBackMobile: vi.fn(),
  loading: false,
  overlays: vi.fn(),
  createSheet: vi.fn(),
}))

vi.mock("./bot-list-machine-group", () => ({
  renderBotMachineGroup: (group: { machineId: string }, controller: BotListController) => {
    mocks.group(group, controller)
    return React.createElement("machine-group", { key: group.machineId, machineId: group.machineId })
  },
}))
vi.mock("./bot-list-overlays", () => ({
  renderBotListOverlaySlots: (controller: BotListController) => {
    mocks.overlays(controller)
    return {
      create: React.createElement("slot", { name: "create" }),
      roles: React.createElement("slot", { name: "roles" }),
      installAgent: React.createElement("slot", { name: "installAgent" }),
      billing: React.createElement("slot", { name: "billing" }),
      help: React.createElement("slot", { name: "help" }),
      edit: React.createElement("slot", { name: "edit" }),
      webhooks: React.createElement("slot", { name: "webhooks" }),
      activity: React.createElement("slot", { name: "activity" }),
      bug: React.createElement("slot", { name: "bug" }),
      deleteDialog: React.createElement("slot", { name: "delete" }),
      resetDialog: React.createElement("slot", { name: "reset" }),
      resetMachineDialog: React.createElement("slot", { name: "resetMachine" }),
    }
  },
}))
vi.mock("./create-bot-sheet", () => ({
  CreateBotSheet: (props: unknown) => {
    mocks.createSheet(props)
    return React.createElement("create-sheet", props as Record<string, unknown>)
  },
}))
vi.mock("@/components/community/onboarding-tiles/create-tile", () => ({
  CreateTile: () => React.createElement("create-tile"),
}))

vi.mock("@/components/community/billing/billing-sheet", () => ({ BillingSheet: () => null }))

import { BotListSkeleton, renderBotListView } from "./bot-list-view"
import { makeBotListController as controller } from "@/test/bot-list-fixtures"

function withExactClass(container: HTMLElement, className: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("*"))
    .filter((node) => node.className === className)
}

function withClassFragment(container: HTMLElement, className: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("*"))
    .filter((node) => node.getAttribute("class")?.includes(className))
}

describe("renderBotListView", () => {
  beforeEach(() => vi.clearAllMocks())

  it("keeps the creation chat action out of the list header", () => {
    for (const bots of [[], [{ id: "b1" }]]) {
      const view = render(renderBotListView({}, controller({ bots: bots as BotListController["bots"], groups: [] })))
      expect(view.queryByRole("button", { name: "Ask your bot to create more bots." })).toBeNull()
      view.unmount()
    }
  })

  it("shows Retry for an unconfirmed cold failure without claiming an empty bots list", () => {
    const retry = vi.fn()
    const view = render(renderBotListView({}, controller({ initialError: true, retryInitialLoad: retry })))
    expect(view.container.textContent).not.toContain("No bots yet")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it("keeps the loaded header, group, and scroll geometry while the bots list is unknown", () => {
    for (const loading of [{ isLoading: true }, { isLoading: true, machinesLoading: true }]) {
      const renderer = render(renderBotListView({}, controller(loading)))
      const cards = withClassFragment(renderer.container, "flex flex-col gap-3 p-4")
      expect(cards).toHaveLength(3)
      expect(cards.every((card) => card.parentElement === cards[0]!.parentElement)).toBe(true)
      const viewport = renderer.container.querySelector('[data-slot="scroll-area-viewport"]')
      expect(viewport).toHaveClass("overflow-y-auto", "scrollbar-none")
      expect(renderer.container.querySelector('[data-slot="scroll-area-content"]')).toHaveClass("flex", "flex-col", "gap-6", "p-6")
      expect(withExactClass(renderer.container,
        "flex items-center justify-between gap-4")).toHaveLength(1)
      expect(withExactClass(renderer.container,
        "flex min-w-0 flex-1 flex-col gap-1")).toHaveLength(1)
      expect(withExactClass(renderer.container,
        "flex flex-col gap-3 rounded-lg p-1")).toHaveLength(1)
      expect(withExactClass(renderer.container,
        "flex h-7 items-center gap-2 px-1")).toHaveLength(1)
      expect(withExactClass(renderer.container,
        "flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2.5 sm:items-end"))
        .toHaveLength(3)
      expect(withClassFragment(renderer.container, "size-10 shrink-0 rounded-full")).toHaveLength(3)
      expect(withClassFragment(renderer.container, "h-6 w-40 max-w-full rounded")).toHaveLength(3)
      expect(withClassFragment(renderer.container, "h-4 w-48 max-w-full rounded")).toHaveLength(3)
      expect(withClassFragment(renderer.container, "h-4 w-40 rounded")).toHaveLength(0)
      expect(withClassFragment(renderer.container, "size-8 shrink-0 rounded-md")).toHaveLength(3)
      expect(mocks.overlays).not.toHaveBeenCalled()
      expect(mocks.createSheet).not.toHaveBeenCalled()
      renderer.unmount()
    }
  })

  it("renders confirmed empty bots while only the machine action waits", () => {
    const renderer = render(renderBotListView({}, controller({ bots: [], isLoading: false, machinesLoading: true, machines: [] })))
    expect(renderer.getByText("No bots yet")).toBeTruthy()
    expect(renderer.queryByText("Connect a machine first")).toBeNull()
    expect(renderer.getByRole("button", { name: "Checking machines…" })).toBeDisabled()
    expect(withClassFragment(renderer.container, "h-6 w-40 max-w-full rounded")).toHaveLength(0)
  })

  it("bypasses loading for warm bots and renders the populated branch", () => {
    const state = controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      isLoading: true,
      machinesLoading: true,
    })
    const renderer = render(renderBotListView({}, state))
    expect(withClassFragment(renderer.container, "h-6 w-40 max-w-full rounded")).toHaveLength(0)
    expect(mocks.overlays).toHaveBeenCalledWith(state)
  })

  it("keeps empty state machine routing and constructs only the shared create and billing slots", async () => {
    const openMachines = vi.fn()
    const state = controller({
      openMachines,
      createOpen: true,
    })
    const renderer = render(renderBotListView({}, state))
    expect(renderer.container.querySelectorAll("create-sheet")).toHaveLength(0)
    expect(renderer.getByText("Connect a machine first")).toBeInTheDocument()
    expect(renderer.getByText(
      "Bots need a connected machine to run. Connect one first, then come back to create your bot.",
    )).toBeInTheDocument()
    fireEvent.click(renderer.getByRole("button", { name: "Connect a machine" }))
    expect(openMachines).toHaveBeenCalledOnce()
    await waitFor(() => expect(renderer.container.querySelectorAll("create-tile")).toHaveLength(1))
    expect(
      Array.from(renderer.container.querySelectorAll("slot"), (slot) => slot.name),
    ).toEqual(["help", "create", "roles", "installAgent", "billing"])
    expect(mocks.createSheet).not.toHaveBeenCalled()
    expect(mocks.overlays).toHaveBeenCalledWith(state)
    expect(renderer.container.querySelectorAll('slot[name="create"]')).toHaveLength(1)
  })

  it("uses the empty-state create action and preserves back wiring", () => {
    const onBack = vi.fn()
    const openCreate = vi.fn()
    const openBrowseRoles = vi.fn()
    const renderer = render(renderBotListView(
      { onBack },
      controller({
        machines: [{ id: "mac1" }] as BotListController["machines"],
        createLabel: "Create a bot",
        openCreate,
        openBrowseRoles,
      }),
    ))
    fireEvent.click(renderer.getByRole("button", { name: "Back" }))
    expect(onBack).toHaveBeenCalledOnce()
    expect(renderer.getByText("No bots yet")).toBeInTheDocument()
    expect(renderer.getByText(
      "Create a bot and chat with it from anywhere — spin up servers and share it with family and friends.",
    )).toBeInTheDocument()
    fireEvent.click(renderer.getByRole("button", { name: "Create a bot" }))
    expect(openCreate).toHaveBeenCalledOnce()
    fireEvent.click(renderer.getByRole("button", { name: "Browse bot roles" }))
    expect(openBrowseRoles).toHaveBeenCalledOnce()
  })

  it("inserts group results and all supplied overlay slots in exact sibling order", () => {
    const setHelpOpen = vi.fn()
    const openCreate = vi.fn()
    const state = controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      setHelpOpen,
      openCreate,
      groups: [
        { machineId: "mac1", machine: null, bots: [] },
        { machineId: "mac2", machine: null, bots: [] },
      ],
    })
    const renderer = render(renderBotListView({}, state))
    expect(mocks.group.mock.calls.map(([group]) => group.machineId)).toEqual(["mac1", "mac2"])
    expect(mocks.group.mock.calls.every(([, passed]) => passed === state)).toBe(true)
    expect(mocks.overlays).toHaveBeenCalledWith(state)
    const viewport = renderer.container.querySelector('[data-slot="scroll-area-viewport"]')
    expect(viewport).toHaveClass("overflow-y-auto", "scrollbar-none")
    expect(renderer.container.querySelector('[data-slot="scroll-area-content"]')).toHaveClass("flex", "flex-col", "gap-6", "p-6")
    expect(withExactClass(renderer.container,
      "flex items-center justify-between gap-4")).toHaveLength(1)
    expect(renderer.container.querySelector("header")).not.toHaveClass("flex-wrap")
    expect(renderer.getByText("My Bots")).toHaveClass("text-xl", "font-medium", "text-foreground")
    expect(renderer.getByRole("button", { name: "Bots loading" })).toBeDisabled()
    expect(withExactClass(renderer.container, "flex shrink-0 items-center gap-1")).toHaveLength(1)
    expect(withExactClass(renderer.container, "flex flex-col gap-6")).toHaveLength(1)
    fireEvent.click(renderer.getByRole("button", { name: "How bots work" }))
    expect(setHelpOpen).toHaveBeenCalledWith(true)
    fireEvent.click(renderer.getByRole("button", { name: "Create a bot" }))
    expect(openCreate).toHaveBeenCalledOnce()
    expect(Array.from(renderer.container.querySelectorAll("slot"))
      .map((node) => node.getAttribute("name"))).toEqual([
      "create",
      "roles",
      "billing",
      "help",
      "edit",
      "webhooks",
      "activity",
      "bug",
      "delete",
      "reset",
      "resetMachine",
    ])
  })

  it("exposes the active summary trigger and explains why create is disabled at capacity", () => {
    const openCreate = vi.fn()
    const renderer = render(renderBotListView({}, controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      planSummary: {
        isFounder: false,
        plan: { id: "free", displayName: "Free" },
        limit: 3,
        ownedCount: 3,
        activeCount: 2,
      },
      isCreateDisabled: true,
      openCreate,
      groups: [],
    })))
    expect(renderer.getByTestId(tid.myBotsPlanSummary)).toBe(
      renderer.getByRole("button", { name: "Bots: 3 of 3 used, 2 active, Free plan" }),
    )
    expect(renderer.queryByRole("status")).not.toBeInTheDocument()
    const create = renderer.getByTestId(tid.createBot)
    expect(create).toBeDisabled()
    expect(create).toHaveAttribute("title", "Bot limit reached — click to upgrade or free a slot")
    expect(renderer.getByTestId(tid.myBotsCapacityBanner)).toHaveTextContent("3/3 bot slots full. Upgrade for up to 40 bots.")
    fireEvent.click(create)
    expect(openCreate).not.toHaveBeenCalled()
  })

  it("hides the inline upgrade strip on House and Founder plans at capacity", () => {
    const ui = render(renderBotListView({}, controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      planSummary: { isFounder: false, plan: { id: "house", displayName: "House" }, limit: 40, ownedCount: 40, activeCount: 40 },
      isCreateDisabled: true,
      canShowLimit: true,
    })))
    expect(ui.queryByTestId(tid.myBotsCapacityBanner)).toBeNull()
    expect(ui.getByTestId(tid.createBot)).toHaveAttribute("title", "Bot limit reached — delete a bot to free a slot")

    ui.rerender(renderBotListView({}, controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      planSummary: { isFounder: true, plan: { id: "free", displayName: "Free" }, limit: 3, ownedCount: 3, activeCount: 3 },
      isCreateDisabled: true,
      canShowLimit: true,
    })))
    expect(ui.queryByTestId(tid.myBotsCapacityBanner)).toBeNull()
  })

  it("preserves the create label at capacity for a non-Founder", () => {
    const open = vi.fn()
    const ui = render(renderBotListView({}, controller({
      bots: [{ id: "b1" }] as BotListController["bots"],
      isCreateDisabled: true,
      canShowLimit: true,
      openCreate: open,
    })))
    fireEvent.click(ui.getByRole("button", { name: "Create a bot" }))
    expect(open).toHaveBeenCalledOnce()
    expect(ui.queryByRole("button", { name: "Plan and billing" })).toBeNull()
  })

  it("keeps Founder visible with no bots and hides its billing entry", () => {
    const ui = render(renderBotListView({}, controller({
      planSummary: { plan: { id: "house", displayName: "House" }, isFounder: true, limit: 40, activeCount: 0, ownedCount: 0 },
      canShowLimit: false,
    })))
    expect(ui.getByText("Founder plan")).toBeInTheDocument()
    expect(ui.queryByTestId(tid.myBotsBilling)).toBeNull()
  })

  it("keeps the same outer/back-bar contract in loading, error, empty, and populated branches", () => {
    const onBack = vi.fn()
    const loadingRenderer = render(
      React.createElement<NonNullable<Parameters<typeof BotListSkeleton>[0]>>(BotListSkeleton, { onBack }),
    )
    expect(loadingRenderer.container.querySelectorAll('[data-slot="loading-back-placeholder"]'))
      .toHaveLength(1)
    expect(loadingRenderer.queryAllByRole("button", { name: "Back" })).toHaveLength(0)
    expect(withClassFragment(loadingRenderer.container, "hidden h-6 w-24 rounded sm:block")).toHaveLength(1)
    loadingRenderer.unmount()

    const states = [
      controller({ initialError: true }),
      controller(),
      controller({ bots: [{ id: "b1" }] as BotListController["bots"] }),
    ]
    for (const state of states) {
      const renderer = render(renderBotListView({ onBack }, state))
      expect(withExactClass(renderer.container, "flex min-h-0 flex-1 flex-col"))
        .not.toHaveLength(0)
      const back = renderer.getByRole("button", { name: "Back" })
      expect(back.parentElement?.className).toBe(
        "flex h-12 shrink-0 items-center gap-2 border-b border-border/40 px-4 sm:hidden",
      )
      if (state.bots.length > 0) {
        expect(renderer.getByRole("heading", { name: "My Bots", level: 1 })).toHaveClass("max-sm:sr-only")
      }
      fireEvent.click(back)
      renderer.unmount()
    }
    expect(onBack).toHaveBeenCalledTimes(3)
  })
})

vi.mock("@/stores/community", async original => ({ ...await original<typeof import("@/stores/community")>(), useUiHandlers: () => ({ goBackMobile: mocks.goBackMobile }) }))
vi.mock("@/components/community/bots/bot-list-controller", () => ({ useBotListController: () => controller({ isLoading: mocks.loading }) }))

describe("SSR mobile Back footprint", () => {
  it.each([false, true])("keeps the bot header through hydrate with loading=%s", async loading => {
    mocks.loading = loading
    mocks.goBackMobile.mockClear()
    const node = React.createElement(MeBotsPage)
    const container = document.createElement("div")
    container.innerHTML = renderToString(node)
    document.body.appendChild(container)
    let view: { unmount(): void } | undefined
    try {
      const header = container.querySelector("header")
      expect(header).not.toBeNull()
      expect(header?.classList.contains("h-12")).toBe(true)
      expect(header?.classList.contains("sm:hidden")).toBe(true)
      expect(header?.querySelectorAll(loading ? '[data-slot="loading-back-placeholder"]' : '[aria-label="Back"]')).toHaveLength(1)
      view = render(node, { container, hydrate: true })
      expect(container.querySelector("header")).toBe(header)
      if (!loading) {
        fireEvent.click(header!.querySelector('[aria-label="Back"]')!)
        expect(mocks.goBackMobile).toHaveBeenCalledOnce()
      }
    } finally { view?.unmount(); container.remove() }
  })
})

it.each([false, true])("uses supplied overlays without constructing another factory (populated=%s)", populated => {
  mocks.overlays.mockClear()
  const slotNames = [
    "create",
    "roles",
    "billing",
    "help",
    "edit",
    "activity",
    "bug",
    "deleteDialog",
    "resetDialog",
    "resetMachineDialog",
  ] as const
  const slots = Object.fromEntries(
    slotNames.map((name) => [name, React.createElement("slot", { name })]),
  ) as ReturnType<typeof import("./bot-list-overlays").renderBotListOverlaySlots>
  slots.memberships = null
  const state = controller({ bots: populated ? [{ id: "one" }] as BotListController["bots"] : [] })
  const view = render(renderBotListView({}, state, slots))
  expect(mocks.overlays).not.toHaveBeenCalled()
  const renderedSlots = Array.from(view.container.querySelectorAll("slot")).map((node) =>
    node.getAttribute("name"),
  )
  const expectedSlots = populated
    ? [...slotNames]
    : ["help", "create", "roles", "billing"]
  expect(renderedSlots).toEqual(expectedSlots)
})

it.each([false, true])("shows the How bots work help button in populated=%s state and opens help", populated => {
  const setHelpOpen = vi.fn()
  const state = controller({
    bots: populated ? [{ id: "one" }] as BotListController["bots"] : [],
    setHelpOpen,
  })
  const view = render(renderBotListView({}, state))
  const helpBtn = view.getByRole("button", { name: "How bots work" })
  fireEvent.click(helpBtn)
  expect(setHelpOpen).toHaveBeenCalledWith(true)
  view.unmount()
})

it("renders a retryable machine check error instead of Connect a machine first when machines fail to load", () => {
  const retryMachines = vi.fn()
  const state = controller({
    bots: [],
    machines: [],
    machinesLoading: false,
    machinesUnknown: true,
    machinesError: true,
    retryingMachines: false,
    retryMachines,
  })
  const view = render(renderBotListView({}, state))
  expect(view.getByText("Couldn't check machines")).toBeVisible()
  expect(view.queryByText("Connect a machine first")).toBeNull()
  fireEvent.click(view.getByRole("button", { name: "Retry" }))
  expect(retryMachines).toHaveBeenCalledTimes(1)
  view.unmount()
})

it("counts and filters online/offline bots using botRuntimeById when peer presence lags", () => {
  const bots = [
    { id: "b_runtime_on", isActive: true, presence: "offline" },
    { id: "b_runtime_off", isActive: true, presence: "online" },
  ] as BotListController["bots"]
  const state = controller({
    bots,
    groups: [{ machineId: "mac1", machine: null, bots }],
    statusFilter: "online",
    setStatusFilter: vi.fn(),
    botRuntimeById: new Map([
      ["b_runtime_on", { botId: "b_runtime_on", machineId: "mac1", online: true, state: "idle", clones: [] }],
      ["b_runtime_off", { botId: "b_runtime_off", machineId: "mac1", online: false, state: "offline", clones: [] }],
    ]),
  })
  const view = render(renderBotListView({}, state))
  expect(view.getByRole("tab", { name: /^Online\s*1$/ })).toBeInTheDocument()
  expect(view.getByRole("tab", { name: /^Offline\s*1$/ })).toBeInTheDocument()
  expect(mocks.group).toHaveBeenCalledWith(
    expect.objectContaining({ bots: [expect.objectContaining({ id: "b_runtime_on" })] }),
    state,
  )
  mocks.group.mockClear()
  const offlineState = { ...state, statusFilter: "offline" as const }
  view.rerender(renderBotListView({}, offlineState))
  expect(mocks.group).toHaveBeenCalledWith(
    expect.objectContaining({ bots: [expect.objectContaining({ id: "b_runtime_off" })] }),
    offlineState,
  )
  view.unmount()
})

it("shows Retry and Retrying… spinner state when token usage fails to load", () => {
  const retryUsageLoad = vi.fn()
  const state = controller({
    bots: [{ id: "b1" }] as BotListController["bots"],
    activeTab: "usage",
    usageError: true,
    usageLoading: false,
    retryUsageLoad,
  })
  const view = render(renderBotListView({}, state))
  const retry = view.getByRole("button", { name: "Retry" })
  fireEvent.click(retry)
  expect(retryUsageLoad).toHaveBeenCalledTimes(1)

  view.rerender(renderBotListView({}, { ...state, usageLoading: true }))
  const retrying = view.getByRole("button", { name: "Retrying…" })
  expect(retrying).toBeDisabled()
  expect(retrying).toHaveAttribute("aria-busy", "true")
  expect(retrying.querySelector('[data-slot="spinner"]')).not.toBeNull()
  view.unmount()
})

it("renders the v4 needsAgent empty state with 4 clickable agent cards and no redundant CTA", () => {
  const openInstallAgent = vi.fn()
  const state = controller({
    bots: [],
    machines: [
      { id: "mac1", status: "online", availableRuntimes: [] },
    ] as unknown as BotListController["machines"],
    needsAgent: undefined,
    openInstallAgent,
  })
  const view = render(renderBotListView({}, state))
  const empty = view.getByTestId(tid.botsNeedsAgentState)
  expect(empty).toHaveTextContent("Install an AI agent first")
  expect(view.queryByRole("button", { name: "Install an agent" })).toBeNull()
  expect(view.queryByText("Connect a machine first")).toBeNull()
  expect(view.queryByText("No bots yet")).toBeNull()
  expect(view.container.querySelectorAll("create-tile")).toHaveLength(0)

  expect(view.getByTestId(tid.botsNeedsAgentShortcut("claude"))).toHaveTextContent("Claude Code")
  expect(view.getByTestId(tid.botsNeedsAgentShortcut("codex"))).toHaveTextContent("Codex")
  expect(view.getByTestId(tid.botsNeedsAgentShortcut("opencode"))).toHaveTextContent("OpenCode")
  expect(view.getByTestId(tid.botsNeedsAgentShortcut("cursor"))).toHaveTextContent("Cursor")

  fireEvent.click(view.getByTestId(tid.botsNeedsAgentShortcut("codex")))
  expect(openInstallAgent).toHaveBeenCalledWith("codex")
  view.unmount()
})
