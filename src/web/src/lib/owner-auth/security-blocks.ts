import { useEffect } from "react"
import { useSelector } from "@tanstack/react-store"
import { createStore } from "@tanstack/store"
import * as m from "#paraglide/messages"
import { messageNotification } from "@/components/ui/toast"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { webInternalTransport, webSdk } from "@/lib/alook-sdk"
import {
  navigateToChannelRefTarget,
  parseChannelRefDestination,
  type ChannelRefTarget,
} from "@/lib/community/messages/channel-ref"
import { resolveChannelRefFromCommunityDb } from "@/lib/community/messages/channel-ref-pointers"
import { resolveCanonicalMessageSignSpec } from "@/lib/community/messages/owner-message-sign-context"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import type { CommunityUiHandlers } from "@/stores/community/ui-store"
import { registerOwnerCacheClearer } from "./egress-stub"

export const OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT = "community:owner.security_blocks_snapshot"
export const OWNER_SECURITY_BLOCK_EVENT = "community:owner.security_block"
export const OWNER_SECURITY_BLOCKS_CLEARED_EVENT = "community:owner.security_blocks_cleared"
export const OWNER_SECURITY_BLOCK_MAX_ITEMS = 50
export const OWNER_SECURITY_BLOCK_TTL_MS = 7 * 24 * 60 * 60 * 1000
const OWNER_SECURITY_BLOCK_TOAST_WINDOW_MS = 10_000
const TOAST_ID = "owner-security-block-alert"

export type OwnerSecurityBlockCategory =
  | "message"
  | "bot_settings"
  | "schedule"
  | "trigger"
  | "remote_machine"
  | "security_sync"
export type OwnerSecurityBlockHint = "unexpected" | "device_reapproval" | "clock_or_sync"

export type OwnerSecurityBlockEvent = {
  readonly eventId: string
  readonly occurredAt: number
  readonly machineId: string
  readonly machineLabel: string
  readonly category: OwnerSecurityBlockCategory
  readonly hint: OwnerSecurityBlockHint
  readonly count: number
  readonly referenceId: string
  readonly targetLabel?: string
  readonly channelRef?: string
  readonly messageSeq?: number
}

export type OwnerSecurityBlockIndex = {
  readonly byEventId: ReadonlyMap<string, OwnerSecurityBlockEvent>
  readonly byChannelRefSeq: ReadonlyMap<string, OwnerSecurityBlockEvent>
}
export type OwnerSecurityBlocksState = {
  readonly viewerId: string | null
  readonly clearedBefore: number
  readonly items: readonly OwnerSecurityBlockEvent[]
  readonly index: OwnerSecurityBlockIndex
}
export type DesktopSecurityBlocksBridge = {
  readonly fetchBlocks?: () => Promise<{
    readonly items: readonly OwnerSecurityBlockEvent[]
    readonly clearedBefore?: number
  }>
  readonly clearBlocks?: () => Promise<{ readonly clearedBefore?: number } | void>
}

const CATEGORY_LABEL: Record<OwnerSecurityBlockCategory, () => string> = {
  message: m.community_machines_security_block_kind_chat_message,
  bot_settings: m.community_machines_security_block_kind_bot_settings,
  schedule: m.community_machines_security_block_kind_schedule,
  trigger: m.community_machines_security_block_kind_trigger,
  remote_machine: m.community_machines_security_block_kind_remote_machine,
  security_sync: m.community_machines_security_block_kind_security_sync,
}
const VALID_HINTS = new Set<string>(["unexpected", "device_reapproval", "clock_or_sync"])
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
const posInt = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined)

export function normalizeSecurityBlockChannelRef(ref?: string | null): string | null {
  const trimmed = ref?.trim()
  return trimmed ? trimmed.replace(/(?<!\/)#\d+$/, "").toLowerCase() : null
}

function securityBlockMessageKey(channelRef: string, messageSeq: number): string {
  return `${normalizeSecurityBlockChannelRef(channelRef) ?? ""}\u0000${messageSeq}`
}

export function buildOwnerSecurityBlockIndex(
  items: readonly OwnerSecurityBlockEvent[],
): OwnerSecurityBlockIndex {
  const byEventId = new Map<string, OwnerSecurityBlockEvent>()
  const byChannelRefSeq = new Map<string, OwnerSecurityBlockEvent>()
  for (const item of items) {
    if (!byEventId.has(item.eventId)) byEventId.set(item.eventId, item)
    if (item.channelRef && typeof item.messageSeq === "number" && item.messageSeq > 0) {
      const key = securityBlockMessageKey(item.channelRef, item.messageSeq)
      if (!byChannelRefSeq.has(key)) byChannelRefSeq.set(key, item)
    }
  }
  return { byEventId, byChannelRefSeq }
}

export function findOwnerSecurityBlockForMessage(
  index: OwnerSecurityBlockIndex,
  channelRefs: readonly (string | null | undefined)[],
  messageSeq?: number | null,
): OwnerSecurityBlockEvent | undefined {
  if (typeof messageSeq !== "number" || messageSeq <= 0 || index.byChannelRefSeq.size === 0) {
    return undefined
  }
  for (const ref of channelRefs) {
    if (!ref) continue
    const hit = index.byChannelRefSeq.get(securityBlockMessageKey(ref, messageSeq))
    if (hit) return hit
  }
  return undefined
}

export function pruneOwnerSecurityBlocks(
  items: readonly OwnerSecurityBlockEvent[],
  nowMs = Date.now(),
  clearedBefore = 0,
): readonly OwnerSecurityBlockEvent[] {
  const cutoff = Math.max(nowMs - OWNER_SECURITY_BLOCK_TTL_MS, clearedBefore)
  return items
    .filter((item) => Number.isFinite(item.occurredAt) && item.occurredAt > cutoff)
    .sort((a, b) => (b.occurredAt - a.occurredAt) || a.eventId.localeCompare(b.eventId))
    .slice(0, OWNER_SECURITY_BLOCK_MAX_ITEMS)
}

export function mergeOwnerSecurityBlocks(
  existing: readonly OwnerSecurityBlockEvent[],
  incoming: readonly OwnerSecurityBlockEvent[],
  nowMs = Date.now(),
  clearedBefore = 0,
): readonly OwnerSecurityBlockEvent[] {
  const merged = new Map<string, OwnerSecurityBlockEvent>(existing.map((item) => [item.eventId, item]))
  for (const raw of incoming) {
    if (!raw.eventId) continue
    const next: OwnerSecurityBlockEvent = {
      ...raw,
      count: Math.max(1, Math.trunc(raw.count || 1)),
      ...(raw.channelRef?.trim() ? { channelRef: raw.channelRef.trim() } : {}),
      ...(posInt(raw.messageSeq) ? { messageSeq: posInt(raw.messageSeq) } : {}),
    }
    const prev = merged.get(next.eventId)
    merged.set(next.eventId, prev ? {
      ...prev,
      ...next,
      occurredAt: Math.max(prev.occurredAt, next.occurredAt),
      count: Math.max(prev.count, next.count),
      machineLabel: next.machineLabel || prev.machineLabel,
      targetLabel: next.targetLabel || prev.targetLabel,
      channelRef: next.channelRef ?? prev.channelRef,
      messageSeq: next.messageSeq ?? prev.messageSeq,
    } : next)
  }
  return pruneOwnerSecurityBlocks([...merged.values()], nowMs, clearedBefore)
}

export function upsertOwnerSecurityBlock(
  existing: readonly OwnerSecurityBlockEvent[],
  incoming: OwnerSecurityBlockEvent,
  nowMs = Date.now(),
  clearedBefore = 0,
): readonly OwnerSecurityBlockEvent[] {
  return mergeOwnerSecurityBlocks(existing, [incoming], nowMs, clearedBefore)
}

const initialState = (viewerId: string | null = null): OwnerSecurityBlocksState => ({
  viewerId,
  clearedBefore: 0,
  items: [],
  index: { byEventId: new Map(), byChannelRefSeq: new Map() },
})

export const ownerSecurityBlocksStore = createStore<OwnerSecurityBlocksState>(initialState())

let desktopBridge: DesktopSecurityBlocksBridge | null = null
let toastHandler: ((item: OwnerSecurityBlockEvent) => void) | null = null
let toastWindow: { startedAtMs: number; count: number } | null = null

function commitState(items: readonly OwnerSecurityBlockEvent[], clearedBefore: number): void {
  ownerSecurityBlocksStore.setState((prev) => ({
    ...prev,
    clearedBefore: Math.max(prev.clearedBefore, clearedBefore),
    items,
    index: buildOwnerSecurityBlockIndex(items),
  }))
}

export function resetOwnerSecurityBlocks(): void {
  toastWindow = null
  ownerSecurityBlocksStore.setState(() => initialState(null))
}

export function syncOwnerSecurityBlocksAccount(viewerId: string | null): void {
  if (ownerSecurityBlocksStore.state.viewerId === viewerId) return
  toastWindow = null
  ownerSecurityBlocksStore.setState(() => initialState(viewerId))
}

export function registerDesktopSecurityBlocksBridge(
  bridge: DesktopSecurityBlocksBridge | null,
): () => void {
  desktopBridge = bridge
  return () => { if (desktopBridge === bridge) desktopBridge = null }
}

export function registerOwnerSecurityBlockToastHandler(
  handler: ((item: OwnerSecurityBlockEvent) => void) | null,
): () => void {
  toastHandler = handler
  return () => { if (toastHandler === handler) toastHandler = null }
}

function parseWireBlockItem(raw: unknown): OwnerSecurityBlockEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const eventId = str(r.eventId)
  if (!eventId) return null
  const category = (typeof r.category === "string" && Object.hasOwn(CATEGORY_LABEL, r.category)
    ? r.category
    : "message") as OwnerSecurityBlockCategory
  const hint = (typeof r.hint === "string" && VALID_HINTS.has(r.hint)
    ? r.hint
    : "unexpected") as OwnerSecurityBlockHint
  const channelRef = str(r.channelRef) || undefined
  const messageSeq = posInt(r.messageSeq)
  const targetLabel = str(r.targetLabel) || undefined
  return {
    eventId,
    occurredAt: typeof r.occurredAt === "number" && Number.isFinite(r.occurredAt)
      ? r.occurredAt
      : Date.now(),
    machineId: str(r.machineId),
    machineLabel: str(r.machineLabel) || m.community_machines_device_default_computer(),
    category,
    hint,
    count: typeof r.count === "number" && Number.isFinite(r.count) ? Math.max(1, Math.trunc(r.count)) : 1,
    referenceId: str(r.referenceId)
      || `blk_${eventId.replace(/[^a-zA-Z0-9]/g, "").slice(-6).toLowerCase() || "000000"}`,
    ...(targetLabel ? { targetLabel } : {}),
    ...(channelRef ? { channelRef } : {}),
    ...(messageSeq ? { messageSeq } : {}),
  }
}

function emitAggregatedToast(item: OwnerSecurityBlockEvent, nowMs: number): void {
  const inWindow = toastWindow !== null
    && nowMs - toastWindow.startedAtMs <= OWNER_SECURITY_BLOCK_TOAST_WINDOW_MS
  const nextCount = inWindow ? toastWindow!.count + 1 : 1
  toastWindow = { startedAtMs: inWindow ? toastWindow!.startedAtMs : nowMs, count: nextCount }
  const payload = {
    id: TOAST_ID,
    type: "warning",
    title: nextCount === 1
      ? m.community_machines_security_block_toast_title_one()
      : m.community_machines_security_block_toast_title_many({ count: String(nextCount) }),
    description: nextCount === 1
      ? m.community_machines_security_block_toast_desc_single({
          computer: item.machineLabel,
          kind: CATEGORY_LABEL[item.category](),
        })
      : m.community_machines_security_block_toast_desc_many({
          computer: item.machineLabel,
          count: String(nextCount),
        }),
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
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return false
  const frame = msg as Record<string, unknown>
  const state = ownerSecurityBlocksStore.state
  if (frame.type === OWNER_SECURITY_BLOCKS_SNAPSHOT_EVENT) {
    const incomingCleared = typeof frame.clearedBefore === "number" && Number.isFinite(frame.clearedBefore)
      ? frame.clearedBefore
      : 0
    const clearedBefore = Math.max(state.clearedBefore, incomingCleared)
    const rawList = Array.isArray(frame.items) ? frame.items : []
    const parsed = rawList.map(parseWireBlockItem).filter((x): x is OwnerSecurityBlockEvent => x !== null)
    commitState(mergeOwnerSecurityBlocks(state.items, parsed, nowMs, clearedBefore), clearedBefore)
    return true
  }
  if (frame.type === OWNER_SECURITY_BLOCK_EVENT) {
    const parsed = parseWireBlockItem(frame.item)
    if (!parsed) return true
    if (parsed.occurredAt <= state.clearedBefore) return true
    const alreadySeen = state.index.byEventId.has(parsed.eventId)
    const next = upsertOwnerSecurityBlock(state.items, parsed, nowMs, state.clearedBefore)
    commitState(next, state.clearedBefore)
    const stored = next.find((entry) => entry.eventId === parsed.eventId)
    if (!alreadySeen && stored) emitAggregatedToast(stored, nowMs)
    return true
  }
  if (frame.type === OWNER_SECURITY_BLOCKS_CLEARED_EVENT) {
    const incomingCleared = typeof frame.clearedBefore === "number" && Number.isFinite(frame.clearedBefore)
      ? frame.clearedBefore
      : nowMs
    const clearedBefore = Math.max(state.clearedBefore, incomingCleared)
    toastWindow = null
    commitState(pruneOwnerSecurityBlocks(state.items, nowMs, clearedBefore), clearedBefore)
    return true
  }
  return false
}

export async function refreshOwnerSecurityBlocksFromDesktopBridge(nowMs = Date.now()): Promise<void> {
  if (!desktopBridge?.fetchBlocks) return
  try {
    const res = await desktopBridge.fetchBlocks()
    const state = ownerSecurityBlocksStore.state
    const clearedBefore = Math.max(state.clearedBefore, res.clearedBefore ?? 0)
    commitState(mergeOwnerSecurityBlocks(state.items, res.items, nowMs, clearedBefore), clearedBefore)
  } catch { /* WS snapshot remains active fallback */ }
}

export async function clearOwnerSecurityBlocks(nowMs = Date.now()): Promise<void> {
  const optimisticCleared = Math.max(ownerSecurityBlocksStore.state.clearedBefore, nowMs)
  toastWindow = null
  commitState([], optimisticCleared)
  const tasks: Array<Promise<{ readonly clearedBefore?: number } | void>> = [
    webInternalTransport
      .clearOwnerSecurityBlocks<{ clearedBefore?: number }>()
      .catch(() => undefined),
  ]
  if (desktopBridge?.clearBlocks) tasks.push(desktopBridge.clearBlocks().catch(() => undefined))
  const settled = await Promise.allSettled(tasks)
  let maxCleared = optimisticCleared
  for (const res of settled) {
    if (res.status === "fulfilled" && res.value && typeof res.value.clearedBefore === "number") {
      maxCleared = Math.max(maxCleared, res.value.clearedBefore)
    }
  }
  const latest = ownerSecurityBlocksStore.state
  commitState(pruneOwnerSecurityBlocks(latest.items, nowMs, maxCleared), maxCleared)
}

export const useOwnerSecurityBlocks = () => useSelector(ownerSecurityBlocksStore, (s) => s.items)
export const useOwnerSecurityBlockCount = () => useSelector(ownerSecurityBlocksStore, (s) => s.items.length)
export const useOwnerSecurityBlocksState = () => useSelector(ownerSecurityBlocksStore, (s) => s)

export function useOwnerSecurityBlocksSync({
  enabled,
  viewerId,
  registry,
  registerToast = false,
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
    return registerOwnerSecurityBlockToastHandler((item) => {
      const uiHandlers = registry?.runtime.ui.get().uiHandlers ?? {}
      void navigateToOwnerSecurityBlockTarget({ item, registry, uiHandlers, viewerId })
    })
  }, [enabled, registerToast, registry, viewerId])
}

export function resolveChannelSecurityBlockRefs(
  registry: CommunityDbRegistry | null | undefined,
  channelId: string | undefined,
  viewerId: string | null | undefined,
): readonly string[] {
  if (!registry || !channelId) return []
  const spec = resolveCanonicalMessageSignSpec(registry, channelId, viewerId)
  if (!spec || spec.kind !== "message") return []
  const refs = [spec.conversationRef]
  if (spec.dmRecipientHandle) {
    const threadSuffix = spec.conversationRef.match(/(\/#\d+)$/)?.[1] ?? ""
    refs.push(`/.dm/${spec.dmRecipientHandle}${threadSuffix}`)
  }
  return refs
}

function findLocalDmTargetByRef(
  registry: CommunityDbRegistry | null | undefined,
  channelRef: string,
  viewerId?: string | null,
): ChannelRefTarget | null {
  const normalized = registry ? normalizeSecurityBlockChannelRef(channelRef) : null
  if (!registry || !normalized) return null
  const groupId = normalized.match(/^\/\.group\/([^/]+)$/)?.[1]
  if (groupId) {
    const ch = registry.collections.channels.get(groupId)
    return ch
      ? { server: null, channel: { id: ch.id, name: ch.name ?? "", parentChannelId: ch.parentChannelId ?? null } }
      : null
  }
  const dmHandle = normalized.match(/^\/\.dm\/([^/]+)$/)?.[1]
  if (!dmHandle) return null
  for (const ch of registry.collections.channels.values()) {
    if (ch.type !== "dm") continue
    const refs = resolveChannelSecurityBlockRefs(registry, ch.id, viewerId ?? registry.accountId)
    if (refs.some((c) => normalizeSecurityBlockChannelRef(c) === `/.dm/${dmHandle}`)) {
      return { server: null, channel: { id: ch.id, name: ch.name ?? "", parentChannelId: null } }
    }
  }
  return null
}

function openPrivacyDevicesTab(
  uiHandlers: Pick<CommunityUiHandlers, "navigatePath">,
): false {
  uiHandlers.navigatePath?.(privacyHref(undefined, undefined, { tab: "devices" }))
  return false
}

export async function navigateToOwnerSecurityBlockTarget({
  item,
  registry,
  uiHandlers,
  currentChannelId,
  viewerId,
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
      if (local.status === "ready") {
        return navigateToChannelRefTarget(local.target, seq, uiHandlers, currentChannelId)
      }
      try {
        const res = await webSdk.channels.resolveRef<{ target?: ChannelRefTarget }>(dest.ref)
        if (res?.target) {
          return navigateToChannelRefTarget(res.target, seq, uiHandlers, currentChannelId)
        }
      } catch { /* fall through to privacy tab */ }
    }
    const dmTarget = findLocalDmTargetByRef(registry, ref, viewerId)
    if (dmTarget) {
      return navigateToChannelRefTarget(dmTarget, item.messageSeq ?? undefined, uiHandlers, currentChannelId)
    }
  }
  return openPrivacyDevicesTab(uiHandlers)
}

registerAccountStorageResetListener(resetOwnerSecurityBlocks)
registerOwnerCacheClearer(resetOwnerSecurityBlocks)
