import contractText0 from "./bot-list-controller.ts?raw"
import contractText1 from "./bot-list-machine-group.tsx?raw"
import contractText2 from "./bot-list-overlays.tsx?raw"
import contractText3 from "./bot-list-view.tsx?raw"
import React from "react"
import { useCommunityNavigationController } from "@/components/community/shell/use-community-navigation-controller"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { useQueryClient } from "@tanstack/react-query"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { channelResourceFixture } from "@/test/community-resource-fixtures"
import { communityKeys } from "@/lib/query-keys"
import { resolve } from "node:path"

import { act, fireEvent, waitFor } from "@/test/react-dom-harness"
import { renderBotListView } from "./bot-list-view"
import { renderCommunity as rtlRender } from "@/test/community-owner-harness"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BotSummary } from "@/hooks/community/use-bots"
import type { BotListController } from "./bot-list-types"
const contractSources: Record<string, string> = {
  "src/components/community/bots/bot-list-controller.ts": contractText0,
  "src/components/community/bots/bot-list-machine-group.tsx": contractText1,
  "src/components/community/bots/bot-list-overlays.tsx": contractText2,
  "src/components/community/bots/bot-list-view.tsx": contractText3,
}
const readWebSource = (path: string) => {
  if (!(path in contractSources)) throw new Error("unregistered contract source: " + path)
  return contractSources[path]
}

const mocks = vi.hoisted(() => ({
  hookOrder: [] as string[],
  pathname: "/c/me/bots",
  target: "mac1" as string | null,
  audit: null as string | null,
  edit: null as string | null,
  bots: [] as BotSummary[],
  botsDataReady: true,
  botsObserved: true,
  useActualBots: false,
  botsLoad: vi.fn(),
  isFounder: true,
  billingReturn: null as string | null,
  planSummary: {
    plan: { id: "free", displayName: "Free" },
    limit: 3,
    ownedCount: 1,
    activeCount: 1,
  } as
    | {
        plan?: { id: string; displayName: string }
        limit: number
        ownedCount: number
        activeCount?: number
      }
    | undefined,
  machines: [] as Array<Record<string, unknown>>,
  botsLoading: false,
  machinesLoading: false,
  machinesQueryOverride: null as null | {
    data?: { observed?: boolean }
    isPending?: boolean
    isError?: boolean
    isFetching?: boolean
    refetch?: ReturnType<typeof vi.fn>
  },
  online: new Set<string>(),
  push: vi.fn(),
  replace: vi.fn(),
  createDm: vi.fn(),
  acceptDm: vi.fn(),
  del: vi.fn(),
  resetBot: vi.fn(),
  resetMachine: vi.fn(),
  setActive: vi.fn(),
  onProbeLayout: null as null | ((controller: BotListController) => void),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastApiError: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => {
    mocks.hookOrder.push("router")
    return { push: mocks.push, replace: mocks.replace }
  },
  useSearchParams: () => {
    mocks.hookOrder.push("searchParams")
    return {
      get: (key: string) =>
        key === "machineId"
          ? mocks.target
          : key === "audit"
            ? mocks.audit
            : key === "edit"
              ? mocks.edit
              : mocks.billingReturn,
      toString: () => {
        const params = new URLSearchParams()
        if (mocks.target) params.set("machineId", mocks.target)
        if (mocks.audit) params.set("audit", mocks.audit)
        if (mocks.edit) params.set("edit", mocks.edit)
        return params.toString()
      },
    }
  },
}))
vi.mock("@/hooks/community/use-bots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/community/use-bots")>()
  const { useMutation } = await import("@tanstack/react-query")
  return ({
  ...actual,
  useBots: () => {
    if (mocks.useActualBots) return actual.useBots()
    mocks.hookOrder.push("bots")
    return {
      bots: mocks.bots,
      data: mocks.botsDataReady ? { bots: mocks.bots, observed: mocks.botsObserved, ...mocks.planSummary, isFounder: mocks.isFounder } : undefined,
      isPending: mocks.botsLoading,
    }
  },
  useBotUsage: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useDeleteBot: () => {
    mocks.hookOrder.push("delete")
    return { mutateAsync: mocks.del }
  },
  useResetBotSession: () => {
    mocks.hookOrder.push("resetBot")
    return { mutateAsync: mocks.resetBot }
  },
  useResetMachineAgents: () => {
    mocks.hookOrder.push("resetMachine")
    return { mutateAsync: mocks.resetMachine }
  },
  useSetBotActive: () => {
    mocks.hookOrder.push("setActive")
    const command = useMutation({ mutationKey: ["community", "bots", "active-command"], mutationFn: ({ input }: { input: unknown }) => mocks.setActive(input) })
    return { mutateAsync: (input: unknown) => command.mutateAsync({ input }) }
  },
}) })
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => {
    mocks.hookOrder.push("machines")
    return {
      machines: mocks.machines,
      isPending: mocks.machinesLoading,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
      ...mocks.machinesQueryOverride,
    }
  },
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(),
  useCanonicalProfilesByUserId: () => {
    mocks.hookOrder.push("profiles")
    return new Map([...mocks.online].map((id) => [id, { id, presence: "online" }]))
  },
}))
vi.mock("@/hooks/community/mutations", () => ({
  useCreateOrGetDm: () => {
    mocks.hookOrder.push("dm")
    return { mutateAsync: mocks.createDm }
  },
}))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer", name: "Viewer", avatar: "V" }),
  useOptionalCurrentUserId: () => "viewer",
}))
vi.mock("@/hooks/community/use-dm-message-sender", () => ({ useDmMessageSender: () => ({ accept: mocks.acceptDm }) }))
vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))
vi.mock("@/lib/api/client", () => ({ toastApiError: mocks.toastApiError, apiFetch: (...args: unknown[]) => mocks.botsLoad(...args) }))

vi.mock("@/hooks/community/use-billing", () => ({
  readBillingReturn: (value: string | null) => ["checkout", "cancel", "portal"].includes(value ?? "") ? value : null,
  useBilling: () => ({ data: undefined, isPending: true, refresh: vi.fn() }),
}))

import { useBotListController } from "./bot-list-controller"

let latest: BotListController
const scrollIntoView = vi.fn()
function Probe() {
  const controller = useBotListController()
  const client = useQueryClient()
  React.useLayoutEffect(() => {
    client.setQueryDefaults(communityKeys.bots(), { gcTime: Infinity })
    if (!mocks.useActualBots) client.setQueryData(communityKeys.bots(), { bots: mocks.bots, ...mocks.planSummary, isFounder: mocks.isFounder })
    latest = controller
    mocks.onProbeLayout?.(controller)
  }, [client, controller])
  return React.createElement("div", {
    ref: (element: HTMLDivElement | null) => {
      if (element) element.scrollIntoView = scrollIntoView
      Reflect.set(controller.groupRefs.current, "mac1", element)
      Reflect.set(controller.groupRefs.current, "mac2", element)
    },
  })
}

const bot = (id: string, machineId: string): BotSummary => ({
  id,
  name: id,
  description: "",
  image: null,
  avatarVersion: 0,
  reasoningEffort: null,
  runtimeConfigRevision: 0,
  machineId,
  runtime: "claude",
  modelName: null,
  isActive: true,
  lastRefreshContextAt: null,
})

describe("useBotListController", () => {
  it("publishes pending billing through the real navigation owner instead of leaving the old target selected", () => {
    mocks.pathname = "/c/channels/source/channel"
    const frame = {...normalizeCommunityHref(mocks.pathname), revision: 0}
    let navigation!: ReturnType<typeof useCommunityNavigationController>
    function Scenario() {
      const currentNavigation = useCommunityNavigationController(frame)
      React.useLayoutEffect(() => { navigation = currentNavigation }, [currentNavigation])
      return React.createElement(CommunityRouteContext, {value: {frame, navigation: currentNavigation, breakpoint: "desktop", ownerDeleteRouteScope: undefined}},
        React.createElement(CommunityModuleRouteContext, {value: {href: currentNavigation.pendingHref ?? "/c/me/bots?keep=1", routeCommitted: false}}, React.createElement(Probe)))
    }
    rtlRender(React.createElement(Scenario))
    act(() => navigation.pushImmediate("/c/me/bots?keep=1"))
    const oldIntent = navigation.captureIntent()
    act(() => latest.viewPlan())
    expect(navigation.pendingHref).toBe("/c/me/bots?keep=1&settings=billing")
    expect(oldIntent()).toBe(false)
  })

  it("opens billing from the pending target URL rather than the still-published module", () => {
    window.history.replaceState(null, "", "/c/me/friends?tab=new")
    rtlRender(React.createElement(CommunityModuleRouteContext, {value: {href: "/c/me/bots?keep=1", routeCommitted: false}}, React.createElement(Probe)))
    act(() => latest.viewPlan())
    expect(mocks.push).toHaveBeenCalledWith("/c/me/bots?keep=1&settings=billing")
    expect(window.location.pathname).toBe("/c/me/friends")
  })

  it("renders cached target data without consuming audit or machine URL actions before commit", () => {
    const node = (routeCommitted: boolean) => React.createElement(CommunityModuleRouteContext, {value: {href: "/c/me/bots?audit=b1&machineId=mac1&keep=1", routeCommitted}}, React.createElement(Probe))
    const view = rtlRender(node(false))
    expect(latest.isLoading).toBe(false)
    expect(latest.bots.map(item => item.id)).toEqual(["b1"])
    expect(latest.activityOpen).toBe(false)
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(scrollIntoView).not.toHaveBeenCalled()
    view.rerender(node(true))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(mocks.replace).not.toHaveBeenCalled()
    expect(scrollIntoView).toHaveBeenCalledOnce()
  })

  it("keeps cached Bots and its audit target mounted while machine positioning waits for account confirmation", () => {
    let registry!: CommunityDbRegistry
    function PendingAccount({ children }: React.PropsWithChildren) {
      const current = getCommunityDbRegistry(useQueryClient())!
      React.useLayoutEffect(() => { registry = current; current.bindAuthentication(() => undefined, async () => {}) }, [current])
      return children
    }
    rtlRender(React.createElement(PendingAccount, null,
      React.createElement(CommunityModuleRouteContext, {value: {href: "/c/me/bots?audit=b1&machineId=mac1", routeCommitted: true}}, React.createElement(Probe))))
    expect(latest.bots.map(item => item.id)).toEqual(["b1"])
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(latest.highlightId).toBeNull()
    act(() => {
      registry.bindAuthentication(() => "viewer", async () => {})
      registry.confirmAuthentication()
    })
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(latest.highlightId).toBe("mac1")
    expect(latest.activityOpen).toBe(true)
    act(() => registry.bindAuthentication(() => "B", async () => {}))
    act(() => vi.advanceTimersByTime(2000))
    expect(latest.highlightId).toBe("mac1")
    expect(scrollIntoView).toHaveBeenCalledOnce()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mocks.pathname = "/c/me/bots"
    mocks.isFounder = true
    mocks.billingReturn = null
    mocks.hookOrder.length = 0
    mocks.target = "mac1"
    mocks.audit = null
    mocks.edit = null
    mocks.bots = [bot("b1", "mac1")]
    mocks.botsDataReady = true
    mocks.botsObserved = true
    mocks.useActualBots = false
    mocks.botsLoad.mockReset()
    mocks.botsLoading = false
    mocks.machinesLoading = false
    mocks.planSummary = {
      plan: { id: "free", displayName: "Free" },
      limit: 3,
      ownedCount: 1,
      activeCount: 1,
    }
    mocks.machines = [
      { id: "mac1", displayName: "One", hostname: "one", status: "online" },
      { id: "mac2", displayName: "Two", hostname: "two", status: "online" },
    ]
    mocks.online = new Set()
    mocks.onProbeLayout = null
    mocks.createDm.mockResolvedValue({ conversation: { id: "dm1" } })
    mocks.acceptDm.mockReturnValue({ accepted: true, committed: Promise.resolve({ ok: true, message: { id: "msg1", seq: 1 } }) })
    mocks.del.mockResolvedValue(undefined)
    mocks.resetBot.mockResolvedValue({ ok: true })
    mocks.resetMachine.mockResolvedValue({ dispatched: 2 })
    mocks.setActive.mockResolvedValue({ bot: { id: "b1", isActive: false }, changed: true })
    scrollIntoView.mockReset()
  })

  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  const render = () => {
    let renderer!: ReturnType<typeof rtlRender>
    act(() => {
      renderer = rtlRender(React.createElement(Probe))
    })
    return renderer
  }

  it("keeps the exact external hook order and source-owned states", () => {
    render()
    expect(mocks.hookOrder.slice(0, 10)).toEqual([
      "router",
      "searchParams",
      "bots",
      "machines",
      "profiles",
      "delete",
      "resetBot",
      "resetMachine",
      "setActive",
      "dm",
    ])
    expect(mocks.hookOrder.slice(10, 12)).toEqual(["dm", "router"])

    const source = readWebSource("src/components/community/bots/bot-list-controller.ts")
    expect(source).not.toMatch(/useState\(/)
    for (const selector of ["editingBotId", "activityBotId", "bugReportBotId", "deleteBotId", "resetBotId"]) {
      expect(source).toContain(selector)
    }
    expect(source).toContain("useMutationState")
    expect(source).toContain("client.getMutationCache()")
    expect(source).toContain("useCreateAtom")
    expect(source).toContain("createStore")

    for (const path of [
      "src/components/community/bots/bot-list-view.tsx",
      "src/components/community/bots/bot-list-machine-group.tsx",
      "src/components/community/bots/bot-list-overlays.tsx",
    ]) {
      expect(readWebSource(path)).not.toMatch(/\buse[A-Z]\w*\(/)
    }
  })

  it("opens fresh membership views and resolves the selected bot from current data", () => {
    mocks.target = null
    const first = bot("b1", "mac1")
    const second = bot("b2", "mac2")
    mocks.bots = [first, second]
    const renderer = render()
    expect(latest.membershipsOpen).toBe(false)
    expect(latest.membershipBot).toBeNull()
    const generation = latest.membershipsGeneration
    act(() => latest.openMemberships(first))
    expect(latest.membershipsOpen).toBe(true)
    expect(latest.membershipBot?.id).toBe(first.id)
    expect(latest.membershipsGeneration).toBe(generation + 1)
    act(() => latest.setMembershipsOpen(false))
    expect(latest.membershipsOpen).toBe(false)
    act(() => latest.openMemberships(second))
    expect(latest.membershipBot?.id).toBe(second.id)
    expect(latest.membershipsGeneration).toBe(generation + 2)
    mocks.bots = [first, { ...second, name: "Renamed bot" }]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.membershipBot?.name).toBe("Renamed bot")
    mocks.bots = [first]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.membershipBot).toBeNull()
  })

  it("opens fresh webhooks views and resolves the selected bot from current data", () => {
    mocks.target = null
    const first = bot("b1", "mac1")
    const second = bot("b2", "mac2")
    mocks.bots = [first, second]
    const renderer = render()
    expect(latest.webhooksOpen).toBe(false)
    expect(latest.webhooksBot).toBeNull()
    const generation = latest.webhooksGeneration
    act(() => latest.openWebhooks(first))
    expect(latest.webhooksOpen).toBe(true)
    expect(latest.webhooksBot?.id).toBe(first.id)
    expect(latest.webhooksGeneration).toBe(generation + 1)
    act(() => latest.setWebhooksOpen(false))
    expect(latest.webhooksOpen).toBe(false)
    act(() => latest.openWebhooks(second))
    expect(latest.webhooksBot?.id).toBe(second.id)
    expect(latest.webhooksGeneration).toBe(generation + 2)
    mocks.bots = [first, { ...second, name: "Renamed bot" }]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.webhooksBot?.name).toBe("Renamed bot")
    mocks.bots = [first]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.webhooksBot).toBeNull()
  })

  it("retains non-URL state and both ref-backed lifecycles across loading/data rerenders", () => {
    mocks.target = null
    const renderer = render()
    const refs = latest.groupRefs
    const selected = bot("selected", "mac1")
    const collapsed = new Set(["mac2"])
    act(() => {
      latest.setCreateOpen(true)
      latest.setEditingBot(selected)
      latest.setEditOpen(true)
      latest.setBugReportBot({ id: selected.id, name: selected.name })
      latest.setBugReportOpen(true)
      latest.setConfirmDelete(selected)
      latest.setConfirmReset(selected)
      latest.setConfirmResetMachine("mac2")
      latest.setCollapsedMachines(collapsed)
      latest.setHelpOpen(true)
    })
    mocks.botsLoading = true
    mocks.machinesLoading = true
    mocks.bots = [bot("replacement", "mac2")]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.groupRefs).toBe(refs)
    expect(latest.createOpen).toBe(true)
    expect(latest.editingBot).toBeNull()
    expect(latest.editOpen).toBe(true)
    expect(latest.activityBot).toBeNull()
    expect(latest.activityOpen).toBe(false)
    expect(latest.bugReportBot).toBeNull()
    expect(latest.bugReportOpen).toBe(true)
    expect(latest.confirmDelete).toBeNull()
    expect(latest.confirmReset).toBeNull()
    expect(latest.confirmResetMachine).toBe("mac2")
    expect(latest.collapsedMachines).toBe(collapsed)
    expect(latest.helpOpen).toBe(true)
  })

  it("groups known machines first and unresolved machines last without dropping bots", () => {
    mocks.bots = [bot("unknown-a", "gone"), bot("known-2", "mac2"), bot("known-1", "mac1"), bot("unknown-b", "lost")]
    mocks.target = null
    render()
    expect(latest.groups.map((group) => group.machineId)).toEqual(["mac1", "mac2", "gone", "lost"])
    expect(latest.groups.flatMap((group) => group.bots.map((item) => item.id))).toEqual([
      "known-1",
      "known-2",
      "unknown-a",
      "unknown-b",
    ])
    expect(latest.machineName("gone")).toBe("Machine unavailable")
  })

  it("projects plan inventory and blocks create at owned capacity with recovery copy", () => {
    mocks.target = null
    mocks.planSummary = {
      plan: { id: "free", displayName: "Free" },
      limit: 3,
      ownedCount: 3,
      activeCount: 2,
    }
    render()
    expect(latest.planSummary).toEqual({ ...mocks.planSummary, isFounder: mocks.isFounder })
    expect(latest.isCreateDisabled).toBe(true)
    act(() => latest.openCreate())
    expect(latest.createOpen).toBe(false)
    expect(latest.billingOpen).toBe(true)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it.each([
    { isFounder: false, ownedCount: 3 },
    { isFounder: false, ownedCount: 4 },
    { isFounder: true, ownedCount: 3 },
    { isFounder: true, ownedCount: 4 },
  ])("opens capacity recovery for owned=$ownedCount and Founder=$isFounder", ({ isFounder, ownedCount }) => {
    mocks.target = null
    mocks.isFounder = isFounder
    mocks.planSummary = { ...mocks.planSummary, ownedCount, limit: 3 }
    render()
    expect(latest.canShowLimit).toBe(true)
    act(() => latest.openCreate())
    expect(latest.billingOpen).toBe(true)
    expect(latest.createOpen).toBe(false)
  })

  it.each([false, true])("does not infer capacity without an exhausted loaded plan (loaded=%s)", (loaded) => {
    mocks.target = null
    mocks.botsDataReady = loaded
    mocks.planSummary = { ...mocks.planSummary, ownedCount: 2, limit: 3 }
    render()
    expect(latest.canShowLimit).toBe(loaded)
    expect(latest.isCreateDisabled).toBe(false)
    act(() => latest.openCreate())
    expect(latest.createOpen).toBe(true)
    expect(latest.billingOpen).toBe(false)
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("leaves billing returns to settings and opens the unified plan destination", () => {
    mocks.billingReturn = "checkout"
    window.history.replaceState(null, "", "/c/me/bots?billing=checkout&audit=bot1#details")
    render()
    expect(latest.billingOpen).toBe(false)
    act(() => latest.viewPlan())
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/c/me/bots?audit=bot1&settings=billing#details")
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("disables only the toggled bot, suppresses double clicks, and clears pending on success", async () => {
    mocks.target = null
    let resolveActive!: (value: { bot: { id: string; isActive: boolean }; changed: boolean }) => void
    mocks.setActive.mockReturnValue(new Promise((resolve) => { resolveActive = resolve }))
    render()
    let completion!: Promise<void>
    act(() => { completion = latest.setBotActive(mocks.bots[0]!, false) })
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(latest.pendingActiveBotIds).toEqual(new Set(["b1"]))
    await act(async () => { await latest.setBotActive(mocks.bots[0]!, false) })
    expect(mocks.setActive).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveActive({ bot: { id: "b1", isActive: false }, changed: true })
      await completion
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(latest.pendingActiveBotIds).toEqual(new Set())
    expect(mocks.toastSuccess).toHaveBeenCalledWith("b1 is now Inactive")
  })

  it("opens BillingSheet directly on BOT_ACTIVE_LIMIT_REACHED with toast fallback", async () => {
    mocks.target = null
    mocks.isFounder = false
    mocks.planSummary = { plan: { id: "free", displayName: "Free" }, limit: 3, ownedCount: 3, activeCount: 3 }
    mocks.setActive.mockRejectedValue({ status: 409, message: "BOT_ACTIVE_LIMIT_REACHED" })
    render()
    await act(async () => { await latest.setBotActive(mocks.bots[0]!, false) })
    expect(latest.bots[0]?.isActive).toBe(true)
    expect(latest.pendingActiveBotIds).toEqual(new Set())
    expect(latest.billingOpen).toBe(true)
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.toastApiError).not.toHaveBeenCalled()

    mocks.toastError.mockReset()
    mocks.toastApiError.mockReset()
    mocks.planSummary = undefined
    render()
    await act(async () => { await latest.setBotActive(mocks.bots[0]!, false) })
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      { status: 409, message: "BOT_ACTIVE_LIMIT_REACHED" },
      "Couldn't make b1 inactive",
      { map: { bot_active_limit_reached: expect.any(Function) } },
    )
    const activeMap = mocks.toastApiError.mock.calls[0]?.[2]?.map as Record<string, () => string>
    expect(activeMap.bot_active_limit_reached()).toBe(
      "Active bot limit reached — deactivate another bot to activate this one.",
    )
  })

  it("reports a generic activation failure through the shared API error path", async () => {
    mocks.target = null
    const error = new Error("activation failed")
    mocks.setActive.mockRejectedValue(error)
    render()

    await act(async () => { await latest.setBotActive(mocks.bots[0]!, false) })

    expect(mocks.toastApiError).toHaveBeenCalledWith(
      error,
      "Couldn't make b1 inactive",
      { map: { bot_active_limit_reached: expect.any(Function) } },
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(latest.pendingActiveBotIds).toEqual(new Set())
  })

  it("does nothing without a target or without bots", () => {
    const schedule = vi.spyOn(globalThis, "setTimeout")
    mocks.target = null
    render()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(latest.highlightId).toBeNull()
    expect(schedule.mock.calls.filter(([, delay]) => delay === 2000)).toHaveLength(0)

    mocks.target = "mac1"
    mocks.bots = []
    render()
    expect(scrollIntoView).not.toHaveBeenCalled()
    expect(latest.highlightId).toBeNull()
    expect(schedule.mock.calls.filter(([, delay]) => delay === 2000)).toHaveLength(0)
  })

  it("opens an owned audit deep link only after its bot is available", () => {
    mocks.audit = "b1"
    mocks.botsDataReady = false
    mocks.botsLoading = true
    const renderer = render()
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot).toBeNull()

    mocks.botsLoading = false
    mocks.botsDataReady = true
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(latest.activityGeneration).toBe(1)
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("does not consume a reload deep link during a transient idle query without data", () => {
    mocks.audit = "b1"
    mocks.bots = []
    mocks.botsLoading = false
    mocks.botsDataReady = false
    const renderer = render()
    expect(latest.activityOpen).toBe(false)
    expect(mocks.replace).not.toHaveBeenCalled()

    mocks.bots = [bot("b1", "mac1")]
    mocks.botsDataReady = true
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it.each([true, false])("keeps a missing restored audit target until current inventory resolves, present=%s", (present) => {
    mocks.audit = "b2"
    mocks.botsObserved = false
    const renderer = render()
    expect(latest.activityOpen).toBe(false)
    expect(mocks.replace).not.toHaveBeenCalled()

    mocks.botsObserved = true
    if (present) mocks.bots = [...mocks.bots, bot("b2", "mac1")]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(present)
    if (present) {
      expect(latest.activityBot?.id).toBe("b2")
      expect(mocks.replace).not.toHaveBeenCalled()
    } else {
      expect(latest.activityBot).toBeNull()
      expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots?machineId=mac1")
    }
  })

  it("opens an existing restored audit target before inventory revalidation", () => {
    mocks.audit = "b1"
    mocks.botsObserved = false
    render()
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it("clears invalid or nonowned audit ids without opening the modal", () => {
    mocks.audit = "foreign"
    render()
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot).toBeNull()
    expect(latest.activityGeneration).toBe(0)
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots?machineId=mac1")
  })

  it("preserves URL state and retains the closing snapshot until eligible completion", () => {
    const renderer = render()
    act(() => latest.openActivity(mocks.bots[0]!))
    expect(mocks.push).toHaveBeenCalledWith("/c/me/bots?machineId=mac1&audit=b1")

    mocks.audit = "b1"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    const generation = latest.activityGeneration

    act(() => latest.onActivityOpenChange(false))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot?.id).toBe("b1")
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/bots?machineId=mac1")

    act(() => latest.onActivityOpenChangeComplete(true, generation))
    expect(latest.activityBot?.id).toBe("b1")
    act(() => latest.onActivityOpenChangeComplete(false, generation + 1))
    expect(latest.activityBot?.id).toBe("b1")
    act(() => latest.onActivityOpenChangeComplete(false, generation))
    expect(latest.activityBot).toBeNull()
    act(() => latest.onActivityOpenChangeComplete(false, generation))
    expect(latest.activityBot).toBeNull()
  })

  it("retains on Back and fences the old completion after Forward", () => {
    mocks.audit = "b1"
    const renderer = render()
    expect(latest.activityOpen).toBe(true)
    const closingGeneration = latest.activityGeneration

    mocks.audit = null
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot?.id).toBe("b1")

    mocks.audit = "b1"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    expect(latest.activityGeneration).toBe(closingGeneration + 1)
    const reopenedGeneration = latest.activityGeneration

    act(() => latest.onActivityOpenChangeComplete(false, closingGeneration))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
    act(() => latest.onActivityOpenChangeComplete(false, reopenedGeneration))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b1")
  })

  it("advances generation for a same-bot reopen after explicit close", () => {
    mocks.audit = "b1"
    const renderer = render()
    const closingGeneration = latest.activityGeneration

    act(() => latest.onActivityOpenChange(false))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot?.id).toBe("b1")
    mocks.audit = null
    act(() => renderer.rerender(React.createElement(Probe)))

    act(() => latest.openActivity(mocks.bots[0]!))
    mocks.audit = "b1"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityGeneration).toBe(closingGeneration + 1)

    act(() => latest.onActivityOpenChangeComplete(false, closingGeneration))
    expect(latest.activityBot?.id).toBe("b1")
  })

  it("lets B replace a closing A and ignores A's completion", () => {
    mocks.audit = "b1"
    mocks.bots = [bot("b1", "mac1"), bot("b2", "mac1")]
    const renderer = render()
    const aGeneration = latest.activityGeneration

    act(() => latest.onActivityOpenChange(false))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot?.id).toBe("b1")

    act(() => latest.openActivity(mocks.bots[1]!))
    mocks.audit = "b2"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b2")
    expect(latest.activityGeneration).toBe(aGeneration + 1)

    act(() => latest.onActivityOpenChangeComplete(false, aGeneration))
    expect(latest.activityBot?.id).toBe("b2")
  })

  it("keeps a new valid target when close completion races before its open effect", () => {
    mocks.audit = "b1"
    mocks.bots = [bot("b1", "mac1"), bot("b2", "mac1")]
    const renderer = render()
    const aGeneration = latest.activityGeneration

    act(() => latest.onActivityOpenChange(false))
    mocks.onProbeLayout = (controller) => {
      if (controller.activityOpen) return
      controller.onActivityOpenChangeComplete(false, aGeneration)
    }
    mocks.audit = "b2"
    act(() => renderer.rerender(React.createElement(Probe)))

    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b2")
    expect(latest.activityGeneration).toBe(aGeneration + 1)
  })

  it("retains a disappeared target and lets a new valid target beat its completion", () => {
    mocks.audit = "b1"
    mocks.bots = [bot("b1", "mac1"), bot("b2", "mac1")]
    const renderer = render()
    const aGeneration = latest.activityGeneration

    mocks.bots = [bot("b2", "mac1")]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot).toBeNull()
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/bots?machineId=mac1")

    mocks.audit = "b2"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(true)
    expect(latest.activityBot?.id).toBe("b2")
    expect(latest.activityGeneration).toBe(aGeneration + 1)

    act(() => latest.onActivityOpenChangeComplete(false, aGeneration))
    expect(latest.activityBot?.id).toBe("b2")
  })

  it("clears a disappeared target only after its matching false completion", () => {
    mocks.audit = "b1"
    const renderer = render()
    const generation = latest.activityGeneration

    mocks.bots = []
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.activityOpen).toBe(false)
    expect(latest.activityBot).toBeNull()

    act(() => latest.onActivityOpenChangeComplete(false, generation))
    expect(latest.activityBot).toBeNull()
  })

  it("opens EditBotSheet for an owned ?edit=<botId> deep link after bots resolve and cleans URL on close", () => {
    mocks.edit = "b1"
    mocks.botsDataReady = false
    mocks.botsLoading = true
    const renderer = render()
    expect(latest.editOpen).toBe(false)
    expect(latest.editingBot).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()

    mocks.botsLoading = false
    mocks.botsDataReady = true
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.editOpen).toBe(true)
    expect(latest.editingBot?.id).toBe("b1")
    expect(mocks.replace).not.toHaveBeenCalled()

    act(() => latest.setEditOpen(false))
    expect(latest.editOpen).toBe(false)
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots?machineId=mac1")

    // Once URL clears, navigating back to ?edit=b1 re-opens EditBotSheet cleanly
    mocks.edit = null
    act(() => renderer.rerender(React.createElement(Probe)))
    mocks.edit = "b1"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.editOpen).toBe(true)
    expect(latest.editingBot?.id).toBe("b1")
  })

  it.each([true, false])(
    "holds a missing restored ?edit target until botsObserved resolves, present=%s",
    (present) => {
      mocks.edit = "b2"
      mocks.botsObserved = false
      const renderer = render()
      expect(latest.editOpen).toBe(false)
      expect(mocks.replace).not.toHaveBeenCalled()

      mocks.botsObserved = true
      if (present) mocks.bots = [...mocks.bots, bot("b2", "mac1")]
      act(() => renderer.rerender(React.createElement(Probe)))
      expect(latest.editOpen).toBe(present)
      if (present) {
        expect(latest.editingBot?.id).toBe("b2")
        expect(mocks.replace).not.toHaveBeenCalled()
      } else {
        expect(latest.editingBot).toBeNull()
        expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots?machineId=mac1")
      }
    },
  )

  it("fails closed on non-owned ?edit=<botId> and preserves machineId", () => {
    mocks.edit = "foreign"
    render()
    expect(latest.editOpen).toBe(false)
    expect(latest.editingBot).toBeNull()
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/bots?machineId=mac1")
  })

  it("closes URL-opened EditBotSheet on Back without closing manual menu edits", () => {
    mocks.edit = "b1"
    const renderer = render()
    expect(latest.editOpen).toBe(true)
    expect(latest.editingBot?.id).toBe("b1")

    mocks.edit = null
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.editOpen).toBe(false)

    // Manual Edit menu click (no ?edit= in URL) stays open across rerenders
    act(() => {
      latest.setEditingBot(mocks.bots[0]!)
      latest.setEditOpen(true)
    })
    expect(latest.editOpen).toBe(true)
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.editOpen).toBe(true)
  })

  it("prioritizes ?edit over ?audit when both params appear together and closes when bot disappears", () => {
    mocks.audit = "b1"
    mocks.edit = "b1"
    const renderer = render()
    expect(latest.editOpen).toBe(true)
    expect(latest.editingBot?.id).toBe("b1")
    expect(latest.activityOpen).toBe(false)

    mocks.bots = []
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.editOpen).toBe(false)
    expect(latest.editingBot).toBeNull()
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/bots?machineId=mac1&audit=b1")
  })

  it("clears a normally consumed target after exactly 2000ms", () => {
    const schedule = vi.spyOn(globalThis, "setTimeout")
    render()
    expect(latest.highlightId).toBe("mac1")
    expect(schedule.mock.calls.filter(([, delay]) => delay === 2000)).toHaveLength(1)
    act(() => vi.advanceTimersByTime(1999))
    expect(latest.highlightId).toBe("mac1")
    act(() => vi.advanceTimersByTime(1))
    expect(latest.highlightId).toBeNull()
    expect(schedule.mock.calls.filter(([, delay]) => delay === 2000)).toHaveLength(1)
  })

  it("replaces A with B, cancels A's timer, and cleans the active timer on unmount", () => {
    const schedule = vi.spyOn(globalThis, "setTimeout")
    const cancel = vi.spyOn(globalThis, "clearTimeout")
    const renderer = render()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    const first = schedule.mock.calls.findIndex(([, delay]) => delay === 2000)
    expect(first).toBeGreaterThanOrEqual(0)
    const firstTimer = schedule.mock.results[first].value
    mocks.target = "mac2"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
    expect(latest.highlightId).toBe("mac2")
    const timers = schedule.mock.calls.flatMap(([, delay], index) => delay === 2000 ? [schedule.mock.results[index].value] : [])
    expect(timers).toHaveLength(2)
    expect(cancel).toHaveBeenCalledWith(firstTimer)
    act(() => vi.advanceTimersByTime(1999))
    expect(latest.highlightId).toBe("mac2")
    act(() => renderer.unmount())
    expect(cancel).toHaveBeenCalledWith(timers[1])
    act(() => vi.advanceTimersByTime(2000))
    expect(scrollIntoView).toHaveBeenCalledTimes(2)
  })

  it("preserves both consumed-target timer quirks verbatim", () => {
    const renderer = render()
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" })
    expect(latest.highlightId).toBe("mac1")

    act(() => latest.setCollapsedMachines(new Set(["mac1"])))
    mocks.bots = [bot("b1", "mac1"), bot("b2", "mac1")]
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(latest.collapsedMachines.has("mac1")).toBe(false)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(2000))
    expect(latest.highlightId).toBe("mac1")

    mocks.target = null
    act(() => renderer.rerender(React.createElement(Probe)))
    mocks.target = "mac1"
    act(() => renderer.rerender(React.createElement(Probe)))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    act(() => vi.advanceTimersByTime(2000))
    expect(latest.highlightId).toBe("mac1")
  })

  it("asks the first online active bot and accepts the message before navigation", async () => {
    mocks.bots = [bot("offline", "mac1"), { ...bot("inactive", "mac1"), isActive: false }, bot("online", "mac2"), bot("later", "mac2")]
    mocks.online = new Set(["inactive", "online", "later"])
    render()
    act(() => latest.setCreateOpen(true))
    await act(async () => { await latest.askBotToCreate() })
    expect(latest.createOpen).toBe(false)
    expect(mocks.createDm).toHaveBeenCalledWith({ userId: "online", assertActive: expect.any(Function) })
    expect(mocks.acceptDm).toHaveBeenCalledWith(expect.objectContaining({ dmId: "dm1", content: "Help me create a bot. Ask me what I need.", author: expect.objectContaining({ id: expect.any(String) }) }))
    expect(mocks.acceptDm.mock.invocationCallOrder[0]).toBeLessThan(mocks.push.mock.invocationCallOrder[0])
    expect(mocks.push).toHaveBeenCalledWith("/c/me/dm1")
    expect(latest.startingBotChat).toBe(false)
  })

  it("falls back to the first offline bot and does nothing with no bots", async () => {
    mocks.bots = [bot("first", "mac1"), bot("second", "mac1")]
    render()
    await act(async () => { await latest.askBotToCreate() })
    expect(mocks.createDm).toHaveBeenCalledWith(expect.objectContaining({ userId: "first" }))
    mocks.bots = []
    render()
    await act(async () => { await latest.askBotToCreate() })
    expect(mocks.createDm).toHaveBeenCalledOnce()
    expect(mocks.acceptDm).toHaveBeenCalledOnce()
  })

  it("blocks rapid repeat clicks until the accepted send settles", async () => {
    let finish!: (value: unknown) => void
    mocks.acceptDm.mockReturnValue({ accepted: true, committed: new Promise(resolve => { finish = resolve }) })
    render()
    let first!: Promise<void>
    await act(async () => { first = latest.askBotToCreate(); await latest.askBotToCreate() })
    expect(latest.startingBotChat).toBe(true)
    expect(mocks.createDm).toHaveBeenCalledOnce()
    expect(mocks.acceptDm).toHaveBeenCalledOnce()
    await act(async () => { await latest.askBotToCreate(); finish({ ok: true }); await first })
    expect(mocks.createDm).toHaveBeenCalledOnce()
    expect(latest.startingBotChat).toBe(false)
  })

  it("allows a new attempt after DM failure without sending or navigating", async () => {
    mocks.createDm.mockRejectedValueOnce(new Error("offline"))
    render()
    act(() => latest.setCreateOpen(true))
    await act(async () => { await latest.askBotToCreate() })
    expect(latest.createOpen).toBe(true)
    expect(mocks.acceptDm).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.toastApiError).toHaveBeenCalledWith(expect.any(Error), "Failed to start bot creation chat", expect.any(Function))
    expect(latest.startingBotChat).toBe(false)
    await act(async () => { await latest.askBotToCreate() })
    expect(mocks.acceptDm).toHaveBeenCalledOnce()
  })

  it("does not navigate if the send intent is rejected", async () => {
    mocks.acceptDm.mockReturnValueOnce({ accepted: false })
    render()
    await act(async () => { await latest.askBotToCreate() })
    expect(mocks.push).not.toHaveBeenCalled()
    expect(mocks.toastApiError).toHaveBeenCalled()
    expect(latest.startingBotChat).toBe(false)
  })

  it("does not send when another navigation starts while the DM opens", async () => {
    let finish!: (value: unknown) => void
    mocks.createDm.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    let navigation!: ReturnType<typeof useCommunityNavigationController>
    const frame = { ...normalizeCommunityHref("/c/me/bots"), revision: 0 }
    function Scenario() {
      const currentNavigation = useCommunityNavigationController(frame)
      React.useLayoutEffect(() => { navigation = currentNavigation }, [currentNavigation])
      return React.createElement(CommunityRouteContext, { value: { frame, navigation: currentNavigation, breakpoint: "desktop", ownerDeleteRouteScope: undefined } }, React.createElement(Probe))
    }
    rtlRender(React.createElement(Scenario))
    let task!: Promise<void>
    act(() => { task = latest.askBotToCreate() })
    act(() => navigation.pushImmediate("/c/me/friends"))
    await act(async () => { finish({ conversation: { id: "dm1" } }); await task })
    expect(mocks.acceptDm).not.toHaveBeenCalled()
    expect(navigation.pendingHref).toBe("/c/me/friends")
  })

  it("does not accept or navigate when the source view retires during DM creation", async () => {
    let finish!: (value: unknown) => void
    mocks.createDm.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const view = render()
    let task!: Promise<void>
    act(() => { task = latest.askBotToCreate() })
    view.unmount()
    await act(async () => { finish({ conversation: { id: "dm1" } }); await task })
    expect(mocks.acceptDm).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("opens normal chat on success and reports exact failure without navigation", async () => {
    mocks.target = null
    render()
    await act(async () => { await latest.chatWithBot(bot("chat", "mac1")) })
    expect(mocks.createDm).toHaveBeenCalledWith({ userId: "chat", assertActive: expect.any(Function) })
    expect(mocks.push).toHaveBeenCalledWith("/c/me/dm1")

    vi.clearAllMocks()
    const error = new Error("no chat")
    mocks.createDm.mockRejectedValue(error)
    await act(async () => { await latest.chatWithBot(bot("chat", "mac1")) })
    expect(mocks.toastApiError).toHaveBeenCalledWith(error, "Failed to open chat", expect.any(Function))
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it("does not dispatch or toast when confirm selections are absent", async () => {
    mocks.target = null
    render()
    await act(async () => {
      await latest.deleteConfirmedBot()
      await latest.resetConfirmedBot()
      await latest.resetConfirmedMachine()
    })
    expect(mocks.del).not.toHaveBeenCalled()
    expect(mocks.resetBot).not.toHaveBeenCalled()
    expect(mocks.resetMachine).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.toastApiError).not.toHaveBeenCalled()
    expect(latest.confirmDelete).toBeNull()
    expect(latest.confirmReset).toBeNull()
    expect(latest.confirmResetMachine).toBeNull()
  })

  it("preserves delete success, generic rejection, and finally clearing", async () => {
    mocks.target = null
    mocks.bots = [bot("delete-me", "mac1"), bot("reject-me", "mac1")]
    render()
    act(() => latest.setConfirmDelete(bot("delete-me", "mac1")))
    await act(async () => { await latest.deleteConfirmedBot() })
    expect(mocks.del).toHaveBeenCalledWith({ id: "delete-me", assertActive: expect.any(Function) })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Deleted delete-me")
    expect(latest.confirmDelete).toBeNull()

    vi.clearAllMocks()
    const error = new Error("delete failed")
    mocks.del.mockRejectedValueOnce(error)
    act(() => latest.setConfirmDelete(bot("reject-me", "mac1")))
    await act(async () => { await latest.deleteConfirmedBot() })
    expect(mocks.toastApiError).toHaveBeenCalledWith(error, "Couldn't delete the bot", expect.any(Function))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(latest.confirmDelete).toBeNull()
  })

  it("covers reset-bot success, generic errors, the offline conjunction, and finally", async () => {
    mocks.target = null
    mocks.bots = [bot("reset-me", "mac1")]
    render()
    const select = () => act(() => latest.setConfirmReset(bot("reset-me", "mac1")))

    select()
    await act(async () => { await latest.resetConfirmedBot() })
    expect(mocks.resetBot).toHaveBeenCalledWith({ id: "reset-me", assertActive: expect.any(Function) })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Restart requested.")
    expect(latest.confirmReset).toBeNull()

    for (const error of [
      new Error("generic"),
      { status: 409, message: "runner unavailable" },
      { status: 500, message: "runner offline" },
    ]) {
      vi.clearAllMocks()
      mocks.resetBot.mockRejectedValueOnce(error)
      select()
      await act(async () => { await latest.resetConfirmedBot() })
      expect(mocks.toastApiError).toHaveBeenCalledWith(
        error,
        "Couldn't restart the bot",
        { map: { bot_offline: expect.any(Function) } },
      )
      expect(mocks.toastError).not.toHaveBeenCalled()
      expect(latest.confirmReset).toBeNull()
    }

    vi.clearAllMocks()
    mocks.resetBot.mockRejectedValueOnce({ status: 409, domainCode: "bot_offline" })
    select()
    await act(async () => { await latest.resetConfirmedBot() })
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      { status: 409, domainCode: "bot_offline" },
      "Couldn't restart the bot",
      { map: { bot_offline: expect.any(Function) } },
    )
    const botResetMap = mocks.toastApiError.mock.calls[0]?.[2]?.map as Record<string, () => string>
    expect(botResetMap.bot_offline()).toBe("Bot is offline — bring it online before restarting.")
    expect(latest.confirmReset).toBeNull()
  })

  it("covers reset-machine payload/name, grammar, errors, offline, and finally", async () => {
    mocks.target = null
    render()
    const select = () => act(() => latest.setConfirmResetMachine("mac1"))

    mocks.resetMachine.mockResolvedValueOnce({ dispatched: 1 })
    select()
    await act(async () => { await latest.resetConfirmedMachine() })
    expect(mocks.resetMachine).toHaveBeenCalledWith({ id: "mac1", assertActive: expect.any(Function) })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Restarting 1 bot on One.")
    expect(latest.confirmResetMachine).toBeNull()

    vi.clearAllMocks()
    mocks.resetMachine.mockResolvedValueOnce({ dispatched: 3 })
    select()
    await act(async () => { await latest.resetConfirmedMachine() })
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Restarting 3 bots on One.")
    expect(latest.confirmResetMachine).toBeNull()

    for (const generic of [
      { status: 409, message: "runner unavailable" },
      { status: 500, message: "machine offline" },
    ]) {
      vi.clearAllMocks()
      mocks.resetMachine.mockRejectedValueOnce(generic)
      select()
      await act(async () => { await latest.resetConfirmedMachine() })
      expect(mocks.toastApiError).toHaveBeenCalledWith(
        generic,
        "Couldn't restart the bots on this machine",
        { map: { machine_offline: expect.any(Function) } },
      )
      expect(mocks.toastError).not.toHaveBeenCalled()
      expect(latest.confirmResetMachine).toBeNull()
    }

    vi.clearAllMocks()
    mocks.resetMachine.mockRejectedValueOnce({ status: 409, domainCode: "machine_offline" })
    select()
    await act(async () => { await latest.resetConfirmedMachine() })
    expect(mocks.toastApiError).toHaveBeenCalledWith(
      { status: 409, domainCode: "machine_offline" },
      "Couldn't restart the bots on this machine",
      { map: { machine_offline: expect.any(Function) } },
    )
    const machResetMap = mocks.toastApiError.mock.calls[0]?.[2]?.map as Record<string, () => string>
    expect(machResetMap.machine_offline()).toBe("One is offline — bring it online before restarting.")
    expect(latest.confirmResetMachine).toBeNull()
  })
  it("recovers the real failed bots Query through the normal Retry button", async () => {
    vi.useRealTimers()
    mocks.useActualBots = true
    mocks.target = null
    mocks.machines = []
    mocks.botsLoad.mockRejectedValueOnce(new Error("temporarily unavailable")).mockResolvedValueOnce({ bots: [], ...mocks.planSummary, isFounder: true })
    function RetryProbe() {
      const controller = useBotListController()
      React.useLayoutEffect(() => { latest = controller }, [controller])
      return renderBotListView({}, controller)
    }
    const view = rtlRender(React.createElement(RetryProbe))
    await waitFor(() => expect(view.getByRole("button", { name: "Retry" })).toBeInTheDocument())
    expect(latest.initialError).toBe(true)
    expect(mocks.botsLoad).toHaveBeenCalledOnce()
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    await waitFor(() => expect(view.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument())
    await waitFor(() => expect(latest.isLoading).toBe(false))
    expect(latest.initialError).toBe(false)
    expect(mocks.botsLoad).toHaveBeenCalledTimes(2)
    expect(mocks.botsLoad.mock.calls.map(([url]) => url)).toEqual(["/api/community/bots", "/api/community/bots"])
    view.unmount()
  })

  it("opens a cached active bot DM immediately with zero POSTs, falls back on hidden DM, and suppresses stale miss navigation", async () => {
    let registry!: CommunityDbRegistry
    function CaptureOwner({ children }: React.PropsWithChildren) {
      const qc = useQueryClient()
      React.useLayoutEffect(() => {
        registry = getCommunityDbRegistry(qc)!
      }, [qc])
      return children
    }
    const view = rtlRender(React.createElement(CaptureOwner, null, React.createElement(Probe)))
    await act(async () => {
      await writeCommunityCollectionRows(
        registry,
        "channels",
        [
          canonicalChannelRow(channelResourceFixture({ id: "dm-b1", type: "dm", serverId: null, name: null })),
          canonicalChannelRow(channelResourceFixture({ id: "dm-hidden", type: "dm", serverId: null, name: null })),
        ],
        (row) => row.id,
      )
      await writeCommunityCollectionRows(
        registry,
        "channelMemberships",
        [
          canonicalChannelMembershipRow("dm-b1", "viewer", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-b1", "b1", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-hidden", "viewer", "access", { source: "added" }),
          canonicalChannelMembershipRow("dm-hidden", "b-hidden", "access", { source: "added" }),
        ],
        (row) => row.id,
      )
      registry.queryClient.setQueryData(communityKeys.dms(), { ids: ["dm-b1"] })
    })

    // Cache hit: synchronous navigation with 0 POST calls.
    act(() => { void latest.chatWithBot(bot("b1", "mac1")) })
    expect(mocks.createDm).not.toHaveBeenCalled()
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/me/dm-b1")

    mocks.push.mockClear()
    // Hidden DM (present in community-db, omitted from active communityKeys.dms().ids): falls back to POST.
    let resolveHidden!: (value: { conversation: { id: string } }) => void
    mocks.createDm.mockReturnValueOnce(new Promise((done) => { resolveHidden = done }))
    let staleAttempt!: Promise<void>
    act(() => { staleAttempt = latest.chatWithBot(bot("b-hidden", "mac1")) })
    expect(mocks.createDm).toHaveBeenCalledExactlyOnceWith({ userId: "b-hidden", assertActive: expect.any(Function) })

    // Newer click on cached b1 supersedes the in-flight miss POST for b-hidden.
    act(() => { void latest.chatWithBot(bot("b1", "mac1")) })
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/me/dm-b1")

    // Late resolution of b-hidden must not hijack navigation back to dm-hidden.
    await act(async () => {
      resolveHidden({ conversation: { id: "dm-hidden" } })
      await staleAttempt
    })
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith("/c/me/dm-b1")
    view.unmount()
  })

  it("keeps machinesError active during in-flight Retry without flashing Connect a machine first", () => {
    const refetchMachines = vi.fn().mockResolvedValue(undefined)
    mocks.bots = []
    mocks.machines = []
    mocks.machinesQueryOverride = { data: undefined, isPending: false, isError: true, isFetching: false, refetch: refetchMachines }
    const captured: { current: BotListController | null } = { current: null }
    function Harness() {
      const state = useBotListController()
      React.useLayoutEffect(() => { captured.current = state })
      return renderBotListView({}, state)
    }
    try {
      const view = rtlRender(React.createElement(Harness))
      expect(captured.current?.machinesError).toBe(true)
      expect(captured.current?.retryingMachines).toBe(false)
      expect(view.getByText("Couldn't check machines")).toBeVisible()
      fireEvent.click(view.getByRole("button", { name: "Retry" }))
      expect(refetchMachines).toHaveBeenCalledWith({ cancelRefetch: false })

      mocks.machinesQueryOverride = { data: undefined, isPending: false, isError: true, isFetching: true, refetch: refetchMachines }
      view.rerender(React.createElement(Harness))
      expect(captured.current?.machinesError).toBe(true)
      expect(captured.current?.retryingMachines).toBe(true)
      expect(view.queryByText("Connect a machine first")).toBeNull()
      expect(view.getByRole("button", { name: "Retrying…" })).toBeDisabled()
      view.unmount()
    } finally {
      mocks.machinesQueryOverride = null
    }
  })

  it("propagates live context_usage WS events to My Bots cards and clears on null or snapshot", () => {
    mocks.target = null
    mocks.bots = [bot("b1", "mac1"), bot("b2", "mac1")]
    mocks.machines = [{ id: "mac1", displayName: "My Mac", hostname: "mac", status: "online" }]
    mocks.online = new Set(["b1"])
    let registry!: CommunityDbRegistry
    function Harness() {
      const qc = useQueryClient()
      React.useLayoutEffect(() => {
        registry = getCommunityDbRegistry(qc)!
      }, [qc])
      const state = useBotListController()
      return renderBotListView({}, state)
    }
    const view = rtlRender(React.createElement(Harness))
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()

    act(() => {
      registry.runtime.ws.actions.applyBotContextUsage(
        [
          { botId: "b1", contextUsage: { used: 128_420, limit: 272_000 } },
          { botId: "b2", contextUsage: { used: 64_200, limit: 200_000 } },
        ],
        true,
      )
    })
    const indicators = view.container.querySelectorAll('[data-slot="bot-card-context"]')
    expect(indicators).toHaveLength(1)
    expect(indicators[0]).toHaveTextContent("128K / 272K")

    act(() => {
      registry.runtime.ws.actions.applyBotContextUsage([
        { botId: "b1", contextUsage: { used: 192_300, limit: 200_000 } },
      ])
    })
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toHaveTextContent("192K / 200K")

    act(() => {
      registry.runtime.ws.actions.applyBotContextUsage([{ botId: "b1", contextUsage: null }])
    })
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()

    act(() => {
      registry.runtime.ws.actions.applyBotContextUsage([
        { botId: "b1", contextUsage: { used: 42_500, limit: 272_000 } },
      ])
    })
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toHaveTextContent("42.5K / 272K")

    // Foreground resync snapshot keeps online bot context intact (zero flicker)
    act(() => {
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([
        { botId: "b1", machineId: "mac1", online: true, state: "idle", clones: [] },
      ])
    })
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toHaveTextContent("42.5K / 272K")

    // Runtime snapshot dropping b1 prunes its stale context
    act(() => {
      registry.runtime.ws.actions.applyBotRuntimeSnapshot([])
    })
    expect(view.container.querySelector('[data-slot="bot-card-context"]')).toBeNull()
    view.unmount()
  })

  it("opens Browse bot roles, forwards template picks to Create a bot, and gates at capacity", () => {
    mocks.target = null
    mocks.bots = []
    mocks.machines = [{ id: "mac1", displayName: "My Mac", hostname: "mac", status: "online" }]
    const captured: { current: BotListController | null } = { current: null }
    function Harness() {
      const state = useBotListController()
      React.useLayoutEffect(() => { captured.current = state })
      return renderBotListView({}, state)
    }
    const view = rtlRender(React.createElement(Harness))
    act(() => { captured.current?.openBrowseRoles?.() })
    expect(captured.current?.rolesOpen).toBe(true)

    act(() => { captured.current?.openCreateWithTemplate?.("design-frontend") })
    expect(captured.current?.rolesOpen).toBe(false)
    expect(captured.current?.createOpen).toBe(true)
    expect(captured.current?.initialCreateTemplateId).toBe("design-frontend")

    act(() => { captured.current?.openCreateWithTemplate?.(null) })
    expect(captured.current?.initialCreateTemplateId).toBeNull()
    view.unmount()

    // Capacity gate redirects both openBrowseRoles and openCreateWithTemplate to billing
    mocks.bots = [bot("b1", "mac1")]
    mocks.planSummary = {
      ...mocks.planSummary,
      limit: 1,
      ownedCount: 1,
      activeCount: 1,
    }
    const cappedView = rtlRender(React.createElement(Harness))
    act(() => { captured.current?.openBrowseRoles?.() })
    expect(captured.current?.billingOpen).toBe(true)
    expect(captured.current?.rolesOpen).toBe(false)

    act(() => { captured.current?.setBillingOpen(false) })
    act(() => { captured.current?.openCreateWithTemplate?.("content-writer") })
    expect(captured.current?.billingOpen).toBe(true)
    expect(captured.current?.createOpen).toBe(false)
    cappedView.unmount()
  })

  it("derives needsAgent fail-closed and opens AgentInstallDialog with the chosen agent id", async () => {
    mocks.target = null
    mocks.bots = []
    mocks.machines = [
      { id: "mac1", displayName: "My Mac", hostname: "mac", status: "online", availableRuntimes: [] },
    ]
    const captured: { current: BotListController | null } = { current: null }
    function Harness() {
      const state = useBotListController()
      React.useLayoutEffect(() => { captured.current = state })
      return renderBotListView({}, state)
    }

    const view = rtlRender(React.createElement(Harness))
    expect(captured.current?.needsAgent).toBe(true)
    act(() => { captured.current?.openInstallAgent?.("claude") })
    expect(captured.current?.installAgentOpen).toBe(true)
    expect(captured.current?.installAgentId).toBe("claude")
    await act(async () => {
      await captured.current?.refreshMachinesForInstall?.()
    })
    view.unmount()

    mocks.machines = [
      { id: "mac1", displayName: "My Mac", hostname: "mac", status: "online", availableRuntimes: undefined },
    ]
    const unhydratedView = rtlRender(React.createElement(Harness))
    expect(captured.current?.needsAgent).toBe(false)
    unhydratedView.unmount()

    mocks.machines = [
      { id: "mac1", displayName: "My Mac", hostname: "mac", status: "offline", availableRuntimes: [] },
    ]
    const offlineView = rtlRender(React.createElement(Harness))
    expect(captured.current?.needsAgent).toBe(false)
    offlineView.unmount()

    mocks.bots = [{ ...bot("b1", "mac1"), presence: "offline" }]
    const filterView = rtlRender(React.createElement(Harness))
    act(() => { captured.current?.setStatusFilter?.("online") })
    expect(captured.current?.statusFilter).toBe("online")
    mocks.bots = [{ ...bot("b1", "mac1"), presence: "online" }]
    filterView.rerender(React.createElement(Harness))
    act(() => { captured.current?.setStatusFilter?.("offline") })
    expect(captured.current?.statusFilter).toBe("offline")
    filterView.unmount()
  })

})
