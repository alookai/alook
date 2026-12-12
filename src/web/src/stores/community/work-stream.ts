import { Store, useSelector } from "@tanstack/react-store"
import {
  applyWorkStreamPatch,
  type CommunityWorkStream,
  type WorkLiveTurnSnapshot,
  type WorkPendingInput,
  type WorkSessionPhase,
  type WorkSessionUsage,
  type WorkStreamPatch,
  type WorkSubagentProgress,
  type WorkTurnBlock,
} from "@alook/shared"

type BufferedStreamPatch = {
  streamSeq: number
  patch: WorkStreamPatch
}

export type WorkLiveTurnMeta = {
  pendingInput?: WorkPendingInput | null
  sessionPhase?: WorkSessionPhase
  usage?: WorkSessionUsage
  subagents?: WorkSubagentProgress[]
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
  sessionPhase?: WorkSessionPhase
  usage?: WorkSessionUsage
  subagents?: WorkSubagentProgress[]
}

const MAX_FINALIZED_TURN_IDS = 128
const MAX_BUFFERED_PATCHES = 256
const finalizedTurnIds = new Set<string>()

export const workStreamStore = new Store<ReadonlyMap<string, WorkLiveTurnState>>(new Map())

export function isWorkTurnFinalized(turnId: string): boolean {
  return finalizedTurnIds.has(turnId)
}

function markWorkTurnFinalized(turnId: string): void {
  if (!turnId || finalizedTurnIds.has(turnId)) return
  finalizedTurnIds.add(turnId)
  if (finalizedTurnIds.size > MAX_FINALIZED_TURN_IDS) {
    const oldest = finalizedTurnIds.values().next().value
    if (oldest) finalizedTurnIds.delete(oldest)
  }
}

export function getWorkLiveTurn(channelId: string): WorkLiveTurnState | null {
  return workStreamStore.state.get(channelId) ?? null
}

function appendBufferedPatch(
  existing: readonly BufferedStreamPatch[],
  incoming: BufferedStreamPatch,
): BufferedStreamPatch[] {
  if (existing.some((entry) => entry.streamSeq === incoming.streamSeq)) {
    return [...existing]
  }
  const next = [...existing, incoming]
  return next.length > MAX_BUFFERED_PATCHES ? next.slice(next.length - MAX_BUFFERED_PATCHES) : next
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
  if (!snapshot || isWorkTurnFinalized(snapshot.turnId)) return
  const snapshotMeta: WorkLiveTurnMeta = {
    ...(snapshot.pendingInput !== undefined ? { pendingInput: snapshot.pendingInput } : {}),
    ...(snapshot.sessionPhase !== undefined ? { sessionPhase: snapshot.sessionPhase } : {}),
    ...(snapshot.usage !== undefined ? { usage: snapshot.usage } : {}),
    ...(snapshot.subagents !== undefined ? { subagents: snapshot.subagents } : {}),
  }
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    const sameTurn = existing?.turnId === snapshot.turnId
    const mergedMeta = mergeLiveMeta(existing, snapshotMeta, sameTurn)
    if (sameTurn && existing && existing.streamSeq >= snapshot.streamSeq) {
      if (!hasMetaChanges(existing, mergedMeta)) return current
      const next = new Map(current)
      next.set(channelId, { ...existing, ...mergedMeta })
      return next
    }
    let blocks = snapshot.blocks
    let streamSeq = snapshot.streamSeq
    const remainingBuffered: BufferedStreamPatch[] = []
    if (sameTurn && existing && existing.bufferedPatches.length > 0) {
      const sorted = [...existing.bufferedPatches].sort((a, b) => a.streamSeq - b.streamSeq)
      for (const item of sorted) {
        if (item.streamSeq <= streamSeq) continue
        if (item.streamSeq === streamSeq + 1) {
          blocks = applyWorkStreamPatch(blocks, item.patch)
          streamSeq = item.streamSeq
        } else {
          remainingBuffered.push(item)
        }
      }
    }
    const parsedStarted = Date.parse(snapshot.startedAt)
    const next = new Map(current)
    next.set(channelId, {
      channelId,
      turnId: snapshot.turnId,
      streamSeq,
      blocks,
      startedAtMs: sameTurn && existing
        ? existing.startedAtMs
        : Number.isFinite(parsedStarted) ? parsedStarted : Date.now(),
      needsHydration: remainingBuffered.length > 0,
      bufferedPatches: remainingBuffered,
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

export function patchWorkLiveTurnMeta(
  channelId: string,
  turnId: string,
  meta: WorkLiveTurnMeta,
): void {
  if (!turnId || isWorkTurnFinalized(turnId)) return
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing) {
      if (!hasUpsertableLiveMeta(meta)) return current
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
    if (existing.turnId !== turnId) return current
    const mergedMeta = mergeLiveMeta(existing, meta, true)
    if (!hasMetaChanges(existing, mergedMeta)) return current
    const next = new Map(current)
    next.set(channelId, { ...existing, ...mergedMeta })
    return next
  })
}

export function applyWorkStreamEvent(event: CommunityWorkStream): void {
  if (isWorkTurnFinalized(event.turnId)) return
  workStreamStore.setState((current) => {
    const existing = current.get(event.channelId)
    const sameTurn = existing?.turnId === event.turnId
    const next = new Map(current)

    if (!sameTurn || !existing) {
      if (event.streamSeq > 0) {
        next.set(event.channelId, {
          channelId: event.channelId,
          turnId: event.turnId,
          streamSeq: -1,
          blocks: [],
          startedAtMs: Date.now(),
          needsHydration: true,
          bufferedPatches: [{ streamSeq: event.streamSeq, patch: event.patch }],
        })
        return next
      }
      next.set(event.channelId, {
        channelId: event.channelId,
        turnId: event.turnId,
        streamSeq: event.streamSeq,
        blocks: applyWorkStreamPatch([], event.patch),
        startedAtMs: Date.now(),
        needsHydration: false,
        bufferedPatches: [],
      })
      return next
    }

    if (existing.needsHydration) {
      next.set(event.channelId, {
        ...existing,
        bufferedPatches: appendBufferedPatch(existing.bufferedPatches, {
          streamSeq: event.streamSeq,
          patch: event.patch,
        }),
      })
      return next
    }

    if (event.streamSeq <= existing.streamSeq) {
      return current
    }

    if (event.streamSeq > existing.streamSeq + 1) {
      next.set(event.channelId, {
        ...existing,
        needsHydration: true,
        bufferedPatches: appendBufferedPatch(existing.bufferedPatches, {
          streamSeq: event.streamSeq,
          patch: event.patch,
        }),
      })
      return next
    }

    next.set(event.channelId, {
      ...existing,
      streamSeq: event.streamSeq,
      blocks: applyWorkStreamPatch(existing.blocks, event.patch),
    })
    return next
  })
}

export function flushBufferedWorkLiveTurn(channelId: string, turnId?: string): void {
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing || !existing.needsHydration) return current
    if (turnId && existing.turnId !== turnId) return current
    const sorted = [...existing.bufferedPatches].sort((a, b) => a.streamSeq - b.streamSeq)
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

export function clearWorkLiveTurn(channelId: string, turnId?: string): void {
  if (turnId) markWorkTurnFinalized(turnId)
  workStreamStore.setState((current) => {
    const existing = current.get(channelId)
    if (!existing) return current
    if (turnId && existing.turnId !== turnId) return current
    markWorkTurnFinalized(existing.turnId)
    const next = new Map(current)
    next.delete(channelId)
    return next
  })
}

export function resetWorkStreamStore(): void {
  finalizedTurnIds.clear()
  workStreamStore.setState(() => new Map())
}

export function useWorkLiveTurn(channelId: string | null): WorkLiveTurnState | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId) ?? null : null))
}

export function useWorkLiveTurnId(channelId: string | null): string | null {
  return useSelector(workStreamStore, (state) => (channelId ? state.get(channelId)?.turnId ?? null : null))
}

export function useWorkLiveTurnNeedsHydration(channelId: string | null): boolean {
  return useSelector(workStreamStore, (state) => Boolean(channelId && state.get(channelId)?.needsHydration))
}
