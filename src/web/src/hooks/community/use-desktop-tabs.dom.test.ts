import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import {
  createInitialDesktopTabsState,
  persistDesktopTabsState,
  reduceDesktopTabsState,
} from "@/lib/community/navigation/desktop-tabs-store"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { useDesktopTabs } from "./use-desktop-tabs"

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: () => null,
}))

vi.mock("./use-quick-switcher-shortcut", () => ({
  openQuickSwitcherForNewTab: vi.fn(),
}))

const TEST_ADAPTER = createStaticDesktopChromeAdapter({
  chromeMode: "integrated-left-controls",
  insets: { left: 80, right: 0, height: 38 },
  isFullscreen: false,
  isMaximized: false,
  isWindowFocused: true,
  supportsSnapHover: false,
  maximizeButtonState: "idle",
})

describe("useDesktopTabs silent anchorSeq lifecycle", () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it("clears stale silentRestoreRef on external sync-route away from a DM tab and on explicit clearSilentRestoreAnchorSeq", () => {
    const accountId = "user-dm-anchor"
    let seed = createInitialDesktopTabsState(accountId, "/c/channels/s1/c1", 10)
    seed = reduceDesktopTabsState(seed, {
      type: "open-tab",
      pathname: "/c/me/dm-a",
      activate: false,
      now: 20,
    }).state
    const dmTab = seed.tabs.find((tab) => tab.routeKey === "/c/me/dm-a")!
    seed = reduceDesktopTabsState(seed, {
      type: "record-anchor-seq",
      tabId: dmTab.id,
      anchorSeq: 42,
    }).state
    persistDesktopTabsState(seed)

    const onNavigate = vi.fn()
    const { result, rerender } = renderHook(
      ({ frameHref }: { frameHref: string }) =>
        useDesktopTabs({
          accountId,
          frameHref,
          enabled: true,
          adapter: TEST_ADAPTER,
          onNavigate,
        }),
      { initialProps: { frameHref: "/c/channels/s1/c1" } },
    )

    // Tab switch to DM A seeds silentRestoreRef with its saved anchorSeq.
    act(() => {
      result.current.selectTab(dmTab.id)
    })
    expect(onNavigate).toHaveBeenCalledWith("/c/me/dm-a")
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBe(42)

    // External sidebar navigation away (bypassing navigateToTab) clears stale silentRestoreRef.
    rerender({ frameHref: "/c/channels/s1/c2" })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBeNull()

    // Returning to DM A externally via sidebar must NOT replay stale anchorSeq 42.
    rerender({ frameHref: "/c/me/dm-a" })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBeNull()
  })

  it("clears silentRestoreRef immediately when clearSilentRestoreAnchorSeq is called on DM commit", () => {
    const accountId = "user-dm-commit"
    let seed = createInitialDesktopTabsState(accountId, "/c/channels/s1/c1", 10)
    seed = reduceDesktopTabsState(seed, {
      type: "open-tab",
      pathname: "/c/me/dm-b",
      activate: false,
      now: 20,
    }).state
    const dmTab = seed.tabs.find((tab) => tab.routeKey === "/c/me/dm-b")!
    seed = reduceDesktopTabsState(seed, {
      type: "record-anchor-seq",
      tabId: dmTab.id,
      anchorSeq: 99,
    }).state
    persistDesktopTabsState(seed)

    const onNavigate = vi.fn()
    const { result } = renderHook(() =>
      useDesktopTabs({
        accountId,
        frameHref: "/c/channels/s1/c1",
        enabled: true,
        adapter: TEST_ADAPTER,
        onNavigate,
      }),
    )

    act(() => {
      result.current.selectTab(dmTab.id)
    })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-b")).toBe(99)

    act(() => {
      result.current.bridge.clearSilentRestoreAnchorSeq("/c/me/dm-b")
    })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-b")).toBeNull()
  })
})
