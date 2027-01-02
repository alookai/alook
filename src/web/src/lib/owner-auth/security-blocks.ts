import { useEffect } from "react"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS, OWNER_SECURITY_BLOCK_RING_MAX_ITEMS,
  OwnerSecurityBlockEventSchema, communityOwnerSecurityBlockSchema,
  communityOwnerSecurityBlocksClearedSchema, communityOwnerSecurityBlocksSnapshotSchema,
  mergeOwnerSecurityBlockRing, pruneOwnerSecurityBlockRing,
  type OwnerSecurityBlockCategory, type OwnerSecurityBlockEvent, type OwnerSecurityBlockHint,
} from "@alook/shared/owner-security-blocks"
import { useSelector } from "@tanstack/react-store"
import { createStore } from "@tanstack/store"
import * as m from "#paraglide/messages"
import { messageNotification } from "@/components/ui/toast"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { webInternalTransport } from "@/lib/alook-sdk"
import { resolveCanonicalMessageSignSpec } from "@/lib/community/messages/owner-message-sign-context"
import { isOutdatedNativeError } from "@/lib/community/native-error"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import {
  isPlainRecord, registerIncomingOwnerSecurityBlockDispatcher, registerOwnerCacheClearer,
} from "./egress-stub"

export type { OwnerSecurityBlockCategory, OwnerSecurityBlockEvent, OwnerSecurityBlockHint }

const TOAST_WINDOW_MS = 10_000
const CLOUD_CLEAR_SKEW_MS = 60_000
const DESKTOP_REFRESH_MS = 30_000
const MAX_SESSION_REFS = 100
const TOAST_ID = "owner-security-block-alert"

export const OWNER_SECURITY_BLOCK_CATEGORY_LABEL: Record<OwnerSecurityBlockCategory, () => string> = {
  message: m.community_machines_security_block_kind_chat_message,
  bot_settings: m.community_machines_security_block_kind_bot_settings,
  schedule: m.community_machines_security_block_kind_schedule,
  trigger: m.community_machines_security_block_kind_trigger,
  remote_machine: m.community_machines_security_block_kind_remote_machine,
  security_sync: m.community_machines_security_block_kind_security_sync,
}

type StoreState = {
  readonly viewerId: string | null
  readonly cloudClearedBefore: number
  readonly localClearedBefore: number
  readonly cloudItems: readonly OwnerSecurityBlockEvent[]
  readonly localItems: readonly OwnerSecurityBlockEvent[]
  readonly items: readonly OwnerSecurityBlockEvent[]
  readonly byChannelRefSeq: ReadonlyMap<string, OwnerSecurityBlockEvent>
}

const isNonNegNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0
const itemKey = (i: Pick<OwnerSecurityBlockEvent, "machineId" | "eventId">) => `${i.machineId}\0${i.eventId}`
const clampCloud = (prev: number, incoming: number, nowMs: number) =>
  Math.max(prev, Math.min(incoming, nowMs + CLOUD_CLEAR_SKEW_MS))
const clampCloudItem = (item: OwnerSecurityBlockEvent, nowMs: number): OwnerSecurityBlockEvent =>
  item.occurredAt > nowMs + CLOUD_CLEAR_SKEW_MS ? { ...item, occurredAt: nowMs + CLOUD_CLEAR_SKEW_MS } : item
const compareBlocksDesc = (a: OwnerSecurityBlockEvent, b: OwnerSecurityBlockEvent) =>
  b.occurredAt - a.occurredAt || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)
const collidesWithLocal = (
  cloudItem: OwnerSecurityBlockEvent,
  localItems: readonly OwnerSecurityBlockEvent[],
): boolean =>
  localItems.some((l) =>
    itemKey(l) === itemKey(cloudItem)
    || (l.machineId === cloudItem.machineId
      && l.category === cloudItem.category
      && l.hint === cloudItem.hint
      && Math.abs(l.occurredAt - cloudItem.occurredAt) <= OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS),
  )

export function normalizeSecurityBlockChannelRef(ref?: string | null): string | null {
  const trimmed = ref?.trim()
  if (!trimmed) return null
  if (/^\/\.dm\/[^/#]+#\d+$/i.test(trimmed)) return trimmed.toLowerCase()
  return trimmed.replace(/(?<!\/)#\d+$/, "").toLowerCase()
}

const msgRefKey = (channelRef: string, seq: number) =>
  `${normalizeSecurityBlockChannelRef(channelRef) ?? ""}\u0000${seq}`

function nextMessageIndex(
  prev: ReadonlyMap<string, OwnerSecurityBlockEvent>,
  items: readonly OwnerSecurityBlockEvent[],
): ReadonlyMap<string, OwnerSecurityBlockEvent> {
  const next = new Map(sessionRefs)
  for (let idx = items.length - 1; idx >= 0; idx -= 1) {
    const i = items[idx]!
    if (i.channelRef && typeof i.messageSeq === "number" && i.messageSeq > 0) {
      next.set(msgRefKey(i.channelRef, i.messageSeq), i)
    }
  }
  if (next.size !== prev.size) return next
  for (const [k, v] of next) {
    const p = prev.get(k)
    if (!p || p.eventId !== v.eventId || p.count !== v.count || p.hint !== v.hint) return next
  }
  return prev
}

export function findOwnerSecurityBlockForMessage(
  index: ReadonlyMap<string, OwnerSecurityBlockEvent>,
  channelRefs: readonly (string | null | undefined)[],
  messageSeq?: number | null,
): OwnerSecurityBlockEvent | undefined {
  if (typeof messageSeq !== "number" || messageSeq <= 0 || index.size === 0) return undefined
  for (const ref of channelRefs) {
    const hit = ref ? index.get(msgRefKey(ref, messageSeq)) : undefined
    if (hit) return hit
  }
  return undefined
}

const emptyState = (viewerId: string | null = null): StoreState => ({
  viewerId, cloudClearedBefore: 0, localClearedBefore: 0,
  cloudItems: [], localItems: [], items: [], byChannelRefSeq: new Map(),
})

export const ownerSecurityBlocksStore = createStore<StoreState>(emptyState())

let accountEpoch = 0
let outdatedDesktopIpc = false
let desktopHydrated = false
let toastHandler: ((item: OwnerSecurityBlockEvent) => void) | null = null
let toastWindow: { startedAtMs: number; count: number } | null = null
const sessionRefs = new Map<string, OwnerSecurityBlockEvent>()
const toastedWsCounts = new Map<string, number>()

function rememberSessionRef(item: OwnerSecurityBlockEvent): void {
  if (!item.channelRef || typeof item.messageSeq !== "number" || item.messageSeq <= 0) return
  const key = msgRefKey(item.channelRef, item.messageSeq)
  if (!sessionRefs.has(key) && sessionRefs.size >= MAX_SESSION_REFS) {
    const oldest = sessionRefs.keys().next().value
    if (oldest !== undefined) sessionRefs.delete(oldest)
  }
  sessionRefs.set(key, item)
}

function commitDual(
  patch: Partial<Pick<StoreState, "cloudItems" | "localItems" | "cloudClearedBefore" | "localClearedBefore">>,
  nowMs: number,
): readonly OwnerSecurityBlockEvent[] {
  let merged: readonly OwnerSecurityBlockEvent[] = []
  ownerSecurityBlocksStore.setState((prev) => {
    const cloudItems = patch.cloudItems ?? prev.cloudItems
    const localItems = patch.localItems ?? prev.localItems
    const localPruned = pruneOwnerSecurityBlockRing(localItems, { nowMs, clearedBefore: 0 })
    const cloudBudget = OWNER_SECURITY_BLOCK_RING_MAX_ITEMS - localPruned.length
    const cloudKept = cloudBudget > 0
      ? pruneOwnerSecurityBlockRing(
          cloudItems.filter((c) => !collidesWithLocal(c, localPruned)),
          { nowMs, clearedBefore: 0, maxItems: cloudBudget },
        )
      : []
    merged = [...localPruned, ...cloudKept].sort(compareBlocksDesc)
    return {
      ...prev,
      cloudClearedBefore: Math.max(prev.cloudClearedBefore, patch.cloudClearedBefore ?? 0),
      localClearedBefore: Math.max(prev.localClearedBefore, patch.localClearedBefore ?? 0),
      cloudItems, localItems, items: merged,
      byChannelRefSeq: nextMessageIndex(prev.byChannelRefSeq, merged),
    }
  })
  return merged
}

function clearSession(viewerId: string | null, resetOutdated: boolean): void {
  accountEpoch += 1
  if (resetOutdated) outdatedDesktopIpc = false
  desktopHydrated = false
  toastWindow = null
  sessionRefs.clear()
  toastedWsCounts.clear()
  ownerSecurityBlocksStore.setState(() => emptyState(viewerId))
}

export const resetOwnerSecurityBlocks = () => clearSession(null, true)
export const syncOwnerSecurityBlocksAccount = (viewerId: string | null) => {
  if (ownerSecurityBlocksStore.state.viewerId !== viewerId) clearSession(viewerId, false)
}

export function registerOwnerSecurityBlockToastHandler(
  handler: ((item: OwnerSecurityBlockEvent) => void) | null,
): () => void {
  toastHandler = handler
  return () => { if (toastHandler === handler) toastHandler = null }
}

const isDesktopIpcAvailable = () => isTauri() && isDesktop() && !outdatedDesktopIpc

async function invokeDesktopBridge(
  cmd: "owner_security_blocks_list" | "owner_security_blocks_clear",
): Promise<Record<string, unknown> | null> {
  if (!isDesktopIpcAvailable()) return null
  try {
    const raw = await tauriInvoke<unknown>(cmd)
    return isPlainRecord(raw) ? raw : null
  } catch (error) {
    if (isOutdatedNativeError(error)) outdatedDesktopIpc = true
    return null
  }
}

const OWNER_SECURITY_BLOCK_TOAST_DESC_SINGLE: Record<
  OwnerSecurityBlockCategory,
  (params: { computer: string }) => string
> = {
  message: m.community_machines_security_block_toast_desc_message,
  bot_settings: m.community_machines_security_block_toast_desc_bot_settings,
  schedule: m.community_machines_security_block_toast_desc_schedule,
  trigger: m.community_machines_security_block_toast_desc_trigger,
  remote_machine: m.community_machines_security_block_toast_desc_remote_machine,
  security_sync: m.community_machines_security_block_toast_desc_security_sync,
}

function emitAggregatedToast(item: OwnerSecurityBlockEvent, nowMs: number): void {
  const inWindow = toastWindow !== null && nowMs - toastWindow.startedAtMs <= TOAST_WINDOW_MS
  const count = inWindow ? toastWindow!.count + 1 : 1
  toastWindow = { startedAtMs: inWindow ? toastWindow!.startedAtMs : nowMs, count }
  const payload = {
    id: TOAST_ID,
    type: "warning",
    title: count === 1
      ? m.community_machines_security_block_toast_title_one()
      : m.community_machines_security_block_toast_title_many({ count: String(count) }),
    description: count === 1
      ? OWNER_SECURITY_BLOCK_TOAST_DESC_SINGLE[item.category]({ computer: item.machineLabel })
      : m.community_machines_security_block_toast_desc_many({ computer: item.machineLabel, count: String(count) }),
    timeout: 8_000,
    actionProps: {
      children: m.community_machines_security_block_action_view_log(),
      onClick: () => toastHandler?.(item),
    },
  }
  if (inWindow) messageNotification.update(TOAST_ID, payload)
  else messageNotification.add(payload)
}

export function dispatchIncomingOwnerSecurityBlockFrame(msg: unknown, nowMs = Date.now()): boolean {
  if (!isPlainRecord(msg)) return false
  const { schemaVersion: _sv, ...payload } = msg
  const state = ownerSecurityBlocksStore.state

  if (payload.type === "community:owner.security_blocks_snapshot") {
    const parsed = communityOwnerSecurityBlocksSnapshotSchema.safeParse(payload)
    if (!parsed.success) return true
    const cloudCleared = clampCloud(state.cloudClearedBefore, parsed.data.clearedBefore ?? 0, nowMs)
    const clamped = parsed.data.items.map((item) => clampCloudItem(item, nowMs))
    const { items } = mergeOwnerSecurityBlockRing(state.cloudItems, clamped, { nowMs, clearedBefore: cloudCleared })
    commitDual({ cloudItems: items, cloudClearedBefore: cloudCleared }, nowMs)
    return true
  }
  if (payload.type === "community:owner.security_block") {
    const parsed = communityOwnerSecurityBlockSchema.safeParse(payload)
    if (!parsed.success || parsed.data.item.occurredAt <= state.cloudClearedBefore) return true
    const incoming = clampCloudItem(parsed.data.item, nowMs)
    const prev = state.cloudItems.find((e) => itemKey(e) === itemKey(incoming))
    const merged = mergeOwnerSecurityBlockRing(state.cloudItems, incoming, {
      nowMs, clearedBefore: state.cloudClearedBefore,
    })
    const shadowedByLocal = collidesWithLocal(incoming, state.localItems)
    if (merged.mergedItem && !shadowedByLocal) rememberSessionRef(incoming)
    commitDual({ cloudItems: merged.items }, nowMs)
    if (merged.mergedItem && !shadowedByLocal && (!prev || merged.mergedItem.count > prev.count)) {
      toastedWsCounts.set(itemKey(merged.mergedItem), merged.mergedItem.count)
      emitAggregatedToast(merged.mergedItem, nowMs)
    }
    return true
  }
  if (payload.type === "community:owner.security_blocks_cleared") {
    const parsed = communityOwnerSecurityBlocksClearedSchema.safeParse(payload)
    if (!parsed.success) return true
    const cloudCleared = clampCloud(state.cloudClearedBefore, parsed.data.clearedBefore, nowMs)
    const localIds = new Set(state.localItems.map(itemKey))
    for (const [k, entry] of sessionRefs) {
      if (!localIds.has(itemKey(entry)) && entry.occurredAt <= cloudCleared) sessionRefs.delete(k)
    }
    if (state.localItems.length === 0) toastWindow = null
    commitDual({
      cloudItems: pruneOwnerSecurityBlockRing(state.cloudItems, { nowMs, clearedBefore: cloudCleared }),
      cloudClearedBefore: cloudCleared,
    }, nowMs)
    return true
  }
  return false
}

export async function refreshOwnerSecurityBlocksFromDesktopBridge(nowMs = Date.now()): Promise<void> {
  const epoch = accountEpoch
  const raw = await invokeDesktopBridge("owner_security_blocks_list")
  if (!raw || epoch !== accountEpoch) return
  const clearedBefore = isNonNegNum(raw.clearedBefore) ? raw.clearedBefore : 0
  const items = raw.unsupported !== true && Array.isArray(raw.items)
    ? raw.items.flatMap((e) => {
        const parsed = OwnerSecurityBlockEventSchema.safeParse(e)
        return parsed.success ? [parsed.data] : []
      })
    : []
  const state = ownerSecurityBlocksStore.state
  const wasHydrated = desktopHydrated
  desktopHydrated = true
  const prevLocalCounts = new Map(state.localItems.map((e) => [itemKey(e), e.count]))
  const localCleared = Math.max(state.localClearedBefore, clearedBefore)
  const merged = mergeOwnerSecurityBlockRing(state.localItems, items, { nowMs, clearedBefore: localCleared })
  for (const item of items) rememberSessionRef(item)
  commitDual({ localItems: merged.items, localClearedBefore: localCleared }, nowMs)
  if (!wasHydrated) return
  const fresh = merged.items.find((i) => {
    const key = itemKey(i)
    return (prevLocalCounts.get(key) ?? 0) < i.count && toastedWsCounts.get(key) !== i.count
  })
  if (fresh) emitAggregatedToast(fresh, nowMs)
}

export async function clearOwnerSecurityBlocks(nowMs = Date.now()): Promise<void> {
  const epoch = accountEpoch
  const optCloud = Math.max(ownerSecurityBlocksStore.state.cloudClearedBefore, nowMs)
  const optLocal = Math.max(ownerSecurityBlocksStore.state.localClearedBefore, nowMs)
  toastWindow = null
  sessionRefs.clear()
  toastedWsCounts.clear()
  commitDual({ cloudItems: [], localItems: [], cloudClearedBefore: optCloud, localClearedBefore: optLocal }, nowMs)
  const [webRes, deskRes] = await Promise.allSettled([
    webInternalTransport.clearOwnerSecurityBlocks<{ clearedBefore?: number }>().catch(() => null),
    invokeDesktopBridge("owner_security_blocks_clear"),
  ])
  if (epoch !== accountEpoch) return
  const webCleared = webRes.status === "fulfilled" && isNonNegNum(webRes.value?.clearedBefore)
    ? clampCloud(optCloud, webRes.value!.clearedBefore, nowMs) : optCloud
  const deskCleared = deskRes.status === "fulfilled" && isNonNegNum(deskRes.value?.clearedBefore)
    ? Math.max(optLocal, deskRes.value!.clearedBefore) : optLocal
  const latest = ownerSecurityBlocksStore.state
  commitDual({
    cloudItems: pruneOwnerSecurityBlockRing(latest.cloudItems, { nowMs, clearedBefore: webCleared }),
    localItems: pruneOwnerSecurityBlockRing(latest.localItems, { nowMs, clearedBefore: deskCleared }),
    cloudClearedBefore: webCleared,
    localClearedBefore: deskCleared,
  }, nowMs)
}

export const useOwnerSecurityBlocks = () => useSelector(ownerSecurityBlocksStore, (s) => s.items)
export const useOwnerSecurityBlockCount = () => useSelector(ownerSecurityBlocksStore, (s) => s.items.length)
export const useOwnerSecurityMessageIndex = () => useSelector(ownerSecurityBlocksStore, (s) => s.byChannelRefSeq)

export function useOwnerSecurityBlocksSync({
  enabled, viewerId, registry, registerToast = false,
}: {
  enabled: boolean
  viewerId: string | null
  registry?: CommunityDbRegistry | null
  registerToast?: boolean
}): void {
  useEffect(() => {
    if (!enabled) {
      if (registerToast) syncOwnerSecurityBlocksAccount(null)
      return
    }
    syncOwnerSecurityBlocksAccount(viewerId)
    void refreshOwnerSecurityBlocksFromDesktopBridge()
    if (!registerToast) return
    const offToast = registerOwnerSecurityBlockToastHandler(() => {
      registry?.runtime.ui.get().uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
    })
    if (!isDesktopIpcAvailable()) return offToast
    const refresh = () => {
      if ((typeof document === "undefined" || document.visibilityState !== "hidden") && isDesktopIpcAvailable()) {
        void refreshOwnerSecurityBlocksFromDesktopBridge()
      }
    }
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    const timer = window.setInterval(refresh, DESKTOP_REFRESH_MS)
    return () => {
      offToast()
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
      window.clearInterval(timer)
    }
  }, [enabled, registerToast, registry, viewerId])
}

export function resolveChannelSecurityBlockRefs(
  registry: CommunityDbRegistry | null | undefined,
  channelId: string | undefined,
  viewerId: string | null | undefined,
): readonly string[] {
  const spec = registry && channelId ? resolveCanonicalMessageSignSpec(registry, channelId, viewerId) : null
  if (!spec || spec.kind !== "message") return []
  if (!spec.dmRecipientHandle) return [spec.conversationRef]
  const suffix = spec.conversationRef.match(/(\/#\d+)$/)?.[1] ?? ""
  return [`/.dm/${spec.dmRecipientHandle}${suffix}`]
}

registerIncomingOwnerSecurityBlockDispatcher(dispatchIncomingOwnerSecurityBlockFrame)
registerAccountStorageResetListener(resetOwnerSecurityBlocks)
registerOwnerCacheClearer(resetOwnerSecurityBlocks)
