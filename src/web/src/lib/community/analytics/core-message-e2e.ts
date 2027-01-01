"use client"

import type { QueryClient } from "@tanstack/react-query"
import type { CommunityMessageCreate, CommunityUnreadBump } from "@alook/shared"
import {
  ANALYTICS_PUBLIC_MAX_VALUE, CORE_E2E_MAX_LATENCY_MS, MESSAGE_SYNC_E2E_EVENT,
  NOTIFICATION_BADGE_SYNC_EVENT, clampE2eLatencyMs, type CoreMessageE2eSurface,
} from "@alook/shared/analytics"
import {
  analyticsNowMs, onAnalyticsAccountReset, scheduleAnalyticsPostPaint, trackAnalyticsEvent,
} from "@/lib/analytics-foundation"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"

type SyncSample = { surface: CoreMessageE2eSurface; createdAt?: string; recvPerfMs: number; epoch: number }
const localSentNonces = new Set<string>()
const pendingBadgeByClient = new WeakMap<QueryClient, SyncSample>()
let accountEpoch = 0

try {
  onAnalyticsAccountReset(() => {
    accountEpoch += 1
    localSentNonces.clear()
  })
} catch {}

export function rememberLocalSentNonce(nonce: string | null | undefined): void {
  if (!nonce) return
  if (localSentNonces.has(nonce)) localSentNonces.delete(nonce)
  else if (localSentNonces.size >= 64) localSentNonces.delete(localSentNonces.values().next().value!)
  localSentNonces.add(nonce)
}

function makeSample(
  qc: QueryClient, chId: string, srvId?: string | null, parentId?: string | null, createdAt?: string,
): SyncSample {
  const row = getCommunityDbRegistry(qc)?.collections.channels.get(chId)
  const surface: CoreMessageE2eSurface = (parentId || row?.parentChannelId || row?.type === "thread")
    ? "thread"
    : (srvId !== undefined ? srvId : row?.serverId) ? "channel" : "dm"
  return { surface, createdAt, recvPerfMs: analyticsNowMs(), epoch: accountEpoch }
}

function emitE2e(
  name: typeof MESSAGE_SYNC_E2E_EVENT | typeof NOTIFICATION_BADGE_SYNC_EVENT,
  target: "paint" | "passive" | "reconcile", sample: SyncSample,
  rafKey?: string, errorCode?: "reconcile_failed",
): void {
  const send = () => {
    if (sample.epoch !== accountEpoch) return
    const localMs = Math.max(0, Math.round(analyticsNowMs() - sample.recvPerfMs))
    if (localMs > CORE_E2E_MAX_LATENCY_MS) return
    trackAnalyticsEvent({
      kind: "operation", name, surface: sample.surface, target, outcome: errorCode ? "error" : "ok",
      ...(errorCode ? { errorCode } : {}),
      durationMs: clampE2eLatencyMs(sample.createdAt, Date.now(), localMs, CORE_E2E_MAX_LATENCY_MS, true),
      value: Math.min(ANALYTICS_PUBLIC_MAX_VALUE, localMs),
    })
  }
  if (rafKey && scheduleAnalyticsPostPaint(rafKey, send)) return
  if (!rafKey || name === NOTIFICATION_BADGE_SYNC_EVENT) send()
}

export function observeMessageSyncE2e(
  qc: QueryClient, event: CommunityMessageCreate, viewerId: string | null | undefined,
): void {
  try {
    const { authorId, clientNonce, createdAt, type } = event.message
    if (type === "system") return
    if (viewerId && authorId === viewerId && (!clientNonce || localSentNonces.has(clientNonce))) return
    const sample = makeSample(qc, event.channelId, event.serverId, event.parentChannelId, createdAt)
    emitE2e(MESSAGE_SYNC_E2E_EVENT, "paint", sample, `sync:${event.channelId}`)
  } catch {}
}

export function observeBadgeSync(
  qc: QueryClient, event: CommunityUnreadBump,
  evidence: { createdAt?: string; messageEvent?: { parentChannelId?: string | null } } | undefined,
  mode: "passive" | "reconcile",
): void {
  try {
    const parentId = evidence?.messageEvent?.parentChannelId
    const sample = makeSample(qc, event.channelId, event.serverId, parentId, evidence?.createdAt)
    if (mode === "reconcile") pendingBadgeByClient.set(qc, sample)
    else emitE2e(NOTIFICATION_BADGE_SYNC_EVENT, "passive", sample, "badge:passive")
  } catch {}
}

export function settlePendingBadgeSync(qc: QueryClient, outcome: "ok" | "error", startedAt?: number): void {
  try {
    const sample = pendingBadgeByClient.get(qc)
    if (!sample || (sample.epoch === accountEpoch && startedAt !== undefined && startedAt < sample.recvPerfMs)) return
    pendingBadgeByClient.delete(qc)
    emitE2e(NOTIFICATION_BADGE_SYNC_EVENT, "reconcile", sample, outcome === "ok" ? "badge:reconcile" : undefined,
      outcome === "error" ? "reconcile_failed" : undefined)
  } catch {}
}
