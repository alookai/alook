import { Store, useSelector } from "@tanstack/react-store"
import {
  applyWorkStreamPatch,
  isHiddenWorkTurn,
  type CommunityWorkStream,
  type WorkLiveTurnSnapshot,
  type WorkPendingInput,
  type WorkSessionPhase,
  type WorkSessionUsage,
  type WorkStreamPatch,
  type WorkSubagentProgress,
  type WorkTurnBlock,
  type WorkTurnTerminalStatus,
} from "@alook/shared"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { completeDesktopOnboardingSetupReply } from "@/lib/community/desktop-onboarding"
import { registerWorkLifecycleHooks } from "@/lib/community/work/work-lifecycle-hooks"

type BufferedStreamPatch = {
  streamSeq: number
  patch: WorkStreamPatch
}

export type WorkLiveTurnPhase = WorkSessionPhase | "reading"

export type WorkLiveTurnMeta = {
  pendingInput?: WorkPendingInput | null
  sessionPhase?: WorkLiveTurnPhase
  usage?: WorkSessionUsage
  subagents?: WorkSubagentProgress[]
}

type WorkLocalTerminalState = {
  status: WorkTurnTerminalStatus
  finalText: string
  error?: string | null
  finishedAtMs: number
  durationMs?: number
}

export type WorkLiveTurnState = {
  channelId: string
  turnId: string
  streamSeq: number
  blocks: WorkTurnBlock[]
  startedAtMs: number
  needsHydration: boolean
  bufferedPatches: BufferedStreamPatch[]
  pendingInput?: WorkPendingInput | null
  sessionPhase?: WorkLiveTurnPhase
  usage?: WorkSessionUsage
  subagents?: WorkSubagentProgress[]
  localPendingSync?: boolean
  optimisticPending?: boolean
  terminal?: WorkLocalTerminalState
}

const MAX_FINALIZED_TURN_IDS = 128
const MAX_BUFFERED_PATCHES = 256
const MAX_PENDING_TERMINAL_TURNS_PER_CHANNEL = 8
const MAX_RESPONDED_INPUT_IDS_PER_CHANNEL = 16
const MAX_RESPONDED_INPUT_CHANNELS = 128
const MAX_TRACKED_WORK_TURNS = 32
const EMPTY_PENDING_TERMINAL_TURNS: readonly WorkLiveTurnState[] = Object.freeze([])
const EMPTY_RESPONDED_INPUT_IDS: readonly string[] = Object.freeze([])
const finalizedTurnIds = new Set<string>()
const locallyTerminalTurnIds = new Set<string>()
const turnFinalizedWaiters = new Map<string, Set<(finalized: boolean) => void>>()
const bufferedPatchQueues = new Map<string, { turnId: string; bySeq: Map<number, BufferedStreamPatch> }>()
const workTurnTelemetry = new Map<string, { startedAt: number; ttftSent: boolean; source: "local_bridge" | "cloud_ws" }>()

export function beginWorkTurnTelemetry(turnId: string, source: "local_bridge" | "cloud_ws"): void {
  if (!turnId || workTurnTelemetry.has(turnId)) return
  if (workTurnTelemetry.size >= MAX_TRACKED_WORK_TURNS) {
    workTurnTelemetry.delete(workTurnTelemetry.keys().next().value!)
  }
  workTurnTelemetry.set(turnId, { startedAt: analyticsNowMs(), ttftSent: false, source })
}

export function recordWorkTurnTtft(turnId: string, source: "local_bridge" | "cloud_ws"): void {
  const entry = workTurnTelemetry.get(turnId)
  if (!entry || entry.ttftSent) return
  entry.ttftSent = true
  entry.source = source
  trackAnalyticsEvent({
    kind: "operation",
    name: "work.turn",
    surface: source,
    target: "ttft",
    outcome: "ok",
    durationMs: Math.max(0, analyticsNowMs() - entry.startedAt),
  })
}

export function finishWorkTurnTelemetry(
  turnId: string,
  status: WorkTurnTerminalStatus,
  source?: "local_bridge" | "cloud_ws",
): void {
  const entry = workTurnTelemetry.get(turnId)
  if (!entry) return
  workTurnTelemetry.delete(turnId)
  const outcome = status === "completed" ? "ok" : status === "interrupted" ? "cancelled" : "error"
  const errorCode = status === "interrupted" ? "interrupted" : status === "failed" ? "turn_failed" : undefined
  trackAnalyticsEvent({
    kind: "operation",
    name: "work.turn",
    surface: source ?? entry.source,
    target: "complete",
    outcome,
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, analyticsNowMs() - entry.startedAt),
  })
}

export const workStreamStore = new Store<ReadonlyMap<string, WorkLiveTurnState>>(new Map())
const workPendingTerminalStore = new Store<ReadonlyMap<string, readonly WorkLiveTurnState[]>>(new Map())
const workRespondedInputStore = new Store<ReadonlyMap<string, readonly string[]>>(new Map())

export function markWorkPendingInputResponded(channelId: string, requestId: string): void {
  if (!channelId || !requestId) return
  workRespondedInputStore.setState((current) => {
    const existing = current.get(channelId) ?? EMPTY_RESPONDED_INPUT_IDS
    if (existing.includes(requestId)) return current
    const appended = [...existing, requestId]
    const bounded = appended.length > MAX_RESPONDED_INPUT_IDS_PER_CHANNEL
      ? appended.slice(appended.length - MAX_RESPONDED_INPUT_IDS_PER_CHANNEL)
      : appended
    const next = new Map(current)
    next.delete(channelId)
    next.set(channelId, bounded)
    if (next.size > MAX_RESPONDED_INPUT_CHANNELS) {
      const oldest = next.keys().next().value
      if (oldest) next.delete(oldest)
    }
    return next
  })
}

export function isWorkPendingInputResponded(channelId: string, requestId: string | null | undefined): boolean {
  if (!channelId || !requestId) return false
  const existing = workRespondedInputStore.state.get(channelId)
  return Boolean(existing?.includes(requestId))
}

export function isWorkTurnFinalized(turnId: string): boolean {
  return finalizedTurnIds.has(turnId)
}

export function isWorkTurnLocallyTerminal(turnId: string): boolean {
  return locallyTerminalTurnIds.has(turnId)
}

export function isWorkTurnEnded(turnId: string): boolean {
  return finalizedTurnIds.has(turnId) || locallyTerminalTurnIds.has(turnId)
}

export function isEmptyLocalTerminalTurn(turn: WorkLiveTurnState | null | undefined): boolean {
  if (!turn?.terminal) return false
  return (
    (turn.blocks.length === 0
      && turn.terminal.finalText.trim().length === 0
      && !turn.terminal.error?.trim())
    || isHiddenWorkTurn({
      status: turn.terminal.status,
      finalText: turn.terminal.finalText,
      blocks: turn.blocks,
      error: turn.terminal.error,
    })
  )
}

function addBoundedTurnId(set: Set<string>, turnId: string): void {
  if (!turnId || set.has(turnId)) return
  set.add(turnId)
  if (set.size > MAX_FINALIZED_TURN_IDS) {
    const oldest = set.values().next().value
    if (oldest) set.delete(oldest)
  }
}

function notifyWorkTurnFinalized(turnId: string, finalized: boolean): void {
  const waiters = turnFinalizedWaiters.get(turnId)
  if (!waiters) return
  turnFinalizedWaiters.delete(turnId)
  for (const finish of waiters) {
    finish(finalized)
  }
}

function markWorkTurnFinalized(turnId: string): void {
  if (!turnId) return
  locallyTerminalTurnIds.delete(turnId)
  addBoundedTurnId(finalizedTurnIds, turnId)
  notifyWorkTurnFinalized(turnId, true)
}

function markWorkTurnLocallyTerminal(turnId: string): void {
  if (!turnId || finalizedTurnIds.has(turnId)) return
  addBoundedTurnId(locallyTerminalTurnIds, turnId)
}

export function waitForWorkTurnFinalized(turnId: string, timeoutMs: number): Promise<boolean> {
  if (!turnId || finalizedTurnIds.has(turnId)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (finalized: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const set = turnFinalizedWaiters.get(turnId)
      set?.delete(finish)
      if (set && set.size === 0) turnFinalizedWaiters.delete(turnId)
      resolve(finalized)
    }
    let set = turnFinalizedWaiters.get(turnId)
    if (!set) {
      set = new Set()
      turnFinalizedWaiters.set(turnId, set)
    }
    set.add(finish)
    const timer = setTimeout(() => finish(false), timeoutMs)
  })
}

function archivePendingTerminalTurn(channelId: string, entry: WorkLiveTurnState | undefined): void {
  if (
    !entry?.terminal
    || entry.terminal.status === "failed"
    || isWorkTurnFinalized(entry.turnId)
    || isEmptyLocalTerminalTurn(entry)
  ) {
    return
  }
  workPendingTerminalStore.setState((current) => {
    const existing = current.get(channelId) ?? EMPTY_PENDING_TERMINAL_TURNS
    if (existing.some((item) => item.turnId === entry.turnId)) return current
    const nextList = [...existing, entry]
    const bounded = nextList.length > MAX_PENDING_TERMINAL_TURNS_PER_CHANNEL
      ? nextList.slice(nextList.length - MAX_PENDING_TERMINAL_TURNS_PER_CHANNEL)
      : nextList
    const next = new Map(current)
    next.set(channelId, bounded)
    return next
  })
}

function removePendingTerminalTurn(channelId: string, turnId?: string): void {
  workPendingTerminalStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || existing.length === 0) return current
    if (!turnId) {
      const next = new Map(current)
      next.delete(channelId)
      return next
    }
    const filtered = existing.filter((item) => item.turnId !== turnId)
    if (filtered.length === existing.length) return current
    const next = new Map(current)
    if (filtered.length === 0) next.delete(channelId)
    else next.set(channelId, filtered)
    return next
  })
}

export function clearPendingTerminalTurns(channelId: string): void {
  removePendingTerminalTurn(channelId)
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing?.terminal) return current
    clearBufferedPatches(channelId)
    const next = new Map(current)
    next.delete(channelId)
    return next
  })
}

export function getWorkLiveTurn(channelId: string): WorkLiveTurnState | null {
  return workStreamStore.state.get(channelId) ?? null
}

export function getWorkPendingTerminalTurns(channelId: string): readonly WorkLiveTurnState[] {
  return workPendingTerminalStore.state.get(channelId) ?? EMPTY_PENDING_TERMINAL_TURNS
}

function enqueueBufferedPatch(
  channelId: string,
  turnId: string,
  incoming: BufferedStreamPatch,
): void {
  let queue = bufferedPatchQueues.get(channelId)
  if (!queue || queue.turnId !== turnId) {
    queue = { turnId, bySeq: new Map() }
    bufferedPatchQueues.set(channelId, queue)
  }
  if (queue.bySeq.has(incoming.streamSeq)) return
  queue.bySeq.set(incoming.streamSeq, incoming)
  if (queue.bySeq.size > MAX_BUFFERED_PATCHES) {
    const oldestSeq = queue.bySeq.keys().next().value
    if (oldestSeq !== undefined) queue.bySeq.delete(oldestSeq)
  }
}

function clearBufferedPatches(channelId: string): void {
  bufferedPatchQueues.delete(channelId)
}

function takeSortedBufferedPatches(channelId: string, turnId: string): BufferedStreamPatch[] {
  const queue = bufferedPatchQueues.get(channelId)
  if (!queue || queue.turnId !== turnId || queue.bySeq.size === 0) return []
  const sorted = [...queue.bySeq.values()].sort((a, b) => a.streamSeq - b.streamSeq)
  bufferedPatchQueues.delete(channelId)
  return sorted
}

function replaceBufferedPatches(
  channelId: string,
  turnId: string,
  patches: readonly BufferedStreamPatch[],
): void {
  if (patches.length === 0) {
    bufferedPatchQueues.delete(channelId)
    return
  }
  const bySeq = new Map<number, BufferedStreamPatch>()
  for (const item of patches) {
    bySeq.set(item.streamSeq, item)
  }
  bufferedPatchQueues.set(channelId, { turnId, bySeq })
}

function mergeLiveMeta(
  existing: WorkLiveTurnState | undefined,
  incoming: WorkLiveTurnMeta,
  sameTurn: boolean,
): WorkLiveTurnMeta {
  return {
    ...(incoming.pendingInput !== undefined
      ? { pendingInput: incoming.pendingInput }
      : sameTurn && existing?.pendingInput !== undefined
        ? { pendingInput: existing.pendingInput }
        : {}),
    ...(incoming.sessionPhase !== undefined
      ? { sessionPhase: incoming.sessionPhase }
      : sameTurn && existing?.sessionPhase !== undefined
        ? { sessionPhase: existing.sessionPhase }
        : {}),
    ...(incoming.usage !== undefined
      ? { usage: incoming.usage }
      : sameTurn && existing?.usage !== undefined
        ? { usage: existing.usage }
        : {}),
    ...(incoming.subagents !== undefined
      ? { subagents: incoming.subagents }
      : sameTurn && existing?.subagents !== undefined
        ? { subagents: existing.subagents }
        : {}),
  }
}

function hasMetaChanges(existing: WorkLiveTurnState, nextMeta: WorkLiveTurnMeta): boolean {
  return (
    nextMeta.pendingInput !== existing.pendingInput
    || nextMeta.sessionPhase !== existing.sessionPhase
    || nextMeta.usage !== existing.usage
    || nextMeta.subagents !== existing.subagents
  )
}

export function hydrateWorkLiveTurn(
  channelId: string,
  snapshot: WorkLiveTurnSnapshot | null,
): void {
  // Never wipe an active live stream when a REST response returns null.
  if (!snapshot || isWorkTurnEnded(snapshot.turnId)) return
  const sanitizedPendingInput = snapshot.pendingInput && isWorkPendingInputResponded(channelId, snapshot.pendingInput.requestId)
    ? null
    : snapshot.pendingInput
  const snapshotMeta: WorkLiveTurnMeta = {
    ...(sanitizedPendingInput !== undefined ? { pendingInput: sanitizedPendingInput } : {}),
    ...(snapshot.sessionPhase !== undefined ? { sessionPhase: snapshot.sessionPhase } : {}),
    ...(snapshot.usage !== undefined ? { usage: snapshot.usage } : {}),
    ...(snapshot.subagents !== undefined ? { subagents: snapshot.subagents } : {}),
  }
  const currentExisting = workStreamStore.state.get(channelId)
  if (currentExisting && currentExisting.turnId !== snapshot.turnId && currentExisting.terminal) {
    archivePendingTerminalTurn(channelId, currentExisting)
  }
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    const sameTurn = existing?.turnId === snapshot.turnId
    if (sameTurn && existing?.terminal) return current
    const mergedMeta = mergeLiveMeta(existing, snapshotMeta, sameTurn)
    if (
      sameTurn
      && existing
      && (
        existing.streamSeq > snapshot.streamSeq
        || (existing.streamSeq === snapshot.streamSeq && !existing.needsHydration)
      )
    ) {
      if (!hasMetaChanges(existing, mergedMeta)) return current
      const next = new Map(current)
      next.set(channelId, { ...existing, ...mergedMeta })
      return next
    }
    let blocks = sameTurn && existing && existing.streamSeq === snapshot.streamSeq && snapshot.blocks.length === 0
      ? existing.blocks
      : snapshot.blocks
    let streamSeq = snapshot.streamSeq
    const remainingBuffered: BufferedStreamPatch[] = []
    if (!sameTurn) {
      clearBufferedPatches(channelId)
    } else if (existing) {
      const sorted = takeSortedBufferedPatches(channelId, snapshot.turnId)
      for (const item of sorted) {
        if (item.streamSeq <= streamSeq) continue
        if (item.streamSeq === streamSeq + 1) {
          blocks = applyWorkStreamPatch(blocks, item.patch)
          streamSeq = item.streamSeq
        } else {
          remainingBuffered.push(item)
        }
      }
      replaceBufferedPatches(channelId, snapshot.turnId, remainingBuffered)
    }
    const parsedStarted = Date.parse(snapshot.startedAt)
    const next = new Map(current)
    next.set(channelId, {
      channelId,
      turnId: snapshot.turnId,
      streamSeq,
      blocks,
      startedAtMs: (sameTurn || existing?.optimisticPending) && existing
        ? existing.startedAtMs
        : Number.isFinite(parsedStarted) ? parsedStarted : Date.now(),
      needsHydration: remainingBuffered.length > 0,
      bufferedPatches: remainingBuffered,
      ...(sameTurn && existing?.localPendingSync ? { localPendingSync: true } : {}),
      ...mergedMeta,
    })
    return next
  })
}

function hasUpsertableLiveMeta(meta: WorkLiveTurnMeta): boolean {
  return Boolean(
    meta.pendingInput
    || meta.sessionPhase !== undefined
    || meta.usage !== undefined
    || (meta.subagents && meta.subagents.length > 0),
  )
}

export function startOptimisticWorkLiveTurn(
  channelId: string,
  turnId: string,
  options?: WorkLiveTurnMeta & { localPendingSync?: boolean; optimisticPending?: boolean },
): void {
  if (!turnId || isWorkTurnEnded(turnId)) return
  if (options?.localPendingSync) beginWorkTurnTelemetry(turnId, "local_bridge")
  if (options?.optimisticPending) {
    clearPendingTerminalTurns(channelId)
  } else {
    const currentExisting = workStreamStore.state.get(channelId)
    if (currentExisting && currentExisting.turnId !== turnId && currentExisting.terminal) {
      archivePendingTerminalTurn(channelId, currentExisting)
    }
  }
  const { localPendingSync, optimisticPending, ...meta } = options ?? {}
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (existing?.turnId === turnId) {
      if (existing.terminal) return current
      const safeMeta: WorkLiveTurnMeta = {
        ...(meta.pendingInput !== undefined ? { pendingInput: meta.pendingInput } : {}),
        ...(meta.sessionPhase !== undefined && existing.sessionPhase === undefined
          ? { sessionPhase: meta.sessionPhase }
          : {}),
        ...(meta.usage !== undefined ? { usage: meta.usage } : {}),
        ...(meta.subagents !== undefined ? { subagents: meta.subagents } : {}),
      }
      const mergedMeta = mergeLiveMeta(existing, safeMeta, true)
      const nextLocalPendingSync = localPendingSync !== undefined ? localPendingSync : existing.localPendingSync
      const nextOptimisticPending = optimisticPending !== undefined ? optimisticPending : existing.optimisticPending
      if (
        !hasMetaChanges(existing, mergedMeta)
        && nextLocalPendingSync === existing.localPendingSync
        && nextOptimisticPending === existing.optimisticPending
      ) {
        return current
      }
      const next = new Map(current)
      next.set(channelId, {
        ...existing,
        ...mergedMeta,
        ...(nextLocalPendingSync !== undefined ? { localPendingSync: nextLocalPendingSync } : {}),
        ...(nextOptimisticPending !== undefined ? { optimisticPending: nextOptimisticPending } : {}),
      })
      return next
    }
    clearBufferedPatches(channelId)
    const next = new Map(current)
    next.set(channelId, {
      channelId,
      turnId,
      streamSeq: -1,
      blocks: [],
      startedAtMs: existing?.optimisticPending ? existing.startedAtMs : Date.now(),
      needsHydration: false,
      bufferedPatches: [],
      sessionPhase: "starting",
      ...meta,
      ...(localPendingSync !== undefined ? { localPendingSync } : {}),
      ...(optimisticPending !== undefined ? { optimisticPending } : {}),
    })
    return next
  })
}

export function promoteOptimisticWorkLiveTurn(
  channelId: string,
  tempTurnId: string,
  realTurnId: string,
  nextPhase: WorkLiveTurnPhase = "running",
): void {
  if (!realTurnId || isWorkTurnEnded(realTurnId)) {
    rollbackOptimisticWorkLiveTurn(channelId, tempTurnId)
    return
  }
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing) return current
    if (existing.turnId === realTurnId) {
      if (!existing.optimisticPending && existing.sessionPhase !== "reading") return current
      const next = new Map(current)
      next.set(channelId, {
        ...existing,
        optimisticPending: undefined,
        sessionPhase: existing.sessionPhase === "reading" ? nextPhase : existing.sessionPhase,
      })
      return next
    }
    if (existing.turnId !== tempTurnId || existing.terminal) return current
    const next = new Map(current)
    next.set(channelId, {
      ...existing,
      turnId: realTurnId,
      optimisticPending: undefined,
      sessionPhase: existing.sessionPhase === "reading" ? nextPhase : (existing.sessionPhase ?? nextPhase),
    })
    return next
  })
}

export function rollbackOptimisticWorkLiveTurn(channelId: string, tempTurnId: string): void {
  if (!tempTurnId) return
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || existing.turnId !== tempTurnId) return current
    clearBufferedPatches(channelId)
    const next = new Map(current)
    next.delete(channelId)
    return next
  })
}

export function markWorkLiveTurnCloudSynced(channelId: string, turnId: string): void {
  if (!turnId) return
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || existing.turnId !== turnId || !existing.localPendingSync) return current
    const next = new Map(current)
    next.set(channelId, { ...existing, localPendingSync: false })
    return next
  })
}

export function applyLocalWorkTurnDone(
  channelId: string,
  frame: {
    turnId: string
    status: WorkTurnTerminalStatus
    blocks: WorkTurnBlock[]
    finalText: string
    usage?: WorkSessionUsage
    durationMs?: number
    error?: string
    attachmentIds?: string[]
  },
): void {
  if (!frame.turnId || isWorkTurnFinalized(frame.turnId)) return
  finishWorkTurnTelemetry(frame.turnId, frame.status, "local_bridge")
  completeDesktopOnboardingSetupReply({
    channelId,
    turnId: frame.turnId,
    status: frame.status,
    durationMs: frame.durationMs,
  })
  if (
    isHiddenWorkTurn({
      status: frame.status,
      finalText: frame.finalText,
      blocks: frame.blocks,
      error: frame.error,
      attachmentCount: frame.attachmentIds?.length ?? 0,
    })
  ) {
    markWorkTurnLocallyTerminal(frame.turnId)
    clearWorkLiveTurn(channelId, frame.turnId)
    return
  }
  markWorkTurnLocallyTerminal(frame.turnId)
  const currentExisting = workStreamStore.state.get(channelId)
  if (currentExisting && currentExisting.turnId !== frame.turnId && currentExisting.terminal) {
    archivePendingTerminalTurn(channelId, currentExisting)
  }
  workStreamStore.setState((current) => {
    clearBufferedPatches(channelId)
    const existing = current.get(channelId)
    const sameTurn = existing?.turnId === frame.turnId
    const next = new Map(current)
    next.set(channelId, {
      channelId,
      turnId: frame.turnId,
      streamSeq: sameTurn && existing ? existing.streamSeq : -1,
      blocks: frame.blocks,
      startedAtMs: sameTurn && existing ? existing.startedAtMs : Date.now(),
      needsHydration: false,
      bufferedPatches: [],
      pendingInput: null,
      localPendingSync: false,
      ...(frame.usage !== undefined
        ? { usage: frame.usage }
        : sameTurn && existing?.usage !== undefined
          ? { usage: existing.usage }
          : {}),
      terminal: {
        status: frame.status,
        finalText: frame.finalText,
        error: frame.error ?? null,
        finishedAtMs: Date.now(),
        ...(frame.durationMs !== undefined ? { durationMs: frame.durationMs } : {}),
      },
    })
    return next
  })
}

export function patchWorkLiveTurnMeta(
  channelId: string,
  turnId: string,
  meta: WorkLiveTurnMeta,
): void {
  if (!turnId || isWorkTurnEnded(turnId)) return
  const currentExisting = workStreamStore.state.get(channelId)
  if (currentExisting && currentExisting.turnId !== turnId && currentExisting.terminal && hasUpsertableLiveMeta(meta)) {
    archivePendingTerminalTurn(channelId, currentExisting)
  }
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || (existing.turnId !== turnId && existing.terminal)) {
      if (!hasUpsertableLiveMeta(meta)) return current
      clearBufferedPatches(channelId)
      const mergedMeta = mergeLiveMeta(undefined, meta, false)
      const next = new Map(current)
      next.set(channelId, {
        channelId,
        turnId,
        streamSeq: -1,
        blocks: [],
        startedAtMs: Date.now(),
        needsHydration: false,
        bufferedPatches: [],
        ...mergedMeta,
      })
      return next
    }
    if (existing.turnId !== turnId || existing.terminal) return current
    const mergedMeta = mergeLiveMeta(existing, meta, true)
    if (!hasMetaChanges(existing, mergedMeta)) return current
    const next = new Map(current)
    next.set(channelId, { ...existing, ...mergedMeta })
    return next
  })
}

export function applyWorkStreamEvent(event: CommunityWorkStream): void {
  if (isWorkTurnEnded(event.turnId)) return
  const currentExisting = workStreamStore.state.get(event.channelId)
  if (currentExisting && currentExisting.turnId !== event.turnId && currentExisting.terminal) {
    archivePendingTerminalTurn(event.channelId, currentExisting)
  }
  workStreamStore.setState((current) => {
    const existing = current.get(event.channelId)
    const sameTurn = existing?.turnId === event.turnId
    if (sameTurn && existing?.terminal) return current
    const next = new Map(current)

    if (!sameTurn || !existing) {
      clearBufferedPatches(event.channelId)
      const inheritedStartMs = existing?.optimisticPending ? existing.startedAtMs : Date.now()
      if (event.streamSeq > 0) {
        const incoming = { streamSeq: event.streamSeq, patch: event.patch }
        enqueueBufferedPatch(event.channelId, event.turnId, incoming)
        next.set(event.channelId, {
          channelId: event.channelId,
          turnId: event.turnId,
          streamSeq: -1,
          blocks: [],
          startedAtMs: inheritedStartMs,
          needsHydration: true,
          bufferedPatches: [incoming],
          sessionPhase: "running",
        })
        return next
      }
      next.set(event.channelId, {
        channelId: event.channelId,
        turnId: event.turnId,
        streamSeq: event.streamSeq,
        blocks: applyWorkStreamPatch([], event.patch),
        startedAtMs: inheritedStartMs,
        needsHydration: false,
        bufferedPatches: [],
        sessionPhase: "running",
      })
      return next
    }

    if (existing.needsHydration) {
      enqueueBufferedPatch(event.channelId, event.turnId, {
        streamSeq: event.streamSeq,
        patch: event.patch,
      })
      return current
    }

    if (event.streamSeq <= existing.streamSeq) {
      return current
    }

    if (event.streamSeq > existing.streamSeq + 1) {
      const incoming = { streamSeq: event.streamSeq, patch: event.patch }
      enqueueBufferedPatch(event.channelId, event.turnId, incoming)
      next.set(event.channelId, {
        ...existing,
        needsHydration: true,
        bufferedPatches: [incoming],
        ...(existing.sessionPhase === "reading" ? { sessionPhase: "running" } : {}),
        ...(existing.optimisticPending ? { optimisticPending: undefined } : {}),
      })
      return next
    }

    next.set(event.channelId, {
      ...existing,
      streamSeq: event.streamSeq,
      blocks: applyWorkStreamPatch(existing.blocks, event.patch),
      ...(existing.sessionPhase === "reading" ? { sessionPhase: "running" } : {}),
      ...(existing.optimisticPending ? { optimisticPending: undefined } : {}),
    })
    return next
  })
}

export function flushBufferedWorkLiveTurn(channelId: string, turnId?: string): void {
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || !existing.needsHydration) return current
    if (turnId && existing.turnId !== turnId) return current
    const sorted = takeSortedBufferedPatches(channelId, existing.turnId)
    let blocks = existing.blocks
    let streamSeq = existing.streamSeq
    for (const item of sorted) {
      if (item.streamSeq <= streamSeq) continue
      blocks = applyWorkStreamPatch(blocks, item.patch)
      streamSeq = item.streamSeq
    }
    const next = new Map(current)
    next.set(channelId, {
      ...existing,
      blocks,
      streamSeq,
      needsHydration: false,
      bufferedPatches: [],
    })
    return next
  })
}

export type SuppressedFailedWorkTurns = {
  liveTurn: WorkLiveTurnState | null
}

export function removeFailedLocalWorkTurns(channelId: string): SuppressedFailedWorkTurns {
  const live = workStreamStore.state.get(channelId)
  const removedLive = live?.terminal?.status === "failed" ? live : null
  if (removedLive) {
    workStreamStore.setState((current) => {
      const existing = current.get(channelId)
      if (!existing || existing.turnId !== removedLive.turnId) return current
      clearBufferedPatches(channelId)
      const next = new Map(current)
      next.delete(channelId)
      return next
    })
  }
  return { liveTurn: removedLive }
}

export function restoreFailedLocalWorkTurns(
  channelId: string,
  snapshot: SuppressedFailedWorkTurns,
): void {
  if (snapshot.liveTurn && !isWorkTurnFinalized(snapshot.liveTurn.turnId)) {
    workStreamStore.setState((current) => {
      if (current.has(channelId)) return current
      const next = new Map(current)
      next.set(channelId, snapshot.liveTurn!)
      return next
    })
  }
}

export function clearWorkLiveTurn(channelId: string, turnId?: string): void {
  if (turnId) {
    workTurnTelemetry.delete(turnId)
    markWorkTurnFinalized(turnId)
    removePendingTerminalTurn(channelId, turnId)
  } else {
    for (const item of getWorkPendingTerminalTurns(channelId)) {
      markWorkTurnFinalized(item.turnId)
    }
    removePendingTerminalTurn(channelId)
  }
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing) return current
    if (turnId && existing.turnId !== turnId) return current
    clearBufferedPatches(channelId)
    workTurnTelemetry.delete(existing.turnId)
    markWorkTurnFinalized(existing.turnId)
    const next = new Map(current)
    next.delete(channelId)
    return next
  })
}

export function resetWorkStreamStore(): void {
  for (const turnId of [...turnFinalizedWaiters.keys()]) {
    notifyWorkTurnFinalized(turnId, false)
  }
  turnFinalizedWaiters.clear()
  finalizedTurnIds.clear()
  locallyTerminalTurnIds.clear()
  bufferedPatchQueues.clear()
  workTurnTelemetry.clear()
  workStreamStore.setState(() => new Map())
  workPendingTerminalStore.setState(() => new Map())
  workRespondedInputStore.setState(() => new Map())
}

registerWorkLifecycleHooks("work-stream", {
  onResetAccount: () => {
    resetWorkStreamStore()
  },
})

export function useWorkLiveTurn(channelId: string | null): WorkLiveTurnState | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId) ?? null : null))
}

export function useWorkPendingTerminalTurns(channelId: string | null): readonly WorkLiveTurnState[] {
  return useSelector(workPendingTerminalStore, (state) =>
    channelId ? state.get(channelId) ?? EMPTY_PENDING_TERMINAL_TURNS : EMPTY_PENDING_TERMINAL_TURNS,
  )
}

export function useWorkLiveTurnId(channelId: string | null): string | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.turnId ?? null : null))
}

export function useWorkLiveTurnNeedsHydration(channelId: string | null): boolean {
  return useSelector(workStreamStore, (state) => Boolean(channelId && state.get(channelId)?.needsHydration))
}

export function useWorkLiveTurnLocalPendingSync(channelId: string | null): boolean {
  return useSelector(workStreamStore, (state) => {
    if (!channelId) return false
    const turn = state.get(channelId)
    return Boolean(turn && !turn.terminal && turn.localPendingSync)
  })
}

export function useWorkLiveTurnTerminalId(channelId: string | null): string | null {
  return useSelector(workStreamStore, (state) => {
    if (!channelId) return null
    const turn = state.get(channelId)
    return turn?.terminal ? turn.turnId : null
  })
}

export function useWorkLiveTurnPendingInput(channelId: string | null): WorkPendingInput | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.pendingInput ?? null : null))
}

export function useWorkLiveTurnOptimisticPending(channelId: string | null): boolean {
  return useSelector(workStreamStore, (state) => {
    if (!channelId) return false
    const turn = state.get(channelId)
    return Boolean(turn && !turn.terminal && turn.optimisticPending)
  })
}

export function useWorkRespondedInputIds(channelId: string | null): readonly string[] {
  return useSelector(workRespondedInputStore, (state) =>
    channelId ? state.get(channelId) ?? EMPTY_RESPONDED_INPUT_IDS : EMPTY_RESPONDED_INPUT_IDS,
  )
}

export function useWorkLiveTurnSessionPhase(channelId: string | null): WorkLiveTurnPhase | undefined {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.sessionPhase : undefined))
}

export function useWorkLiveTurnUsage(channelId: string | null): WorkSessionUsage | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.usage ?? null : null))
}

export function useWorkLiveTurnSubagents(channelId: string | null): readonly WorkSubagentProgress[] | undefined {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.subagents : undefined))
}
