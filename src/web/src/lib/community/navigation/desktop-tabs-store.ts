import { createStore } from "@tanstack/store"
import { z } from "zod"
import {
  clearNavigationMemory,
  readNavigationMemory,
  writeNavigationMemory,
} from "./navigation-memory"
import {
  defaultTabKindRegistry,
  WORK_DRAFT_TAB_ROUTE_KEY,
  type NormalizedTabTarget,
  type TabKind,
  type TabKindRegistry,
  type TabRouteHints,
} from "./tab-route-key"

export const DESKTOP_TABS_MAX_COUNT = 9
const DESKTOP_TABS_CLOSED_STACK_LIMIT = 20
const DESKTOP_TABS_SCHEMA_VERSION = 1
const DESKTOP_TABS_STORAGE_PREFIX = "community:desktopTabs:"

export type DesktopTab = {
  id: string
  routeKey: string
  lastHref: string
  kind: TabKind
  pinned: boolean
  ephemeral: boolean
  anchorSeq: number | null
  cachedTitle: string
  cachedServerId: string | null
  lastActivatedAt: number
}

type ClosedDesktopTab = {
  routeKey: string
  lastHref: string
  kind: TabKind
  anchorSeq: number | null
  cachedTitle: string
  cachedServerId: string | null
  closedAt: number
  previousIndex: number
}

export type DesktopTabsState = {
  version: typeof DESKTOP_TABS_SCHEMA_VERSION
  accountId: string
  tabs: readonly DesktopTab[]
  activeTabId: string
  closedStack: readonly ClosedDesktopTab[]
}

export type DesktopTabsAction =
  | { type: "sync-route"; pathname: string; search?: string; hints?: TabRouteHints; now: number }
  | { type: "open-tab"; pathname: string; search?: string; hints?: TabRouteHints; activate: boolean; now: number }
  | { type: "activate-tab"; tabId: string; now: number }
  | { type: "activate-index"; indexOneBased: number; now: number }
  | { type: "cycle-tab"; direction: 1 | -1; now: number }
  | { type: "close-tab"; tabId: string; now: number }
  | { type: "close-other-tabs"; keepTabId: string; now: number }
  | { type: "close-tabs-to-right"; fromTabId: string; now: number }
  | { type: "reopen-closed-tab"; now: number }
  | { type: "toggle-pin"; tabId: string }
  | { type: "reorder-tab"; fromIndex: number; toIndex: number }
  | { type: "record-anchor-seq"; tabId: string; anchorSeq: number | null }
  | { type: "update-cached-meta"; tabId: string; title?: string; kind?: TabKind; serverId?: string | null }
  | { type: "promote-work-draft"; channelId: string; title?: string; now: number }

export type DesktopTabsTransition = {
  state: DesktopTabsState
  shouldCloseWindow?: boolean
  capped?: boolean
  activatedTab?: DesktopTab
}

const persistedTabSchema = z.object({
  id: z.string().min(1).max(128),
  routeKey: z.string().min(1).max(512),
  lastHref: z.string().min(1).max(1024),
  kind: z.string().min(1).max(64),
  pinned: z.boolean(),
  anchorSeq: z.number().int().positive().nullable(),
  cachedTitle: z.string().max(256),
  cachedServerId: z.string().max(128).nullable(),
  lastActivatedAt: z.number(),
})

const persistedClosedTabSchema = z.object({
  routeKey: z.string().min(1).max(512),
  lastHref: z.string().min(1).max(1024),
  kind: z.string().min(1).max(64),
  anchorSeq: z.number().int().positive().nullable(),
  cachedTitle: z.string().max(256),
  cachedServerId: z.string().max(128).nullable(),
  closedAt: z.number(),
  previousIndex: z.number().int().min(0).max(DESKTOP_TABS_MAX_COUNT),
})

const DesktopTabsPersistedSchema = z.object({
  version: z.literal(DESKTOP_TABS_SCHEMA_VERSION),
  accountId: z.string().min(1).max(128),
  tabs: z.array(persistedTabSchema).min(1).max(DESKTOP_TABS_MAX_COUNT),
  activeTabId: z.string().min(1).max(128),
  closedStack: z.array(persistedClosedTabSchema).max(DESKTOP_TABS_CLOSED_STACK_LIMIT),
})

let nextTabNonce = 1

function generateTabId(routeKey: string): string {
  const nonce = nextTabNonce++
  return `tab_${nonce}_${routeKey.length}`
}

export function desktopTabsStorageKey(accountId: string): string {
  return `${DESKTOP_TABS_STORAGE_PREFIX}v${DESKTOP_TABS_SCHEMA_VERSION}:${encodeURIComponent(accountId)}`
}

function serverIdFromTarget(target: NormalizedTabTarget): string | null {
  if (target.entity.type === "server-channel" || target.entity.type === "server-root") {
    return target.entity.serverId
  }
  return null
}

function createTabFromTarget(target: NormalizedTabTarget, now: number): DesktopTab {
  return {
    id: generateTabId(target.routeKey),
    routeKey: target.routeKey,
    lastHref: target.href,
    kind: target.kind,
    pinned: false,
    ephemeral: target.ephemeral,
    anchorSeq: null,
    cachedTitle: target.defaultTitle,
    cachedServerId: serverIdFromTarget(target),
    lastActivatedAt: now,
  }
}

function toClosedEntry(tab: DesktopTab, index: number, now: number): ClosedDesktopTab | null {
  if (tab.ephemeral || tab.routeKey === WORK_DRAFT_TAB_ROUTE_KEY) return null
  return {
    routeKey: tab.routeKey,
    lastHref: tab.lastHref,
    kind: tab.kind,
    anchorSeq: tab.anchorSeq,
    cachedTitle: tab.cachedTitle,
    cachedServerId: tab.cachedServerId,
    closedAt: now,
    previousIndex: index,
  }
}

function pushClosedEntries(
  existing: readonly ClosedDesktopTab[],
  additions: readonly ClosedDesktopTab[],
): readonly ClosedDesktopTab[] {
  if (additions.length === 0) return existing
  const addedKeys = new Set(additions.map((item) => item.routeKey))
  const filtered = existing.filter((item) => !addedKeys.has(item.routeKey))
  return [...additions, ...filtered].slice(0, DESKTOP_TABS_CLOSED_STACK_LIMIT)
}

function countPinnedTabs(tabs: readonly DesktopTab[]): number {
  let count = 0
  for (const tab of tabs) {
    if (tab.pinned) count += 1
  }
  return count
}

function findLruUnpinnedIndex(tabs: readonly DesktopTab[], excludeTabId?: string): number {
  let bestIndex = -1
  let bestTime = Number.POSITIVE_INFINITY
  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!
    if (tab.pinned || tab.id === excludeTabId) continue
    if (tab.lastActivatedAt < bestTime) {
      bestTime = tab.lastActivatedAt
      bestIndex = i
    }
  }
  return bestIndex
}

export function createInitialDesktopTabsState(
  accountId: string,
  initialHref: string,
  now: number,
  registry: TabKindRegistry = defaultTabKindRegistry,
): DesktopTabsState {
  const target = registry.normalize(initialHref) ?? registry.normalize("/c/me")!
  const tab = createTabFromTarget(target, now)
  return {
    version: DESKTOP_TABS_SCHEMA_VERSION,
    accountId,
    tabs: [tab],
    activeTabId: tab.id,
    closedStack: [],
  }
}

export function loadPersistedDesktopTabsState(
  accountId: string,
  fallbackHref: string,
  now: number,
  registry: TabKindRegistry = defaultTabKindRegistry,
): DesktopTabsState {
  if (!accountId) return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
  const raw = readNavigationMemory(desktopTabsStorageKey(accountId))
  if (!raw) return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)

  try {
    const parsed = DesktopTabsPersistedSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || parsed.data.accountId !== accountId) {
      clearNavigationMemory(desktopTabsStorageKey(accountId))
      return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
    }

    const seenKeys = new Set<string>()
    const hydratedTabs: DesktopTab[] = []
    for (const item of parsed.data.tabs) {
      const normalized = registry.normalize(item.lastHref)
      if (!normalized || normalized.ephemeral || seenKeys.has(normalized.routeKey)) continue
      seenKeys.add(normalized.routeKey)
      hydratedTabs.push({
        id: item.id,
        routeKey: normalized.routeKey,
        lastHref: normalized.href,
        kind: item.kind,
        pinned: item.pinned,
        ephemeral: false,
        anchorSeq: normalized.supportsAnchorSeq ? item.anchorSeq : null,
        cachedTitle: item.cachedTitle || normalized.defaultTitle,
        cachedServerId: item.cachedServerId ?? serverIdFromTarget(normalized),
        lastActivatedAt: item.lastActivatedAt,
      })
      if (hydratedTabs.length >= DESKTOP_TABS_MAX_COUNT) break
    }

    if (hydratedTabs.length === 0) {
      return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
    }

    const orderedTabs = [
      ...hydratedTabs.filter((tab) => tab.pinned),
      ...hydratedTabs.filter((tab) => !tab.pinned),
    ]
    const activeExists = orderedTabs.some((tab) => tab.id === parsed.data.activeTabId)
    const closedStack: ClosedDesktopTab[] = []
    const seenClosed = new Set<string>()
    for (const closed of parsed.data.closedStack) {
      const normalized = registry.normalize(closed.lastHref)
      if (!normalized || normalized.ephemeral || seenClosed.has(normalized.routeKey)) continue
      seenClosed.add(normalized.routeKey)
      closedStack.push({
        routeKey: normalized.routeKey,
        lastHref: normalized.href,
        kind: closed.kind,
        anchorSeq: normalized.supportsAnchorSeq ? closed.anchorSeq : null,
        cachedTitle: closed.cachedTitle || normalized.defaultTitle,
        cachedServerId: closed.cachedServerId ?? serverIdFromTarget(normalized),
        closedAt: closed.closedAt,
        previousIndex: closed.previousIndex,
      })
    }

    const restored: DesktopTabsState = {
      version: DESKTOP_TABS_SCHEMA_VERSION,
      accountId,
      tabs: orderedTabs,
      activeTabId: activeExists ? parsed.data.activeTabId : orderedTabs[0]!.id,
      closedStack,
    }
    return reduceDesktopTabsState(restored, {
      type: "sync-route",
      pathname: fallbackHref,
      now,
    }, registry).state
  } catch {
    clearNavigationMemory(desktopTabsStorageKey(accountId))
    return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
  }
}

export function persistDesktopTabsState(state: DesktopTabsState): void {
  if (!state.accountId) return
  const persistableTabs = state.tabs.filter((tab) => !tab.ephemeral && tab.routeKey !== WORK_DRAFT_TAB_ROUTE_KEY)
  if (persistableTabs.length === 0) return

  const activePersistedId = persistableTabs.some((tab) => tab.id === state.activeTabId)
    ? state.activeTabId
    : persistableTabs[0]!.id

  const payload = {
    version: DESKTOP_TABS_SCHEMA_VERSION,
    accountId: state.accountId,
    tabs: persistableTabs.map((tab) => ({
      id: tab.id,
      routeKey: tab.routeKey,
      lastHref: tab.lastHref,
      kind: tab.kind,
      pinned: tab.pinned,
      anchorSeq: tab.anchorSeq,
      cachedTitle: tab.cachedTitle,
      cachedServerId: tab.cachedServerId,
      lastActivatedAt: tab.lastActivatedAt,
    })),
    activeTabId: activePersistedId,
    closedStack: state.closedStack
      .filter((entry) => entry.routeKey !== WORK_DRAFT_TAB_ROUTE_KEY)
      .slice(0, DESKTOP_TABS_CLOSED_STACK_LIMIT),
  }
  writeNavigationMemory(desktopTabsStorageKey(state.accountId), JSON.stringify(payload))
}

export function reduceDesktopTabsState(
  state: DesktopTabsState,
  action: DesktopTabsAction,
  registry: TabKindRegistry = defaultTabKindRegistry,
): DesktopTabsTransition {
  switch (action.type) {
    case "sync-route": {
      const target = registry.normalize(action.pathname, action.search, action.hints)
      if (!target) return { state }

      const existingIndex = state.tabs.findIndex((tab) => tab.routeKey === target.routeKey)
      if (existingIndex >= 0) {
        const existing = state.tabs[existingIndex]!
        const nextTab: DesktopTab = {
          ...existing,
          lastHref: target.href,
          kind: action.hints ? target.kind : existing.kind,
          ephemeral: target.ephemeral,
          cachedServerId: existing.cachedServerId ?? serverIdFromTarget(target),
          lastActivatedAt: action.now,
        }
        const nextTabs = state.tabs.map((tab, idx) => (idx === existingIndex ? nextTab : tab))
        return {
          state: { ...state, tabs: nextTabs, activeTabId: existing.id },
          activatedTab: nextTab,
        }
      }

      const activeIndex = state.tabs.findIndex((tab) => tab.id === state.activeTabId)
      const activeTab = activeIndex >= 0 ? state.tabs[activeIndex]! : state.tabs[0]
      if (!activeTab) {
        const created = createTabFromTarget(target, action.now)
        return {
          state: { ...state, tabs: [created], activeTabId: created.id },
          activatedTab: created,
        }
      }

      if (!activeTab.pinned) {
        const replaced: DesktopTab = {
          ...activeTab,
          routeKey: target.routeKey,
          lastHref: target.href,
          kind: target.kind,
          ephemeral: target.ephemeral,
          anchorSeq: null,
          cachedTitle: target.defaultTitle,
          cachedServerId: serverIdFromTarget(target),
          lastActivatedAt: action.now,
        }
        const nextTabs = state.tabs.map((tab) => (tab.id === activeTab.id ? replaced : tab))
        return {
          state: { ...state, tabs: nextTabs, activeTabId: replaced.id },
          activatedTab: replaced,
        }
      }

      // Active tab is pinned: never overwrite it. Open in an unpinned tab or replace LRU unpinned.
      const created = createTabFromTarget(target, action.now)
      if (state.tabs.length < DESKTOP_TABS_MAX_COUNT) {
        return {
          state: {
            ...state,
            tabs: [...state.tabs, created],
            activeTabId: created.id,
          },
          activatedTab: created,
        }
      }

      const evictIndex = findLruUnpinnedIndex(state.tabs)
      if (evictIndex === -1) {
        return { state, capped: true }
      }
      const evicted = state.tabs[evictIndex]!
      const closedEntry = toClosedEntry(evicted, evictIndex, action.now)
      const nextTabs = state.tabs.map((tab, idx) => (idx === evictIndex ? created : tab))
      return {
        state: {
          ...state,
          tabs: nextTabs,
          activeTabId: created.id,
          closedStack: closedEntry ? pushClosedEntries(state.closedStack, [closedEntry]) : state.closedStack,
        },
        activatedTab: created,
      }
    }

    case "open-tab": {
      const target = registry.normalize(action.pathname, action.search, action.hints)
      if (!target) return { state }

      const existingIndex = state.tabs.findIndex((tab) => tab.routeKey === target.routeKey)
      if (existingIndex >= 0) {
        const existing = state.tabs[existingIndex]!
        const nextTab: DesktopTab = {
          ...existing,
          lastHref: target.href,
          kind: action.hints ? target.kind : existing.kind,
          lastActivatedAt: action.activate ? action.now : existing.lastActivatedAt,
        }
        const nextTabs = state.tabs.map((tab, idx) => (idx === existingIndex ? nextTab : tab))
        return {
          state: {
            ...state,
            tabs: nextTabs,
            activeTabId: action.activate ? existing.id : state.activeTabId,
          },
          activatedTab: action.activate ? nextTab : undefined,
        }
      }

      const created = createTabFromTarget(target, action.now)
      if (state.tabs.length < DESKTOP_TABS_MAX_COUNT) {
        return {
          state: {
            ...state,
            tabs: [...state.tabs, created],
            activeTabId: action.activate ? created.id : state.activeTabId,
          },
          activatedTab: action.activate ? created : undefined,
        }
      }

      const evictIndex = findLruUnpinnedIndex(state.tabs, state.activeTabId)
        !== -1
        ? findLruUnpinnedIndex(state.tabs, state.activeTabId)
        : findLruUnpinnedIndex(state.tabs)
      if (evictIndex === -1) {
        return { state, capped: true }
      }
      const evicted = state.tabs[evictIndex]!
      const closedEntry = toClosedEntry(evicted, evictIndex, action.now)
      const nextTabs = state.tabs.filter((_, idx) => idx !== evictIndex)
      nextTabs.push(created)
      const nextActiveId = action.activate
        ? created.id
        : state.activeTabId === evicted.id
          ? created.id
          : state.activeTabId
      return {
        state: {
          ...state,
          tabs: nextTabs,
          activeTabId: nextActiveId,
          closedStack: closedEntry ? pushClosedEntries(state.closedStack, [closedEntry]) : state.closedStack,
        },
        activatedTab: nextActiveId === created.id ? created : undefined,
      }
    }

    case "activate-tab": {
      const target = state.tabs.find((tab) => tab.id === action.tabId)
      if (!target) return { state }
      const updated: DesktopTab = { ...target, lastActivatedAt: action.now }
      return {
        state: {
          ...state,
          tabs: state.tabs.map((tab) => (tab.id === target.id ? updated : tab)),
          activeTabId: updated.id,
        },
        activatedTab: updated,
      }
    }

    case "activate-index": {
      if (state.tabs.length === 0 || action.indexOneBased < 1) return { state }
      const targetIndex = action.indexOneBased >= DESKTOP_TABS_MAX_COUNT
        ? state.tabs.length - 1
        : action.indexOneBased - 1
      const target = state.tabs[targetIndex]
      if (!target) return { state }
      return reduceDesktopTabsState(state, { type: "activate-tab", tabId: target.id, now: action.now }, registry)
    }

    case "cycle-tab": {
      if (state.tabs.length <= 1) return { state }
      const currentIndex = Math.max(0, state.tabs.findIndex((tab) => tab.id === state.activeTabId))
      const nextIndex = (currentIndex + action.direction + state.tabs.length) % state.tabs.length
      const target = state.tabs[nextIndex]!
      return reduceDesktopTabsState(state, { type: "activate-tab", tabId: target.id, now: action.now }, registry)
    }

    case "close-tab": {
      const targetIndex = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (targetIndex === -1) return { state }
      if (state.tabs.length === 1) {
        return { state, shouldCloseWindow: true }
      }
      const closing = state.tabs[targetIndex]!
      const closedEntry = toClosedEntry(closing, targetIndex, action.now)
      const nextTabs = state.tabs.filter((tab) => tab.id !== closing.id)
      let nextActiveId = state.activeTabId
      let activatedTab: DesktopTab | undefined
      if (state.activeTabId === closing.id) {
        const fallbackIndex = Math.min(targetIndex, nextTabs.length - 1)
        const fallback = nextTabs[fallbackIndex]!
        const touched: DesktopTab = { ...fallback, lastActivatedAt: action.now }
        nextTabs[fallbackIndex] = touched
        nextActiveId = touched.id
        activatedTab = touched
      }
      return {
        state: {
          ...state,
          tabs: nextTabs,
          activeTabId: nextActiveId,
          closedStack: closedEntry ? pushClosedEntries(state.closedStack, [closedEntry]) : state.closedStack,
        },
        activatedTab,
      }
    }

    case "close-other-tabs": {
      if (!state.tabs.some((tab) => tab.id === action.keepTabId)) return { state }
      const closed: ClosedDesktopTab[] = []
      const remaining: DesktopTab[] = []
      state.tabs.forEach((tab, index) => {
        if (tab.id === action.keepTabId || tab.pinned) {
          remaining.push(tab)
        } else {
          const entry = toClosedEntry(tab, index, action.now)
          if (entry) closed.push(entry)
        }
      })
      if (closed.length === 0) return { state }
      const activeStillPresent = remaining.some((tab) => tab.id === state.activeTabId)
      const nextActiveId = activeStillPresent ? state.activeTabId : action.keepTabId
      const activatedTab = !activeStillPresent
        ? remaining.find((tab) => tab.id === nextActiveId)
        : undefined
      return {
        state: {
          ...state,
          tabs: remaining,
          activeTabId: nextActiveId,
          closedStack: pushClosedEntries(state.closedStack, closed.reverse()),
        },
        activatedTab,
      }
    }

    case "close-tabs-to-right": {
      const fromIndex = state.tabs.findIndex((tab) => tab.id === action.fromTabId)
      if (fromIndex === -1 || fromIndex === state.tabs.length - 1) return { state }
      const closed: ClosedDesktopTab[] = []
      const remaining: DesktopTab[] = []
      state.tabs.forEach((tab, index) => {
        if (index <= fromIndex || tab.pinned) {
          remaining.push(tab)
        } else {
          const entry = toClosedEntry(tab, index, action.now)
          if (entry) closed.push(entry)
        }
      })
      if (closed.length === 0) return { state }
      const activeStillPresent = remaining.some((tab) => tab.id === state.activeTabId)
      const nextActiveId = activeStillPresent ? state.activeTabId : action.fromTabId
      const activatedTab = !activeStillPresent
        ? remaining.find((tab) => tab.id === nextActiveId)
        : undefined
      return {
        state: {
          ...state,
          tabs: remaining,
          activeTabId: nextActiveId,
          closedStack: pushClosedEntries(state.closedStack, closed.reverse()),
        },
        activatedTab,
      }
    }

    case "reopen-closed-tab": {
      if (state.closedStack.length === 0) return { state }
      const [top, ...rest] = state.closedStack
      if (!top) return { state }
      const existing = state.tabs.find((tab) => tab.routeKey === top.routeKey)
      if (existing) {
        const result = reduceDesktopTabsState(
          { ...state, closedStack: rest },
          { type: "activate-tab", tabId: existing.id, now: action.now },
          registry,
        )
        return result
      }

      const normalized = registry.normalize(top.lastHref)
      if (!normalized) {
        return { state: { ...state, closedStack: rest } }
      }
      const restoredTab: DesktopTab = {
        id: generateTabId(normalized.routeKey),
        routeKey: normalized.routeKey,
        lastHref: normalized.href,
        kind: top.kind,
        pinned: false,
        ephemeral: false,
        anchorSeq: normalized.supportsAnchorSeq ? top.anchorSeq : null,
        cachedTitle: top.cachedTitle || normalized.defaultTitle,
        cachedServerId: top.cachedServerId ?? serverIdFromTarget(normalized),
        lastActivatedAt: action.now,
      }

      const baseTabs = [...state.tabs]
      let nextClosedStack: readonly ClosedDesktopTab[] = rest
      if (baseTabs.length >= DESKTOP_TABS_MAX_COUNT) {
        const evictIndex = findLruUnpinnedIndex(baseTabs, state.activeTabId)
          !== -1
          ? findLruUnpinnedIndex(baseTabs, state.activeTabId)
          : findLruUnpinnedIndex(baseTabs)
        if (evictIndex === -1) return { state, capped: true }
        const evicted = baseTabs.splice(evictIndex, 1)[0]!
        const evictedEntry = toClosedEntry(evicted, evictIndex, action.now)
        if (evictedEntry) nextClosedStack = pushClosedEntries(nextClosedStack, [evictedEntry])
      }

      const pinnedCount = countPinnedTabs(baseTabs)
      const insertAt = Math.min(Math.max(top.previousIndex, pinnedCount), baseTabs.length)
      baseTabs.splice(insertAt, 0, restoredTab)
      return {
        state: {
          ...state,
          tabs: baseTabs,
          activeTabId: restoredTab.id,
          closedStack: nextClosedStack,
        },
        activatedTab: restoredTab,
      }
    }

    case "toggle-pin": {
      const index = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (index === -1) return { state }
      const target = state.tabs[index]!
      const toggled: DesktopTab = { ...target, pinned: !target.pinned }
      const others = state.tabs.filter((tab) => tab.id !== target.id)
      const pinnedOthers = others.filter((tab) => tab.pinned)
      const unpinnedOthers = others.filter((tab) => !tab.pinned)
      const nextTabs = [...pinnedOthers, toggled, ...unpinnedOthers]
      return { state: { ...state, tabs: nextTabs } }
    }

    case "reorder-tab": {
      const { fromIndex, toIndex } = action
      if (
        fromIndex === toIndex
        || fromIndex < 0
        || fromIndex >= state.tabs.length
        || toIndex < 0
        || toIndex >= state.tabs.length
      ) {
        return { state }
      }
      const moving = state.tabs[fromIndex]!
      const pinnedCount = countPinnedTabs(state.tabs)
      const clampedTo = moving.pinned
        ? Math.min(Math.max(toIndex, 0), Math.max(0, pinnedCount - 1))
        : Math.min(Math.max(toIndex, pinnedCount), state.tabs.length - 1)
      if (clampedTo === fromIndex) return { state }
      const nextTabs = [...state.tabs]
      nextTabs.splice(fromIndex, 1)
      nextTabs.splice(clampedTo, 0, moving)
      return { state: { ...state, tabs: nextTabs } }
    }

    case "record-anchor-seq": {
      const index = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (index === -1) return { state }
      const current = state.tabs[index]!
      const nextSeq = action.anchorSeq != null && action.anchorSeq > 0 ? action.anchorSeq : null
      if (current.anchorSeq === nextSeq) return { state }
      const nextTabs = state.tabs.map((tab, idx) => (idx === index ? { ...tab, anchorSeq: nextSeq } : tab))
      return { state: { ...state, tabs: nextTabs } }
    }

    case "update-cached-meta": {
      const index = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (index === -1) return { state }
      const current = state.tabs[index]!
      const nextTitle = action.title?.trim() || current.cachedTitle
      const nextKind = action.kind ?? current.kind
      const nextServerId = action.serverId !== undefined ? action.serverId : current.cachedServerId
      if (
        current.cachedTitle === nextTitle
        && current.kind === nextKind
        && current.cachedServerId === nextServerId
      ) {
        return { state }
      }
      const nextTabs = state.tabs.map((tab, idx) =>
        idx === index
          ? { ...tab, cachedTitle: nextTitle, kind: nextKind, cachedServerId: nextServerId }
          : tab,
      )
      return { state: { ...state, tabs: nextTabs } }
    }

    case "promote-work-draft": {
      const target = registry.normalize(`/c/me/threads/${encodeURIComponent(action.channelId)}`)
      if (!target || target.ephemeral) return { state }
      const draftIndex = state.tabs.findIndex((tab) => tab.routeKey === WORK_DRAFT_TAB_ROUTE_KEY)
      if (draftIndex === -1) return { state }
      const existingRealIndex = state.tabs.findIndex((tab) => tab.routeKey === target.routeKey)
      const draftTab = state.tabs[draftIndex]!
      if (existingRealIndex >= 0 && existingRealIndex !== draftIndex) {
        const existingReal = state.tabs[existingRealIndex]!
        const updatedReal: DesktopTab = {
          ...existingReal,
          cachedTitle: action.title?.trim() || existingReal.cachedTitle,
          lastActivatedAt: action.now,
        }
        const nextTabs = state.tabs
          .filter((_, idx) => idx !== draftIndex)
          .map((tab) => (tab.id === existingReal.id ? updatedReal : tab))
        return {
          state: { ...state, tabs: nextTabs, activeTabId: updatedReal.id },
          activatedTab: updatedReal,
        }
      }

      const promoted: DesktopTab = {
        ...draftTab,
        routeKey: target.routeKey,
        lastHref: target.href,
        kind: "work",
        ephemeral: false,
        anchorSeq: null,
        cachedTitle: action.title?.trim() || target.defaultTitle,
        lastActivatedAt: action.now,
      }
      const nextTabs = state.tabs.map((tab, idx) => (idx === draftIndex ? promoted : tab))
      return {
        state: { ...state, tabs: nextTabs, activeTabId: promoted.id },
        activatedTab: promoted,
      }
    }
  }
}

export function createDesktopTabsStore(
  accountId: string,
  initialHref: string,
  options?: {
    now?: number
    registry?: TabKindRegistry
    persist?: boolean
  },
) {
  const registry = options?.registry ?? defaultTabKindRegistry
  const shouldPersist = options?.persist ?? true
  const initialState = shouldPersist
    ? loadPersistedDesktopTabsState(accountId, initialHref, options?.now ?? Date.now(), registry)
    : createInitialDesktopTabsState(accountId, initialHref, options?.now ?? Date.now(), registry)

  const store = createStore<DesktopTabsState>(initialState)

  function dispatch(action: DesktopTabsAction): DesktopTabsTransition {
    const transition = reduceDesktopTabsState(store.state, action, registry)
    if (transition.state !== store.state) {
      store.setState(() => transition.state)
      if (shouldPersist) persistDesktopTabsState(transition.state)
    }
    return transition
  }

  return { store, dispatch }
}
