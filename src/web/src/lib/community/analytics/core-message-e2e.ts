"use client"
import type { QueryClient } from "@tanstack/react-query"
import type { CommunityMessageCreate, CommunityUnreadBump } from "@alook/shared"
import {
  ANALYTICS_PUBLIC_MAX_VALUE, CORE_E2E_MAX_LATENCY_MS, MESSAGE_SYNC_E2E_EVENT,
  NOTIFICATION_BADGE_SYNC_EVENT, clampE2eLatencyMs, type CoreMessageE2eSurface,
} from "@alook/shared/analytics"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
type SyncSample = { surface: CoreMessageE2eSurface; createdAt?: string; recvPerfMs: number }
const localSentNonces = new Set<string>()
const pendingRafs = new Map<string, { id: number | null }>()
const pendingBadgeByClient = new WeakMap<QueryClient, SyncSample>()
const isHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden"
const canPaint = () =>
  typeof window !== "undefined" && typeof window.requestAnimationFrame === "function" && !isHidden()
export function rememberLocalSentNonce(nonce: string | null | undefined): void {
  if (!nonce) return
  if (localSentNonces.size >= 64) localSentNonces.delete(localSentNonces.values().next().value!)
  localSentNonces.add(nonce)
}
function resolveSurface(
  qc: QueryClient, channelId: string, serverId?: string | null, parentChannelId?: string | null,
): CoreMessageE2eSurface {
  const row = getCommunityDbRegistry(qc)?.collections.channels.get(channelId)
  if (parentChannelId || row?.parentChannelId || row?.type === "thread") return "thread"
  return (serverId !== undefined ? serverId : row?.serverId) ? "channel" : "dm"
}
function afterDoubleRaf(key: string, onPaint: () => void): void {
  const prev = pendingRafs.get(key)
  if (prev?.id != null) window.cancelAnimationFrame?.(prev.id)
  const entry = { id: null as number | null }
  pendingRafs.set(key, entry)
  const step = (next: () => void) => {
    const id = window.requestAnimationFrame(() => {
      if (pendingRafs.get(key) !== entry) return
      entry.id = null
      if (isHidden()) pendingRafs.delete(key)
      else next()
    })
    if (pendingRafs.get(key) === entry) entry.id = id
  }
  step(() => step(() => {
    pendingRafs.delete(key)
    try { onPaint() } catch {}
  }))
}
function emitE2e(
  name: typeof MESSAGE_SYNC_E2E_EVENT | typeof NOTIFICATION_BADGE_SYNC_EVENT,
  target: "paint" | "passive" | "reconcile", sample: SyncSample,
  rafKey?: string, errorCode?: "reconcile_failed",
): void {
  const send = () => {
    const localMs = Math.max(0, Math.round(analyticsNowMs() - sample.recvPerfMs))
    trackAnalyticsEvent({
      kind: "operation", name, surface: sample.surface, target, outcome: errorCode ? "error" : "ok",
      ...(errorCode ? { errorCode } : {}),
      durationMs: clampE2eLatencyMs(sample.createdAt, Date.now(), localMs),
      value: Math.min(ANALYTICS_PUBLIC_MAX_VALUE, localMs),
    })
  }
  if (rafKey && canPaint()) afterDoubleRaf(rafKey, send)
  else send()
}
export function observeMessageSyncE2e(
  qc: QueryClient, event: CommunityMessageCreate, viewerId: string | null | undefined,
): void {
  try {
    const { authorId, clientNonce, createdAt, type } = event.message
    if (type === "system" || !canPaint()) return
    if (viewerId && authorId === viewerId && (!clientNonce || localSentNonces.has(clientNonce))) return
    const surface = resolveSurface(qc, event.channelId, event.serverId, event.parentChannelId)
    const sample: SyncSample = { surface, createdAt, recvPerfMs: analyticsNowMs() }
    emitE2e(MESSAGE_SYNC_E2E_EVENT, "paint", sample, `sync:${event.channelId}`)
  } catch {}
}
export function observeBadgeSync(
  qc: QueryClient, event: CommunityUnreadBump,
  evidence: { createdAt?: string; messageEvent?: { parentChannelId?: string | null } } | undefined,
  mode: "passive" | "reconcile",
): void {
  try {
    const surface = resolveSurface(qc, event.channelId, event.serverId, evidence?.messageEvent?.parentChannelId)
    const sample: SyncSample = { surface, createdAt: evidence?.createdAt, recvPerfMs: analyticsNowMs() }
    if (mode === "reconcile") pendingBadgeByClient.set(qc, sample)
    else emitE2e(NOTIFICATION_BADGE_SYNC_EVENT, "passive", sample, `badge:${event.channelId}`)
  } catch {}
}
export function settlePendingBadgeSync(qc: QueryClient, outcome: "ok" | "error"): void {
  try {
    const sample = pendingBadgeByClient.get(qc)
    if (!sample) return
    pendingBadgeByClient.delete(qc)
    if (analyticsNowMs() - sample.recvPerfMs > CORE_E2E_MAX_LATENCY_MS) return
    if (outcome === "error") emitE2e(NOTIFICATION_BADGE_SYNC_EVENT, "reconcile", sample, undefined, "reconcile_failed")
    else emitE2e(NOTIFICATION_BADGE_SYNC_EVENT, "reconcile", sample, "badge:reconcile")
  } catch {}
}
export function resetCoreMessageE2eForTests(): void {
  for (const e of pendingRafs.values()) if (e.id != null) window.cancelAnimationFrame?.(e.id)
  pendingRafs.clear()
  localSentNonces.clear()
}
