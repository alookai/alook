import { afterEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import type { BotListController, BotListOverlaySlots } from "./bot-list-types"

const emptyOverlaySlots: BotListOverlaySlots = {
  create: <></>,
  billing: <></>,
  help: <></>,
  edit: <></>,
  memberships: null,
  webhooks: null,
  activity: <></>,
  bug: null,
  deleteDialog: <></>,
  resetDialog: <></>,
  resetMachineDialog: <></>,
}

const lifecycleMocks = vi.hoisted(() => ({
  recoverChunkLoad: vi.fn(async () => false),
  reloadLatestBuild: vi.fn(async () => undefined),
}))

vi.mock("@/lib/business-schema-lifecycle", async (original) => {
  const mod = await original<typeof import("@/lib/business-schema-lifecycle")>()
  return {
    ...mod,
    recoverChunkLoadErrorFromServiceWorker: () => lifecycleMocks.recoverChunkLoad(),
    reloadBusinessDocumentForLatestBuild: () => lifecycleMocks.reloadLatestBuild(),
  }
})

function makeUsageController(overrides: Partial<BotListController> = {}): BotListController {
  const noop = vi.fn()
  return {
    bots: [{ id: "b1", name: "Bot", machineId: "m1" }] as BotListController["bots"],
    planSummary: null,
    isCreateDisabled: false,
    pendingActiveBotIds: new Set(),
    setBotActive: noop,
    initialError: false,
    retryInitialLoad: noop,
    retryingInitialLoad: false,
    isLoading: false,
    machines: [],
    machinesLoading: false,
    profilesByUserId: new Map(),
    createOpen: false,
    setCreateOpen: noop,
    editingBot: null,
    setEditingBot: noop,
    editOpen: false,
    setEditOpen: noop,
    activityBot: null,
    activityOpen: false,
    openActivity: noop,
    onActivityOpenChange: noop,
    bugReportBot: null,
    setBugReportBot: noop,
    bugReportOpen: false,
    setBugReportOpen: noop,
    confirmDelete: null,
    setConfirmDelete: noop,
    confirmReset: null,
    setConfirmReset: noop,
    confirmResetMachine: null,
    setConfirmResetMachine: noop,
    collapsedMachines: new Set(),
    setCollapsedMachines: noop,
    activeTab: "usage",
    setActiveTab: noop,
    usageWindowDays: 30,
    setUsageWindowDays: noop,
    usageGroups: [],
    usageLoading: false,
    usageError: false,
    retryUsageLoad: noop,
    prefetchUsage: noop,
    helpOpen: false,
    setHelpOpen: noop,
    createLabel: "Create a bot",
    groups: [],
    highlightId: null,
    groupRefs: { current: {} },
    chatWithBot: noop,
    askBotToCreate: noop,
    startingBotChat: false,
    openCreate: noop,
    openMachines: noop,
    bringMachineOnline: noop,
    machineName: () => "Machine",
    deleteConfirmedBot: noop,
    resetConfirmedBot: noop,
    resetConfirmedMachine: noop,
    ...overrides,
  } as BotListController
}

afterEach(() => {
  vi.doUnmock("./bot-token-usage-chart")
  vi.resetModules()
  lifecycleMocks.recoverChunkLoad.mockClear()
  lifecycleMocks.reloadLatestBuild.mockClear()
})

describe("bot-token-usage-panel-lazy", () => {
  it("renders BotTokenUsageSkeleton synchronously while usageLoading is true without importing the chart chunk", async () => {
    const loaderSpy = vi.fn()
    vi.resetModules()
    vi.doMock("./bot-token-usage-chart", () => {
      loaderSpy()
      return Promise.resolve({
        BotTokenUsagePanel: () => <div data-testid="loaded-usage-panel">Loaded</div>,
      })
    })
    const { renderBotListView } = await import("./bot-list-view")
    const view = render(renderBotListView({}, makeUsageController({ usageLoading: true }), emptyOverlaySlots))
    try {
      expect(view.container.querySelectorAll('[data-shell="cassette"]')).toHaveLength(2)
      expect(loaderSpy).not.toHaveBeenCalled()
    } finally {
      view.unmount()
    }
  })

  it("isolates a chunk rejection inline inside Usage tab and recovers on Try again without permanent lazy poison", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    let attempt = 0
    const loaderSpy = vi.fn()
    vi.resetModules()
    vi.doMock("./bot-token-usage-chart", () => {
      attempt += 1
      loaderSpy(attempt)
      if (attempt === 1) {
        return Promise.reject(
          new Error("ChunkLoadError: Failed to load chunk /_next/static/chunks/1qm0vhunugxtv.js from module 533567"),
        )
      }
      return Promise.resolve({
        BotTokenUsagePanel: () => <div data-testid="recovered-usage-panel">Usage recovered #{attempt}</div>,
      })
    })

    try {
      const { renderBotListView } = await import("./bot-list-view")
      const view = render(renderBotListView({}, makeUsageController({ usageLoading: false }), emptyOverlaySlots))
      try {
        await waitFor(() => {
          expect(view.getByRole("alert")).toHaveTextContent("Couldn't load this view")
        })
        expect(loaderSpy).toHaveBeenCalledTimes(1)
        expect(lifecycleMocks.recoverChunkLoad).toHaveBeenCalledOnce()
        expect(view.getByTestId(tid.myBotsTab("manage"))).toBeInTheDocument()

        fireEvent.click(view.getByRole("button", { name: "Try again" }))
        await waitFor(() => {
          expect(view.getByTestId("recovered-usage-panel")).toHaveTextContent("Usage recovered #2")
        })
        expect(loaderSpy).toHaveBeenCalledTimes(2)
      } finally {
        view.unmount()
      }
    } finally {
      consoleError.mockRestore()
    }
  })

  it("swallows hover/focus preload rejections cleanly and recovers when Usage tab opens", async () => {
    let attempt = 0
    const loaderSpy = vi.fn()
    const unhandled = vi.fn()
    process.on("unhandledRejection", unhandled)
    vi.resetModules()
    vi.doMock("./bot-token-usage-chart", () => {
      attempt += 1
      loaderSpy(attempt)
      if (attempt === 1) {
        return Promise.reject(new Error("ChunkLoadError: Failed to load chunk usage.js"))
      }
      return Promise.resolve({
        BotTokenUsagePanel: () => <div data-testid="preloaded-usage-panel">Usage ok #{attempt}</div>,
      })
    })

    try {
      const { renderBotListView } = await import("./bot-list-view")
      const prefetchUsage = vi.fn()
      const view = render(renderBotListView({}, makeUsageController({ activeTab: "manage", prefetchUsage }), emptyOverlaySlots))
      try {
        fireEvent.mouseEnter(view.getByTestId(tid.myBotsTab("usage")))
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        expect(prefetchUsage).toHaveBeenCalledOnce()
        expect(loaderSpy).toHaveBeenCalledTimes(1)
        expect(unhandled).not.toHaveBeenCalled()

        view.rerender(renderBotListView({}, makeUsageController({ activeTab: "usage", prefetchUsage }), emptyOverlaySlots))
        await waitFor(() => {
          expect(view.getByTestId("preloaded-usage-panel")).toHaveTextContent("Usage ok #2")
        })
        expect(loaderSpy).toHaveBeenCalledTimes(2)
        expect(unhandled).not.toHaveBeenCalled()
      } finally {
        view.unmount()
      }
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })
})
