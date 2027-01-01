import { useEffect } from "react"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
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
import { webInternalTransport, webSdk } from "@/lib/alook-sdk"
import {
  navigateToChannelRefTarget, parseChannelRefDestination, type ChannelRefTarget,
} from "@/lib/community/messages/channel-ref"
import { resolveChannelRefFromCommunityDb } from "@/lib/community/messages/channel-ref-pointers"
import { resolveCanonicalMessageSignSpec } from "@/lib/community/messages/owner-message-sign-context"
import { isOutdatedNativeError } from "@/lib/community/native-error"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import type { CommunityUiHandlers } from "@/stores/community/ui-store"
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
    merged = mergeOwnerSecurityBlockRing(localItems, cloudItems, { nowMs, clearedBefore: 0 }).items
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
      ? m.community_machines_security_block_toast_desc_single({
          computer: item.machineLabel, kind: OWNER_SECURITY_BLOCK_CATEGORY_LABEL[item.category](),
        })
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
    const { items } = mergeOwnerSecurityBlockRing(state.cloudItems, parsed.data.items, {
      nowMs, clearedBefore: cloudCleared,
    })
    commitDual({ cloudItems: items, cloudClearedBefore: cloudCleared }, nowMs)
    return true
  }
  if (payload.type === "community:owner.security_block") {
    const parsed = communityOwnerSecurityBlockSchema.safeParse(payload)
    if (!parsed.success || parsed.data.item.occurredAt <= state.cloudClearedBefore) return true
    const incoming = parsed.data.item
    const prev = state.items.find((e) => itemKey(e) === itemKey(incoming))
    const merged = mergeOwnerSecurityBlockRing(state.cloudItems, incoming, {
      nowMs, clearedBefore: state.cloudClearedBefore,
    })
    if (merged.mergedItem) rememberSessionRef(incoming)
    commitDual({ cloudItems: merged.items }, nowMs)
    if (merged.mergedItem && (!prev || merged.mergedItem.count > prev.count)) {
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
  const prevCounts = new Map(state.items.map((e) => [itemKey(e), e.count]))
  const localCleared = Math.max(state.localClearedBefore, clearedBefore)
  const merged = mergeOwnerSecurityBlockRing(state.localItems, items, { nowMs, clearedBefore: localCleared })
  for (const item of items) rememberSessionRef(item)
  const combined = commitDual({ localItems: merged.items, localClearedBefore: localCleared }, nowMs)
  if (!wasHydrated) return
  const fresh = combined.find((i) => (prevCounts.get(itemKey(i)) ?? -1) < i.count)
  if (fresh) emitAggregatedToast(fresh, nowMs)
}

export async function clearOwnerSecurityBlocks(nowMs = Date.now()): Promise<void> {
  const epoch = accountEpoch
  const optCloud = Math.max(ownerSecurityBlocksStore.state.cloudClearedBefore, nowMs)
  const optLocal = Math.max(ownerSecurityBlocksStore.state.localClearedBefore, nowMs)
  toastWindow = null
  sessionRefs.clear()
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
    const offToast = registerOwnerSecurityBlockToastHandler((item) => {
      const uiHandlers = registry?.runtime.ui.get().uiHandlers ?? {}
      void navigateToOwnerSecurityBlockTarget({ item, registry, uiHandlers, viewerId })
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

function findLocalDmTargetByRef(
  registry: CommunityDbRegistry | null | undefined,
  channelRef: string,
  viewerId?: string | null,
): ChannelRefTarget | null {
  const norm = registry ? normalizeSecurityBlockChannelRef(channelRef) : null
  const [, base, rootSeqStr] = norm?.match(/^(.+?)(?:\/#(\d+))?$/) ?? []
  if (!registry || !base) return null
  const all = [...registry.collections.channels.values()]
  const parent = base.startsWith("/.group/")
    ? registry.collections.channels.get(base.slice(8))
    : base.startsWith("/.dm/")
      ? all.find((ch) =>
          ch.type === "dm" && !ch.parentChannelId
          && resolveChannelSecurityBlockRefs(registry, ch.id, viewerId ?? registry.accountId)
            .some((c) => normalizeSecurityBlockChannelRef(c) === base),
        )
      : undefined
  if (!parent) return null
  const rootSeq = rootSeqStr ? Number(rootSeqStr) : 0
  const t = (rootSeq && all.find((ch) => ch.parentChannelId === parent.id && (
    ch.openerSeq ?? (ch.parentMessageId ? registry.collections.messages.get(ch.parentMessageId)?.seq : 0)
  ) === rootSeq)) || parent
  return { server: null, channel: { id: t.id, name: t.name ?? "", parentChannelId: t.parentChannelId ?? null } }
}

function openPrivacyDevicesTab(uiHandlers: Pick<CommunityUiHandlers, "navigatePath">): false {
  uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
  return false
}

export async function navigateToOwnerSecurityBlockTarget({
  item, registry, uiHandlers, currentChannelId, viewerId,
}: {
  item: OwnerSecurityBlockEvent
  registry?: CommunityDbRegistry | null
  uiHandlers: Pick<CommunityUiHandlers, "navigate" | "navigatePath" | "jumpToSeq">
  currentChannelId?: string | null
  viewerId?: string | null
}): Promise<boolean> {
  const ref = item.channelRef?.trim()
  if (ref) {
    const dest = parseChannelRefDestination(ref)
    if (dest) {
      const seq = item.messageSeq ?? dest.messageSeq
      const local = resolveChannelRefFromCommunityDb(registry, dest)
      if (local.status === "ready") return navigateToChannelRefTarget(local.target, seq, uiHandlers, currentChannelId)
      try {
        const res = await webSdk.channels.resolveRef<{ target?: ChannelRefTarget }>(dest.ref)
        if (res?.target) return navigateToChannelRefTarget(res.target, seq, uiHandlers, currentChannelId)
      } catch { /* fall through */ }
    }
    const dmTarget = findLocalDmTargetByRef(registry, ref, viewerId)
    if (dmTarget) {
      return navigateToChannelRefTarget(dmTarget, item.messageSeq ?? undefined, uiHandlers, currentChannelId)
    }
  }
  return openPrivacyDevicesTab(uiHandlers)
}

registerIncomingOwnerSecurityBlockDispatcher(dispatchIncomingOwnerSecurityBlockFrame)
registerAccountStorageResetListener(resetOwnerSecurityBlocks)
registerOwnerCacheClearer(resetOwnerSecurityBlocks)
