import { createStore } from "@tanstack/store"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as m from "#paraglide/messages"
import { setLocale } from "#paraglide/runtime"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { guardDesktopPane, useRegisterDesktopPaneClose } from "@/contexts/community/desktop-pane-context"
import { desktopSlotId, useDesktopHistoryTabId } from "@/contexts/community/desktop-tabs"
import { commitCommunityApplicationHistory } from "@/lib/community/navigation/application-location"
import * as desktopTabsStore from "@/lib/community/navigation/desktop-tabs-store"
import {
  createInitialDesktopTabsState,
  desktopTabsStorageKey,
  persistDesktopTabsState,
  reduceDesktopTabsState,
} from "@/lib/community/navigation/desktop-tabs-store"
import { createStaticDesktopChromeAdapter } from "@/lib/desktop-chrome/tauri-chrome-adapter"
import { openQuickSwitcherForNewTab } from "./use-quick-switcher-shortcut"
import { useDesktopTabs } from "./use-desktop-tabs"

const projections = vi.hoisted(() => ({
  registry: vi.fn(),
  toast: vi.fn<(message: string, options?: { action?: { label: string; onClick: () => void } }) => void>(),
}))

vi.mock("sonner", () => ({ toast: projections.toast }))

function makeRegistry(accountId: string) {
  return {
    accountId,
    authenticationBindings: createStore({ confirmed: true }),
    authenticationView: createStore({ active: true }),
    runtime: { lifecycle: createStore({ active: true, generation: 0 }) },
    sessionViewer: () => accountId,
    collections: { channels: new Map(), messages: new Map() },
  }
}

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalCommunityDbRegistry: projections.registry,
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

describe("useDesktopTabs", () => {
  beforeEach(() => {
    projections.registry.mockReset().mockReturnValue(null)
    projections.toast.mockClear()
    window.localStorage.clear()
  })

  it("qualifies same-URL browser history by account and ignores it outside native desktop", () => {
    const href = "/c/me/dm-a"
    const original = { state: window.history.state, href: window.location.href }
    window.history.replaceState(null, "", href)
    const { result, rerender } = renderHook((account: string | null) => useDesktopHistoryTabId(account), {
      initialProps: "a" as string | null,
    })
    try {
      expect(result.current).toBeNull()
      act(() => commitCommunityApplicationHistory("push", href, { accountId: "a", tabId: "slot_1" }))
      expect(result.current).toBe("slot_1")
      const focused = window.history.state
      act(() => commitCommunityApplicationHistory("push", href, null))
      expect(result.current).toBeNull()
      act(() => {
        window.history.replaceState(focused, "", href)
        window.dispatchEvent(new Event("popstate"))
      })
      expect(result.current).toBe("slot_1")
      rerender("b")
      expect(result.current).toBeNull()
      rerender(null)
      expect(result.current).toBeNull()
    } finally {
      window.history.replaceState(original.state, "", original.href)
    }
  })

  it("captures only the primary timeline, independently of another viewport at the same destination", () => {
    const original = { state: window.history.state, href: window.location.href }
    projections.registry.mockReturnValue({
      ...makeRegistry("reader"),
      collections: {
        channels: new Map(),
        messages: new Map([
          ["home", { channelId: "dm", seq: 2 }],
          ["primary", { channelId: "dm", seq: 17 }],
          ["pane", { channelId: "dm", seq: 93 }],
        ]),
      },
    })
    const main = document.createElement("div")
    main.id = "community-main-content"
    const timeline = (id: string) => {
      const stream = document.createElement("div")
      stream.dataset.alook = "message-stream"
      const viewport = document.createElement("div")
      viewport.dataset.slot = "scroll-area-viewport"
      Object.defineProperties(viewport, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } })
      const row = document.createElement("div")
      row.dataset.msgId = id
      row.getBoundingClientRect = () => new DOMRect(0, id === "primary" ? -17.5 : 12, 300, 60)
      viewport.appendChild(row)
      stream.appendChild(viewport)
      return stream
    }
    main.appendChild(timeline("home"))
    main.appendChild(timeline("pane"))
    document.body.appendChild(main)
    try {
      const { result } = renderHook(() => useDesktopTabs({
        accountId: "reader", frameHref: "/c/me/dm", enabled: true, adapter: TEST_ADAPTER, onNavigate: vi.fn(),
      }))
      act(() => { result.current.bridge.openInTab("/c/me/dm", { activate: true }) })
      expect(result.current.state.home.anchorSeq).toBe(2)
      const slots = result.current.bridge.focusedSlots
      const primary = document.createElement("div")
      primary.dataset.desktopPrimary = ""
      primary.appendChild(timeline("primary"))
      const inactive = document.createElement("div")
      inactive.hidden = true
      inactive.dataset.desktopPrimary = ""
      inactive.appendChild(timeline("pane"))
      main.replaceChildren(inactive, timeline("pane"), primary, timeline("pane"))
      const tabId = result.current.state.tabs[0]!.id
      const pop = (state: unknown, href = "/c/me/dm") => {
        act(() => {
          window.history.replaceState(state, "", href)
          window.dispatchEvent(new Event("popstate"))
        })
      }
      pop(null)
      expect(result.current.state.tabs[0]?.anchorSeq).toBe(17)
      expect(result.current.bridge.focusedSlots).toBe(slots)
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm")).toBe(2)
      main.replaceChildren(timeline("home"))
      const focused = { alookDesktopSlot: { accountId: "reader", tabId } }
      pop(focused)
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm")).toBe(17)
      pop(null, "/c/me/dm?seq=4")
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm")).toBeNull()
      pop({ alookDesktopSlot: { accountId: "foreign", tabId } })
      expect(result.current.state.activeTabId).toBe("home")
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm")).toBeNull()
    } finally {
      main.remove()
      window.history.replaceState(original.state, "", original.href)
    }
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
    expect(onNavigate).toHaveBeenCalledWith("/c/me/dm-a", { accountId, tabId: dmTab.id })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBe(42)

    // External sidebar navigation away (bypassing navigateToTab) clears stale silentRestoreRef.
    rerender({ frameHref: "/c/channels/s1/c2" })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBeNull()

    // Returning to DM A externally via sidebar must NOT replay stale anchorSeq 42.
    rerender({ frameHref: "/c/me/dm-a" })
    expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBeNull()
  })

  it("publishes identical URLs in distinct slots, follows history and rejects stale account actions", () => {
    const onNavigate = vi.fn()
    const frameHref = "/c/me/dm-a?view=full"
    const { result, rerender } = renderHook(
      ({ accountId, frameTabId }: { accountId: string; frameTabId: string | null }) =>
        useDesktopTabs({ accountId, frameHref, frameTabId, enabled: true, adapter: TEST_ADAPTER, onNavigate }),
      { initialProps: { accountId: "a", frameTabId: null as string | null } },
    )
    const original = result.current.bridge
    act(() => { expect(original.openInTab(frameHref, { activate: true })).toBe(true) })
    const tabId = result.current.state.tabs[0]!.id
    const slots = result.current.bridge.focusedSlots
    expect(slots).toEqual([{ slotId: JSON.stringify(["a", tabId]), routeKey: "/c/me/dm-a" }])
    expect(onNavigate).toHaveBeenLastCalledWith(frameHref, { accountId: "a", tabId })
    rerender({ accountId: "a", frameTabId: tabId })
    act(() => result.current.selectHome())
    expect(onNavigate).toHaveBeenLastCalledWith(frameHref, null)
    rerender({ accountId: "a", frameTabId: null })
    expect(result.current.bridge.focusedSlots).toBe(slots)
    expect(result.current.state.activeTabId).toBe("home")
    rerender({ accountId: "a", frameTabId: tabId })
    expect(result.current.state.activeTabId).toBe(tabId)
    rerender({ accountId: "a", frameTabId: "retired" })
    expect(result.current.state.activeTabId).toBe("home")
    rerender({ accountId: "b", frameTabId: null })
    expect(result.current.bridge.accountId).toBe("b")
    expect(result.current.bridge.focusedSlots).toEqual([])
    expect(original.openInTab("/c/me/dm-b", { activate: true })).toBe(false)
    expect(result.current.state.tabs).toHaveLength(0)
    expect(onNavigate).toHaveBeenCalledTimes(2)
  })

  it("keeps slot identity on title and scroll changes", () => {
    const accountId = "slots"
    const frameHref = "/c/me"
    const owner = desktopTabsStore.createDesktopTabsStore(accountId, frameHref, { persist: false })
    const factory = vi.spyOn(desktopTabsStore, "createDesktopTabsStore").mockReturnValue(owner)
    try {
      const { result } = renderHook(() => useDesktopTabs({
        accountId, frameHref, enabled: true, adapter: TEST_ADAPTER, onNavigate: vi.fn(),
      }))
      act(() => { result.current.bridge.openInTab("/c/me/dm-a", { activate: true }) })
      const tabId = result.current.state.tabs[0]!.id
      const slotId = JSON.stringify([accountId, tabId])
      const slots = result.current.bridge.focusedSlots
      expect(slots).toEqual([{ slotId, routeKey: "/c/me/dm-a" }])

      act(() => { owner.dispatch({ type: "record-anchor-seq", tabId, anchorSeq: 23 }) })
      expect(result.current.state.tabs[0]).toMatchObject({ anchorSeq: 23 })
      expect(result.current.bridge.focusedSlots).toBe(slots)
    } finally {
      factory.mockRestore()
    }
  })

  it("consumes an explicit background sequence once without persisting it or losing the selected view", () => {
    const onNavigate = vi.fn()
    const { result } = renderHook(() => useDesktopTabs({
      accountId: "links", frameHref: "/c/me", enabled: true, adapter: TEST_ADAPTER, onNavigate,
    }))
    act(() => {
      expect(result.current.bridge.openInTab("/c/me/dm?view=full&seq=71#tail")).toBe(true)
    })
    expect(onNavigate).not.toHaveBeenCalled()
    const tab = result.current.state.tabs[0]!
    expect(tab.lastHref).toBe("/c/me/dm?view=full")
    act(() => result.current.selectTab(tab.id))
    const slot = { accountId: "links", tabId: tab.id }
    expect(onNavigate).toHaveBeenLastCalledWith("/c/me/dm?view=full&seq=71", slot)
    act(() => result.current.selectHome())
    act(() => { result.current.bridge.openInTab("/c/me/dm", { activate: true }) })
    expect(onNavigate).toHaveBeenLastCalledWith("/c/me/dm?view=full", slot)
    act(() => { result.current.bridge.openInTab("/c/me/dm?seq=9", { activate: true }) })
    expect(onNavigate).toHaveBeenLastCalledWith("/c/me/dm?view=full&seq=9", slot)
    expect(result.current.state.tabs[0]?.lastHref).toBe("/c/me/dm?view=full")
  })

  it("keeps bridge stable across tab switches without onBridgeChange(null) churn", () => {
    const frameHref = "/c/me/dm-a"
    const onNavigate = vi.fn()
    const onBridgeChange = vi.fn()
    const { result, unmount } = renderHook(() => useDesktopTabs({
      accountId: "author", frameHref, enabled: true, adapter: TEST_ADAPTER, onNavigate, onBridgeChange,
    }))
    act(() => { result.current.bridge.openInTab(frameHref, { activate: true }) })
    const bridgeAfterOpen = result.current.bridge
    onBridgeChange.mockClear()
    act(() => result.current.selectHome())
    expect(result.current.bridge).toBe(bridgeAfterOpen)
    expect(onBridgeChange).not.toHaveBeenCalledWith(null)
    expect(result.current.state.home.routeKey).toBe(frameHref)
    expect(result.current.state.tabs[0]?.routeKey).toBe(frameHref)
    unmount()
    expect(onBridgeChange).toHaveBeenLastCalledWith(null)
  })

  it("guards window close on Home unsaved changes, supports force close, bulk closes, cycling, index shortcuts, and native close requests", () => {
    let closeRequestHandler: (() => void) | null = null
    const closeWindow = vi.fn(async () => {})
    const adapter = {
      ...TEST_ADAPTER,
      windowActions: { ...TEST_ADAPTER.windowActions, close: closeWindow },
      onNativeCloseTabRequest: (cb: () => void) => { closeRequestHandler = cb; return () => { closeRequestHandler = null } },
    }
    const onNavigate = vi.fn()
    const { result } = renderHook(() => useDesktopTabs({
      accountId: "bulk", frameHref: "/c/me", enabled: true, adapter, onNavigate,
    }))

    // Guarded Home side panel blocks Cmd+W window close when 0 focused tabs
    const releaseHome = guardDesktopPane(desktopSlotId("bulk", "home"))
    act(() => closeRequestHandler?.())
    expect(closeWindow).not.toHaveBeenCalled()
    releaseHome()
    act(() => closeRequestHandler?.())
    expect(closeWindow).toHaveBeenCalledTimes(1)

    // Open 3 tabs, test togglePin, cycle, activateIndex, closeTabsToRight, closeOtherTabs, reopen, force close
    act(() => {
      result.current.bridge.openInTab("/c/me/a", { activate: true })
      result.current.bridge.openInTab("/c/me/b", { activate: false })
      result.current.bridge.openInTab("/c/me/c", { activate: false })
    })
    const [tabA, tabB, tabC] = result.current.state.tabs
    act(() => result.current.togglePin(tabA!.id))
    expect(result.current.state.tabs[0]?.pinned).toBe(true)

    act(() => result.current.closeTabsToRight(tabB!.id))
    expect(result.current.state.tabs.map(t => t.id)).toEqual([tabA!.id, tabB!.id])

    act(() => result.current.reopenClosedTab())
    expect(result.current.state.tabs.map(t => t.routeKey)).toContain("/c/me/c")

    act(() => result.current.closeOtherTabs(tabA!.id))
    expect(result.current.state.tabs.map(t => t.id)).toEqual([tabA!.id])

    // Force close closes even a pinned tab (e.g. voluntary leave / access revoked)
    act(() => result.current.selectTab(tabA!.id))
    const pane = Object.assign(document.createElement("div"), { innerHTML: "<button>x</button>" })
    pane.setAttribute("data-desktop-side-pane", "")
    document.body.appendChild(pane)
    const onSideClose = vi.fn(() => true)
    const reg = renderHook(() => useRegisterDesktopPaneClose({ current: pane }, true, onSideClose))
    const fireW = () => act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true }))
    })
    try {
      ;(pane.firstElementChild as HTMLElement).focus()
      act(() => closeRequestHandler?.())
      fireW()
      expect(onSideClose).toHaveBeenCalledTimes(2)
      expect(result.current.state.tabs).toHaveLength(1)
      act(() => result.current.bridge.closeActiveTab({ force: true }))
      expect(result.current.state.tabs).toHaveLength(0)
    } finally {
      reg.unmount()
      pane.remove()
    }
    fireW()
    expect(closeWindow).toHaveBeenCalledTimes(2)
    expect(result.current.state.activeTabId).toBe("home")
    expect(result.current.bridge.ownsTab?.(tabC!.id, "/c/me/c")).toBe(false)
  })

  it("allows the picker and existing focus at the pin limit and refuses new or invalid routes", () => {
    let seed = createInitialDesktopTabsState("cap", "/c/me", 0)
    for (let i = 0; i < 9; i++) {
      seed = reduceDesktopTabsState(seed, { type: "open-tab", pathname: `/c/me/dm-${i}`, activate: false, now: i + 1 }).state
      seed = reduceDesktopTabsState(seed, { type: "toggle-pin", tabId: seed.tabs[seed.tabs.length - 1]!.id }).state
    }
    persistDesktopTabsState(seed)
    const onNavigate = vi.fn()
    const { result } = renderHook(() => useDesktopTabs({
      accountId: "cap", frameHref: "/c/me", enabled: true, adapter: TEST_ADAPTER, onNavigate,
    }))
    const before = result.current.state
    expect(result.current.canOpenNewTab).toBe(true)
    act(() => result.current.openNewTab())
    expect(openQuickSwitcherForNewTab).toHaveBeenCalled()
    expect(result.current.bridge.openInTab("/c/me/extra", { activate: true })).toBe(false)
    expect(result.current.bridge.openInTab("/pricing", { activate: true })).toBe(false)
    expect(result.current.state).toBe(before)
    act(() => { expect(result.current.bridge.openInTab("/c/me/dm-2", { activate: true })).toBe(true) })
    expect(result.current.state.activeTabId).toBe(before.tabs[2]!.id)
    expect(onNavigate).toHaveBeenCalledTimes(1)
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

  it("ignores unsettled frame-1 viewports, clears stale anchors when following tail, and still captures detached channel and DM anchors", () => {
    projections.registry.mockReturnValue({
      ...makeRegistry("reader-tabs"),
      collections: {
        channels: new Map(),
        messages: new Map([
          ["m1", { channelId: "c1", seq: 1 }],
          ["m25", { channelId: "c1", seq: 25 }],
          ["dm1", { channelId: "dm-a", seq: 1 }],
          ["dm30", { channelId: "dm-a", seq: 30 }],
        ]),
      },
    })
    const main = document.createElement("div")
    main.id = "community-main-content"
    const mountStream = (msgId: string, attrs: { readReady: string; followingTail: string }, scrollTop = 0) => {
      const primary = document.createElement("div")
      primary.dataset.desktopPrimary = ""
      const stream = document.createElement("div")
      stream.dataset.alook = "message-stream"
      const viewport = document.createElement("div")
      viewport.dataset.slot = "scroll-area-viewport"
      Object.defineProperties(viewport, {
        clientHeight: { value: 400, configurable: true },
        scrollHeight: { value: 2000, configurable: true },
        scrollTop: { value: scrollTop, writable: true, configurable: true },
      })
      const content = document.createElement("div")
      content.setAttribute("data-message-list-content", "")
      content.setAttribute("data-read-position-ready", attrs.readReady)
      content.setAttribute("data-following-tail", attrs.followingTail)
      const row = document.createElement("div")
      row.dataset.msgId = msgId
      row.getBoundingClientRect = () => new DOMRect(0, 12, 300, 60)
      content.appendChild(row)
      viewport.appendChild(content)
      stream.appendChild(viewport)
      primary.appendChild(stream)
      main.replaceChildren(primary)
    }
    document.body.appendChild(main)
    try {
      let seed = createInitialDesktopTabsState("reader-tabs", "/c/channels/s1/c1", 10)
      seed = reduceDesktopTabsState(seed, { type: "open-tab", pathname: "/c/me/dm-a", activate: false, now: 20 }).state
      const dmTabId = seed.tabs[0]!.id
      seed = reduceDesktopTabsState(seed, { type: "record-anchor-seq", tabId: "home", anchorSeq: 77 }).state
      seed = reduceDesktopTabsState(seed, { type: "record-anchor-seq", tabId: dmTabId, anchorSeq: 88 }).state
      persistDesktopTabsState(seed)

      const { result } = renderHook(() => useDesktopTabs({
        accountId: "reader-tabs", frameHref: "/c/channels/s1/c1", enabled: true, adapter: TEST_ADAPTER, onNavigate: vi.fn(),
      }))

      // 1. Frame-1 unsettled (data-read-position-ready="false", scrollTop=0) must return undefined (keep prior anchor, never capture row 1).
      mountStream("m1", { readReady: "false", followingTail: "true" }, 0)
      act(() => { result.current.selectTab(dmTabId) })
      expect(result.current.state.home.anchorSeq).toBe(77)

      // 2. Following tail (data-following-tail="true") even if scrollTop=0 clears stale DM anchorSeq to null.
      mountStream("dm1", { readReady: "true", followingTail: "true" }, 0)
      act(() => { result.current.selectHome() })
      expect(result.current.state.tabs[0]?.anchorSeq).toBeNull()

      // 3. Genuinely detached channel tab captures anchorSeq 25.
      mountStream("m25", { readReady: "true", followingTail: "false" }, 200)
      act(() => { result.current.selectTab(dmTabId) })
      expect(result.current.state.home.anchorSeq).toBe(25)

      // 4. Genuinely detached DM tab captures anchorSeq 30 and restores it via silentRestore.
      mountStream("dm30", { readReady: "true", followingTail: "false" }, 200)
      act(() => { result.current.selectHome() })
      expect(result.current.state.tabs[0]?.anchorSeq).toBe(30)
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/channels/s1/c1")).toBe(25)

      // 5. Following tail on channel clears anchorSeq 25 back to null.
      mountStream("m25", { readReady: "true", followingTail: "true" }, 200)
      act(() => { result.current.selectTab(dmTabId) })
      expect(result.current.state.home.anchorSeq).toBeNull()
      expect(result.current.bridge.peekSilentRestoreAnchorSeq("/c/me/dm-a")).toBe(30)
    } finally {
      main.remove()
    }
  })

  it("starts channel.switch nav timer with surface desktop_tab when selecting channel or DM tabs", async () => {
    const analytics = await import("@/lib/analytics-foundation")
    const startSpy = vi.spyOn(analytics, "startAnalyticsTimer")
    try {
      let seed = createInitialDesktopTabsState("nav-tabs", "/c/channels/s1/c1", 10)
      seed = reduceDesktopTabsState(seed, { type: "open-tab", pathname: "/c/me/dm-a", activate: false, now: 20 }).state
      seed = reduceDesktopTabsState(seed, { type: "open-tab", pathname: "/c/channels/s1/c2", activate: false, now: 30 }).state
      seed = reduceDesktopTabsState(seed, { type: "open-tab", pathname: "/c/me/friends", activate: false, now: 40 }).state
      persistDesktopTabsState(seed)

      const dmTab = seed.tabs.find((t) => t.routeKey === "/c/me/dm-a")!
      const channelTab = seed.tabs.find((t) => t.routeKey === "/c/channels/s1/c2")!
      const friendsTab = seed.tabs.find((t) => t.routeKey === "/c/me/friends")!

      const { result } = renderHook(() => useDesktopTabs({
        accountId: "nav-tabs", frameHref: "/c/channels/s1/c1", enabled: true, adapter: TEST_ADAPTER, onNavigate: vi.fn(),
      }))

      act(() => { result.current.selectTab(dmTab.id) })
      expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "cold",
        matchId: "dm-a",
        preservePointerDown: true,
      })

      act(() => { result.current.selectTab(channelTab.id) })
      expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "cold",
        matchId: "c2",
        preservePointerDown: true,
      })

      act(() => { result.current.selectHome() })
      expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "cold",
        matchId: "c1",
        preservePointerDown: true,
      })

      startSpy.mockClear()
      act(() => { result.current.selectTab(friendsTab.id) })
      expect(startSpy).not.toHaveBeenCalled()

      // Keyboard shortcuts (Ctrl/Cmd+1..9 and Ctrl+Tab) route through navigateToTab and arm channel.switch
      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true, cancelable: true }))
      })
      expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "cold",
        matchId: "dm-a",
        preservePointerDown: true,
      })

      act(() => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true, cancelable: true }))
      })
      expect(startSpy).toHaveBeenLastCalledWith("nav", "channel.switch", {
        surface: "desktop_tab",
        target: "cold",
        matchId: "c2",
        preservePointerDown: true,
      })
    } finally {
      startSpy.mockRestore()
      analytics.resetAnalyticsFoundationForTests()
    }
  })

  it("emits localized cap toasts for guarded and unguarded open/reopen attempts", () => {
    setLocale("zh-CN", { reload: false })
    let seed = createInitialDesktopTabsState("cap-i18n", "/c/channels/s1/c0", 10)
    for (let i = 1; i <= 9; i += 1) {
      seed = reduceDesktopTabsState(seed, {
        type: "open-tab",
        pathname: `/c/channels/s1/c${i}`,
        activate: false,
        now: 10 + i,
      }).state
    }
    // Open a 10th tab so tab c1 is legitimately evicted into closedStack
    seed = reduceDesktopTabsState(seed, {
      type: "open-tab",
      pathname: "/c/channels/s1/c10",
      activate: false,
      now: 30,
    }).state
    // Pin the first 8 tabs, leaving the 9th unpinned and guarded
    const tabIds = seed.tabs.map((tab) => tab.id)
    for (const id of tabIds.slice(0, 8)) {
      seed = reduceDesktopTabsState(seed, { type: "toggle-pin", tabId: id }).state
    }
    const guardedTabId = tabIds[8]!
    persistDesktopTabsState(seed)

    const releaseGuard = guardDesktopPane(desktopSlotId("cap-i18n", guardedTabId))
    try {
      const { result } = renderHook(() => useDesktopTabs({
        accountId: "cap-i18n",
        frameHref: "/c/channels/s1/c0",
        enabled: true,
        adapter: TEST_ADAPTER,
        onNavigate: vi.fn(),
      }))

      // Guarded open & reopen
      act(() => { result.current.bridge.openInTab("/c/channels/s1/extra") })
      expect(projections.toast).toHaveBeenLastCalledWith(m.community_shell_tabs_cap_guarded_open())

      act(() => { result.current.reopenClosedTab() })
      expect(projections.toast).toHaveBeenLastCalledWith(m.community_shell_tabs_cap_guarded_reopen())

      // Pin the 9th tab too -> unguarded open & reopen
      releaseGuard()
      act(() => { result.current.togglePin(guardedTabId) })
      act(() => { result.current.bridge.openInTab("/c/channels/s1/extra-2") })
      expect(projections.toast).toHaveBeenLastCalledWith(m.community_shell_tabs_cap_open())
      act(() => { result.current.reopenClosedTab() })
      expect(projections.toast).toHaveBeenLastCalledWith(m.community_shell_tabs_cap_reopen())
    } finally {
      releaseGuard()
      setLocale("en", { reload: false })
    }
  })
})
