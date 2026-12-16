import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createDesktopTabsStore,
  createInitialDesktopTabsState,
  DESKTOP_TABS_MAX_COUNT,
  desktopTabsStorageKey,
  loadPersistedDesktopTabsState,
  persistDesktopTabsState,
  reduceDesktopTabsState,
} from "./desktop-tabs-store"
import { resetNavigationMemoryCache } from "./navigation-memory"
import { WORK_DRAFT_TAB_ROUTE_KEY } from "./tab-route-key"

describe("desktop-tabs-store", () => {
  let backing: Map<string, string>

  beforeEach(() => {
    backing = new Map()
    vi.unstubAllGlobals()
    vi.stubGlobal("window", new EventTarget())
    vi.stubGlobal("localStorage", {
      get length() {
        return backing.size
      },
      key: vi.fn((index: number) => Array.from(backing.keys())[index] ?? null),
      getItem: vi.fn((key: string) => backing.get(key) ?? null),
      setItem: vi.fn((key: string, value: string) => {
        backing.set(key, value)
      }),
      removeItem: vi.fn((key: string) => {
        backing.delete(key)
      }),
    })
    resetNavigationMemoryCache()
  })

  it("deduplicates normalized routes and focuses existing tabs without creating duplicates", () => {
    let state = createInitialDesktopTabsState("acc_1", "/c/channels/s1/c1", 100)
    state = reduceDesktopTabsState(state, {
      type: "open-tab",
      pathname: "/c/channels/s1/c2",
      activate: true,
      now: 200,
    }).state
    expect(state.tabs).toHaveLength(2)

    const dup = reduceDesktopTabsState(state, {
      type: "sync-route",
      pathname: "/c/channels/s1/c1?seq=55#message-55",
      now: 300,
    })
    expect(dup.state.tabs).toHaveLength(2)
    expect(dup.state.activeTabId).toBe(state.tabs[0]!.id)
  })

  it("protects pinned tabs from in-place navigation overwrite and keeps pinned tabs contiguous on the left", () => {
    let state = createInitialDesktopTabsState("acc_1", "/c/channels/s1/c1", 100)
    const firstId = state.tabs[0]!.id
    state = reduceDesktopTabsState(state, { type: "toggle-pin", tabId: firstId }).state
    expect(state.tabs[0]!.pinned).toBe(true)

    const navigated = reduceDesktopTabsState(state, {
      type: "sync-route",
      pathname: "/c/me/dm_1",
      now: 200,
    })
    expect(navigated.state.tabs).toHaveLength(2)
    expect(navigated.state.tabs[0]!.routeKey).toBe("/c/channels/s1/c1")
    expect(navigated.state.tabs[1]!.routeKey).toBe("/c/me/dm_1")
    expect(navigated.state.activeTabId).toBe(navigated.state.tabs[1]!.id)
  })

  it("enforces the 9-tab cap with LRU unpinned eviction and refuses when all 9 tabs are pinned", () => {
    let state = createInitialDesktopTabsState("acc_1", "/c/channels/s1/c1", 1)
    for (let i = 2; i <= DESKTOP_TABS_MAX_COUNT; i += 1) {
      state = reduceDesktopTabsState(state, {
        type: "open-tab",
        pathname: `/c/channels/s1/c${i}`,
        activate: true,
        now: i,
      }).state
    }
    expect(state.tabs).toHaveLength(DESKTOP_TABS_MAX_COUNT)

    // Opening a 10th tab evicts LRU unpinned tab (c1, lastActivatedAt=1) into closedStack.
    const tenth = reduceDesktopTabsState(state, {
      type: "open-tab",
      pathname: "/c/channels/s1/c10",
      activate: true,
      now: 10,
    })
    expect(tenth.state.tabs).toHaveLength(DESKTOP_TABS_MAX_COUNT)
    expect(tenth.state.tabs.some((tab) => tab.routeKey === "/c/channels/s1/c1")).toBe(false)
    expect(tenth.state.closedStack[0]?.routeKey).toBe("/c/channels/s1/c1")

    // Pin all 9 tabs -> 11th open must report capped: true without evicting.
    let allPinned = tenth.state
    for (const tab of allPinned.tabs) {
      allPinned = reduceDesktopTabsState(allPinned, { type: "toggle-pin", tabId: tab.id }).state
    }
    const capped = reduceDesktopTabsState(allPinned, {
      type: "open-tab",
      pathname: "/c/channels/s1/c11",
      activate: true,
      now: 11,
    })
    expect(capped.capped).toBe(true)
    expect(capped.state.tabs).toHaveLength(DESKTOP_TABS_MAX_COUNT)
  })

  it("signals shouldCloseWindow when closing the sole remaining tab and supports closed-tab reopen", () => {
    let state = createInitialDesktopTabsState("acc_1", "/c/channels/s1/c1", 10)
    const soleClose = reduceDesktopTabsState(state, {
      type: "close-tab",
      tabId: state.tabs[0]!.id,
      now: 20,
    })
    expect(soleClose.shouldCloseWindow).toBe(true)
    expect(soleClose.state.tabs).toHaveLength(1)

    state = reduceDesktopTabsState(state, {
      type: "open-tab",
      pathname: "/c/me/dm_1",
      activate: true,
      now: 30,
    }).state
    const dmTabId = state.tabs[1]!.id
    state = reduceDesktopTabsState(state, {
      type: "record-anchor-seq",
      tabId: dmTabId,
      anchorSeq: 42,
    }).state

    const closed = reduceDesktopTabsState(state, {
      type: "close-tab",
      tabId: dmTabId,
      now: 40,
    })
    expect(closed.state.tabs).toHaveLength(1)
    expect(closed.state.closedStack[0]?.routeKey).toBe("/c/me/dm_1")
    expect(closed.state.closedStack[0]?.anchorSeq).toBe(42)

    const reopened = reduceDesktopTabsState(closed.state, {
      type: "reopen-closed-tab",
      now: 50,
    })
    expect(reopened.state.tabs).toHaveLength(2)
    expect(reopened.activatedTab?.routeKey).toBe("/c/me/dm_1")
    expect(reopened.activatedTab?.anchorSeq).toBe(42)
  })

  it("excludes ephemeral /c/me/threads/new from persistence and closedStack, and promotes it in-place even when pinned", () => {
    const owner = createDesktopTabsStore("acc_1", "/c/channels/s1/c1", { now: 10 })
    owner.dispatch({ type: "open-tab", pathname: WORK_DRAFT_TAB_ROUTE_KEY, activate: true, now: 20 })
    const draftTab = owner.store.state.tabs.find((tab) => tab.routeKey === WORK_DRAFT_TAB_ROUTE_KEY)!
    expect(draftTab.ephemeral).toBe(true)

    // Persisted snapshot omits ephemeral draft tab.
    const persisted = JSON.parse(backing.get(desktopTabsStorageKey("acc_1"))!)
    expect(persisted.tabs.some((tab: { routeKey: string }) => tab.routeKey === WORK_DRAFT_TAB_ROUTE_KEY)).toBe(false)

    // Pin draft tab and promote on creation -> promotes in-place and preserves pin.
    owner.dispatch({ type: "toggle-pin", tabId: draftTab.id })
    owner.dispatch({ type: "promote-work-draft", channelId: "wt_created_1", title: "Ship tabs", now: 30 })
    const promoted = owner.store.state.tabs.find((tab) => tab.routeKey === "/c/me/threads/wt_created_1")
    expect(promoted).toBeDefined()
    expect(promoted?.pinned).toBe(true)
    expect(promoted?.ephemeral).toBe(false)
    expect(promoted?.cachedTitle).toBe("Ship tabs")
  })

  it("persists account-scoped Zod snapshots and recovers gracefully from corrupt storage", () => {
    let state = createInitialDesktopTabsState("acc_1", "/c/channels/s1/c1", 10)
    state = reduceDesktopTabsState(state, {
      type: "open-tab",
      pathname: "/c/me/threads/wt_1",
      activate: false,
      now: 20,
    }).state
    state = reduceDesktopTabsState(state, {
      type: "open-tab",
      pathname: "/c/me/dm_1",
      activate: false,
      now: 25,
    }).state
    persistDesktopTabsState(state)

    const persistedJson = backing.get(desktopTabsStorageKey("acc_1")) ?? ""
    expect(persistedJson).not.toContain("avatarUrl")
    expect(persistedJson).not.toContain("avatarSeed")
    expect(persistedJson).not.toContain("avatarName")

    const restored = loadPersistedDesktopTabsState("acc_1", "/c/channels/s1/c1", 30)
    expect(restored.tabs.map((tab) => tab.routeKey)).toEqual([
      "/c/channels/s1/c1",
      "/c/me/threads/wt_1",
      "/c/me/dm_1",
    ])

    // Different account does not read acc_1 tabs or DM metadata.
    const otherAccount = loadPersistedDesktopTabsState("acc_2", "/c/me", 40)
    expect(otherAccount.tabs.map((tab) => tab.routeKey)).toEqual(["/c/me"])

    // Corrupt JSON recovers to single tab seeded from fallbackHref.
    backing.set(desktopTabsStorageKey("acc_1"), "{broken")
    const recovered = loadPersistedDesktopTabsState("acc_1", "/c/me/friends", 50)
    expect(recovered.tabs).toHaveLength(1)
    expect(recovered.tabs[0]!.routeKey).toBe("/c/me/friends")
  })
})
