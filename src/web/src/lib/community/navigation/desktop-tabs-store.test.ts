import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  createDesktopTabsStore,
  createInitialDesktopTabsState,
  DESKTOP_HOME_ID,
  DESKTOP_TABS_MAX_COUNT,
  desktopTabsStorageKey,
  loadPersistedDesktopTabsState,
  persistDesktopTabsState,
  reduceDesktopTabsState,
} from "./desktop-tabs-store"
import { resetNavigationMemoryCache } from "./navigation-memory"
import { WORK_DRAFT_TAB_ROUTE_KEY } from "./tab-route-key"

function withChannelTab(now: number) {
  const initial = createInitialDesktopTabsState("acc_1", "/c/me", now)
  return reduceDesktopTabsState(initial, {
    type: "open-tab", pathname: "/c/channels/s1/c1", activate: true, now,
  }).state
}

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

  it("restores an obsolete pinned Me root as closable", () => {
    const store = createDesktopTabsStore("legacy", "/c/me/bots")
    const tab = store.dispatch({ type: "open-tab", pathname: "/c/me", activate: true, now: 1 }).activatedTab!
    persistDesktopTabsState({ ...store.store.state, tabs: [{ ...tab, pinned: true }] })
    const restored = loadPersistedDesktopTabsState("legacy", "/c/me", 2)
    expect(restored.tabs[0]).toMatchObject({ id: tab.id, pinned: false })
  })

  it("refuses closing a guarded tab unless force=true (e.g., voluntary leave / access revocation)", () => {
    const store = createDesktopTabsStore("owner", "/c/me/bots", { persist: false, canRemove: () => false })
    const tab = store.dispatch({ type: "open-tab", pathname: "/c/channels/s1/c1", activate: true, now: 1 }).activatedTab!
    store.dispatch({ type: "toggle-pin", tabId: tab.id })
    expect(store.dispatch({ type: "close-tab", tabId: tab.id, now: 2 }).state.tabs).toHaveLength(1)
    const forced = store.dispatch({ type: "close-tab", tabId: tab.id, force: true, now: 3 })
    expect(forced.state.tabs).toHaveLength(0)
    expect(forced.activatedTab?.id).toBe(DESKTOP_HOME_ID)
  })

  it("syncs Home to target URL on stale tabId history back instead of leaving Home stale", () => {
    const state = withChannelTab(10)
    const tabId = state.tabs[0]!.id
    const synced = reduceDesktopTabsState(state, {
      type: "sync-route", tabId, pathname: "/c/channels/s1/deleted-or-other", now: 20,
    })
    expect(synced.state.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(synced.state.home.routeKey).toBe("/c/channels/s1/deleted-or-other")
    expect(synced.activatedTab?.routeKey).toBe("/c/channels/s1/deleted-or-other")
  })

  it("keeps Home independent at the same route and retains the focused view on bare picker focus", () => {
    const owner = createDesktopTabsStore("acc_1", "/c/me/dm?view=home", { now: 1 })
    const { dispatch, store } = owner
    expect(store.state.tabs).toEqual([])
    expect(store.state.activeTabId).toBe(DESKTOP_HOME_ID)
    dispatch({ type: "record-anchor-seq", tabId: DESKTOP_HOME_ID, anchorSeq: 3 })
    const opened = dispatch({ type: "open-tab", pathname: "/c/me/dm?view=full&seq=44", activate: true, now: 2 })
    const id = opened.activatedTab!.id
    expect(id).not.toBe(DESKTOP_HOME_ID)
    dispatch({ type: "record-anchor-seq", tabId: id, anchorSeq: 22 })
    expect(dispatch({ type: "cycle-tab", direction: 1, now: 3 }).activatedTab)
      .toMatchObject({ id: DESKTOP_HOME_ID, lastHref: "/c/me/dm?view=home", anchorSeq: 3 })
    dispatch({ type: "sync-route", pathname: "/c/me/dm?view=other", now: 4 })
    expect(store.state.activeTabId).toBe(DESKTOP_HOME_ID)
    const focused = dispatch({ type: "open-tab", pathname: "/c/me/dm", activate: true, now: 5 })
    expect(focused.activatedTab).toMatchObject({ id, lastHref: "/c/me/dm?view=full", anchorSeq: 22 })
    expect(store.state.tabs).toHaveLength(1)
    const restored = loadPersistedDesktopTabsState("acc_1", "/c/me/dm?view=full", 6)
    expect(restored.activeTabId).toBe(id)
    expect(restored.home).toMatchObject({ lastHref: "/c/me/dm?view=other", anchorSeq: 3 })
    const back = reduceDesktopTabsState(restored, {
      type: "sync-route", pathname: "/c/me/dm?view=full", tabId: DESKTOP_HOME_ID, now: 7,
    })
    expect(back.state.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(back.state.home.anchorSeq).toBe(3)
    expect(back.state.tabs[0]?.anchorSeq).toBe(22)
  })

  it("honors content shortcuts and never activates a content tab on bulk close from Home", () => {
    const { dispatch, store } = createDesktopTabsStore("acc_1", "/c/me", { now: 1 })
    for (const pathname of ["/c/me/a", "/c/me/b", "/c/me/c"]) {
      dispatch({ type: "open-tab", pathname, activate: false, now: 2 })
    }
    expect(dispatch({ type: "cycle-tab", direction: -1, now: 3 }).activatedTab?.routeKey).toBe("/c/me/c")
    expect(dispatch({ type: "activate-index", indexOneBased: 1, now: 4 }).activatedTab?.routeKey).toBe("/c/me/a")
    expect(dispatch({ type: "activate-index", indexOneBased: 9, now: 5 }).activatedTab?.routeKey).toBe("/c/me/c")
    dispatch({ type: "activate-tab", tabId: DESKTOP_HOME_ID, now: 6 })
    const second = store.state.tabs[1]!.id
    dispatch({ type: "close-tabs-to-right", fromTabId: second, now: 7 })
    expect(store.state.activeTabId).toBe(DESKTOP_HOME_ID)
    dispatch({ type: "close-other-tabs", keepTabId: second, now: 8 })
    expect(store.state.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(store.state.tabs.map(tab => tab.id)).toEqual([second])
  })

  it("deduplicates normalized routes and focuses existing tabs without creating duplicates", () => {
    let state = withChannelTab(100)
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
    let state = withChannelTab(100)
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
    let state = withChannelTab(1)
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
    const first = allPinned.tabs[0]!
    const focused = reduceDesktopTabsState(allPinned, {
      type: "open-tab", pathname: first.routeKey, activate: true, now: 12,
    })
    expect(focused.activatedTab?.id).toBe(first.id)
    expect(reduceDesktopTabsState(focused.state, { type: "close-tab", tabId: first.id, now: 13 }).state)
      .toBe(focused.state)
    const onlyActiveUnpinned = reduceDesktopTabsState(focused.state, { type: "toggle-pin", tabId: first.id }).state
    const background = reduceDesktopTabsState(onlyActiveUnpinned, {
      type: "open-tab", pathname: "/c/me/other", activate: false, now: 14,
    })
    expect(background.capped).toBe(true)
    expect(background.state).toBe(onlyActiveUnpinned)
  })

  it("returns to Home after the last close and persists an empty tab strip with a reopenable tab", () => {
    const state = withChannelTab(10)
    const soleClose = reduceDesktopTabsState(state, {
      type: "close-tab",
      tabId: state.tabs[0]!.id,
      now: 20,
    })
    expect(soleClose.shouldCloseWindow).toBeFalsy()
    expect(soleClose.activatedTab?.id).toBe(DESKTOP_HOME_ID)
    persistDesktopTabsState(soleClose.state)
    const restored = loadPersistedDesktopTabsState("acc_1", "/c/me", 21)
    expect(restored.tabs).toEqual([])
    expect(restored.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(reduceDesktopTabsState(restored, { type: "close-tab", tabId: DESKTOP_HOME_ID, now: 22 }).shouldCloseWindow).toBe(true)
    const reopened = reduceDesktopTabsState(restored, { type: "reopen-closed-tab", now: 23 })
    expect(reopened.activatedTab?.routeKey).toBe("/c/channels/s1/c1")
    expect(reopened.activatedTab?.id).not.toBe(state.tabs[0]!.id)
  })

  it("preserves the local anchor on close and reopen", () => {
    let state = withChannelTab(10)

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

  it("promotes only the originating Work slot when Home and a tab share the new thread route", () => {
    const { dispatch, store } = createDesktopTabsStore("acc_1", WORK_DRAFT_TAB_ROUTE_KEY)
    dispatch({ type: "open-tab", pathname: WORK_DRAFT_TAB_ROUTE_KEY, activate: false, now: 1 })
    dispatch({ type: "promote-work-draft", channelId: "created", now: 2 })
    expect(store.state.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(store.state.home.routeKey).toBe("/c/me/threads/created")
    expect(store.state.tabs[0]?.routeKey).toBe(WORK_DRAFT_TAB_ROUTE_KEY)
  })

  it("keeps legacy tabs and pins intact when opening a new Home route", () => {
    const tab = {
      id: "tab_1_8", routeKey: "/c/me/dm", lastHref: "/c/me/dm?view=full", kind: "dm", pinned: true,
      anchorSeq: 55, cachedTitle: "Peer", cachedServerId: null, lastActivatedAt: 1,
    }
    backing.set(desktopTabsStorageKey("acc_1"), JSON.stringify({
      version: 1, accountId: "acc_1", tabs: [tab], activeTabId: tab.id, closedStack: [],
    }))
    const restored = loadPersistedDesktopTabsState("acc_1", "/c/me/friends?tab=new", 2)
    expect(restored.home.lastHref).toBe("/c/me/friends?tab=new")
    expect(restored.activeTabId).toBe(DESKTOP_HOME_ID)
    expect(restored.tabs).toHaveLength(1)
    expect(restored.tabs[0]).toMatchObject(tab)
  })

  it("persists account-scoped Zod snapshots and recovers gracefully from corrupt storage", () => {
    let state = withChannelTab(10)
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
    expect(otherAccount.tabs).toEqual([])
    expect(otherAccount.home.routeKey).toBe("/c/me")

    backing.set(desktopTabsStorageKey("acc_1"), "{broken")
    const recovered = loadPersistedDesktopTabsState("acc_1", "/c/me/friends", 50)
    expect(recovered.tabs).toHaveLength(0)
    expect(recovered.home.routeKey).toBe("/c/me/friends")
  })
})
