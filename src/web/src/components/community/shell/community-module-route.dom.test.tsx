import { useContext } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render } from "@/test/react-dom-harness"
import { CommunityModuleRouteContext, useCommunityModuleLocation } from "@/contexts/community/module-route"
import { CommunityServerRouteContext } from "@/contexts/community/route-frame"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { CommunityModuleRoute } from "./community-module-route"

const mocks = vi.hoisted(() => ({
  rememberMe: vi.fn(),
  rememberCommunity: vi.fn(),
  routerReplace: vi.fn(),
  toastInfo: vi.fn(),
  capturedModContexts: [] as unknown[],
  capturedServerContexts: [] as unknown[],
  recoverChunkLoad: vi.fn(async () => false),
  reloadLatestBuild: vi.fn(async () => undefined),
}))
vi.mock("sonner", () => ({
  toast: { info: (...args: unknown[]) => mocks.toastInfo(...args) },
}))
vi.mock("@/lib/business-schema-lifecycle", async (original) => {
  const mod = await original<typeof import("@/lib/business-schema-lifecycle")>()
  return {
    ...mod,
    discoverDocumentUpdate: () => mocks.recoverChunkLoad(),
    reloadForLatestDocument: () => mocks.reloadLatestBuild(),
  }
})
vi.mock("next/navigation", () => ({ useRouter: () => ({push: vi.fn(), replace: mocks.routerReplace}), useSearchParams: () => new URLSearchParams("old=1") }))
vi.mock("@/contexts/community/current-user", () => ({ useCurrentUser: () => ({id: "viewer"}) }))
vi.mock("@/lib/community/navigation/last-me-location", () => ({isRememberableMeLocation: () => true, setLastMeLocation: (...args: unknown[]) => mocks.rememberMe(...args)}))
vi.mock("@/lib/community/navigation/last-community-route", () => ({commitLastCommunityRoute: (...args: unknown[]) => mocks.rememberCommunity(...args)}))
vi.mock("./community-pending-frame", () => ({CommunityPendingFrame: () => <div>Loading module</div>}))
function Module() {
  const {searchParams, routeCommitted} = useCommunityModuleLocation()
  mocks.capturedModContexts.push(useContext(CommunityModuleRouteContext))
  mocks.capturedServerContexts.push(useContext(CommunityServerRouteContext))
  return <main data-search={searchParams.toString()} data-committed={String(routeCommitted)}><input aria-label="Module state" /></main>
}
vi.mock("../social/friends-route", () => ({default: Module}))
vi.mock("../bots/me-bots-route", () => ({default: Module}))
vi.mock("../bots/me-privacy-route", () => ({default: Module}))
vi.mock("../schedule/me-schedule-route", () => ({default: Module}))
vi.mock("../machines/me-machines-route", () => ({default: Module}))
vi.mock("../messages/message-route", () => ({MessageRoute: Module}))
vi.mock("./server-landing-route", () => ({default: Module}))
vi.mock("./server-settings-route", () => ({default: Module}))
vi.mock("./me-sidebar", () => ({MeSidebar: () => null}))
vi.mock("../channels/server-conversation-route", () => ({
  ServerConversationRoute: ({ children }: { children?: React.ReactNode }) => children ?? null,
}))
beforeEach(() => {
  vi.clearAllMocks()
  mocks.capturedModContexts.length = 0
  mocks.capturedServerContexts.length = 0
})

describe("shared module delivery and committed route memory", () => {
  it.each(["friends", "bots", "machines"] as const)("keeps %s target parameters and body through commit without early route memory", async module => {
    const href = `/c/me/${module}?target=one`
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(<CommunityModuleRoute href={href} routeCommitted={false} />)
      await import("./community-me-routes-bundle")
    })
    const body = view.getByRole("main")
    const input = view.getByLabelText("Module state") as HTMLInputElement
    input.value = "Retained"
    expect(body).toHaveAttribute("data-search", "target=one")
    expect(body).toHaveAttribute("data-committed", "false")
    expect(mocks.rememberMe).not.toHaveBeenCalled()
    expect(mocks.rememberCommunity).not.toHaveBeenCalled()
    view.rerender(<CommunityModuleRoute href={href} routeCommitted />)
    expect(view.getByRole("main")).toBe(body)
    expect(view.getByLabelText("Module state")).toBe(input)
    expect(input).toHaveValue("Retained")
    expect(body).toHaveAttribute("data-search", "target=one")
    expect(body).toHaveAttribute("data-committed", "true")
    expect(mocks.rememberMe).toHaveBeenCalledExactlyOnceWith(`/c/me/${module}`)
    expect(mocks.rememberCommunity).toHaveBeenCalledExactlyOnceWith("viewer", `/c/me/${module}`)
  })

  it("preserves module and server route context identity across identical rerenders", async () => {
    let view!: ReturnType<typeof render>
    await act(async () => {
      view = render(<CommunityModuleRoute href="/c/channels/s1" routeCommitted />)
      await import("./server-landing-route")
    })
    await act(async () => {
      view.rerender(<CommunityModuleRoute href="/c/channels/s1" routeCommitted />)
    })
    view.unmount()
    expect(mocks.capturedModContexts.length).toBeGreaterThanOrEqual(2)
    expect(new Set(mocks.capturedModContexts).size).toBe(1)
    expect(new Set(mocks.capturedServerContexts).size).toBe(1)
  })

  it.each([
    ["privacy", "/c/me/privacy?tab=rules"],
    ["schedule", "/c/me/schedule?view=week"],
    ["message resolution", "/c/messages/msg_1"],
    ["server settings redirect", "/c/channels/s1/settings?tab=overview"],
  ] as const)("lazy-loads %s through the Suspense boundary", async (_label, href) => {
    const view = render(<CommunityModuleRoute href={href} routeCommitted />)
    await act(async () => {
      await import("./community-me-routes-bundle")
      await Promise.resolve()
    })
    expect(view.getByRole("main")).toHaveAttribute("data-committed", "true")
    view.unmount()
  })

  it.each([
    "/c/me/threads",
    "/c/me/threads/wt_1",
    "/c/work",
    "/c/work/wt_2",
  ])("redirects legacy Workbench route %s to /c/me/bots with a deduplicated notice without remembering it", (href) => {
    const view = render(<CommunityModuleRoute href={href} routeCommitted />)
    expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith(
      "Workbench has moved to My Bots",
      { id: "legacy-work-redirect" },
    )
    expect(mocks.routerReplace).toHaveBeenCalledExactlyOnceWith("/c/me/bots")
    expect(mocks.rememberMe).not.toHaveBeenCalled()
    expect(mocks.rememberCommunity).not.toHaveBeenCalled()
    view.unmount()
  })

  it("isolates lazy chunk errors inline, retries cleanly, and resets on route change without unmounting the outer shell", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      let shouldThrow = true
      const onRetry = vi.fn(() => {
        shouldThrow = false
      })
      function FlakyChild({ label }: { label: string }) {
        if (shouldThrow) throw new Error("ChunkLoadError: Loading chunk failed")
        return <main data-testid="recovered">{label}</main>
      }
      const shell = (resetKey: string, label: string) => (
        <div data-testid="outer-shell">
          <nav data-testid="outer-rail" />
          <CommunityChunkErrorBoundary resetKey={resetKey} onRetry={onRetry}>
            <FlakyChild label={label} />
          </CommunityChunkErrorBoundary>
        </div>
      )
      const view = render(shell("me-bots:/c/me/bots", "bots"))
      const rail = view.getByTestId("outer-rail")
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load this view")

      fireEvent.click(view.getByRole("button", { name: "Try again" }))
      expect(onRetry).toHaveBeenCalledOnce()
      expect(view.getByTestId("recovered")).toHaveTextContent("bots")
      expect(view.getByTestId("outer-rail")).toBe(rail)

      shouldThrow = true
      view.rerender(shell("me-bots:/c/me/bots", "bots-2"))
      expect(view.getByRole("alert")).toBeInTheDocument()

      shouldThrow = false
      view.rerender(shell("me-friends:/c/me/friends", "friends"))
      expect(view.getByTestId("recovered")).toHaveTextContent("friends")
      expect(view.getByTestId("outer-rail")).toBe(rail)
      view.unmount()
    } finally {
      consoleError.mockRestore()
    }
  })

  it("recovers a rejecting route via Try again and via navigating away and back", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      let attempt = 0
      const loaderSpy = vi.fn()
      const loadBundle = () => {
        attempt += 1
        loaderSpy(attempt)
        if (attempt === 1) {
          return Promise.reject(new Error("ChunkLoadError: Loading chunk bots failed"))
        }
        return Promise.resolve({
          FriendsRoute: () => <main data-testid="recovered-friends">Friends recovered</main>,
          BotsRoute: () => <main data-testid="recovered-bots">Bots recovered #{attempt}</main>,
          MachinesRoute: () => <main data-testid="recovered-machines">Machines recovered</main>,
          WorkThreadsRoute: () => <main>Threads</main>,
          MessageRoute: () => <main>Message</main>,
          PrivacyRoute: () => <main>Privacy</main>,
          ScheduleRoute: () => <main>Schedule</main>,
          ServerSettingsRoute: () => <main>Settings</main>,
          MeSidebar: () => null,
        })
      }

      vi.resetModules()
      vi.doMock("./community-me-routes-bundle", loadBundle)
      const { CommunityModuleRoute: FreshRoute } = await import("./community-module-route")

      const view = render(
        <div data-testid="outer-shell">
          <nav data-testid="outer-rail" />
          <FreshRoute href="/c/me/bots" routeCommitted />
        </div>,
      )
      const rail = view.getByTestId("outer-rail")

      await vi.waitFor(() => {
        expect(view.getByRole("alert")).toHaveTextContent("Couldn't load this view")
      })
      expect(loaderSpy).toHaveBeenCalledTimes(1)
      expect(view.getByTestId("outer-rail")).toBe(rail)

      fireEvent.click(view.getByRole("button", { name: "Try again" }))
      await vi.waitFor(() => {
        expect(view.getByTestId("recovered-bots")).toHaveTextContent("Bots recovered #2")
      })
      expect(loaderSpy).toHaveBeenCalledTimes(2)
      expect(view.getByTestId("outer-rail")).toBe(rail)
      view.unmount()

      // Navigate away and return without clicking Try again
      attempt = 0
      loaderSpy.mockClear()
      vi.resetModules()
      vi.doMock("./community-me-routes-bundle", loadBundle)
      const { CommunityModuleRoute: FreshRouteNav } = await import("./community-module-route")

      const navView = render(
        <div data-testid="outer-shell">
          <nav data-testid="outer-rail" />
          <FreshRouteNav href="/c/me/bots" routeCommitted />
        </div>,
      )
      const navRail = navView.getByTestId("outer-rail")

      await vi.waitFor(() => {
        expect(navView.getByRole("alert")).toHaveTextContent("Couldn't load this view")
      })
      expect(loaderSpy).toHaveBeenCalledTimes(1)

      navView.rerender(
        <div data-testid="outer-shell">
          <nav data-testid="outer-rail" />
          <FreshRouteNav href="/c/channels/s1/ch1" routeCommitted />
        </div>,
      )
      expect(navView.queryByRole("alert")).toBeNull()

      navView.rerender(
        <div data-testid="outer-shell">
          <nav data-testid="outer-rail" />
          <FreshRouteNav href="/c/me/bots" routeCommitted />
        </div>,
      )
      await vi.waitFor(() => {
        expect(navView.getByTestId("recovered-bots")).toHaveTextContent("Bots recovered #2")
      })
      expect(loaderSpy).toHaveBeenCalledTimes(2)
      expect(navView.getByTestId("outer-rail")).toBe(navRail)
      navView.unmount()
    } finally {
      vi.doUnmock("./community-me-routes-bundle")
      consoleError.mockRestore()
    }
  })

  it("triggers SW stale-build recovery only on chunk load errors and keeps ViewRecovery centered on Try again without scattered Reload prompts", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      const onError = vi.fn()
      const onRetry = vi.fn()
      function ThrowChunk(): never {
        throw new Error("ChunkLoadError: Failed to load chunk /_next/static/chunks/1qm0vhunugxtv.js from module 533567")
      }
      const chunkView = render(
        <CommunityChunkErrorBoundary resetKey="chunk" onError={onError} onRetry={onRetry}>
          <ThrowChunk />
        </CommunityChunkErrorBoundary>,
      )
      expect(chunkView.getByRole("alert")).toHaveTextContent("Couldn't load this view")
      expect(onError).toHaveBeenCalledOnce()
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error)
      expect(mocks.recoverChunkLoad).toHaveBeenCalledOnce()
      expect(chunkView.queryByRole("button", { name: "Reload" })).toBeNull()

      fireEvent.click(chunkView.getByRole("button", { name: "Try again" }))
      expect(onRetry).toHaveBeenCalledOnce()
      expect(mocks.reloadLatestBuild).not.toHaveBeenCalled()
      chunkView.unmount()

      mocks.recoverChunkLoad.mockClear()
      mocks.reloadLatestBuild.mockClear()
      onRetry.mockClear()

      function ThrowRuntime(): never {
        throw new TypeError("Cannot read properties of undefined (reading 'days')")
      }
      const runtimeView = render(
        <CommunityChunkErrorBoundary resetKey="runtime" onRetry={onRetry}>
          <ThrowRuntime />
        </CommunityChunkErrorBoundary>,
      )
      expect(runtimeView.getByRole("alert")).toHaveTextContent("Couldn't display this view")
      expect(mocks.recoverChunkLoad).not.toHaveBeenCalled()
      expect(runtimeView.queryByRole("button", { name: "Reload" })).toBeNull()
      fireEvent.click(runtimeView.getByRole("button", { name: "Try again" }))
      expect(onRetry).toHaveBeenCalledOnce()
      expect(mocks.reloadLatestBuild).not.toHaveBeenCalled()
      runtimeView.unmount()
    } finally {
      consoleError.mockRestore()
    }
  })
})
