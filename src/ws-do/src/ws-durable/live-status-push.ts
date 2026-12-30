import {
  WS_EVENTS,
  type CommunityWsEvent,
  type MobileLiveStatusQueueTaskV1,
  type MobileLiveStatusUrgency,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import type { WsDurableContext } from "./internal"

const LIVE_STATUS_PUSH_STORAGE_KEY = "mobile-live-status-push"
const LIVE_STATUS_DEBOUNCE_MS = 2_000
const LIVE_STATUS_MIN_INTERVAL_MS = 10_000

interface PersistedLiveStatusPushState {
  viewerUserId: string
  revision: number
  lastEnqueuedAtMs: number
  pending: boolean
  pendingUrgency: MobileLiveStatusUrgency
  nextAlarmAtMs: number | null
}

export interface LiveStatusPushCoalescerState {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  persisted: PersistedLiveStatusPushState | null
}

export function createLiveStatusPushCoalescerState(): LiveStatusPushCoalescerState {
  return {
    hydrated: false,
    hydratePromise: null,
    persisted: null,
  }
}

export interface LiveBotRuntimeSignature {
  liveCount: number
  signature: string
}

export function computeLiveBotSignature(
  byBotId: ReadonlyMap<string, OwnedBotRuntimeEntry>,
): LiveBotRuntimeSignature {
  let liveCount = 0
  const parts: string[] = []
  for (const entry of byBotId.values()) {
    if (!entry.online) continue
    const workingClones = entry.clones.reduce((n, clone) => n + (clone.status === "working" ? 1 : 0), 0)
    const sessions = workingClones + (entry.state === "working" ? 1 : 0)
    if (sessions <= 0) continue
    liveCount += sessions
    parts.push(`${entry.botId}:${sessions}`)
  }
  parts.sort()
  return { liveCount, signature: parts.join(",") }
}

function isPersistedState(value: unknown): value is PersistedLiveStatusPushState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.viewerUserId === "string"
    && rec.viewerUserId.length > 0
    && typeof rec.revision === "number"
    && Number.isSafeInteger(rec.revision)
    && rec.revision >= 0
    && typeof rec.lastEnqueuedAtMs === "number"
    && Number.isFinite(rec.lastEnqueuedAtMs)
    && typeof rec.pending === "boolean"
    && (rec.pendingUrgency === "immediate" || rec.pendingUrgency === "coalesced")
    && (rec.nextAlarmAtMs === null || (typeof rec.nextAlarmAtMs === "number" && Number.isFinite(rec.nextAlarmAtMs)))
  )
}

async function ensureHydrated(
  context: WsDurableContext,
): Promise<LiveStatusPushCoalescerState | null> {
  const state = context.liveStatusPush
  if (!state) return null
  if (state.hydrated) return state
  if (!state.hydratePromise) {
    state.hydratePromise = (async () => {
      const stored = await context.ctx.storage?.get?.<unknown>(LIVE_STATUS_PUSH_STORAGE_KEY)
      state.persisted = isPersistedState(stored) ? stored : null
      state.hydrated = true
    })().catch((err) => {
      state.hydratePromise = null
      throw err
    })
  }
  await state.hydratePromise
  return state
}

async function persistState(
  context: WsDurableContext,
  persisted: PersistedLiveStatusPushState,
): Promise<void> {
  await context.ctx.storage?.put?.(LIVE_STATUS_PUSH_STORAGE_KEY, persisted)
}

async function scheduleEarlierAlarm(context: WsDurableContext, deadlineMs: number): Promise<void> {
  const storage = context.ctx.storage
  if (typeof storage?.setAlarm !== "function") return
  const current = typeof storage.getAlarm === "function" ? await storage.getAlarm() : null
  if (current == null || current <= Date.now() || current > deadlineMs) {
    await storage.setAlarm(deadlineMs)
  }
}

async function enqueueLiveStatusTask(
  context: WsDurableContext,
  task: MobileLiveStatusQueueTaskV1,
): Promise<void> {
  const queue = context.env?.TASK_QUEUE
  if (!queue || typeof queue.sendBatch !== "function") return
  try {
    await queue.sendBatch([{ body: task }])
  } catch (err) {
    context.log.warn("mobile_live_status_enqueue_failed", {
      viewerUserId: task.viewerUserId,
      revision: task.revision,
      urgency: task.urgency ?? null,
      errorName: err instanceof Error ? err.name : "unknown",
    })
  }
}

export async function scheduleLiveStatusPush(
  context: WsDurableContext,
  viewerUserId: string,
  urgency: MobileLiveStatusUrgency,
): Promise<void> {
  if (!viewerUserId) return
  const queue = context.env?.TASK_QUEUE
  if (!queue || typeof queue.sendBatch !== "function") return

  const holder = await ensureHydrated(context).catch(() => null)
  const nowMs = Date.now()
  const prev = holder?.persisted ?? {
    viewerUserId,
    revision: 0,
    lastEnqueuedAtMs: 0,
    pending: false,
    pendingUrgency: "coalesced" as const,
    nextAlarmAtMs: null,
  }

  if (urgency === "immediate") {
    const nextRevision = prev.revision + 1
    const nextState: PersistedLiveStatusPushState = {
      viewerUserId,
      revision: nextRevision,
      lastEnqueuedAtMs: nowMs,
      pending: false,
      pendingUrgency: "immediate",
      nextAlarmAtMs: null,
    }
    if (holder) {
      holder.persisted = nextState
      await persistState(context, nextState).catch(() => {})
    }
    await enqueueLiveStatusTask(context, {
      version: 1,
      kind: "mobile-live-status",
      viewerUserId,
      revision: nextRevision,
      issuedAtMs: nowMs,
      urgency: "immediate",
    })
    return
  }

  const dueAtMs = Math.max(
    nowMs + LIVE_STATUS_DEBOUNCE_MS,
    prev.lastEnqueuedAtMs + LIVE_STATUS_MIN_INTERVAL_MS,
  )
  if (prev.pending && prev.nextAlarmAtMs !== null && prev.nextAlarmAtMs <= dueAtMs) {
    return
  }

  const nextState: PersistedLiveStatusPushState = {
    viewerUserId,
    revision: prev.revision,
    lastEnqueuedAtMs: prev.lastEnqueuedAtMs,
    pending: true,
    pendingUrgency: "coalesced",
    nextAlarmAtMs: dueAtMs,
  }
  if (holder) {
    holder.persisted = nextState
    await persistState(context, nextState).catch(() => {})
  }
  await scheduleEarlierAlarm(context, dueAtMs)
}

export async function scheduleLiveStatusPushForTaskEvents(
  context: WsDurableContext,
  viewerUserId: string,
  events: readonly CommunityWsEvent[],
): Promise<void> {
  let urgency: MobileLiveStatusUrgency | null = null
  for (const event of events) {
    if (event.type !== WS_EVENTS.BOT_TASK_UPDATE) continue
    if (event.state === "sync") continue
    if (event.state === "blocked" || event.state === "done") {
      urgency = "immediate"
      break
    }
    urgency = "coalesced"
  }
  if (urgency !== null) {
    await scheduleLiveStatusPush(context, viewerUserId, urgency)
  }
}

export async function getPendingLiveStatusAlarmAt(
  context: WsDurableContext,
): Promise<number | null> {
  const holder = await ensureHydrated(context).catch(() => null)
  const persisted = holder?.persisted
  if (!persisted || !persisted.pending || persisted.nextAlarmAtMs === null) return null
  return persisted.nextAlarmAtMs
}

export async function handleLiveStatusPushAlarm(context: WsDurableContext): Promise<boolean> {
  const holder = await ensureHydrated(context).catch(() => null)
  const persisted = holder?.persisted
  if (!persisted || !persisted.pending || persisted.nextAlarmAtMs === null) return false

  const nowMs = Date.now()
  if (persisted.nextAlarmAtMs > nowMs) {
    await scheduleEarlierAlarm(context, persisted.nextAlarmAtMs)
    return false
  }

  const nextRevision = persisted.revision + 1
  const nextState: PersistedLiveStatusPushState = {
    viewerUserId: persisted.viewerUserId,
    revision: nextRevision,
    lastEnqueuedAtMs: nowMs,
    pending: false,
    pendingUrgency: persisted.pendingUrgency,
    nextAlarmAtMs: null,
  }
  if (holder) {
    holder.persisted = nextState
    await persistState(context, nextState).catch(() => {})
  }
  await enqueueLiveStatusTask(context, {
    version: 1,
    kind: "mobile-live-status",
    viewerUserId: persisted.viewerUserId,
    revision: nextRevision,
    issuedAtMs: nowMs,
    urgency: persisted.pendingUrgency,
  })
  return true
}
