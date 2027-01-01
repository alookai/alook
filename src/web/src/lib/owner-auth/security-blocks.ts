import { useEffect } from "react"
import { isDesktop, isTauri, tauriInvoke } from "@alook/shared/mode"
import {
  OwnerSecurityBlockEventSchema,
  communityOwnerSecurityBlockSchema,
  communityOwnerSecurityBlocksClearedSchema,
  communityOwnerSecurityBlocksSnapshotSchema,
  mergeOwnerSecurityBlockRing,
  pruneOwnerSecurityBlockRing,
  type OwnerSecurityBlockCategory,
  type OwnerSecurityBlockEvent,
  type OwnerSecurityBlockHint,
} from "@alook/shared/owner-security-blocks"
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
import { isOutdatedNativeError } from "@/lib/community/native-error"
import { privacyHref } from "@/lib/community/navigation/community-route"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import type { CommunityUiHandlers } from "@/stores/community/ui-store"
import {
  isPlainRecord,
  registerIncomingOwnerSecurityBlockDispatcher,
  registerOwnerCacheClearer,
} from "./egress-stub"

export type { OwnerSecurityBlockCategory, OwnerSecurityBlockEvent, OwnerSecurityBlockHint }

const TOAST_WINDOW_MS = 10_000
const TOAST_ID = "owner-security-block-alert"
const BRACKET_CODE_RE = /^\[([a-z0-9_]+)\]/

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

const CATEGORY_LABEL: Record<OwnerSecurityBlockCategory, () => string> = {
  message: m.community_machines_security_block_kind_chat_message,
  bot_settings: m.community_machines_security_block_kind_bot_settings,
  schedule: m.community_machines_security_block_kind_schedule,
  trigger: m.community_machines_security_block_kind_trigger,
  remote_machine: m.community_machines_security_block_kind_remote_machine,
  security_sync: m.community_machines_security_block_kind_security_sync,
}

const isFiniteNonNegative = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0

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

const initialState = (viewerId: string | null = null): OwnerSecurityBlocksState => ({
  viewerId,
  clearedBefore: 0,
  items: [],
  index: { byEventId: new Map(), byChannelRefSeq: new Map() },
})

export const ownerSecurityBlocksStore = createStore<OwnerSecurityBlocksState>(initialState())

let accountEpoch = 0
let outdatedSecurityBlocksIpc = false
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
  accountEpoch += 1
  outdatedSecurityBlocksIpc = false
  toastWindow = null
  ownerSecurityBlocksStore.setState(() => initialState(null))
}

export function syncOwnerSecurityBlocksAccount(viewerId: string | null): void {
  if (ownerSecurityBlocksStore.state.viewerId === viewerId) return
  accountEpoch += 1
  toastWindow = null
  ownerSecurityBlocksStore.setState(() => initialState(viewerId))
}

export function registerOwnerSecurityBlockToastHandler(
  handler: ((item: OwnerSecurityBlockEvent) => void) | null,
): () => void {
  toastHandler = handler
  return () => { if (toastHandler === handler) toastHandler = null }
}

function classifyDesktopIpcError(error: unknown): string {
  if (isOutdatedNativeError(error)) {
    outdatedSecurityBlocksIpc = true
    return "outdated_native"
  }
  const raw = error instanceof Error ? error.message : String(error ?? "")
  return BRACKET_CODE_RE.exec(raw.trim())?.[1] ?? "ipc_failed"
}

const isDesktopSecurityBlocksIpcAvailable = () =>
  isTauri() && isDesktop() && !outdatedSecurityBlocksIpc

async function invokeDesktopSecurityBlocksList(): Promise<{
  readonly items: readonly OwnerSecurityBlockEvent[]
  readonly clearedBefore: number
  readonly unsupported?: boolean
} | null> {
  if (!isDesktopSecurityBlocksIpcAvailable()) return null
  try {
    const raw = await tauriInvoke<unknown>("owner_security_blocks_list")
    if (!isPlainRecord(raw)) return null
    const clearedBefore = isFiniteNonNegative(raw.clearedBefore) ? raw.clearedBefore : 0
    if (raw.unsupported === true) return { items: [], clearedBefore, unsupported: true }
    const rawItems = Array.isArray(raw.items) ? raw.items : []
    const items: OwnerSecurityBlockEvent[] = []
    for (const entry of rawItems) {
      const parsed = OwnerSecurityBlockEventSchema.safeParse(entry)
      if (parsed.success) items.push(parsed.data)
    }
    return { items, clearedBefore }
  } catch (error) {
    classifyDesktopIpcError(error)
    return null
  }
}

async function invokeDesktopSecurityBlocksClear(): Promise<{
  readonly clearedBefore?: number
  readonly unsupported?: boolean
} | null> {
  if (!isDesktopSecurityBlocksIpcAvailable()) return null
  try {
    const raw = await tauriInvoke<unknown>("owner_security_blocks_clear")
    if (!isPlainRecord(raw)) return null
    const clearedBefore = isFiniteNonNegative(raw.clearedBefore) ? raw.clearedBefore : undefined
    return {
      ...(clearedBefore !== undefined ? { clearedBefore } : {}),
      ...(raw.unsupported === true ? { unsupported: true } : {}),
    }
  } catch (error) {
    classifyDesktopIpcError(error)
    return null
  }
}

function emitAggregatedToast(item: OwnerSecurityBlockEvent, nowMs: number): void {
  const inWindow = toastWindow !== null && nowMs - toastWindow.startedAtMs <= TOAST_WINDOW_MS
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
  if (!isPlainRecord(msg)) return false
  const { schemaVersion: _schemaVersion, ...payload } = msg
  const state = ownerSecurityBlocksStore.state

  if (payload.type === "community:owner.security_blocks_snapshot") {
    const parsed = communityOwnerSecurityBlocksSnapshotSchema.safeParse(payload)
    if (!parsed.success) return true
    const clearedBefore = Math.max(state.clearedBefore, parsed.data.clearedBefore ?? 0)
    const merged = mergeOwnerSecurityBlockRing(state.items, parsed.data.items, { nowMs, clearedBefore })
    commitState(merged.items, clearedBefore)
    return true
  }
  if (payload.type === "community:owner.security_block") {
    const parsed = communityOwnerSecurityBlockSchema.safeParse(payload)
    if (!parsed.success) return true
    const incoming = parsed.data.item
    if (incoming.occurredAt <= state.clearedBefore) return true
    const alreadySeen = state.index.byEventId.has(incoming.eventId)
    const merged = mergeOwnerSecurityBlockRing(state.items, incoming, {
      nowMs,
      clearedBefore: state.clearedBefore,
    })
    commitState(merged.items, state.clearedBefore)
    if (!alreadySeen && merged.mergedItem) emitAggregatedToast(merged.mergedItem, nowMs)
    return true
  }
  if (payload.type === "community:owner.security_blocks_cleared") {
    const parsed = communityOwnerSecurityBlocksClearedSchema.safeParse(payload)
    const clearedBefore = Math.max(
      state.clearedBefore,
      parsed.success ? parsed.data.clearedBefore : nowMs,
    )
    toastWindow = null
    commitState(
      pruneOwnerSecurityBlockRing(state.items, { nowMs, clearedBefore }),
      clearedBefore,
    )
    return true
  }
  return false
}

export async function refreshOwnerSecurityBlocksFromDesktopBridge(nowMs = Date.now()): Promise<void> {
  const epoch = accountEpoch
  const res = await invokeDesktopSecurityBlocksList()
  if (!res || epoch !== accountEpoch) return
  const state = ownerSecurityBlocksStore.state
  const clearedBefore = Math.max(state.clearedBefore, res.clearedBefore)
  const merged = mergeOwnerSecurityBlockRing(state.items, res.items, { nowMs, clearedBefore })
  commitState(merged.items, clearedBefore)
}

export async function clearOwnerSecurityBlocks(nowMs = Date.now()): Promise<void> {
  const epoch = accountEpoch
  const optimisticCleared = Math.max(ownerSecurityBlocksStore.state.clearedBefore, nowMs)
  toastWindow = null
  commitState([], optimisticCleared)
  const settled = await Promise.allSettled([
    webInternalTransport
      .clearOwnerSecurityBlocks<{ clearedBefore?: number; unsupported?: boolean }>()
      .catch(() => null),
    invokeDesktopSecurityBlocksClear(),
  ])
  if (epoch !== accountEpoch) return
  let maxCleared = optimisticCleared
  for (const res of settled) {
    if (res.status !== "fulfilled" || !res.value) continue
    if (isFiniteNonNegative(res.value.clearedBefore)) {
      maxCleared = Math.max(maxCleared, res.value.clearedBefore)
    }
  }
  const latest = ownerSecurityBlocksStore.state
  commitState(
    pruneOwnerSecurityBlockRing(latest.items, { nowMs, clearedBefore: maxCleared }),
    maxCleared,
  )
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

registerIncomingOwnerSecurityBlockDispatcher(dispatchIncomingOwnerSecurityBlockFrame)
registerAccountStorageResetListener(resetOwnerSecurityBlocks)
registerOwnerCacheClearer(resetOwnerSecurityBlocks)
