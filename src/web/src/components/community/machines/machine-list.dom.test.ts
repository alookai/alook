import React from "react"
import { useCommunityNavigationController } from "@/components/community/shell/use-community-navigation-controller"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { renderToString } from "react-dom/server"
import { render as renderNative } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import MeMachinesPage from "@/components/community/machines/me-machines-route"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, waitFor, within } from "@/test/react-dom-harness"
import { renderCommunity as render } from "@/test/community-owner-harness"
import { resetDesktopLocalDaemonForTest } from "@/lib/community/desktop-local-daemon"
import { MACHINE_LIST_HEADING_CLASSES } from "@/components/community/machines/machine-list-skeleton"
import { ApiError } from "@/lib/errors"

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  pathname: "/c/me/machines",
  goBackMobile: vi.fn(),
  query: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  fetchLatestDaemonVersion: vi.fn(),
  machinesLoading: { current: false },
  machinesComplete: { current: undefined as boolean | undefined },
  machinesObserved: { current: undefined as boolean | undefined },
  capacityPending: { current: false },
  machinesError: { current: false },
  machinesErrorCause: { current: undefined as unknown },
  retryMachines: vi.fn(),
  capacity: { current: { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 0, onlineCount: 0 } },
  machines: { current: [] as unknown[] },
  bots: { current: [] as Array<{ id: string; name: string; machineId: string }> },
  botsLoading: { current: false },
  botsError: { current: false },
  botsObserved: { current: true as boolean | undefined },
  botsDataMissing: { current: false },
  tauri: { current: false },
  tauriMobile: { current: false },
  isMobileViewport: { current: false },
  downloadPlatform: { current: "unknown" as "macos" | "windows" | "linux" | "ios" | "android" | "unknown" },
}))

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: mocks.apiFetch,
}))

const alertDialogCloseContext = vi.hoisted(() => ({ current: null as ((open: boolean) => void) | null }))

vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({ open, onOpenChange, children }: React.PropsWithChildren<{ open?: boolean; onOpenChange?: (open: boolean) => void }>) => {
    if (open === false) return null
    alertDialogCloseContext.current = onOpenChange ?? null
    return React.createElement("div", {}, children)
  },
  AlertDialogContent: ({ children }: React.PropsWithChildren) =>
    React.createElement("section", {}, children),
  AlertDialogHeader: ({ children }: React.PropsWithChildren) =>
    React.createElement("header", {}, children),
  AlertDialogTitle: ({ children }: React.PropsWithChildren) =>
    React.createElement("h2", {}, children),
  AlertDialogDescription: ({ children }: React.PropsWithChildren) =>
    React.createElement("p", {}, children),
  AlertDialogFooter: ({ children }: React.PropsWithChildren) =>
    React.createElement("footer", {}, children),
  AlertDialogAction: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.createElement("button", { ...props, "data-kind": "confirm" }, children),
  AlertDialogCancel: ({ children, onClick, ...props }: React.PropsWithChildren<{ onClick?: () => void } & Record<string, unknown>>) =>
    React.createElement("button", {
      ...props,
      "data-kind": "cancel",
      onClick: () => {
        onClick?.()
        alertDialogCloseContext.current?.(false)
      },
    }, children),
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...await importOriginal<typeof import("@alook/shared/mode")>(),
  isTauri: () => mocks.tauri.current,
  isDesktop: () => mocks.tauri.current && !mocks.tauriMobile.current,
  isMobile: () => mocks.tauri.current && mocks.tauriMobile.current,
}))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mocks.isMobileViewport.current,
  useBreakpoint: () => (mocks.isMobileViewport.current ? "mobile" : "desktop"),
}))
vi.mock("@/hooks/use-download-environment", () => ({
  useDownloadEnvironment: () => ({ platform: mocks.downloadPlatform.current, architecture: "unknown" }),
}))
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, render: renderEl, nativeButton: _nativeButton, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    React.isValidElement(renderEl)
      ? React.cloneElement(renderEl as React.ReactElement<Record<string, unknown>>, props, children)
      : React.createElement("button", props, children),
}))
vi.mock("@/components/ui/card", () => ({ Card: () => null }))
vi.mock("@/components/ui/skeleton", () => ({
  Skeleton: (props: Record<string, unknown>) => React.createElement("skeleton-row", props),
}))
vi.mock("./machine-card", async () => {
  const { getUpgradableRuntimeIds } = await import("@/lib/community/bots/runtime-updates")
  return {
    MachineCard: ({
      machine,
      onDelete,
      onStop,
      stopping,
      onRefresh,
      refreshing,
      onUpdate,
      updating,
      latestRuntimeVersions,
      onTriggerMachineRuntimeUpdates,
      suppressEmptyRuntimeNotice,
      isLocalMachine,
      onBotApproved,
    }: {
      machine: Parameters<typeof getUpgradableRuntimeIds>[0]
      onDelete?: () => void
      onStop?: () => void
      stopping?: boolean
      onRefresh?: () => void
      refreshing?: boolean
      onUpdate?: () => void
      updating?: boolean
      latestRuntimeVersions?: Readonly<Record<string, string | null>>
      onTriggerMachineRuntimeUpdates?: (machineId: string, runtimeIds: readonly string[]) => unknown
      suppressEmptyRuntimeNotice?: boolean
      isLocalMachine?: boolean
      onBotApproved?: () => void
    }) => {
      const upgradableIds = getUpgradableRuntimeIds(machine, latestRuntimeVersions)
      return React.createElement(
        "div",
        {
          "data-testid": `machine-row-${machine.id}`,
          "data-status": machine.status,
          "data-updating": updating ? "true" : "false",
          "data-suppress-empty-notice": suppressEmptyRuntimeNotice ? "true" : "false",
          "data-local-machine": isLocalMachine ? "true" : "false",
        },
        onDelete ? React.createElement("button", { onClick: onDelete }, "Delete machine") : null,
        onStop ? React.createElement("button", { onClick: onStop, disabled: stopping || refreshing || updating }, "Stop") : null,
        onRefresh ? React.createElement("button", { onClick: onRefresh, disabled: stopping || refreshing || updating }, "Refresh") : null,
        onUpdate || updating ? React.createElement("button", { onClick: updating ? undefined : onUpdate, disabled: updating || refreshing || stopping }, updating ? "Updating…" : "Update") : null,
        upgradableIds.length > 0 && onTriggerMachineRuntimeUpdates
          ? React.createElement(
              "button",
              { onClick: () => void onTriggerMachineRuntimeUpdates(machine.id, upgradableIds) },
              upgradableIds.length === 1 ? "Update agent" : `Update ${upgradableIds.length} agents`,
            )
          : null,
        onBotApproved
          ? React.createElement("span", {
            "data-testid": `bot-approved-${machine.id}`,
            onClick: onBotApproved,
          })
          : null,
      )
    },
    MachineCardFrame: ({ children }: React.PropsWithChildren) =>
      React.createElement("machine-card-frame", {}, children),
  }
})
vi.mock("./machine-refresh-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./machine-refresh-dialog")>()
  return {
    ...actual,
    MachineRefreshDialog: ({
      machine,
      onOpenChange,
      onConfirm,
    }: {
      machine: unknown
      onOpenChange: (open: boolean) => void
      onConfirm: (machine: unknown) => void
    }) => (machine
      ? React.createElement(
        "div",
        {},
        React.createElement("button", { onClick: () => onOpenChange(false) }, "Cancel refresh"),
        React.createElement("button", { onClick: () => onConfirm(machine) }, "Confirm refresh"),
      )
      : null),
  }
})
vi.mock("./pair-machine-sheet", () => ({ PairMachineSheet: ({ open, onLimitReached }: { open: boolean; onLimitReached: () => void }) => open ? React.createElement("button", { "data-testid": "test-pair-sheet", onClick: onLimitReached }, "Simulate server limit") : null }))
vi.mock("@/hooks/community/use-machines", async (importOriginal) => ({ ...await importOriginal<typeof import("@/hooks/community/use-machines")>(),
  machinesQueryFn: mocks.query,
  useMachines: () => ({
    machines: mocks.machines.current,
    isLoading: mocks.machinesLoading.current,
    isPending: mocks.machinesLoading.current,
    isError: mocks.machinesError.current,
    error: mocks.machinesErrorCause.current,
    isFetching: false,
    capacityPending: mocks.capacityPending.current,
    refetch: mocks.retryMachines,
    data: mocks.machinesError.current
      ? undefined
      : {
          machineCapacity: mocks.capacityPending.current ? undefined : mocks.capacity.current,
          ...(mocks.machinesComplete.current !== undefined ? { complete: mocks.machinesComplete.current } : {}),
          ...(mocks.machinesObserved.current !== undefined ? { observed: mocks.machinesObserved.current } : {}),
        },
  }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mocks.bots.current,
    isPending: mocks.botsLoading.current,
    isError: mocks.botsError.current,
    data: mocks.botsDataMissing.current || mocks.botsLoading.current || mocks.botsError.current
      ? undefined
      : { bots: mocks.bots.current, observed: mocks.botsObserved.current },
  }),
}))
vi.mock("@/hooks/community/use-billing", () => ({ useBilling: () => ({ data: undefined, isPending: true, refresh: vi.fn() }) }))
vi.mock("@/stores/community", async (importOriginal) => ({ ...await importOriginal<typeof import("@/stores/community")>(),
  useUiHandlers: () => ({ goBackMobile: mocks.goBackMobile }),
}))
vi.mock("@/lib/api/config", () => ({
  fetchLatestDaemonVersion: mocks.fetchLatestDaemonVersion,
}))
vi.mock("@/lib/utils", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/utils")>(), getAppMode: () => "production" }))

import type { CommunityMachineSummary } from "@alook/shared"
import * as analyticsFoundation from "@/lib/analytics-foundation"
import { clearAccountLocalStorage } from "@/lib/community/account-local-storage"
import { isDesktopOnboardingCompleted } from "@/lib/community/desktop-onboarding"
import { isWebDesktopDownloadPromptDismissed } from "@/lib/community/web-desktop-download-prompt"
import { tid } from "@/lib/community/testids"
import {
  canUpdateMachine,
  MachineList,
  MachineListSkeleton,
  MachineUpdateDialog,
} from "./machine-list"

function machine(overrides: Partial<CommunityMachineSummary> = {}): CommunityMachineSummary {
  return {
    id: "machine-1",
    hostname: "Studio Mac",
    status: "online",
    daemonVersion: "0.1.7",
    availableRuntimes: [],
    ...overrides,
  } as CommunityMachineSummary
}

function withExactClass(container: HTMLElement, className: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("*"))
    .filter((node) => node.className === className)
}

function resetMachineMocks(latestVersion = "0.1.8") {
  mocks.capacity.current = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 0, onlineCount: 0 }
  mocks.apiFetch.mockReset()
  mocks.query.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.fetchLatestDaemonVersion.mockReset()
  mocks.fetchLatestDaemonVersion.mockResolvedValue({ version: latestVersion, package: "@alook/daemon" })
  mocks.capacityPending.current = false
  mocks.machinesLoading.current = false
  mocks.machinesComplete.current = undefined
  mocks.machinesObserved.current = undefined
  mocks.machinesError.current = false
  mocks.machinesErrorCause.current = undefined
  mocks.machines.current = []
  mocks.bots.current = []
  mocks.botsLoading.current = false
  mocks.botsError.current = false
  mocks.botsObserved.current = true
  mocks.botsDataMissing.current = false
  mocks.tauri.current = false
}

function createOwnedElement(
  owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>,
  child: React.ReactElement = React.createElement(MachineList),
) {
  return React.createElement(
    CommunityTestProvider,
    { client: owner.client, registry: owner.registry, retainOwner: true },
    child,
  )
}

function renderOwnedMachineList(owner: Awaited<ReturnType<typeof createCommunityQueryOwner>>) {
  return renderNative(createOwnedElement(owner))
}

async function confirmMachineUpdate(view: ReturnType<typeof render>) {
  fireEvent.click(await view.findByRole("button", { name: "Update" }))
  fireEvent.click(view.getByTestId(tid.machineUpdateConfirm))
}

function confirmMachineStop(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole("button", { name: "Stop" }))
  fireEvent.click(view.getByRole("button", { name: "Disconnect" }))
}

function confirmMachineRefresh(view: ReturnType<typeof render>) {
  fireEvent.click(view.getByRole("button", { name: "Refresh" }))
  fireEvent.click(view.getByRole("button", { name: "Confirm refresh" }))
}

describe("SSR mobile Back footprint", () => {
  it("keeps reconnect and URL cleanup dormant until the target is committed", () => {
    resetMachineMocks()
    mocks.machines.current = [machine()]
    mocks.replace.mockClear()
    const node = (routeCommitted: boolean) => React.createElement(CommunityModuleRouteContext, {value: {href: "/c/me/machines?reconnect=machine-1&keep=1", routeCommitted}}, React.createElement(MeMachinesPage))
    const view = render(node(false))
    expect(view.queryByTestId("test-pair-sheet")).toBeNull()
    expect(mocks.replace).not.toHaveBeenCalled()
    view.rerender(node(true))
    expect(view.getByTestId("test-pair-sheet")).toBeVisible()
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/machines?keep=1")
  })

  it.each([false, true])("keeps the existing mobile header through hydrate with loading=%s", async loading => {
    resetMachineMocks()
    mocks.machinesLoading.current = loading
    mocks.fetchLatestDaemonVersion.mockResolvedValue(null)
    mocks.goBackMobile.mockClear()
    const owner = await createCommunityQueryOwner()
    const node = createOwnedElement(owner, React.createElement(MeMachinesPage))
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
      view = renderNative(node, { container, hydrate: true })
      await act(async () => { await Promise.resolve() })
      expect(container.querySelector("header")).toBe(header)
      if (!loading) {
        fireEvent.click(header!.querySelector('[aria-label="Back"]')!)
        expect(mocks.goBackMobile).toHaveBeenCalledOnce()
      }
    } finally { view?.unmount(); container.remove(); owner.client.clear() }
  })
})

describe("machine daemon update UI", () => {
  beforeEach(() => {
    resetDesktopLocalDaemonForTest()
    resetMachineMocks()
  })

  it("publishes a pending View plan click through the latest navigation owner", () => {
    mocks.pathname = "/c/channels/source/channel"
    mocks.machines.current = [machine({status: "offline"})]
    mocks.capacity.current = {plan: {id: "free", displayName: "Free"}, isFounder: false, limit: 1, ownedCount: 1, onlineCount: 0}
    const frame = {...normalizeCommunityHref(mocks.pathname), revision: 0}
    let navigation!: ReturnType<typeof useCommunityNavigationController>
    function Scenario() {
      const currentNavigation = useCommunityNavigationController(frame)
      React.useLayoutEffect(() => { navigation = currentNavigation }, [currentNavigation])
      return React.createElement(CommunityRouteContext, {value: {frame, navigation: currentNavigation, breakpoint: "desktop", ownerDeleteRouteScope: undefined}},
        React.createElement(CommunityModuleRouteContext, {value: {href: currentNavigation.pendingHref ?? "/c/me/machines?keep=1", routeCommitted: false}}, React.createElement(MachineList)))
    }
    const view = render(React.createElement(Scenario))
    act(() => navigation.pushImmediate("/c/me/machines?keep=1"))
    const oldIntent = navigation.captureIntent()
    fireEvent.click(view.getByRole("button", {name: "Connect machine"}))
    fireEvent.click(within(view.getByTestId("machine-limit-modal")).getByRole("button", {name: "Upgrade plan"}))
    expect(navigation.pendingHref).toBe("/c/me/machines?keep=1&settings=billing")
    expect(oldIntent()).toBe(false)
  })

  it("cancels Disconnect without sending a command", () => {
    mocks.machines.current = [machine()]
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Stop" }))
    expect(view.getByText("Disconnect Studio Mac?")).toBeInTheDocument()
    fireEvent.click(view.getByRole("button", { name: "Cancel" }))
    expect(view.queryByText("Disconnect Studio Mac?")).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("dispatches Stop once while pending and waits for observed offline status", async () => {
    mocks.machines.current = [machine()]
    let finish!: (value: unknown) => void
    mocks.apiFetch.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const view = render(React.createElement(MachineList))
    confirmMachineStop(view)
    fireEvent.click(view.getByRole("button", { name: "Stop" }))
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/machines/machine-1/stop", expect.objectContaining({ method: "POST" }))
    expect(view.getByRole("button", { name: "Stop" })).toBeDisabled()
    await act(async () => { finish({ dispatched: true }) })
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Disconnect requested"))
    expect(view.getByTestId("machine-row-machine-1")).toHaveAttribute("data-status", "online")
    expect(view.getByRole("button", { name: "Stop" })).toBeEnabled()
    mocks.machines.current = [machine({ status: "offline" })]
    view.rerender(React.createElement(MachineList))
    expect(view.getByTestId("machine-row-machine-1")).toHaveAttribute("data-status", "offline")
    expect(view.queryByRole("button", { name: "Stop" })).toBeNull()
  })

  it.each(["update this daemon before remote Stop is available", "could not deliver the daemon stop command"])("keeps machine state and permits retry after %s", async message => {
    mocks.machines.current = [machine()]
    mocks.apiFetch.mockRejectedValueOnce(new ApiError(message, 400)).mockResolvedValueOnce({ dispatched: true })
    const view = render(React.createElement(MachineList))
    confirmMachineStop(view)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't disconnect this machine"))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(view.getByTestId("machine-row-machine-1")).toHaveAttribute("data-status", "online")
    confirmMachineStop(view)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Disconnect requested"))
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
  })

  it("cancels Refresh without sending a command", () => {
    mocks.machines.current = [machine()]
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Refresh" }))
    fireEvent.click(view.getByRole("button", { name: "Cancel refresh" }))
    expect(view.queryByRole("button", { name: "Confirm refresh" })).toBeNull()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("dispatches Refresh once without a body and releases pending on delivery alone", async () => {
    mocks.machines.current = [machine()]
    let finish!: (value: unknown) => void
    mocks.apiFetch.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const view = render(React.createElement(MachineList))
    confirmMachineRefresh(view)
    fireEvent.click(view.getByRole("button", { name: "Refresh" }))
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/machines/machine-1/refresh", expect.objectContaining({ method: "POST" }))
    expect(mocks.apiFetch.mock.calls[0][1].body).toBeUndefined()
    expect(view.getByRole("button", { name: "Refresh" })).toBeDisabled()
    expect(view.getByRole("button", { name: "Stop" })).toBeDisabled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    await act(async () => { finish({ dispatched: true }) })
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith("Restart requested"))
    expect(view.getByRole("button", { name: "Refresh" })).toBeEnabled()
    expect(view.getByTestId("machine-row-machine-1")).toHaveAttribute("data-status", "online")
  })

  it("allows Refresh retry after delivery failure without claiming a restart", async () => {
    mocks.machines.current = [machine()]
    mocks.apiFetch
      .mockRejectedValueOnce(new ApiError("could not deliver the daemon refresh command", 400))
      .mockResolvedValueOnce({ dispatched: true })
    const view = render(React.createElement(MachineList))
    confirmMachineRefresh(view)
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't restart this machine"))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    confirmMachineRefresh(view)
    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Restart requested"))
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
  })

  it("does not show a Refresh receipt after leaving the view", async () => {
    mocks.machines.current = [machine()]
    let finish!: (value: unknown) => void
    mocks.apiFetch.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const view = render(React.createElement(MachineList))
    confirmMachineRefresh(view)
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    view.unmount()
    await act(async () => { finish({ dispatched: true }) })
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("shows Retry when the list is unknown rather than claiming no machines exist", () => {
    mocks.machinesError.current = true
    const view = render(React.createElement(MachineList))
    expect(view.container.textContent).not.toContain("No machines yet")
    fireEvent.click(view.getByRole("button", { name: "Retry" }))
    expect(mocks.retryMachines).toHaveBeenCalledOnce()
  })

  it("blocks adding at the owned cap even when every machine is offline", async () => {
    mocks.machines.current = [machine({ status: "offline" })]
    mocks.capacity.current = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 1, onlineCount: 0 }
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    expect(await view.findByText("Need more than 1 machine?")).toBeInTheDocument()
    expect(view.queryByTestId("test-pair-sheet")).not.toBeInTheDocument()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    window.history.replaceState(null, "", "/c/me/machines?keep=1")
    fireEvent.click(within(view.getByTestId("machine-limit-modal")).getByRole("button", { name: "Upgrade plan" }))
    expect(window.location.search).toBe("?keep=1&settings=billing")
  })

  it("waits for the initial allowance before the Connect action becomes available", () => {
    mocks.machines.current = [machine()]
    mocks.capacity.current = { plan: { id: "house", displayName: "House" }, isFounder: false, limit: 2, ownedCount: 1, onlineCount: 1 }
    mocks.capacityPending.current = true
    const view = render(React.createElement(MachineList))
    const action = view.getByRole("button", { name: "Connect machine" })
    expect(action).toBeDisabled()
    fireEvent.click(action)
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(view.queryByTestId("test-pair-sheet")).not.toBeInTheDocument()
    mocks.capacityPending.current = false
    view.rerender(React.createElement(MachineList))
    expect(action).toBeEnabled()
    fireEvent.click(action)
    expect(view.getByTestId("test-pair-sheet")).toBeInTheDocument()
  })

  it("opens pairing when there is room", () => {
    mocks.machines.current = [machine()]
    mocks.capacity.current = { plan: { id: "house", displayName: "House" }, isFounder: false, limit: 2, ownedCount: 1, onlineCount: 1 }
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    expect(view.getByTestId("test-pair-sheet")).toBeInTheDocument()
    expect(view.queryByTestId("machine-limit-modal")).not.toBeInTheDocument()
  })

  it("refreshes the allowance before showing a server rejection", async () => {
    mocks.machines.current = [machine()]
    mocks.capacity.current = { plan: { id: "studio", displayName: "Studio" }, isFounder: false, limit: 5, ownedCount: 1, onlineCount: 1 }
    mocks.query.mockImplementation(async () => {
      mocks.capacity.current = { ...mocks.capacity.current, limit: 5, ownedCount: 5 }
      return { machines: mocks.machines.current, machineCapacity: mocks.capacity.current }
    })
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    fireEvent.click(view.getByText("Simulate server limit"))
    expect(await view.findByText("Need more than 5 machines?")).toBeInTheDocument()
    expect(view.getByText(/all 5 machine slots \(online and offline\) on the Studio plan/)).toBeInTheDocument()
    expect(mocks.query).toHaveBeenCalledOnce()
    expect(view.queryByTestId("test-pair-sheet")).not.toBeInTheDocument()
  })

  it("keeps a failed allowance refresh out of the limit dialog", async () => {
    mocks.machines.current = [machine()]
    mocks.capacity.current = { plan: { id: "house", displayName: "House" }, isFounder: false, limit: 2, ownedCount: 1, onlineCount: 1 }
    mocks.query.mockRejectedValueOnce(new Error("unavailable"))
    const view = render(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    fireEvent.click(view.getByText("Simulate server limit"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't refresh your machine allowance."))
    expect(view.queryByTestId("machine-limit-modal")).not.toBeInTheDocument()

    mocks.toastError.mockClear()
    mocks.query.mockRejectedValueOnce(
      new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/machines", {
        kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false,
      }),
    )
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    fireEvent.click(view.getByText("Simulate server limit"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't connect. Try another network."))

    mocks.toastError.mockClear()
    mocks.capacity.current = null as unknown as typeof mocks.capacity.current
    mocks.machinesErrorCause.current = new ApiError("Request timed out.", 0, undefined, "/api/community/machines", {
      kind: "timeout", code: "timeout", retryable: true, isJson: false,
    })
    view.rerender(React.createElement(MachineList))
    fireEvent.click(view.getByRole("button", { name: "Connect machine" }))
    expect(mocks.toastError).toHaveBeenCalledWith("Request timed out.")
  })

  it("renders the minimal empty state on Web with Connect a machine and Download Desktop app when no machines exist", () => {
    mocks.machines.current = []
    mocks.tauri.current = false
    const renderer = render(React.createElement(MachineList))

    expect(renderer.getByTestId(tid.machinesWebEmptyState)).toBeInTheDocument()
    expect(renderer.getByRole("heading", { name: "No machines yet" })).toBeInTheDocument()
    expect(renderer.getByTestId(tid.machinePairOpen)).toBeInTheDocument()
    expect(renderer.getByTestId(tid.machineEmptyDownloadDesktop)).toHaveAttribute("href", "/download")
  })

  it("hides Download Desktop app in the empty state inside Tauri Desktop and switches cleanly to machine cards on 0 -> 1", () => {
    mocks.machines.current = []
    mocks.tauri.current = true
    mocks.tauriMobile.current = false
    mocks.isMobileViewport.current = false
    mocks.downloadPlatform.current = "macos"
    const renderer = render(React.createElement(MachineList))

    expect(renderer.getByTestId(tid.machinesWebEmptyState)).toBeInTheDocument()
    expect(renderer.getByTestId(tid.machinePairOpen)).toBeInTheDocument()
    expect(renderer.queryByTestId(tid.machineEmptyDownloadDesktop)).toBeNull()

    mocks.machines.current = [machine()]
    renderer.rerender(React.createElement(MachineList))

    expect(renderer.queryByTestId(tid.machinesWebEmptyState)).toBeNull()
    expect(renderer.getByTestId("machine-row-machine-1")).toBeInTheDocument()
  })

  it("shows mobile computer-first empty state with navigator.share, clipboard fallback, and Tauri mobile support", async () => {
    mocks.machines.current = []
    mocks.tauri.current = true
    mocks.tauriMobile.current = true
    mocks.isMobileViewport.current = true
    mocks.downloadPlatform.current = "ios"

    const share = vi.fn<() => Promise<void>>()
    const writeText = vi.fn(async () => {})
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    vi.stubGlobal("navigator", {
      ...navigator,
      share,
      clipboard: { writeText },
    })

    const renderer = render(React.createElement(MachineList))
    try {
      expect(renderer.getByRole("heading", { name: "Connect a computer" })).toBeInTheDocument()
      expect(renderer.getByText("Run bots on your computer, chat here.")).toBeInTheDocument()
      expect(renderer.queryByText("alook.ai/download")).toBeNull()
      const shareBtn = renderer.getByTestId(tid.machineMobileShareLink)
      expect(shareBtn).toHaveTextContent("Send link to computer")
      expect(renderer.getByTestId(tid.machinePairOpen)).toHaveTextContent("I have a machine nearby")

      // User cancels native share -> silent no-op (no toast, no clipboard, no analytics).
      share.mockRejectedValueOnce(new DOMException("Cancelled", "AbortError"))
      fireEvent.click(shareBtn)
      await waitFor(() => expect(share).toHaveBeenCalledTimes(1))
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(mocks.toastError).not.toHaveBeenCalled()
      expect(writeText).not.toHaveBeenCalled()
      expect(trackSpy).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "machine_pair.mobile" }),
      )

      // Non-abort share error -> clipboard fallback with inline confirmation and copy analytics.
      share.mockRejectedValueOnce(new Error("Share unavailable"))
      fireEvent.click(shareBtn)
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith("https://alook.ai/download")
        expect(shareBtn).toHaveTextContent("Link copied")
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Desktop link copied")
      })
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "interaction",
        name: "machine_pair.mobile",
        surface: "machines_empty",
        target: "desktop_link_copy",
      })

      // Successful native share -> shared confirmation and share analytics.
      share.mockResolvedValueOnce(undefined)
      fireEvent.click(shareBtn)
      await waitFor(() => {
        expect(shareBtn).toHaveTextContent("Link shared")
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Desktop link shared")
      })
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "interaction",
        name: "machine_pair.mobile",
        surface: "machines_empty",
        target: "desktop_link_share",
      })

      // Share + clipboard both failing emits localized error toast.
      share.mockRejectedValueOnce(new Error("share failed"))
      writeText.mockRejectedValueOnce(new Error("clipboard denied"))
      fireEvent.click(shareBtn)
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't copy link"))

      // Clicking "I have a machine nearby" tracks the mobile expand funnel step.
      fireEvent.click(renderer.getByTestId(tid.machinePairOpen))
      expect(trackSpy).toHaveBeenLastCalledWith({
        kind: "interaction",
        name: "machine_pair.mobile",
        surface: "machines_empty",
        target: "computer_nearby",
      })
    } finally {
      trackSpy.mockRestore()
      mocks.tauri.current = false
      mocks.tauriMobile.current = false
      mocks.isMobileViewport.current = false
      mocks.downloadPlatform.current = "unknown"
      vi.unstubAllGlobals()
    }
  })

  it("loads Community update eligibility from the daemon package endpoint", async () => {
    render(React.createElement(MachineList))

    await waitFor(() => expect(mocks.fetchLatestDaemonVersion).toHaveBeenCalledOnce())
  })

  it("keeps the loaded page header, action, card group, and scroll owner while loading", async () => {
    mocks.machinesLoading.current = true
    const renderer = render(React.createElement(MachineList))
    await act(async () => {
      await mocks.fetchLatestDaemonVersion.mock.results[0]?.value
    })

    expect(renderer.container.querySelector('[data-slot="scroll-area-viewport"]'))
      .toHaveClass("overflow-y-auto", "scrollbar-none")
    expect(renderer.container.querySelector('[data-slot="scroll-area-content"]'))
      .toHaveClass("flex", "flex-col", "gap-6", "p-6")
    expect(renderer.container.querySelector('[data-slot="community-machines-heading"]')?.className)
      .toBe(MACHINE_LIST_HEADING_CLASSES.header)
    expect(renderer.container.querySelector('[data-slot="community-machines-heading-copy"]')?.className)
      .toBe(MACHINE_LIST_HEADING_CLASSES.copy)
    expect(renderer.container.querySelector('[data-slot="community-machines-heading-action"]')?.className)
      .toBe(MACHINE_LIST_HEADING_CLASSES.action)
    expect(withExactClass(renderer.container, "flex flex-col gap-3")).toHaveLength(1)
    expect(withExactClass(renderer.container, "h-8 w-36 rounded-md")).toHaveLength(1)
  })

  it("uses the same responsive header footprint after Machines load", async () => {
    mocks.machines.current = [machine()]
    const renderer = render(React.createElement(MachineList))

    const heading = renderer.container.querySelector('[data-slot="community-machines-heading"]')!
    expect(heading.className).toBe(MACHINE_LIST_HEADING_CLASSES.header)
    expect(renderer.container.querySelector('[data-slot="community-machines-heading-copy"]')?.className)
      .toBe(MACHINE_LIST_HEADING_CLASSES.copy)
    expect(renderer.container.querySelector('[data-slot="community-machines-heading-action"]')?.className)
      .toBe(MACHINE_LIST_HEADING_CLASSES.action)
    expect(renderer.getByTestId(tid.machinePairOpen).className).toBe("")
    const mobileBtn = renderer.getByTestId(tid.machineMobileSignInOpen)
    expect(mobileBtn).toHaveClass("size-8", "alook-icon-touch", "@[540px]:w-auto")
  })

  it("turns a loading Back request into an inert skeleton slot", () => {
    const renderer = render(
      React.createElement<NonNullable<Parameters<typeof MachineListSkeleton>[0]>>(
        MachineListSkeleton,
        { onBack: vi.fn() },
      ),
    )

    expect(renderer.container.querySelectorAll('[data-slot="loading-back-placeholder"]'))
      .toHaveLength(1)
    expect(renderer.queryAllByRole("button", { name: "Back" })).toHaveLength(0)
  })

  it("allows every remote controller mode and hides Update only in dev", () => {
    for (const mode of ["production", "app", "desktop", "mobile"] as const) {
      expect(canUpdateMachine(machine(), "0.1.8", mode)).toBe(true)
    }
    expect(canUpdateMachine(machine(), "0.1.8", "dev")).toBe(false)
  })

  it("requires an online, outdated, supported daemon with a valid latest version", () => {
    expect(canUpdateMachine(machine({ status: "offline" }), "0.1.8", "production")).toBe(false)
    expect(canUpdateMachine(machine({ daemonVersion: "0.1.8" }), "0.1.8", "production")).toBe(false)
    expect(canUpdateMachine(machine({ daemonVersion: "0.1.6" }), "0.1.8", "production")).toBe(false)
    expect(canUpdateMachine(machine({ daemonVersion: "invalid" }), "0.1.8", "production")).toBe(false)
    expect(canUpdateMachine(machine(), "invalid", "production")).toBe(false)
  })

  it("cancels without dispatch and confirms exactly once", async () => {
    const onOpenChange = vi.fn()
    mocks.apiFetch.mockResolvedValue({ dispatched: true })
    const onConfirm = vi.fn()
    const target = machine()
    const renderer = render(React.createElement(MachineUpdateDialog, {
      machine: target,
      onOpenChange,
      onConfirm,
    }))

    const cancel = renderer.container.querySelector('[data-kind="cancel"]')!
    const confirm = renderer.container.querySelector('[data-kind="confirm"]')!
    fireEvent.click(cancel)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onConfirm).not.toHaveBeenCalled()
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    fireEvent.click(confirm)
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce())
    expect(onConfirm).toHaveBeenCalledWith(target)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it.each(["success", "error", "retired"] as const)("runs the real update command with a %s receipt", async (outcome) => {
    mocks.machines.current = [machine()]
    let finish!: (value: unknown) => void
    let fail!: (error: Error) => void
    mocks.apiFetch.mockReturnValue(new Promise((resolve, reject) => { finish = resolve; fail = reject }))
    const view = render(React.createElement(MachineList))
    await confirmMachineUpdate(view)
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledOnce())
    expect(mocks.apiFetch).toHaveBeenCalledWith("/api/community/machines/machine-1/update", expect.objectContaining({ method: "POST" }))
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    if (outcome === "retired") view.unmount()
    await act(async () => {
      if (outcome === "error") fail(new ApiError("Machine is offline", 409))
      else finish({ dispatched: true })
    })
    if (outcome === "success") {
      await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith("Update requested — the machine will restart and reconnect"))
      expect(mocks.toastError).not.toHaveBeenCalled()
    } else if (outcome === "error") {
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Couldn't start the update"))
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
    } else {
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(mocks.toastError).not.toHaveBeenCalled()
    }
  })

  it("fetches runtime latest-versions for manual-only online machines on /c/me/machines", async () => {
    mocks.fetchLatestDaemonVersion.mockResolvedValue({ version: "0.1.95", package: "@alook/daemon" })
    mocks.machines.current = [
      machine({
        id: "m-brew-only",
        displayName: "Homebrew Mac",
        status: "online",
        availableRuntimes: [
          { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
          { id: "pi", version: "2.3.0", status: "healthy", installMethod: "npm", updateCapability: "manual" },
        ],
      }),
    ]
    const owner = await createCommunityQueryOwner()
    mocks.apiFetch.mockResolvedValue({
      versions: { opencode: "1.3.1", pi: "2.4.0" },
      fetchedAt: "2026-12-14T10:00:00.000Z",
    })

    renderOwnedMachineList(owner)

    await waitFor(() =>
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/runtimes/latest-versions",
        expect.any(Object),
      ),
    )
  })

  it("dispatches one-click batch agent updates from the machine card and omits the button for manual-only machines", async () => {
    mocks.fetchLatestDaemonVersion.mockResolvedValue({ version: "0.1.95", package: "@alook/daemon" })
    mocks.machines.current = [
      machine({
        id: "m-upgradable",
        displayName: "Work MacBook",
        status: "online",
        availableRuntimes: [
          { id: "claude", version: "1.0.2", status: "healthy", installMethod: "native", updateCapability: "supported" },
          { id: "codex-cli", version: "0.126.0", status: "healthy", installMethod: "npm", updateCapability: "supported" },
          { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
        ],
      }),
      machine({
        id: "m-manual",
        displayName: "Brew Only Mac",
        status: "online",
        availableRuntimes: [
          { id: "opencode", version: "1.2.0", status: "healthy", installMethod: "brew", updateCapability: "manual" },
        ],
      }),
    ]
    mocks.apiFetch.mockImplementation(async (url: string) => {
      if (url === "/api/community/runtimes/latest-versions") {
        return {
          versions: { claude: "1.0.5", "codex-cli": "0.130.0", opencode: "1.3.1" },
          fetchedAt: "2026-12-14T10:00:00.000Z",
        }
      }
      return { dispatched: true }
    })

    const owner = await createCommunityQueryOwner()
    const view = renderOwnedMachineList(owner)

    const updateBtn = await view.findByRole("button", { name: "Update 2 agents" })
    const manualRow = view.getByTestId("machine-row-m-manual")
    expect(manualRow.textContent).not.toMatch(/Update .*agent/)

    fireEvent.click(updateBtn)

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledOnce())
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/m-upgradable/runtimes/claude/update",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.apiFetch).toHaveBeenCalledWith(
      "/api/community/machines/m-upgradable/runtimes/codex-cli/update",
      expect.objectContaining({ method: "POST" }),
    )
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "Update requested for 2 agents — versions refresh once installed.",
    )
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("latches Desktop and Web onboarding completion before clearing machines on delete", async () => {
    clearAccountLocalStorage()
    localStorage.clear()
    mocks.fetchLatestDaemonVersion.mockResolvedValue({ version: "0.1.95", package: "@alook/daemon" })
    mocks.machines.current = [machine({ id: "m-delete-1", hostname: "MacBook Pro" })]
    mocks.apiFetch.mockResolvedValue(undefined)

    const owner = await createCommunityQueryOwner()
    const accountId = owner.registry.accountId!
    expect(isDesktopOnboardingCompleted(accountId)).toBe(false)
    expect(isWebDesktopDownloadPromptDismissed(accountId)).toBe(false)

    const view = renderOwnedMachineList(owner)

    fireEvent.click(view.getByRole("button", { name: "Delete machine" }))
    fireEvent.click(view.getByRole("button", { name: "Delete" }))

    await waitFor(() =>
      expect(mocks.apiFetch).toHaveBeenCalledWith(
        "/api/community/machines/m-delete-1",
        expect.objectContaining({ method: "DELETE" }),
      ),
    )
    await waitFor(() => {
      expect(isDesktopOnboardingCompleted(accountId)).toBe(true)
      expect(isWebDesktopDownloadPromptDismissed(accountId)).toBe(true)
    })
    clearAccountLocalStorage()
    localStorage.clear()
  })

  it("shows localized error toasts when machine delete fails with MACHINE_HAS_BOTS or an unknown error", async () => {
    mocks.fetchLatestDaemonVersion.mockResolvedValue({ version: "0.1.95", package: "@alook/daemon" })
    mocks.machines.current = [machine({ id: "m-del-err", hostname: "MacBook Pro" })]

    const owner = await createCommunityQueryOwner()
    const view = renderOwnedMachineList(owner)

    mocks.apiFetch.mockRejectedValueOnce(
      new ApiError("has bots", 409, undefined, undefined, { code: "MACHINE_HAS_BOTS" }),
    )
    fireEvent.click(view.getByRole("button", { name: "Delete machine" }))
    fireEvent.click(view.getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "This machine now has bots on it — delete or move them first",
      ),
    )

    mocks.apiFetch.mockRejectedValueOnce(null)
    fireEvent.click(view.getByRole("button", { name: "Delete machine" }))
    fireEvent.click(view.getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Couldn't delete the machine"),
    )
  })

  it("tracks desktop_download_clicked with surface=machines_empty on empty-state Download Desktop app click", async () => {
    const analytics = await import("@/lib/analytics")
    const spy = vi.spyOn(analytics, "trackDesktopDownloadClicked").mockImplementation(() => {})
    try {
      const view = render(React.createElement(MachineList))
      const link = view.getByTestId(tid.machineEmptyDownloadDesktop)
      link.addEventListener("click", (event) => event.preventDefault())
      fireEvent.click(link)
      expect(spy).toHaveBeenCalledExactlyOnceWith({
        surface: "machines_empty",
        platform: "unknown",
        delivery: "download_page",
      })
    } finally {
      spy.mockRestore()
    }
  })

  it("tracks in-flight update state across navigation, syncs with Rail store, handles WS-before-POST-200 failure, and surfaces timeout copy", async () => {
    const {
      beginMachineUpdates,
      clearMachineUpdates,
      getMachineUpdateSnapshot,
      handleMachineUpdateStatus,
    } = await import("@/lib/community/ws/machine-update-status-events")
    mocks.apiFetch.mockResolvedValue({ dispatched: true })
    mocks.machines.current = [machine({ id: "machine-u1", daemonVersion: "0.1.7" })]

    const owner = await createCommunityQueryOwner()
    try {
      const mount = () => renderOwnedMachineList(owner)

      // 1. Rail-started update immediately locks MachineCard (P1-7).
      const railReq = beginMachineUpdates(owner.client, [{ id: "machine-u1", daemonVersion: "0.1.7" }])
      let view = mount()
      expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "true")
      expect(view.getByRole("button", { name: "Updating…" })).toBeDisabled()

      // 2. Navigating away (unmount) and returning preserves Updating… state on QueryClient (P1-7).
      view.unmount()
      view = mount()
      expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "true")
      clearMachineUpdates(owner.client, { requestId: railReq })
      await waitFor(() => expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "false"))

      // 3. Machines-started update writes into shared store AND WS failure arriving before POST 200 stays failed without false success toast (P1-6 + P1-7).
      let resolvePost!: (val: unknown) => void
      mocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolvePost = resolve }))
      await confirmMachineUpdate(view)

      await waitFor(() => expect(getMachineUpdateSnapshot(owner.client).get("machine-u1")?.phase).toBe("pending"))
      expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "true")

      act(() => {
        handleMachineUpdateStatus({
          type: "community:machine.update_status",
          machineId: "machine-u1",
          phase: "failed",
          code: "permission_denied",
        }, { queryClient: owner.client })
      })
      await waitFor(() => expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "false"))
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Permission denied — check folder permissions or update manually on this machine.",
      )

      await act(async () => { resolvePost({ dispatched: true }) })
      expect(getMachineUpdateSnapshot(owner.client).get("machine-u1")?.phase).toBe("failed")
      expect(mocks.toastSuccess).not.toHaveBeenCalled()

      // 4. 15s POST TimeoutError surfaces explicit guidance instead of silent abort (P2-1).
      mocks.toastError.mockReset()
      mocks.apiFetch.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
      await confirmMachineUpdate(view)
      await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith(
        "Couldn’t confirm the update started. Check the machine before retrying.",
      ))
      view.unmount()
    } finally {
      clearMachineUpdates(owner.client)
      owner.client.clear()
    }
  })

  it("does not wipe an active Rail-initiated update while MachineList is loading or receives an incomplete/unobserved snapshot (P1-R3-1)", async () => {
    const {
      beginMachineUpdates,
      clearMachineUpdates,
      getMachineUpdateSnapshot,
      settleMachineUpdates,
    } = await import("@/lib/community/ws/machine-update-status-events")

    const owner = await createCommunityQueryOwner()
    try {
      const req = beginMachineUpdates(owner.client, [{ id: "machine-u1", daemonVersion: "0.1.7" }])
      settleMachineUpdates(owner.client, req, ["machine-u1"], [])

      const element = () => createOwnedElement(owner)

      // 1. Loading (isPending: true, empty list) must not wipe active store entry.
      mocks.machines.current = []
      mocks.machinesLoading.current = true
      const view = renderNative(element())
      expect(getMachineUpdateSnapshot(owner.client).get("machine-u1")?.phase).toBe("accepted")

      // 2. Incomplete snapshot (complete: false, empty list) must not wipe active store entry.
      mocks.machinesLoading.current = false
      mocks.machinesComplete.current = false
      view.rerender(element())
      expect(getMachineUpdateSnapshot(owner.client).get("machine-u1")?.phase).toBe("accepted")

      // 3. Unobserved restored snapshot (observed: false, empty list) must not wipe active store entry.
      mocks.machinesComplete.current = true
      mocks.machinesObserved.current = false
      view.rerender(element())
      expect(getMachineUpdateSnapshot(owner.client).get("machine-u1")?.phase).toBe("accepted")

      // 4. Once qualified live data arrives, MachineCard is immediately locked in Updating….
      mocks.machinesObserved.current = true
      mocks.machines.current = [machine({ id: "machine-u1", daemonVersion: "0.1.7" })]
      view.rerender(element())
      expect(view.getByTestId("machine-row-machine-u1")).toHaveAttribute("data-updating", "true")
      expect(view.getByRole("button", { name: "Updating…" })).toBeDisabled()
      view.unmount()
    } finally {
      mocks.machinesLoading.current = false
      mocks.machinesComplete.current = undefined
      mocks.machinesObserved.current = undefined
      clearMachineUpdates(owner.client)
      owner.client.clear()
    }
  })

  it("settles accepted in MachineUpdateStore when MachineList unmounts or accessEpoch bumps during in-flight POST, and clears only on account retirement", async () => {
    const {
      clearMachineUpdates,
      getMachineUpdateSnapshot,
    } = await import("@/lib/community/ws/machine-update-status-events")
    mocks.machines.current = [machine({ id: "machine-nav-1", daemonVersion: "0.1.7" })]

    const owner = await createCommunityQueryOwner()
    try {
      const mount = () => renderOwnedMachineList(owner)

      // 1. Navigating away (unmounting MachineList) while POST is in flight still settles "accepted" without false toast.
      let resolveNavPost!: (value: unknown) => void
      mocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolveNavPost = resolve }))
      const view1 = mount()
      await confirmMachineUpdate(view1)
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1))
      expect(getMachineUpdateSnapshot(owner.client).get("machine-nav-1")?.phase).toBe("pending")

      view1.unmount()
      await act(async () => { resolveNavPost({ dispatched: true }) })
      await waitFor(() => expect(getMachineUpdateSnapshot(owner.client).get("machine-nav-1")?.phase).toBe("accepted"))
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      expect(mocks.toastError).not.toHaveBeenCalled()
      clearMachineUpdates(owner.client)

      // 2. Unrelated WS accessEpoch bump during in-flight POST still settles "accepted" and shows success toast.
      let resolveEpochPost!: (value: unknown) => void
      mocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolveEpochPost = resolve }))
      const view2 = mount()
      await confirmMachineUpdate(view2)
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(2))

      act(() => {
        owner.registry.runtime.ws.setState((state) => ({ ...state, accessEpoch: state.accessEpoch + 1 }))
      })
      await act(async () => { resolveEpochPost({ dispatched: true }) })
      await waitFor(() => expect(getMachineUpdateSnapshot(owner.client).get("machine-nav-1")?.phase).toBe("accepted"))
      expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith("Update requested — the machine will restart and reconnect")
      clearMachineUpdates(owner.client)
      mocks.toastSuccess.mockReset()

      // 3. Genuine account/session retirement during in-flight POST clears the pending update entry.
      let resolveRetiredPost!: (value: unknown) => void
      mocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolveRetiredPost = resolve }))
      await confirmMachineUpdate(view2)
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(3))
      expect(getMachineUpdateSnapshot(owner.client).get("machine-nav-1")?.phase).toBe("pending")

      act(() => {
        owner.registry.runtime.lifecycle.setState((state) => ({ ...state, active: false }))
      })
      await act(async () => { resolveRetiredPost({ dispatched: true }) })
      await waitFor(() => expect(getMachineUpdateSnapshot(owner.client).get("machine-nav-1")).toBeUndefined())
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      view2.unmount()
    } finally {
      clearMachineUpdates(owner.client)
      owner.client.clear()
    }
  })

  it("shows the compact inline upgrade strip on Free at capacity and hides it under capacity or on House", () => {
    mocks.machines.current = [machine()]
    mocks.capacity.current = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 1, onlineCount: 1 }
    const view = render(React.createElement(MeMachinesPage))
    const banner = view.getByTestId(tid.machinesCapacityBanner)
    expect(banner).toHaveTextContent("1/1 machine slot full. Upgrade for up to 10 machines.")
    expect(within(banner).getByRole("button", { name: "Upgrade plan" })).toBeInTheDocument()
    expect(view.getByTestId(tid.machinePairOpen)).toHaveAttribute("title", "Machine limit reached — click to upgrade or free a slot")

    mocks.capacity.current = { plan: { id: "free", displayName: "Free" }, isFounder: false, limit: 1, ownedCount: 0, onlineCount: 0 }
    view.rerender(React.createElement(MeMachinesPage))
    expect(view.queryByTestId(tid.machinesCapacityBanner)).toBeNull()

    mocks.capacity.current = { plan: { id: "house", displayName: "House" }, isFounder: false, limit: 10, ownedCount: 10, onlineCount: 10 }
    view.rerender(React.createElement(MeMachinesPage))
    expect(view.queryByTestId(tid.machinesCapacityBanner)).toBeNull()
    expect(view.getByTestId(tid.machinePairOpen)).toHaveAttribute("title", "Machine limit reached — remove a machine to free a slot")
  })

  it.each([false, true])("shows the How machines work help button in populated=%s state and opens the gallery", async (populated) => {
    mocks.machines.current = populated ? [machine()] : []
    const view = render(React.createElement(MeMachinesPage))
    const helpButton = view.getByRole("button", { name: "How machines work" })
    fireEvent.click(helpButton)
    await waitFor(() => {
      const dialog = document.querySelector('[data-testid="machine-help-gallery"]')
      expect(dialog).not.toBeNull()
      expect(dialog?.textContent).toContain("Connect to Alook")
    })
    view.unmount()
  })

  it("keeps Desktop open on local Stop and cleans dead local creds on Delete for THIS owned local machine", async () => {
    const mode = await import("@alook/shared")
    const bridge = await import("@/lib/community/notifications/desktop-local-bridge")
    const localDaemon = await import("@/lib/community/desktop-local-daemon")
    localDaemon.resetDesktopLocalDaemonForTest()

    const prevTauri = mocks.tauri.current
    mocks.tauri.current = true
    const isTauriSpy = vi.spyOn(mode, "isTauri").mockReturnValue(true)
    const isDesktopSpy = vi.spyOn(mode, "isDesktop").mockReturnValue(true)
    const snapshotSpy = vi.spyOn(bridge, "getSyncedDesktopAccountSnapshot").mockReturnValue({
      userId: "user-1",
      authGeneration: 4,
    })
    let runningFlag = true
    const invokeSpy = vi.spyOn(mode, "tauriInvoke").mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") {
        return {
          status: "known",
          machines: [{
            machineId: "cm_local00001",
            ownerUserId: "user-1",
            running: runningFlag,
            busy: false,
            hasLaunchRecord: true,
          }],
        }
      }
      if (cmd === "daemon_cleanup_deleted_local_machine") return { outcome: "cleaned" }
      return undefined
    })
    const owner = await createCommunityQueryOwner("user-1")
    const mount = () => renderNative(
      React.createElement(
        CommunityTestProvider,
        { client: owner.client, registry: owner.registry, retainOwner: true },
        React.createElement(MachineList),
      ),
    )

    try {
      // 1) Local Stop stops the machine cleanly while Desktop stays open (zero exit IPC, zero suppression).
      mocks.machines.current = [machine({ id: "cm_local00001", status: "online" })]
      mocks.apiFetch.mockResolvedValue({ dispatched: true })
      const stopView = mount()
      confirmMachineStop(stopView)
      await waitFor(() => {
        expect(mocks.apiFetch).toHaveBeenCalledWith(
          "/api/community/machines/cm_local00001/stop",
          expect.objectContaining({ method: "POST" }),
        )
      })
      expect(invokeSpy).not.toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", expect.anything())
      stopView.unmount()

      // 2) Delete on THIS owned local machine cleans dead local creds while Desktop stays open!
      localDaemon.resetDesktopLocalDaemonForTest()
      invokeSpy.mockClear()
      runningFlag = false
      mocks.machines.current = [machine({ id: "cm_local00001", status: "offline" })]
      mocks.apiFetch.mockResolvedValue({ deleted: true })
      const delView = mount()
      fireEvent.click(delView.getByRole("button", { name: "Delete machine" }))
      fireEvent.click(delView.getByRole("button", { name: "Delete" }))
      await waitFor(() => {
        expect(invokeSpy).toHaveBeenCalledWith("daemon_cleanup_deleted_local_machine", {
          machineId: "cm_local00001",
          expectedOwnerUserId: "user-1",
          authGeneration: 4,
        })
      })
      delView.unmount()
    } finally {
      mocks.tauri.current = prevTauri
      owner.client.clear()
      localDaemon.resetDesktopLocalDaemonForTest()
      invokeSpy.mockRestore()
      snapshotSpy.mockRestore()
      isDesktopSpy.mockRestore()
      isTauriSpy.mockRestore()
    }
  })

  it("explains hosted bots before allowing machine deletion for singular and plural counts", async () => {
    const owner = await createCommunityQueryOwner("user-1")
    const navigatePath = vi.fn()
    owner.registry.runtime.ui.setState((current) => ({
      ...current,
      uiHandlers: { ...current.uiHandlers, navigatePath },
    }))
    try {
      mocks.machines.current = [machine({ id: "machine-1", hostname: "Studio Mac" })]
      mocks.bots.current = [{ id: "bot-1", name: "Alli", machineId: "machine-1" }]
      const singleView = renderNative(createOwnedElement(owner))
      fireEvent.click(singleView.getByRole("button", { name: "Delete machine" }))
      expect(
        singleView.getByText(
          "Delete these bots in My Bots first before removing this machine:",
        ),
      ).toBeInTheDocument()
      expect(singleView.getByText("Alli")).toBeInTheDocument()
      fireEvent.click(singleView.getByRole("button", { name: "Manage bots" }))
      expect(navigatePath).toHaveBeenCalledWith("/c/me/bots?machineId=machine-1")
      singleView.unmount()

      mocks.bots.current = [
        { id: "bot-1", name: "Alli", machineId: "machine-1" },
        { id: "bot-2", name: "Evan", machineId: "machine-1" },
      ]
      const multiView = renderNative(createOwnedElement(owner))
      fireEvent.click(multiView.getByRole("button", { name: "Delete machine" }))
      expect(
        multiView.getByText(
          "Delete these bots in My Bots first before removing this machine:",
        ),
      ).toBeInTheDocument()
      expect(multiView.getByText("Alli")).toBeInTheDocument()
      expect(multiView.getByText("Evan")).toBeInTheDocument()
      fireEvent.click(multiView.getByRole("button", { name: "Close" }))
      multiView.unmount()
    } finally {
      owner.client.clear()
    }
  })

  it("shows the ready-for-bots strip when an online machine has 0 confirmed bots, navigates to /c/me/bots, and fires WAE telemetry", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    const owner = await createCommunityQueryOwner("user-1")
    const navigatePath = vi.fn()
    owner.registry.runtime.ui.setState((current) => ({
      ...current,
      uiHandlers: { ...current.uiHandlers, navigatePath },
    }))
    try {
      mocks.machines.current = [
        machine({
          id: "machine-1",
          status: "online",
          availableRuntimes: [{ id: "claude", status: "healthy" }],
        }),
      ]
      mocks.bots.current = []
      const view = renderNative(createOwnedElement(owner))
      const strip = view.getByTestId(tid.machinesReadyForBotsStrip)
      expect(strip).toHaveTextContent("Ready — add one or more bots.")
      fireEvent.click(within(strip).getByRole("button", { name: "Create a bot" }))
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "machines.ready_for_bots_click",
        surface: "machines",
        target: "create_bot",
      })
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "empty_state.cta_click",
        surface: "machines",
        target: "ready_for_bots.create_bot",
      })
      expect(navigatePath).toHaveBeenCalledWith("/c/me/bots")
      view.unmount()
    } finally {
      owner.client.clear()
      trackSpy.mockRestore()
    }
  })

  it("hides the ready-for-bots strip unless an online machine has confirmed empty bots", () => {
    mocks.machines.current = [machine({ id: "machine-1", status: "offline" })]
    let view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()

    mocks.machines.current = [machine({ id: "machine-1", status: "online" })]
    mocks.bots.current = [{ id: "bot-1", name: "Alli", machineId: "machine-1" }]
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()

    mocks.bots.current = []
    mocks.botsLoading.current = true
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()

    mocks.botsLoading.current = false
    mocks.botsError.current = true
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()

    mocks.botsError.current = false
    mocks.botsObserved.current = false
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()

    mocks.botsObserved.current = true
    mocks.botsDataMissing.current = true
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
    view.unmount()
  })

  it("shows Mobile button in empty and populated states on web/desktop, hidden on native mobile", async () => {
    mocks.tauri.current = false
    mocks.tauriMobile.current = false
    mocks.machines.current = []
    let view = render(React.createElement(MachineList))
    const emptyTrigger = view.getByTestId(tid.machineMobileSignInOpen)
    expect(emptyTrigger).toHaveTextContent("Mobile")
    expect(emptyTrigger).toHaveAttribute("aria-label", "Sign in on mobile")
    fireEvent.pointerEnter(emptyTrigger)
    fireEvent.focus(emptyTrigger)
    await act(async () => {
      fireEvent.click(emptyTrigger)
      await Promise.resolve()
    })
    view.unmount()

    mocks.machines.current = [machine({ id: "machine-1", status: "online" })]
    view = render(React.createElement(MachineList))
    expect(view.getByTestId(tid.machineMobileSignInOpen)).toHaveTextContent("Mobile")
    view.unmount()

    mocks.tauri.current = true
    mocks.tauriMobile.current = true
    view = render(React.createElement(MachineList))
    expect(view.queryByTestId(tid.machineMobileSignInOpen)).toBeNull()
    view.unmount()
  })

  it("shows v4 needs-agent strip with 4 provider icons and suppresses card notice when 0 healthy", async () => {
    const trackSpy = vi.spyOn(analyticsFoundation, "trackAnalyticsEvent").mockImplementation(() => {})
    try {
      mocks.bots.current = []
      mocks.machines.current = [
        machine({ id: "machine-1", status: "online", availableRuntimes: [] }),
      ]
      const view = render(React.createElement(MachineList))
      const strip = view.getByTestId(tid.machinesNeedsAgentStrip)
      expect(strip).toHaveTextContent("Install an AI agent to create bots.")
      expect(within(strip).queryByRole("button", { name: "Install an agent" })).toBeNull()
      expect(view.queryByTestId(tid.machinesReadyForBotsStrip)).toBeNull()
      expect(view.getByTestId("machine-row-machine-1")).toHaveAttribute(
        "data-suppress-empty-notice",
        "true",
      )

      const claudeBtn = view.getByTestId(tid.machinesNeedsAgentShortcut("claude"))
      expect(view.getByTestId(tid.machinesNeedsAgentShortcut("codex"))).toBeInTheDocument()
      expect(view.getByTestId(tid.machinesNeedsAgentShortcut("opencode"))).toBeInTheDocument()
      expect(view.getByTestId(tid.machinesNeedsAgentShortcut("cursor"))).toBeInTheDocument()

      fireEvent.pointerEnter(claudeBtn)
      fireEvent.click(claudeBtn)
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "empty_state.cta_click",
        surface: "machines",
        target: "needs_agent.install_agent_claude",
      })
      expect(
        await view.findByRole("heading", { name: "Install Claude Code" }),
      ).toBeInTheDocument()
      fireEvent.click(view.getByTestId(tid.desktopOnboardingRefresh))
      await waitFor(() => expect(mocks.retryMachines).toHaveBeenCalled())
      fireEvent.click(view.getByTestId(tid.desktopOnboardingBack))
      fireEvent.click(view.getByTestId(tid.desktopOnboardingSkip))
      view.unmount()

      // Empty desktop state emits connect_machine and download_desktop CTA clicks.
      mocks.machines.current = []
      mocks.tauri.current = false
      mocks.tauriMobile.current = false
      mocks.isMobileViewport.current = false
      const emptyDesk = render(React.createElement(MachineList))
      fireEvent.click(emptyDesk.getByTestId(tid.machinePairOpen))
      fireEvent.click(emptyDesk.getByTestId(tid.machineEmptyDownloadDesktop))
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "empty_state.cta_click",
        surface: "machines",
        target: "empty_desktop.connect_machine",
      })
      expect(trackSpy).toHaveBeenCalledWith({
        kind: "interaction",
        name: "empty_state.cta_click",
        surface: "machines",
        target: "empty_desktop.download_desktop",
      })
      emptyDesk.unmount()

      // Hidden when bots exist, when unhydrated, or when a healthy runtime is present.
      mocks.machines.current = [
        machine({ id: "machine-1", status: "online", availableRuntimes: [] }),
      ]
      mocks.bots.current = [{ id: "bot-1", name: "Alli", machineId: "machine-1" }]
      let hidden = render(React.createElement(MachineList))
      expect(hidden.queryByTestId(tid.machinesNeedsAgentStrip)).toBeNull()
      expect(hidden.getByTestId("machine-row-machine-1")).toHaveAttribute(
        "data-suppress-empty-notice",
        "false",
      )
      hidden.unmount()

      mocks.bots.current = []
      mocks.machines.current = [
        machine({ id: "machine-1", status: "online", availableRuntimes: undefined }),
      ]
      hidden = render(React.createElement(MachineList))
      expect(hidden.queryByTestId(tid.machinesNeedsAgentStrip)).toBeNull()
      hidden.unmount()
    } finally {
      trackSpy.mockRestore()
    }
  })

  it("marks localMachines and autoPairedMachine as isLocalMachine and invalidates machines query on onBotApproved", async () => {
    const mode = await import("@alook/shared")
    const localDaemon = await import("@/lib/community/desktop-local-daemon")
    const { communityKeys } = await import("@/lib/query-keys")
    localDaemon.resetDesktopLocalDaemonForTest()

    const prevTauri = mocks.tauri.current
    mocks.tauri.current = true
    const isTauriSpy = vi.spyOn(mode, "isTauri").mockReturnValue(true)
    const isDesktopSpy = vi.spyOn(mode, "isDesktop").mockReturnValue(true)
    const invokeSpy = vi.spyOn(mode, "tauriInvoke").mockImplementation(async (cmd: string) => {
      if (cmd === "daemon_local_machines") {
        return {
          status: "known",
          machines: [{
            machineId: "cm_local_01",
            ownerUserId: "user-1",
            running: true,
            busy: false,
            hasLaunchRecord: true,
          }],
        }
      }
      return undefined
    })

    const owner = await createCommunityQueryOwner("user-1")
    const invalidateSpy = vi.spyOn(owner.client, "invalidateQueries")
    try {
      await localDaemon.discoverLocalDaemonMachines()
      localDaemon.recordAutoPairedLocalMachine("user-1", "cm_autopaired_02")
      mocks.machines.current = [
        machine({ id: "cm_local_01", status: "online" }),
        machine({ id: "cm_autopaired_02", status: "online" }),
        machine({ id: "cm_remote_03", status: "online" }),
      ]
      const view = renderOwnedMachineList(owner)
      expect(view.getByTestId("machine-row-cm_local_01")).toHaveAttribute("data-local-machine", "true")
      expect(view.getByTestId("machine-row-cm_autopaired_02")).toHaveAttribute("data-local-machine", "true")
      expect(view.getByTestId("machine-row-cm_remote_03")).toHaveAttribute("data-local-machine", "false")

      fireEvent.click(view.getByTestId("bot-approved-cm_remote_03"))
      expect(invalidateSpy).toHaveBeenCalledWith({
        queryKey: communityKeys.machines(),
        exact: true,
      })
      view.unmount()
    } finally {
      mocks.tauri.current = prevTauri
      invalidateSpy.mockRestore()
      owner.client.clear()
      localDaemon.resetDesktopLocalDaemonForTest()
      invokeSpy.mockRestore()
      isDesktopSpy.mockRestore()
      isTauriSpy.mockRestore()
    }
  })
})
