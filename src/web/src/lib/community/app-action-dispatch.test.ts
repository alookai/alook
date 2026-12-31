import { parseAnalyticsEvent } from "@alook/shared/analytics"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AppAction } from "@alook/shared/app-action"

const trackAnalyticsEvent = vi.hoisted(() => vi.fn())
const openExternalLink = vi.hoisted(() => vi.fn(() => Promise.resolve()))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent,
}))

vi.mock("@/lib/external-link", () => ({
  openExternalLink,
}))

import {
  dispatchAppAction,
  type AppActionDispatchDeps,
  type AppActionDispatchErrorCode,
  type AppActionDispatchResult,
  type AppActionDispatchSurface,
} from "./app-action-dispatch"

function makeDeps(overrides: Partial<AppActionDispatchDeps> = {}): AppActionDispatchDeps {
  return {
    source: "live_status",
    isMobile: false,
    currentPathname: "/c/channels/srv_1/ch_1",
    openTasksPanel: vi.fn(),
    navigate: vi.fn(),
    ...overrides,
  }
}

describe("dispatchAppAction", () => {
  const originalWindow = globalThis.window

  beforeEach(() => {
    trackAnalyticsEvent.mockReset()
    openExternalLink.mockReset()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
  })

  it("handles none as a clean no-op without emitting telemetry", () => {
    const deps = makeDeps()
    const result: AppActionDispatchResult = dispatchAppAction({ type: "none" }, deps)
    expect(result).toEqual({ ok: true, handled: false })
    expect(deps.openTasksPanel).not.toHaveBeenCalled()
    expect(deps.navigate).not.toHaveBeenCalled()
    expect(trackAnalyticsEvent).not.toHaveBeenCalled()
  })

  it("opens Tasks panel in place on Desktop and navigates to /c/me + Tasks sheet on Mobile", () => {
    const desktopDeps = makeDeps({ isMobile: false, source: "spotlight", startedAtMs: Date.now() - 25 })
    expect(dispatchAppAction({ type: "open_panel", panelId: "tasks" }, desktopDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(desktopDeps.navigate).not.toHaveBeenCalled()
    expect(desktopDeps.openTasksPanel).toHaveBeenCalledTimes(1)
    expect(trackAnalyticsEvent).toHaveBeenCalledWith(expect.objectContaining({
      kind: "operation",
      name: "app_action.dispatch",
      surface: "spotlight",
      target: "open_panel.tasks",
      outcome: "ok",
    }))

    const mobileDetailDeps = makeDeps({
      isMobile: true,
      source: "live_status",
      currentPathname: "/c/channels/srv_1/ch_1",
    })
    expect(dispatchAppAction({ type: "open_panel", panelId: "tasks" }, mobileDetailDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(mobileDetailDeps.navigate).toHaveBeenCalledWith("/c/me")
    expect(mobileDetailDeps.openTasksPanel).toHaveBeenCalledTimes(1)

    // Already on /c/me list view -> opens Tasks sheet without redundant navigation.
    const mobileListDeps = makeDeps({
      isMobile: true,
      source: "home_widget",
      currentPathname: "/c/me",
    })
    expect(dispatchAppAction({ type: "open_panel", panelId: "tasks" }, mobileListDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(mobileListDeps.navigate).not.toHaveBeenCalled()
    expect(mobileListDeps.openTasksPanel).toHaveBeenCalledTimes(1)
  })

  it("routes navigate_internal via SPA navigate and /download via openExternal / openExternalLink", () => {
    const spaDeps = makeDeps({ source: "url" })
    expect(dispatchAppAction({ type: "navigate_internal", path: "/c/me/bots" }, spaDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(spaDeps.navigate).toHaveBeenCalledWith("/c/me/bots")
    expect(trackAnalyticsEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "operation",
      name: "app_action.dispatch",
      surface: "url",
      target: "navigate_internal",
      outcome: "ok",
    }))
    expect(parseAnalyticsEvent(trackAnalyticsEvent.mock.calls.at(-1)![0])).not.toBeNull()

    const customExternal = vi.fn()
    const dlCustomDeps = makeDeps({ source: "spotlight", openExternal: customExternal })
    expect(dispatchAppAction({ type: "navigate_internal", path: "/download" }, dlCustomDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(customExternal).toHaveBeenCalledWith("/download")
    expect(dlCustomDeps.navigate).not.toHaveBeenCalled()
    expect(openExternalLink).not.toHaveBeenCalled()
    expect(trackAnalyticsEvent).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "operation",
      name: "app_action.dispatch",
      surface: "spotlight",
      target: "navigate_download",
      outcome: "ok",
    }))
    expect(parseAnalyticsEvent(trackAnalyticsEvent.mock.calls.at(-1)![0])).not.toBeNull()

    const winOpen = vi.fn()
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        open: winOpen,
        location: { protocol: "https:", origin: "https://staging.alook.ai" },
      },
    })
    const dlHttpsDeps = makeDeps({ source: "spotlight" })
    expect(dispatchAppAction({ type: "navigate_internal", path: "/download" }, dlHttpsDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openExternalLink).toHaveBeenLastCalledWith("https://staging.alook.ai/download")
    expect(winOpen).not.toHaveBeenCalled()

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        open: winOpen,
        location: { protocol: "http:", origin: "http://localhost:3000" },
      },
    })
    expect(dispatchAppAction({ type: "navigate_internal", path: "/download" }, dlHttpsDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openExternalLink).toHaveBeenLastCalledWith("http://localhost:3000/download")

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        open: winOpen,
        location: { protocol: "tauri:", origin: "tauri://localhost" },
      },
    })
    expect(dispatchAppAction({ type: "navigate_internal", path: "/download" }, dlHttpsDeps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openExternalLink).toHaveBeenLastCalledWith("https://alook.ai/download")
    expect(winOpen).not.toHaveBeenCalled()
  })

  it("supports open_settings, open_server_settings with fallback, and open_dialog", () => {
    const openSettings = vi.fn()
    const openDialog = vi.fn()
    const handledServer = vi.fn(() => true)
    const deps = makeDeps({
      source: "spotlight",
      openSettings,
      openServerSettings: handledServer,
      openDialog,
    })

    expect(dispatchAppAction({ type: "open_settings", tab: "appearance" }, deps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openSettings).toHaveBeenCalledWith("appearance")

    expect(dispatchAppAction({ type: "open_settings", tab: "language" }, deps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openSettings).toHaveBeenLastCalledWith("language")

    expect(
      dispatchAppAction({ type: "open_server_settings", tab: "overview", fallbackTab: "profile" }, deps),
    ).toEqual({ ok: true, handled: true })
    expect(handledServer).toHaveBeenCalledWith("overview", "profile")
    expect(openSettings).toHaveBeenCalledTimes(2)

    // When openServerSettings returns false or is omitted, falls back to openSettings(fallbackTab).
    const declinedServer = vi.fn(() => false)
    const fallbackDeps = makeDeps({
      source: "spotlight",
      openSettings,
      openServerSettings: declinedServer,
    })
    expect(
      dispatchAppAction(
        { type: "open_server_settings", tab: "channels", fallbackTab: "notifications" },
        fallbackDeps,
      ),
    ).toEqual({ ok: true, handled: true })
    expect(declinedServer).toHaveBeenCalledWith("channels", "notifications")
    expect(openSettings).toHaveBeenLastCalledWith("notifications")

    const omittedServerDeps = makeDeps({ source: "spotlight", openSettings })
    expect(
      dispatchAppAction(
        { type: "open_server_settings", tab: "trust", fallbackTab: "privacy" },
        omittedServerDeps,
      ),
    ).toEqual({ ok: true, handled: true })
    expect(openSettings).toHaveBeenLastCalledWith("privacy")

    expect(dispatchAppAction({ type: "open_dialog", dialogId: "quick-switcher" }, deps)).toEqual({
      ok: true,
      handled: true,
    })
    expect(openDialog).toHaveBeenCalledWith("quick-switcher")
  })

  it("fails closed with 0-PII error codes for invalid or unhandled actions", () => {
    const surfaces: readonly AppActionDispatchSurface[] = ["live_status", "home_widget", "url", "spotlight"]
    const expectedErrors: readonly AppActionDispatchErrorCode[] = [
      "unknown_panel",
      "invalid_action",
      "unhandled_action",
    ]
    expect(surfaces).toHaveLength(4)
    expect(expectedErrors).toHaveLength(3)

    const deps = makeDeps()
    expect(
      dispatchAppAction({ type: "open_panel", panelId: "bogus" as never }, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "unknown_panel" })

    expect(
      dispatchAppAction({ type: "navigate_internal", path: "//evil.example" as never }, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "invalid_action" })

    expect(
      dispatchAppAction({ type: "open_settings", tab: "profile" }, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "unhandled_action" })

    expect(
      dispatchAppAction({ type: "open_server_settings", tab: "overview", fallbackTab: "profile" }, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "unhandled_action" })

    expect(
      dispatchAppAction({ type: "open_dialog", dialogId: "add-friend" }, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "unhandled_action" })

    expect(
      dispatchAppAction({ type: "unknown" } as unknown as AppAction, deps),
    ).toEqual({ ok: false, handled: false, errorCode: "invalid_action" })
  })
})
