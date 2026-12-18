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
export const DESKTOP_HOME_ID = "home"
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
  home: DesktopTab
  nextTabNumber: number
  tabs: readonly DesktopTab[]
  activeTabId: string
  closedStack: readonly ClosedDesktopTab[]
}

export type DesktopTabsAction =
  | { type: "sync-route"; tabId?: string; pathname: string; search?: string; hints?: TabRouteHints; now: number }
  | { type: "open-tab"; pathname: string; search?: string; hints?: TabRouteHints; activate: boolean; now: number }
  | { type: "activate-tab"; tabId: string; now: number }
  | { type: "activate-index"; indexOneBased: number; now: number }
  | { type: "cycle-tab"; direction: 1 | -1; now: number }
  | { type: "close-tab"; tabId: string; force?: boolean; now: number }
  | { type: "close-other-tabs"; keepTabId: string; now: number }
  | { type: "close-tabs-to-right"; fromTabId: string; now: number }
  | { type: "reopen-closed-tab"; now: number }
  | { type: "toggle-pin"; tabId: string }
  | { type: "record-anchor-seq"; tabId: string; anchorSeq: number | null }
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
  home: z.object({
    lastHref: z.string().min(1).max(1024),
    anchorSeq: z.number().int().positive().nullable(),
  }).optional(),
  nextTabNumber: z.number().int().positive().optional(),
  tabs: z.array(persistedTabSchema).max(DESKTOP_TABS_MAX_COUNT),
  activeTabId: z.string().min(1).max(128),
  closedStack: z.array(persistedClosedTabSchema).max(DESKTOP_TABS_CLOSED_STACK_LIMIT),
})

export function desktopTabsStorageKey(accountId: string): string {
  return `${DESKTOP_TABS_STORAGE_PREFIX}v${DESKTOP_TABS_SCHEMA_VERSION}:${encodeURIComponent(accountId)}`
}

function serverIdFromTarget(target: NormalizedTabTarget): string | null {
  if (target.entity.type === "server-channel" || target.entity.type === "server-root") {
    return target.entity.serverId
  }
  return null
}

function createTabFromTarget(target: NormalizedTabTarget, now: number, id: string): DesktopTab {
  return {
    id,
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

function findLruUnpinnedIndex(
  tabs: readonly DesktopTab[],
  excludeTabId?: string,
  canEvict?: (id: string) => boolean,
): number {
  let bestIndex = -1
  let bestTime = Number.POSITIVE_INFINITY
  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!
    if (tab.pinned || tab.id === excludeTabId) continue
    if (canEvict && !canEvict(tab.id)) continue
    if (tab.lastActivatedAt < bestTime) {
      bestTime = tab.lastActivatedAt
      bestIndex = i
    }
  }
  return bestIndex
}

function hydratePersistedEntry(
  item: { lastHref: string; kind: TabKind; anchorSeq: number | null; cachedTitle: string; cachedServerId: string | null },
  seenKeys: Set<string>,
  registry: TabKindRegistry,
) {
  const normalized = registry.normalize(item.lastHref)
  if (!normalized || normalized.ephemeral || seenKeys.has(normalized.routeKey)) return null
  seenKeys.add(normalized.routeKey)
  return {
    routeKey: normalized.routeKey,
    lastHref: normalized.href,
    kind: item.kind,
    anchorSeq: normalized.supportsAnchorSeq ? item.anchorSeq : null,
    cachedTitle: item.cachedTitle || normalized.defaultTitle,
    cachedServerId: item.cachedServerId ?? serverIdFromTarget(normalized),
  }
}

function closeTabsWhere(
  state: DesktopTabsState,
  fallbackTabId: string,
  shouldKeep: (tab: DesktopTab, index: number) => boolean,
  now: number,
): DesktopTabsTransition {
  const closed: ClosedDesktopTab[] = []
  const remaining: DesktopTab[] = []
  state.tabs.forEach((tab, index) => {
    if (shouldKeep(tab, index) || tab.pinned) {
      remaining.push(tab)
    } else {
      const entry = toClosedEntry(tab, index, now)
      if (entry) closed.push(entry)
    }
  })
  if (remaining.length === state.tabs.length) return { state }
  const activeStillPresent = state.activeTabId === DESKTOP_HOME_ID || remaining.some((tab) => tab.id === state.activeTabId)
  const nextActiveId = activeStillPresent ? state.activeTabId : fallbackTabId
  return {
    state: {
      ...state,
      tabs: remaining,
      activeTabId: nextActiveId,
      closedStack: pushClosedEntries(state.closedStack, closed.reverse()),
    },
    activatedTab: !activeStillPresent ? remaining.find((tab) => tab.id === nextActiveId) : undefined,
  }
}

export function createInitialDesktopTabsState(
  accountId: string,
  initialHref: string,
  now: number,
  registry: TabKindRegistry = defaultTabKindRegistry,
): DesktopTabsState {
  const target = registry.normalize(initialHref) ?? registry.normalize("/c/me")!
  return {
    version: DESKTOP_TABS_SCHEMA_VERSION,
    accountId,
    home: createTabFromTarget(target, now, DESKTOP_HOME_ID),
    nextTabNumber: 1,
    tabs: [],
    activeTabId: DESKTOP_HOME_ID,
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
    const ids = new Set([DESKTOP_HOME_ID])
    let nextTabNumber = parsed.data.nextTabNumber ?? 1
    for (const { id } of parsed.data.tabs) {
      const match = /^slot_(\d{1,12})$/.exec(id)
      if (match) nextTabNumber = Math.max(nextTabNumber, Number(match[1]) + 1)
    }
    for (const item of parsed.data.tabs) {
      const base = hydratePersistedEntry(item, seenKeys, registry)
      if (!base) continue
      const id = ids.has(item.id) ? `slot_${nextTabNumber++}` : item.id
      ids.add(id)
      hydratedTabs.push({ ...base, id, pinned: item.pinned && base.routeKey !== "/c/me", ephemeral: false, lastActivatedAt: item.lastActivatedAt })
      if (hydratedTabs.length >= DESKTOP_TABS_MAX_COUNT) break
    }

    const orderedTabs = [
      ...hydratedTabs.filter((tab) => tab.pinned),
      ...hydratedTabs.filter((tab) => !tab.pinned),
    ]
    const closedStack: ClosedDesktopTab[] = []
    const seenClosed = new Set<string>()
    for (const closed of parsed.data.closedStack) {
      const base = hydratePersistedEntry(closed, seenClosed, registry)
      if (!base) continue
      closedStack.push({ ...base, closedAt: closed.closedAt, previousIndex: closed.previousIndex })
    }

    const savedHome = parsed.data.home
    const homeTarget = savedHome && registry.normalize(savedHome.lastHref)
    const initial = createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
    const home = savedHome && homeTarget && !homeTarget.ephemeral
      ? {
          ...createTabFromTarget(homeTarget, now, DESKTOP_HOME_ID),
          anchorSeq: homeTarget.supportsAnchorSeq ? savedHome.anchorSeq : null,
        }
      : initial.home
    const active = savedHome && orderedTabs.find(tab =>
      tab.id === parsed.data.activeTabId && tab.routeKey === initial.home.routeKey,
    )
    return reduceDesktopTabsState({
      ...initial,
      home,
      nextTabNumber,
      tabs: orderedTabs,
      activeTabId: active?.id ?? DESKTOP_HOME_ID,
      closedStack,
    }, { type: "sync-route", pathname: fallbackHref, now }, registry).state
  } catch {
    clearNavigationMemory(desktopTabsStorageKey(accountId))
    return createInitialDesktopTabsState(accountId, fallbackHref, now, registry)
  }
}

export function persistDesktopTabsState(state: DesktopTabsState): void {
  if (!state.accountId) return
  const persistableTabs = state.tabs.filter((tab) => !tab.ephemeral && tab.routeKey !== WORK_DRAFT_TAB_ROUTE_KEY)

  const activePersistedId = persistableTabs.some((tab) => tab.id === state.activeTabId)
    ? state.activeTabId
    : DESKTOP_HOME_ID

  const payload = {
    version: DESKTOP_TABS_SCHEMA_VERSION,
    accountId: state.accountId,
    home: state.home.ephemeral
      ? { lastHref: "/c/me", anchorSeq: null }
      : { lastHref: state.home.lastHref, anchorSeq: state.home.anchorSeq },
    nextTabNumber: state.nextTabNumber,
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
  canEvict?: (id: string) => boolean,
): DesktopTabsTransition {
  switch (action.type) {
    case "sync-route": {
      const target = registry.normalize(action.pathname, action.search, action.hints)
      if (!target) return { state }
      const slotId = action.tabId ?? state.activeTabId
      const active = state.tabs.find(tab => tab.id === slotId)
      if (!active || (action.tabId !== undefined && active.routeKey !== target.routeKey)) {
        if (action.tabId !== undefined && action.tabId !== DESKTOP_HOME_ID && active) {
          const matching = state.tabs.find(tab => tab.routeKey === target.routeKey)
          if (matching) {
            const updated: DesktopTab = { ...matching, lastHref: target.href, kind: action.hints ? target.kind : matching.kind, lastActivatedAt: action.now }
            return { state: { ...state, tabs: state.tabs.map(tab => tab.id === updated.id ? updated : tab), activeTabId: updated.id }, activatedTab: updated }
          }
        }
        const home = createTabFromTarget(target, action.now, DESKTOP_HOME_ID)
        if (target.supportsAnchorSeq && state.home.routeKey === target.routeKey) {
          home.anchorSeq = state.home.anchorSeq
        }
        return { state: { ...state, home, activeTabId: DESKTOP_HOME_ID }, activatedTab: home }
      }
      const existing = state.tabs.find(tab => tab.routeKey === target.routeKey)
      if (!existing && active.pinned) {
        return reduceDesktopTabsState(state, { ...action, type: "open-tab", activate: true }, registry, canEvict)
      }
      const updated = existing
        ? { ...existing, lastHref: target.href, kind: action.hints ? target.kind : existing.kind, lastActivatedAt: action.now }
        : createTabFromTarget(target, action.now, active.id)
      return {
        state: {
          ...state,
          tabs: state.tabs.map(tab => tab.id === updated.id ? updated : tab),
          activeTabId: updated.id,
        },
        activatedTab: updated,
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
          lastHref: target.href === target.routeKey ? existing.lastHref : target.href,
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

      const created = createTabFromTarget(target, action.now, `slot_${state.nextTabNumber}`)
      if (state.tabs.length < DESKTOP_TABS_MAX_COUNT) {
        return {
          state: {
            ...state,
            tabs: [...state.tabs, created],
            nextTabNumber: state.nextTabNumber + 1,
            activeTabId: action.activate ? created.id : state.activeTabId,
          },
          activatedTab: action.activate ? created : undefined,
        }
      }

      let evictIndex = findLruUnpinnedIndex(state.tabs, state.activeTabId, canEvict)
      if (evictIndex === -1 && action.activate) evictIndex = findLruUnpinnedIndex(state.tabs, undefined, canEvict)
      if (evictIndex === -1) {
        return { state, capped: true }
      }
      const evicted = state.tabs[evictIndex]!
      const closedEntry = toClosedEntry(evicted, evictIndex, action.now)
      const nextTabs = state.tabs.filter((_, idx) => idx !== evictIndex)
      nextTabs.push(created)
      const nextActiveId = action.activate ? created.id : state.activeTabId
      return {
        state: {
          ...state,
          tabs: nextTabs,
          activeTabId: nextActiveId,
          nextTabNumber: state.nextTabNumber + 1,
          closedStack: closedEntry ? pushClosedEntries(state.closedStack, [closedEntry]) : state.closedStack,
        },
        activatedTab: nextActiveId === created.id ? created : undefined,
      }
    }

    case "activate-tab": {
      if (action.tabId === DESKTOP_HOME_ID) {
        return { state: { ...state, activeTabId: DESKTOP_HOME_ID }, activatedTab: state.home }
      }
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
      if (!state.tabs.length) return { state }
      const slots = [state.home, ...state.tabs]
      const currentIndex = slots.findIndex(tab => tab.id === state.activeTabId)
      const target = slots[(currentIndex + action.direction + slots.length) % slots.length]!
      return reduceDesktopTabsState(state, { type: "activate-tab", tabId: target.id, now: action.now }, registry)
    }

    case "close-tab": {
      if (action.tabId === DESKTOP_HOME_ID) return { state, shouldCloseWindow: !state.tabs.length }
      const targetIndex = state.tabs.findIndex((tab) => tab.id === action.tabId)
      const closing = state.tabs[targetIndex]
      if (!closing || (closing.pinned && !action.force)) return { state }
      const closedEntry = toClosedEntry(closing, targetIndex, action.now)
      const nextTabs = state.tabs.filter((tab) => tab.id !== closing.id)
      let nextActiveId = state.activeTabId
      let activatedTab: DesktopTab | undefined
      if (state.activeTabId === closing.id) {
        const fallbackIndex = Math.min(targetIndex, nextTabs.length - 1)
        const fallback = nextTabs[fallbackIndex] ?? state.home
        const touched: DesktopTab = { ...fallback, lastActivatedAt: action.now }
        if (fallbackIndex >= 0) nextTabs[fallbackIndex] = touched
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
      return closeTabsWhere(state, action.keepTabId, (tab) => tab.id === action.keepTabId, action.now)
    }

    case "close-tabs-to-right": {
      const fromIndex = state.tabs.findIndex((tab) => tab.id === action.fromTabId)
      if (fromIndex === -1 || fromIndex === state.tabs.length - 1) return { state }
      return closeTabsWhere(state, action.fromTabId, (_, index) => index <= fromIndex, action.now)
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
        id: `slot_${state.nextTabNumber}`,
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
        let evictIndex = findLruUnpinnedIndex(baseTabs, state.activeTabId, canEvict)
        if (evictIndex === -1) evictIndex = findLruUnpinnedIndex(baseTabs, undefined, canEvict)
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
          nextTabNumber: state.nextTabNumber + 1,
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

    case "record-anchor-seq": {
      const nextSeq = action.anchorSeq != null && Number.isSafeInteger(action.anchorSeq) && action.anchorSeq > 0 ? action.anchorSeq : null
      if (action.tabId === DESKTOP_HOME_ID) {
        if (state.home.anchorSeq === nextSeq) return { state }
        return { state: { ...state, home: { ...state.home, anchorSeq: nextSeq } } }
      }
      const index = state.tabs.findIndex((tab) => tab.id === action.tabId)
      if (index === -1) return { state }
      const current = state.tabs[index]!
      if (current.anchorSeq === nextSeq) return { state }
      const nextTabs = state.tabs.map((tab, idx) => (idx === index ? { ...tab, anchorSeq: nextSeq } : tab))
      return { state: { ...state, tabs: nextTabs } }
    }

    case "promote-work-draft": {
      const target = registry.normalize(`/c/me/threads/${encodeURIComponent(action.channelId)}`)
      if (!target || target.ephemeral) return { state }
      if (state.activeTabId === DESKTOP_HOME_ID && state.home.routeKey === WORK_DRAFT_TAB_ROUTE_KEY) {
        const home = createTabFromTarget(target, action.now, DESKTOP_HOME_ID)
        return { state: { ...state, home }, activatedTab: home }
      }
      const draftIndex = state.tabs.findIndex(tab => tab.id === state.activeTabId && tab.routeKey === WORK_DRAFT_TAB_ROUTE_KEY)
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
    canRemove?: (id: string) => boolean
    canEvict?: (id: string) => boolean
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
    const canEvict = options?.canEvict ?? options?.canRemove
    const transition = reduceDesktopTabsState(store.state, action, registry, canEvict)
    if (transition.state !== store.state) {
      const canRemove = options?.canRemove
      const skipRemoveCheck = action.type === "open-tab" || action.type === "reopen-closed-tab" || (action.type === "close-tab" && action.force)
      if (!skipRemoveCheck && canRemove && store.state.tabs.some(tab => !transition.state.tabs.some(next => next.id === tab.id) && !canRemove(tab.id))) {
        return { state: store.state }
      }
      store.setState(() => transition.state)
      if (shouldPersist) persistDesktopTabsState(transition.state)
    }
    return transition
  }

  return { store, dispatch }
}
