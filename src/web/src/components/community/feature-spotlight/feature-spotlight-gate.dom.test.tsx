import { StrictMode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { parseAnalyticsEvent } from "@alook/shared/analytics"
import type { FeatureSpotlightCatalogEntry } from "@alook/shared/feature-spotlight"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import {
  openCreateGroupDmDialog,
  openCreateServerDialog,
  openFeatureSpotlightModal,
  resetCommunityDialogTriggersForTests,
  useRegisterCreateGroupDmDialog,
  useRegisterCreateServerDialog,
} from "@/hooks/community/use-community-dialog-triggers"
import {
  FEATURE_SPOTLIGHT_DWELL_MS,
  resetFeatureSpotlightSessionForTests,
  resolveSpotlightPlatform,
  useLatestFeatureSpotlight,
} from "@/hooks/community/use-feature-spotlight"
import {
  FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY,
  featureSpotlightStateQueryKey,
  type FeatureSpotlightCatalogResponse,
  type FeatureSpotlightUserState,
} from "@/lib/community/feature-spotlight-api"
import { ApiError } from "@/lib/errors"
import { getCommunityRuntime } from "@/stores/community/runtime"

const mocks = vi.hoisted(() => ({
  fetchCatalog: vi.fn<() => Promise<FeatureSpotlightCatalogResponse>>(),
  fetchState: vi.fn<() => Promise<FeatureSpotlightUserState>>(),
  fetchSceneBundle: vi.fn<(...args: unknown[]) => Promise<string | null>>(
    async () => '<div class="stage"></div>',
  ),
  realFetchSceneBundle: null as null | ((url: string, signal?: AbortSignal) => Promise<string | null>),
  postDismiss: vi.fn(),
  openQuickSwitcher: vi.fn(),
  openExternalLink: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  viewerRole: "admin" as "owner" | "admin" | "member" | undefined,
  tauri: false,
  desktop: false,
  mobile: false,
  clientPlatform: "desktop" as "desktop" | "mobile" | "unknown",
  desktopCompleted: true,
}))

vi.mock("@alook/shared/mode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@alook/shared/mode")>()),
  isTauri: () => mocks.tauri,
  isDesktop: () => mocks.desktop,
  isMobile: () => mocks.mobile,
  getClientPlatform: () => mocks.clientPlatform,
}))
vi.mock("@/lib/community/feature-spotlight-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/feature-spotlight-api")>()
  return {
    ...actual,
    fetchFeatureSpotlightCatalog: () => mocks.fetchCatalog(),
    fetchFeatureSpotlightUserState: () => mocks.fetchState(),
    postFeatureSpotlightDismiss: (...args: unknown[]) => mocks.postDismiss(...args),
  }
})
vi.mock("@/lib/community/feature-spotlight-scene-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/community/feature-spotlight-scene-api")>()
  mocks.realFetchSceneBundle = actual.fetchSpotlightSceneBundle
  return {
    ...actual,
    fetchSpotlightSceneBundle: (...args: unknown[]) => mocks.fetchSceneBundle(...args),
  }
})
vi.mock("@/hooks/community/use-quick-switcher-shortcut", () => ({
  openQuickSwitcher: () => mocks.openQuickSwitcher(),
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useViewerServerRole: () => mocks.viewerRole,
}))
vi.mock("@/lib/community/desktop-onboarding-bridge", () => ({
  useDesktopOnboardingCompleted: () => mocks.desktopCompleted,
}))
vi.mock("@/lib/external-link", () => ({
  openExternalLink: (...args: unknown[]) => mocks.openExternalLink(...args),
}))
vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: (...args: unknown[]) => mocks.trackAnalyticsEvent(...args),
}))

import { FeatureSpotlightGate } from "./feature-spotlight-gate"

function makeSpotlight(overrides: Partial<FeatureSpotlightCatalogEntry> = {}): FeatureSpotlightCatalogEntry {
  return {
    id: "rel-26-12",
    releaseVersion: "26.12",
    status: "active",
    priority: 100,
    schemaVersion: 1,
    publishedAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-02-01T00:00:00.000Z",
    version: 1,
    updatedAt: "2026-12-01T00:00:00.000Z",
    payload: {
      schemaVersion: 1,
      platforms: ["web", "desktop", "mobile", "ios", "android"],
      minAccountAgeHours: 24,
      allowIfSentMessage: true,
      slides: [
        {
          headline: { en: "Server themes are here" },
          summary: { en: "Give each server its own visual atmosphere." },
          visual: {
            kind: "scene_bundle",
            assetKey: "rel-26-12/1111111111111111.html",
            alt: { en: "Themes preview" },
          },
          cta: {
            type: "open_server_settings",
            tab: "appearance",
            fallbackTab: "appearance",
            label: { en: "Try themes" },
          },
        },
        {
          headline: { en: "Jump to tasks" },
          summary: { en: "Review open bot work anywhere." },
          visual: {
            kind: "scene_bundle",
            assetKey: "rel-26-12/2222222222222222.html",
            alt: { en: "Tasks preview" },
          },
          cta: { type: "open_panel", panelId: "tasks", label: { en: "Open tasks" } },
        },
        {
          headline: { en: "Settings shortcut" },
          summary: { en: "Adjust your startup preferences." },
          visual: {
            kind: "scene_bundle",
            assetKey: "rel-26-12/3333333333333333.html",
            alt: { en: "Startup preview" },
          },
          cta: { type: "open_settings", tab: "startup", label: { en: "Open settings" } },
        },
        {
          headline: { en: "Explore bots" },
          summary: { en: "Browse your personal bots." },
          visual: {
            kind: "scene_bundle",
            assetKey: "rel-26-12/4444444444444444.html",
            alt: { en: "Bots preview" },
          },
          cta: { type: "navigate_internal", path: "/c/me/bots", label: { en: "My Bots" } },
        },
      ],
    },
    ...overrides,
  }
}

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
}

describe("FeatureSpotlightGate & Option C host", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-31T06:00:00.000Z"))
    resetFeatureSpotlightSessionForTests()
    resetCommunityDialogTriggersForTests()
    mocks.fetchCatalog.mockReset()
    mocks.fetchState.mockReset()
    mocks.postDismiss.mockReset()
    mocks.openQuickSwitcher.mockReset()
    mocks.openExternalLink.mockReset()
    mocks.trackAnalyticsEvent.mockReset()
    mocks.viewerRole = "admin"
    mocks.tauri = false
    mocks.desktop = false
    mocks.mobile = false
    mocks.clientPlatform = "desktop"
    mocks.desktopCompleted = true
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("defers catalog fetch until 1.5s visible dwell and makes 0 D1 state calls when empty", async () => {
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: null,
    })

    const { client, registry } = await createCommunityQueryOwner()
    render(
      <CommunityTestProvider client={client} registry={registry}>
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )

    await act(async () => { vi.advanceTimersByTime(FEATURE_SPOTLIGHT_DWELL_MS - 100) })
    expect(mocks.fetchCatalog).not.toHaveBeenCalled()

    // Pausing when tab hides suspends the dwell timer until visible again
    const visSpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })
    await act(async () => { vi.advanceTimersByTime(FEATURE_SPOTLIGHT_DWELL_MS) })
    expect(mocks.fetchCatalog).not.toHaveBeenCalled()
    visSpy.mockReturnValue("visible")
    act(() => { document.dispatchEvent(new Event("visibilitychange")) })

    await act(async () => { vi.advanceTimersByTime(150) })
    expect(mocks.fetchCatalog).toHaveBeenCalledTimes(1)
    expect(mocks.fetchState).not.toHaveBeenCalled()
    expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull()
  })

  it("auto-opens eligible returning user, defers while typing or overlay open, and optimistically dismisses with retry", async () => {
    const spotlight = makeSpotlight()
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [spotlight],
      latestSpotlight: spotlight,
    })
    mocks.fetchState.mockResolvedValue({
      dismissedIds: [],
      accountCreatedAt: "2026-11-01T00:00:00.000Z",
      hasSentMessage: false,
    })
    mocks.postDismiss
      .mockRejectedValueOnce(new ApiError("temporary", 503))
      .mockResolvedValueOnce({
        spotlightId: spotlight.id,
        action: "dismissed",
        dismissedAt: "2026-12-31T06:00:02.000Z",
      })

    const { client: qc, registry } = await createCommunityQueryOwner()
    const input = document.createElement("textarea")
    document.body.appendChild(input)
    input.focus()

    const view = render(
      <CommunityTestProvider client={qc} registry={registry}>
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay />
      </CommunityTestProvider>,
    )

    await act(async () => { await vi.advanceTimersByTimeAsync(FEATURE_SPOTLIGHT_DWELL_MS + 50) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    vi.useRealTimers()
    await waitFor(() => {
      expect(mocks.fetchCatalog).toHaveBeenCalledTimes(1)
      expect(mocks.fetchState).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull()

    // Clearing overlay still defers while composer textarea is focused
    view.rerender(
      <CommunityTestProvider client={qc} registry={registry}>
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )
    expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull()

    // Blurring composer allows modal to open
    await act(async () => {
      input.blur()
      document.dispatchEvent(new Event("focusout", { bubbles: true }))
    })
    await waitFor(() => {
      expect(screen.getByTestId("community-feature-spotlight-dialog")).toBeTruthy()
    })

    // Dismissing merges immediately into TanStack Query cache & retries transient 503 once
    fireEvent.click(screen.getByTestId("community-feature-spotlight-close"))
    await waitFor(() => {
      expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull()
    })
    const cached = qc.getQueryData<FeatureSpotlightUserState>(featureSpotlightStateQueryKey("u_1"))
    expect(cached?.dismissedIds).toContain(spotlight.id)
    await waitFor(() => {
      expect(mocks.postDismiss).toHaveBeenCalledTimes(2)
    })
    input.remove()
  })

  it("blocks brand-new users and client-side expired/future spotlights", async () => {
    const expired = makeSpotlight({
      id: "rel-expired",
      expiresAt: "2026-12-30T00:00:00.000Z",
    })
    const future = makeSpotlight({
      id: "rel-future",
      publishedAt: "2027-01-05T00:00:00.000Z",
    })
    const active = makeSpotlight({ id: "rel-active" })
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [expired, future, active],
      latestSpotlight: expired,
    })
    mocks.fetchState.mockResolvedValue({
      dismissedIds: [],
      accountCreatedAt: "2026-12-31T05:00:00.000Z", // only 1 hour old
      hasSentMessage: false,
    })

    const { client: qc, registry } = await createCommunityQueryOwner()
    render(
      <CommunityTestProvider client={qc} registry={registry}>
        <FeatureSpotlightGate accountId="u_new" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )
    await act(async () => { vi.advanceTimersByTime(FEATURE_SPOTLIGHT_DWELL_MS + 50) })
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull()

    // Manual reopen still opens expired latestSpotlight via What's New
    vi.useRealTimers()
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => {
      const dialog = screen.getByTestId("community-feature-spotlight-dialog")
      expect(dialog.getAttribute("data-spotlight-id")).toBe("rel-expired")
    })
  })

  it("dispatches all CTA primitives via dispatchAppAction with source=spotlight and server-settings fallback", async () => {
    const { client: qc, registry } = await createCommunityQueryOwner()
    const runtime = getCommunityRuntime(qc)
    const navigatePath = vi.fn()
    const openUserSettings = vi.fn()
    runtime.ui.actions.registerUiHandlers({ navigatePath, openUserSettings })

    const spotlight = makeSpotlight()
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [spotlight],
      latestSpotlight: spotlight,
    })
    mocks.fetchState.mockResolvedValue({
      dismissedIds: ["rel-26-12"],
      accountCreatedAt: "2026-01-01T00:00:00.000Z",
      hasSentMessage: true,
    })
    mocks.postDismiss.mockResolvedValue({
      spotlightId: spotlight.id,
      action: "cta_clicked",
      dismissedAt: "2026-12-31T06:00:00.000Z",
    })

    vi.useRealTimers()
    render(
      <CommunityTestProvider client={qc} registry={registry}>
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )

    // 1. open_server_settings with NO active server -> falls back canonically to openUserSettings("appearance")
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-cta")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(openUserSettings).toHaveBeenCalledWith("appearance")
    const dispatchCalls = mocks.trackAnalyticsEvent.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((ev) => ev.name === "app_action.dispatch")
    expect(dispatchCalls[0]).toEqual(expect.objectContaining({
      name: "app_action.dispatch",
      surface: "spotlight",
      target: "open_settings",
      outcome: "ok",
    }))
    expect(typeof dispatchCalls[0]!.durationMs).toBe("number")
    expect(dispatchCalls[0]!.durationMs as number).toBeGreaterThanOrEqual(0)

    // 2. open_server_settings WITH active server + admin role -> navigates to /c/channels/s_1?settings=1&section=appearance
    act(() => { runtime.ui.actions.setCurrentServerId("s_1") })
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-cta")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(navigatePath).toHaveBeenCalledWith("/c/channels/s_1?settings=1&section=appearance")

    // 3. open_panel("tasks") -> opens tasksPanelOpen in-place on desktop
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-1"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(runtime.ui.get().tasksPanelOpen).toBe(true)

    // 4. open_settings("startup")
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-2"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(openUserSettings).toHaveBeenCalledWith("startup")

    // 5. navigate_internal("/c/me/bots")
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-3")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-3"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/bots")
  })

  it("handles open_dialog CTAs and imperative create-server / create-group-dm triggers", async () => {
    const { client: qc, registry } = await createCommunityQueryOwner()
    const runtime = getCommunityRuntime(qc)
    const navigatePath = vi.fn()
    runtime.ui.actions.registerUiHandlers({ navigatePath })

    const dialogSpotlight = makeSpotlight({
      id: "rel-dialogs",
      payload: {
        schemaVersion: 1,
        platforms: ["web"],
        minAccountAgeHours: 24,
        allowIfSentMessage: true,
        slides: [
          {
            headline: { en: "Quick Jump" },
            summary: { en: "Find anything fast." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-dialogs/1111111111111111.html",
              alt: { en: "Dialog preview" },
            },
            cta: { type: "open_dialog", dialogId: "quick-switcher", label: { en: "Search" } },
          },
          {
            headline: { en: "Add Friend" },
            summary: { en: "Invite teammates." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-dialogs/1111111111111111.html",
              alt: { en: "Dialog preview" },
            },
            cta: { type: "open_dialog", dialogId: "add-friend", label: { en: "Add" } },
          },
          {
            headline: { en: "Create Server" },
            summary: { en: "Start a server." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-dialogs/1111111111111111.html",
              alt: { en: "Dialog preview" },
            },
            cta: { type: "open_dialog", dialogId: "create-server", label: { en: "Create" } },
          },
          {
            headline: { en: "Group DM" },
            summary: { en: "Start a group." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-dialogs/1111111111111111.html",
              alt: { en: "Dialog preview" },
            },
            cta: { type: "open_dialog", dialogId: "create-group-dm", label: { en: "New group" } },
          },
        ],
      },
    })
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: dialogSpotlight,
    })

    const onServerOpen = vi.fn()
    const onGroupOpen = vi.fn()
    function ServerHost() {
      useRegisterCreateServerDialog(onServerOpen)
      return null
    }
    function GroupHost() {
      useRegisterCreateGroupDmDialog(onGroupOpen)
      return null
    }

    vi.useRealTimers()
    const view = render(
      <CommunityTestProvider client={qc} registry={registry}>
        <ServerHost />
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )

    // quick-switcher
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-cta")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(mocks.openQuickSwitcher).toHaveBeenCalledTimes(1)

    // add-friend
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-1")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-1"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me/friends?tab=new")

    // create-server
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-2")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-2"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(onServerOpen).toHaveBeenCalledTimes(1)

    // create-group-dm when MeSidebar unmounted -> navigates to /c/me and triggers once mounted
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dot-3")).toBeTruthy())
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-3"))
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    expect(navigatePath).toHaveBeenCalledWith("/c/me")
    expect(onGroupOpen).not.toHaveBeenCalled()

    view.rerender(
      <CommunityTestProvider client={qc} registry={registry}>
        <ServerHost />
        <GroupHost />
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )
    expect(onGroupOpen).toHaveBeenCalledTimes(1)

    // Direct call when mounted
    expect(openCreateServerDialog()).toBe(true)
    expect(openCreateGroupDmDialog()).toBe(true)
    expect(onGroupOpen).toHaveBeenCalledTimes(2)
  })

  it("resolves spotlight platform accurately and safely returns null from useLatestFeatureSpotlight without QueryClient", () => {
    mocks.tauri = true
    mocks.mobile = true
    const uaSpy = vi.spyOn(window.navigator, "userAgent", "get")
    uaSpy.mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")
    expect(resolveSpotlightPlatform("mobile")).toBe("ios")
    uaSpy.mockReturnValue("Mozilla/5.0 (Linux; Android 15)")
    expect(resolveSpotlightPlatform("mobile")).toBe("android")
    uaSpy.mockReturnValue("AlookMobile")
    expect(resolveSpotlightPlatform("mobile")).toBe("mobile")
    uaSpy.mockRestore()

    mocks.mobile = false
    mocks.desktop = true
    expect(resolveSpotlightPlatform("desktop")).toBe("desktop")
    mocks.tauri = false
    mocks.desktop = false
    expect(resolveSpotlightPlatform("mobile")).toBe("mobile")
    expect(resolveSpotlightPlatform("desktop")).toBe("web")

    function Probe() {
      const latest = useLatestFeatureSpotlight(true)
      return <div data-testid="latest-probe">{latest?.id ?? "none"}</div>
    }
    const standalone = render(<Probe />)
    expect(screen.getByTestId("latest-probe").textContent).toBe("none")
    standalone.unmount()

    const qc = makeQueryClient()
    qc.setQueryData<FeatureSpotlightCatalogResponse>(FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY, {
      schemaVersion: 1,
      activeSpotlights: [],
      latestSpotlight: makeSpotlight({ id: "rel-cached" }),
    })
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    )
    expect(screen.getByTestId("latest-probe").textContent).toBe("rel-cached")
  })

  it("cancels in-flight spotlight catalog and user-state queries on pagehide", async () => {
    const { client, registry } = await createCommunityQueryOwner()
    const cancelSpy = vi.spyOn(client, "cancelQueries")
    const view = render(
      <CommunityTestProvider client={client} registry={registry}>
        <FeatureSpotlightGate accountId="u_1" breakpoint="desktop" hasActiveShellOverlay={false} />
      </CommunityTestProvider>,
    )
    act(() => {
      window.dispatchEvent(new Event("pagehide"))
    })
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY })
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey: featureSpotlightStateQueryKey("u_1") })
    view.unmount()
  })

  it("emits StrictMode-safe spotlight.shown once per open, dedupes prefetches, and tracks downloads", async () => {
    mocks.fetchSceneBundle.mockClear()
    const twoSlideSpotlight = makeSpotlight({
      id: "rel-27-01",
      payload: {
        schemaVersion: 1,
        platforms: ["web", "desktop", "mobile", "ios", "android"],
        minAccountAgeHours: 24,
        allowIfSentMessage: true,
        slides: [
          {
            headline: { en: "Slide One" },
            summary: { en: "First slide summary." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-27-01/1111111111111111.html",
              alt: { en: "Slide one preview" },
            },
            cta: { type: "none" },
          },
          {
            headline: { en: "Download Apps" },
            summary: { en: "Install desktop and mobile apps." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-27-01/2222222222222222.html",
              alt: { en: "Slide two preview" },
            },
            cta: { type: "navigate_internal", path: "/download", label: { en: "Download" } },
          },
        ],
      },
    })
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [twoSlideSpotlight],
      latestSpotlight: twoSlideSpotlight,
    })
    mocks.fetchState.mockResolvedValue({
      dismissedIds: [],
      accountCreatedAt: "2026-01-01T00:00:00.000Z",
      hasSentMessage: true,
    })
    mocks.postDismiss.mockResolvedValue({
      spotlightId: twoSlideSpotlight.id,
      action: "dismissed",
      dismissedAt: "2026-12-31T22:00:00.000Z",
    })

    const { client: qc, registry } = await createCommunityQueryOwner()
    const view = render(
      <CommunityTestProvider client={qc} registry={registry}>
        <StrictMode>
          <FeatureSpotlightGate accountId="u_strict" breakpoint="desktop" hasActiveShellOverlay={false} />
        </StrictMode>
      </CommunityTestProvider>,
    )

    await act(async () => { await vi.advanceTimersByTimeAsync(FEATURE_SPOTLIGHT_DWELL_MS + 50) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    vi.useRealTimers()
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dialog")).toBeTruthy())

    const shownEvents = () => mocks.trackAnalyticsEvent.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((ev) => ev.name === "spotlight.shown")

    expect(shownEvents()).toHaveLength(1)
    expect(parseAnalyticsEvent(shownEvents()[0])).not.toBeNull()
    expect(shownEvents()[0]).toEqual({
      kind: "feature",
      name: "spotlight.shown",
      surface: "spotlight_auto",
      target: "rel-27-01",
    })

    // Switching to prefetched slide 2 must not trigger a duplicate scene fetch.
    fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-1"))
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-cta").textContent).toBe("Download"))
    expect(mocks.fetchSceneBundle).toHaveBeenCalledTimes(2)

    // Clicking /download CTA dispatches with target=navigate_download and numeric durationMs.
    fireEvent.click(screen.getByTestId("community-feature-spotlight-cta"))
    await waitFor(() => expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull())
    const dlDispatch = mocks.trackAnalyticsEvent.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .find((ev) => ev.name === "app_action.dispatch")
    expect(dlDispatch).toEqual(expect.objectContaining({
      kind: "operation",
      name: "app_action.dispatch",
      surface: "spotlight",
      target: "navigate_download",
      outcome: "ok",
    }))
    expect(typeof dlDispatch?.durationMs).toBe("number")

    // Reopening manually emits spotlight.shown once more with surface=spotlight_manual.
    act(() => { openFeatureSpotlightModal() })
    await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dialog")).toBeTruthy())
    expect(shownEvents()).toHaveLength(2)
    expect(shownEvents()[1]).toEqual({
      kind: "feature",
      name: "spotlight.shown",
      surface: "spotlight_manual",
      target: "rel-27-01",
    })
    expect(parseAnalyticsEvent(shownEvents()[1])).not.toBeNull()
    view.unmount()
  })

  it("dedupes failing scene loads across slide switches under StrictMode and retries on reopen", async () => {
    const okScene = '<style>.s{opacity:1}</style><div class="s" id="scene-ok"></div>'
    const recoveredScene = '<style>.s{opacity:1}</style><div class="s" id="scene-recovered"></div>'
    let failSlideCalls = 0
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes("2222222222222222.html")) {
        failSlideCalls += 1
        return failSlideCalls === 1
          ? new Response("upstream failure", { status: 500 })
          : new Response(recoveredScene, { status: 200 })
      }
      return new Response(okScene, { status: 200 })
    })
    mocks.fetchSceneBundle.mockImplementation((url, signal) =>
      mocks.realFetchSceneBundle!(String(url), signal as AbortSignal | undefined),
    )

    const spotlight = makeSpotlight({
      id: "rel-retry",
      payload: {
        schemaVersion: 1,
        platforms: ["web", "desktop", "mobile", "ios", "android"],
        minAccountAgeHours: 24,
        allowIfSentMessage: true,
        slides: [
          {
            headline: { en: "Slide A" },
            summary: { en: "Healthy slide." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-retry/1111111111111111.html",
              alt: { en: "Healthy preview" },
            },
            cta: { type: "none" },
          },
          {
            headline: { en: "Slide B" },
            summary: { en: "Failing then recovering slide." },
            visual: {
              kind: "scene_bundle",
              assetKey: "rel-retry/2222222222222222.html",
              alt: { en: "Flaky preview" },
            },
            cta: { type: "none" },
          },
        ],
      },
    })
    mocks.fetchCatalog.mockResolvedValue({
      schemaVersion: 1,
      activeSpotlights: [spotlight],
      latestSpotlight: spotlight,
    })
    mocks.fetchState.mockResolvedValue({
      dismissedIds: [],
      accountCreatedAt: "2026-01-01T00:00:00.000Z",
      hasSentMessage: true,
    })
    mocks.postDismiss.mockResolvedValue({
      spotlightId: spotlight.id,
      action: "dismissed",
      dismissedAt: "2026-12-31T22:00:00.000Z",
    })

    try {
      const { client: qc, registry } = await createCommunityQueryOwner()
      const view = render(
        <CommunityTestProvider client={qc} registry={registry}>
          <StrictMode>
            <FeatureSpotlightGate accountId="u_retry" breakpoint="desktop" hasActiveShellOverlay={false} />
          </StrictMode>
        </CommunityTestProvider>,
      )

      await act(async () => { await vi.advanceTimersByTimeAsync(FEATURE_SPOTLIGHT_DWELL_MS + 50) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      vi.useRealTimers()
      await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dialog")).toBeTruthy())
      await waitFor(() => expect(failSlideCalls).toBe(1))

      // Switch 0 -> 1 -> 0: failing slide 1 must NOT re-fetch or emit duplicate error telemetry
      fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-1"))
      await waitFor(() => expect(screen.getByText("Slide B")).toBeTruthy())
      fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-0"))
      await waitFor(() => expect(screen.getByText("Slide A")).toBeTruthy())
      await new Promise((resolveTick) => setTimeout(resolveTick, 20))

      expect(failSlideCalls).toBe(1)
      const sceneErrors = () => mocks.trackAnalyticsEvent.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((ev) => ev.name === "spotlight.scene_load" && ev.outcome === "error")
      expect(sceneErrors()).toHaveLength(1)
      expect(sceneErrors()[0]).toEqual(expect.objectContaining({
        kind: "operation",
        name: "spotlight.scene_load",
        surface: "spotlight",
        target: "scene_bundle",
        outcome: "error",
        errorCode: "http_5xx",
      }))
      expect(parseAnalyticsEvent(sceneErrors()[0])).not.toBeNull()

      // Close and reopen -> clears per-open failed set and retries slide 1 cleanly to recovery
      fireEvent.click(screen.getByTestId("community-feature-spotlight-close"))
      await waitFor(() => expect(screen.queryByTestId("community-feature-spotlight-dialog")).toBeNull())

      act(() => { openFeatureSpotlightModal() })
      await waitFor(() => expect(screen.getByTestId("community-feature-spotlight-dialog")).toBeTruthy())
      await waitFor(() => expect(failSlideCalls).toBe(2))
      fireEvent.click(screen.getByTestId("community-feature-spotlight-dot-1"))
      await waitFor(() => {
        const iframe = document.querySelector('[data-slot="spotlight-scene-bundle"] iframe')
        expect(iframe?.getAttribute("srcdoc")).toContain('id="scene-recovered"')
      })
      expect(sceneErrors()).toHaveLength(1)
      expect(fetchSpy).toHaveBeenCalledTimes(3)
      view.unmount()
    } finally {
      mocks.fetchSceneBundle.mockImplementation(async () => '<div class="stage"></div>')
      fetchSpy.mockRestore()
    }
  })
})
