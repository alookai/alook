import {
  WORK_COMMAND_MAX_BYTES,
  WORK_STREAM_PATCH_MAX_BYTES,
  WS_EVENTS,
  WorkHostCommandSchema,
  WorkUplinkFrameSchema,
  stripWorkStreamPatchDetails,
  stripWorkTurnBlocksDetails,
  utf8ByteLength,
  type WorkDirEntry,
  type WorkLiveTurnSnapshot,
  type WorkStreamPatch,
} from "@alook/shared"
import { createDb, queries } from "@alook/shared/db"
import { readMachineSocketAnalyticsDefaults, recordWsDoAnalyticsEvent } from "./analytics"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import { setBoundedMapEntry } from "./bounded-map"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import {
  broadcastAssistantWorkMessage,
  broadcastUserWorkMessage,
  broadcastWorkThreadUpdated,
  buildWorkThreadUpdatedEvent,
  buildWorkUnreadBumpEvent,
  emitWorkUnreadBump,
  extractTrailingWorkTextForMentions,
  loadAssistantWorkAttachments,
  notifyWorkMentions,
} from "./machine-work-broadcast"
import { notifyUserDO } from "./presence-typing"
import { notifyUserDOBatch } from "./user-broadcast-batch"
import { applyWorkStreamBlocksWithinCap } from "./work-stream-cap"

const MAX_LIVE_TURNS_PER_MACHINE = 64
const MAX_PENDING_STREAM_FRAMES = 256
const CHECK_CWD_TIMEOUT_MS = 10_000

type PendingStreamFrame = {
  streamSeq: number
  patch: WorkStreamPatch
}

interface PendingStreamRecovery {
  buffered: PendingStreamFrame[]
  done: Promise<void>
}

type PendingWorkRequest<T> = {
  resolve: (res: T) => void
  timer: ReturnType<typeof setTimeout>
}

type CheckCwdResult = {
  ok: boolean
  exists: boolean
  isGitRepo: boolean
  gitBranch?: string | null
  error?: string
}

type ListDirsResult = {
  ok: boolean
  baseDir: string
  entries: WorkDirEntry[]
  error?: string
}

interface WorkDispatchedTurn {
  turnId: string
  status: "running" | "waiting_input"
  sockets: ReadonlySet<WebSocket> | null
}

export interface WorkMachineState {
  liveTurns: Map<string, WorkLiveTurnSnapshot>
  dispatchedTurns: Map<string, WorkDispatchedTurn>
  pendingCwdChecks: Map<string, PendingWorkRequest<CheckCwdResult>>
  pendingDirLists: Map<string, PendingWorkRequest<ListDirsResult>>
  pendingStreamRecoveries: Map<string, PendingStreamRecovery>
  channelCloseEpoch: Map<string, number>
  /** Per-channel monotonic counter bumped on channel-scoped live-turn lifecycle transitions. */
  channelLifecycleEpoch: Map<string, number>
  /** Bounded set of recently completed/failed turnIds so late skipDaemonForward seeds cannot resurrect liveTurns. */
  recentlyFinishedTurns: Map<string, number>
  /** Monotonic counter bumped on every live-turn lifecycle transition (send/done/close/offline). */
  lifecycleEpoch: number
  /** Monotonic counter bumped only on machine offline/disconnect. */
  offlineEpoch: number
  /** Per-machine FIFO serialization tail for lifecycle D1 mutations (turn_done/reconcile/waiting_input/session). */
  lifecycleQueue: Promise<void>
}

export function createWorkMachineState(): WorkMachineState {
  return {
    liveTurns: new Map(),
    dispatchedTurns: new Map(),
    pendingCwdChecks: new Map(),
    pendingDirLists: new Map(),
    pendingStreamRecoveries: new Map(),
    channelCloseEpoch: new Map(),
    channelLifecycleEpoch: new Map(),
    recentlyFinishedTurns: new Map(),
    lifecycleEpoch: 0,
    offlineEpoch: 0,
    lifecycleQueue: Promise.resolve(),
  }
}

const RECENTLY_FINISHED_TURN_TTL_MS = 60_000
const MAX_RECENTLY_FINISHED_TURNS = 64

function recordRecentlyFinishedTurn(state: WorkMachineState, turnId: string, now = Date.now()): void {
  setBoundedMapEntry(state.recentlyFinishedTurns, turnId, now, MAX_RECENTLY_FINISHED_TURNS, true)
}

function isRecentlyFinishedTurn(state: WorkMachineState, turnId: string, now = Date.now()): boolean {
  const finishedAt = state.recentlyFinishedTurns.get(turnId)
  if (finishedAt === undefined) return false
  if (now - finishedAt > RECENTLY_FINISHED_TURN_TTL_MS) {
    state.recentlyFinishedTurns.delete(turnId)
    return false
  }
  return true
}

function getChannelLifecycleEpoch(state: WorkMachineState, channelId: string): number {
  return state.channelLifecycleEpoch.get(channelId) ?? 0
}

function bumpChannelLifecycleEpoch(state: WorkMachineState, channelId: string): number {
  const next = (state.channelLifecycleEpoch.get(channelId) ?? 0) + 1
  setBoundedMapEntry(state.channelLifecycleEpoch, channelId, next, MAX_LIVE_TURNS_PER_MACHINE * 2, false)
  return next
}

function getWorkState(context: WsDurableContext): WorkMachineState | null {
  return context.workState ?? null
}

function setLiveTurn(state: WorkMachineState, snapshot: WorkLiveTurnSnapshot): void {
  setBoundedMapEntry(state.liveTurns, snapshot.channelId, snapshot, MAX_LIVE_TURNS_PER_MACHINE, false)
}

function ensureLiveTurnFromThread(
  state: WorkMachineState,
  thread: { channelId: string; runtime: WorkLiveTurnSnapshot["runtime"]; model: string | null; effort: string | null; updatedAt: string },
  turnId: string,
  extra?: Partial<WorkLiveTurnSnapshot>,
): WorkLiveTurnSnapshot {
  const existing = state.liveTurns.get(thread.channelId)
  if (existing && existing.turnId === turnId) return existing
  const snapshot: WorkLiveTurnSnapshot = {
    channelId: thread.channelId,
    turnId,
    runtime: thread.runtime,
    model: thread.model,
    effort: thread.effort,
    streamSeq: -1,
    blocks: [],
    startedAt: thread.updatedAt,
    ...extra,
  }
  setLiveTurn(state, snapshot)
  return snapshot
}

function setDispatchedTurn(state: WorkMachineState, channelId: string, entry: WorkDispatchedTurn): void {
  setBoundedMapEntry(state.dispatchedTurns, channelId, entry, MAX_LIVE_TURNS_PER_MACHINE, false)
}

function getLiveMachineSockets(context: WsDurableContext): ReadonlySet<WebSocket> | null {
  if (typeof context.ctx?.getWebSockets !== "function") return null
  const sockets = new Set<WebSocket>()
  for (const ws of context.ctx.getWebSockets()) {
    const attachment = ws.deserializeAttachment?.() as { type?: string; authenticated?: boolean } | null | undefined
    if (attachment?.type === "community-machine" && attachment.authenticated) {
      sockets.add(ws)
    }
  }
  return sockets.size > 0 ? sockets : null
}

function enqueueWorkLifecycle<T>(state: WorkMachineState | null, task: () => Promise<T>): Promise<T> {
  if (!state) return task()
  const next = state.lifecycleQueue.then(task, task)
  state.lifecycleQueue = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function dispatchPendingWorkRequest<T>(
  pendingMap: Map<string, PendingWorkRequest<T>> | null,
  requestId: string,
  payload: string,
  forward: (frame: string) => { sent: number; unsupported: number },
  makeError: (error: string) => T,
): Promise<Response> {
  if (!pendingMap) return Response.json(makeError("Machine unavailable"))
  const waitPromise = new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      pendingMap.delete(requestId)
      resolve(makeError("Timed out waiting for machine"))
    }, CHECK_CWD_TIMEOUT_MS)
    pendingMap.set(requestId, { resolve, timer })
  })
  const receipt = forward(payload)
  if (receipt.sent === 0) {
    const pending = pendingMap.get(requestId)
    if (pending) {
      clearTimeout(pending.timer)
      pendingMap.delete(requestId)
    }
    return Response.json(makeError("Machine is offline"))
  }
  return Response.json(await waitPromise)
}

function rejectAllPendingRequests<T>(
  pendingMap: Map<string, PendingWorkRequest<T>>,
  result: T,
): void {
  for (const [reqId, pending] of pendingMap) {
    clearTimeout(pending.timer)
    pending.resolve(result)
    pendingMap.delete(reqId)
  }
}

function rollbackTrackedWorkTurn(state: WorkMachineState, channelId: string, turnId: string): void {
  state.lifecycleEpoch += 1
  bumpChannelLifecycleEpoch(state, channelId)
  if (state.liveTurns.get(channelId)?.turnId === turnId) state.liveTurns.delete(channelId)
  if (state.dispatchedTurns.get(channelId)?.turnId === turnId) state.dispatchedTurns.delete(channelId)
}

export async function handleMachineWorkFetch(
  context: WsDurableContext,
  request: Request,
  url: URL,
  forward: (frame: string) => { sent: number; unsupported: number },
): Promise<Response | null> {
  if (url.pathname === "/work/live" && request.method === "GET") {
    const channelId = url.searchParams.get("channelId")
    if (!channelId) return Response.json({ error: "missing channelId" }, { status: 400 })
    const state = getWorkState(context)
    return Response.json({ live: state?.liveTurns.get(channelId) ?? null })
  }

  if (url.pathname === "/work/command" && request.method === "POST") {
    const input = await readBoundedJsonRequest(request, WORK_COMMAND_MAX_BYTES)
    const parsed = WorkHostCommandSchema.safeParse(input.ok ? input.value : null)
    if (!parsed.success) return Response.json({ error: "invalid work command" }, { status: 400 })
    const cmd = parsed.data
    const state = getWorkState(context)

    if (cmd.type === "work:check_cwd") {
      return dispatchPendingWorkRequest(
        state?.pendingCwdChecks ?? null,
        cmd.requestId,
        JSON.stringify(cmd),
        forward,
        (error) => ({ ok: false, exists: false, isGitRepo: false, error }),
      )
    }

    if (cmd.type === "work:list_dirs") {
      return dispatchPendingWorkRequest(
        state?.pendingDirLists ?? null,
        cmd.requestId,
        JSON.stringify(cmd),
        forward,
        (error) => ({ ok: false, baseDir: "", entries: [], error }),
      )
    }

    if (cmd.type === "work:respond") {
      if (cmd.skipDaemonForward) {
        if (state) {
          const live = state.liveTurns.get(cmd.channelId)
          if (live && live.turnId === cmd.turnId) {
            live.pendingInput = null
            live.sessionPhase = "running"
          }
          const dispatched = state.dispatchedTurns.get(cmd.channelId)
          if (dispatched && dispatched.turnId === cmd.turnId) {
            dispatched.status = "running"
          }
        }
        return Response.json({ sent: 0, unsupported: 0, skipped: true })
      }
      const { skipDaemonForward: _skip, ...wireCmd } = cmd
      return Response.json(forward(JSON.stringify(wireCmd)))
    }

    if (cmd.type === "work:send") {
      const seedSnapshot = (): WorkLiveTurnSnapshot => ({
        channelId: cmd.channelId,
        turnId: cmd.turnId,
        runtime: cmd.runtime,
        model: cmd.model,
        effort: cmd.effort,
        streamSeq: -1,
        blocks: [],
        startedAt: new Date().toISOString(),
      })
      if (cmd.skipDaemonForward) {
        if (state && !isRecentlyFinishedTurn(state, cmd.turnId)) {
          if (state.liveTurns.get(cmd.channelId)?.turnId !== cmd.turnId) {
            setLiveTurn(state, seedSnapshot())
          }
          setDispatchedTurn(state, cmd.channelId, {
            turnId: cmd.turnId,
            status: "running",
            sockets: getLiveMachineSockets(context),
          })
        }
        return Response.json({ sent: 0, unsupported: 0, skipped: true })
      }
      if (state) {
        state.lifecycleEpoch += 1
        bumpChannelLifecycleEpoch(state, cmd.channelId)
        setLiveTurn(state, seedSnapshot())
        setDispatchedTurn(state, cmd.channelId, {
          turnId: cmd.turnId,
          status: "running",
          sockets: getLiveMachineSockets(context),
        })
      }
      const { skipDaemonForward: _skip, ...wireCmd } = cmd
      const receipt = forward(JSON.stringify(wireCmd))
      if (receipt.sent === 0 && state) {
        rollbackTrackedWorkTurn(state, cmd.channelId, cmd.turnId)
      }
      return Response.json(receipt)
    } else if (cmd.type === "work:session_close" && state) {
      state.lifecycleEpoch += 1
      bumpChannelLifecycleEpoch(state, cmd.channelId)
      const nextCloseEpoch = (state.channelCloseEpoch.get(cmd.channelId) ?? 0) + 1
      setBoundedMapEntry(state.channelCloseEpoch, cmd.channelId, nextCloseEpoch, MAX_LIVE_TURNS_PER_MACHINE * 2, false)
      state.liveTurns.delete(cmd.channelId)
      state.dispatchedTurns.delete(cmd.channelId)
    }

    const receipt = forward(JSON.stringify(cmd))
    return Response.json(receipt)
  }

  return null
}

function isWorkUplinkType(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false
  const t = (parsed as { type?: unknown }).type
  return (
    t === "work:session"
    || t === "work:stream"
    || t === "work:waiting_input"
    || t === "work:reconcile"
    || t === "work:turn_done"
    || t === "work:check_cwd_result"
    || t === "work:list_dirs_result"
  )
}

export async function handleWorkUplinkFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
  ws?: WebSocket,
): Promise<boolean> {
  if (!isWorkUplinkType(parsed)) return false
  const validated = WorkUplinkFrameSchema.safeParse(parsed)
  if (!validated.success) {
    context.log.warn("invalid work uplink frame", { machineId: identity.machineId })
    return true
  }
  const frame = validated.data
  const state = getWorkState(context)

  if (frame.type === "work:check_cwd_result") {
    const pending = state?.pendingCwdChecks.get(frame.requestId)
    if (pending) {
      clearTimeout(pending.timer)
      state!.pendingCwdChecks.delete(frame.requestId)
      pending.resolve({
        ok: frame.ok,
        exists: frame.exists,
        isGitRepo: frame.isGitRepo,
        ...(frame.gitBranch !== undefined ? { gitBranch: frame.gitBranch } : {}),
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      })
    }
    return true
  }

  if (frame.type === "work:list_dirs_result") {
    const pending = state?.pendingDirLists.get(frame.requestId)
    if (pending) {
      clearTimeout(pending.timer)
      state!.pendingDirLists.delete(frame.requestId)
      pending.resolve({
        ok: frame.ok,
        baseDir: frame.baseDir,
        entries: frame.entries,
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      })
    }
    return true
  }

  if (frame.type === "work:stream") {
    const safePatch = stripWorkStreamPatchDetails(frame.patch)
    if (utf8ByteLength(JSON.stringify(safePatch)) > WORK_STREAM_PATCH_MAX_BYTES) {
      context.log.warn("dropped oversized work:stream patch", { machineId: identity.machineId, channelId: frame.channelId })
      return true
    }
    if (!state) return true
    const existing = state.liveTurns.get(frame.channelId)
    if (!existing || existing.turnId !== frame.turnId) {
      const recoveryKey = `${frame.channelId}:${frame.turnId}`
      const inFlight = state.pendingStreamRecoveries.get(recoveryKey)
      if (inFlight) {
        if (inFlight.buffered.length < MAX_PENDING_STREAM_FRAMES) {
          inFlight.buffered.push({ streamSeq: frame.streamSeq, patch: safePatch })
        }
        await inFlight.done
        return true
      }
      const startOfflineEpoch = state.offlineEpoch
      const startChannelEpoch = getChannelLifecycleEpoch(state, frame.channelId)
      const buffered: PendingStreamFrame[] = [{ streamSeq: frame.streamSeq, patch: safePatch }]
      const entry: PendingStreamRecovery = { buffered, done: Promise.resolve() }
      entry.done = (async () => {
        const toEmit: PendingStreamFrame[] = []
        try {
          const db = createDb(context.env.DB)
          const row = await queries.communityWorkThread.getWorkThreadByChannelId(db, frame.channelId)
          if (
            row
            && row.ownerUserId === identity.userId
            && row.machineId === identity.machineId
            && row.activeTurnId === frame.turnId
            && state.offlineEpoch === startOfflineEpoch
            && getChannelLifecycleEpoch(state, frame.channelId) === startChannelEpoch
          ) {
            const recovered = ensureLiveTurnFromThread(state, row, frame.turnId)
            buffered.sort((a, b) => a.streamSeq - b.streamSeq)
            for (const item of buffered) {
              if (item.streamSeq <= recovered.streamSeq) continue
              recovered.streamSeq = item.streamSeq
              applyWorkStreamBlocksWithinCap(recovered, item.patch)
              toEmit.push(item)
            }
          }
        } finally {
          if (state.pendingStreamRecoveries.get(recoveryKey) === entry) {
            state.pendingStreamRecoveries.delete(recoveryKey)
          }
        }
        if (toEmit.length > 0) {
          const payloads = toEmit.map((item) => ({
            type: WS_EVENTS.WORK_STREAM,
            channelId: frame.channelId,
            turnId: frame.turnId,
            streamSeq: item.streamSeq,
            patch: item.patch,
          }))
          const shouldContinue = () =>
            state.offlineEpoch === startOfflineEpoch
            && getChannelLifecycleEpoch(state, frame.channelId) === startChannelEpoch
          await notifyUserDOBatch(context, identity.userId, payloads, { shouldContinue })
        }
      })()
      state.pendingStreamRecoveries.set(recoveryKey, entry)
      await entry.done
      return true
    }
    if (frame.streamSeq <= existing.streamSeq) return true
    existing.streamSeq = frame.streamSeq
    // Cap accumulated live-turn memory in DO to <= 64 KiB.
    applyWorkStreamBlocksWithinCap(existing, safePatch)
    await notifyUserDO(context, identity.userId, {
      type: WS_EVENTS.WORK_STREAM,
      channelId: frame.channelId,
      turnId: frame.turnId,
      streamSeq: frame.streamSeq,
      patch: safePatch,
    })
    return true
  }

  const db = createDb(context.env.DB)

  if (frame.type === "work:session") {
    return enqueueWorkLifecycle(state, async () => {
      if (state) {
        const live = state.liveTurns.get(frame.channelId)
        if (live && live.turnId === frame.turnId) {
          if (frame.resolvedModel !== undefined) live.model = frame.resolvedModel
          if (frame.resolvedEffort !== undefined) live.effort = frame.resolvedEffort
          if (frame.sessionPhase !== undefined) live.sessionPhase = frame.sessionPhase
          if (frame.usage !== undefined) live.usage = frame.usage
          if (frame.subagents !== undefined) live.subagents = frame.subagents
        }
      }
      const updated = await queries.communityWorkThread.recordWorkSession(db, {
        channelId: frame.channelId,
        machineId: identity.machineId,
        turnId: frame.turnId,
        externalSessionId: frame.externalSessionId,
        resolvedModel: frame.resolvedModel,
        resolvedEffort: frame.resolvedEffort,
        gitBranch: frame.gitBranch,
        usage: frame.usage,
      })
      if (updated && updated.activeTurnId === frame.turnId) {
        if (state && updated.ownerUserId === identity.userId) {
          ensureLiveTurnFromThread(state, updated, frame.turnId, {
            model: frame.resolvedModel ?? updated.model,
            effort: frame.resolvedEffort ?? updated.effort,
            ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
            ...(frame.usage !== undefined ? { usage: frame.usage } : {}),
            ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
          })
        }
        await broadcastWorkThreadUpdated(context, identity.userId, updated, {
          ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
          ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
        })
      }
      return true
    })
  }

  if (frame.type === "work:waiting_input") {
    return enqueueWorkLifecycle(state, async () => {
      if (state) {
        const live = state.liveTurns.get(frame.channelId)
        if (live && live.turnId === frame.turnId) {
          live.pendingInput = frame.pendingInput
          live.sessionPhase = frame.pendingInput ? "waiting_input" : "running"
        }
        const dispatched = state.dispatchedTurns.get(frame.channelId)
        if (dispatched && dispatched.turnId === frame.turnId) {
          dispatched.status = frame.pendingInput ? "waiting_input" : "running"
        }
      }
      const updated = await queries.communityWorkThread.setWorkThreadWaitingInput(db, {
        channelId: frame.channelId,
        machineId: identity.machineId,
        turnId: frame.turnId,
        waiting: frame.pendingInput !== null,
      })
      if (updated) {
        if (state && updated.ownerUserId === identity.userId && updated.activeTurnId === frame.turnId) {
          ensureLiveTurnFromThread(state, updated, frame.turnId, {
            pendingInput: frame.pendingInput,
            sessionPhase: frame.pendingInput ? "waiting_input" : "running",
          })
        }
        await broadcastWorkThreadUpdated(context, identity.userId, updated, {
          pendingInput: frame.pendingInput,
          sessionPhase: frame.pendingInput ? "waiting_input" : "running",
        })
        await emitWorkUnreadBump(context, identity.userId, updated.channelId)
      }
      return true
    })
  }

  if (frame.type === "work:reconcile") {
    return enqueueWorkLifecycle(state, async () => {
      const activeByChannel = new Map(frame.activeTurns.map((t) => [t.channelId, t]))
      const mergedActiveByChannel = new Map<string, { channelId: string; turnId: string; waiting: boolean }>()
      for (const t of frame.activeTurns) {
        mergedActiveByChannel.set(t.channelId, {
          channelId: t.channelId,
          turnId: t.turnId,
          waiting: Boolean(t.pendingInput),
        })
      }

      const preservedDispatched = new Map<string, WorkDispatchedTurn>()
      const startOfflineEpoch = state?.offlineEpoch ?? 0
      const startCloseEpochs = state ? new Map(state.channelCloseEpoch) : null
      if (state) {
        for (const [channelId, entry] of state.dispatchedTurns) {
          if (ws && entry.sockets && !entry.sockets.has(ws)) {
            state.dispatchedTurns.delete(channelId)
            continue
          }
          preservedDispatched.set(channelId, entry)
          const existing = mergedActiveByChannel.get(channelId)
          if (!existing || existing.turnId !== entry.turnId) {
            mergedActiveByChannel.set(channelId, {
              channelId,
              turnId: entry.turnId,
              waiting: entry.status === "waiting_input",
            })
          }
        }
        state.lifecycleEpoch += 1
        for (const [channelId, live] of state.liveTurns) {
          const dispatched = preservedDispatched.get(channelId)
          if (dispatched && dispatched.turnId === live.turnId) continue
          const reported = activeByChannel.get(channelId)
          if (reported && reported.turnId === live.turnId) continue
          bumpChannelLifecycleEpoch(state, channelId)
          state.liveTurns.delete(channelId)
        }
      }

      const { reconciledFailed, reconciledActive, attentionChangedChannelIds } =
        await queries.communityWorkThread.reconcileMachineWorkThreads(db, {
          machineId: identity.machineId,
          activeTurns: Array.from(mergedActiveByChannel.values()),
          reason: "Session interrupted before completion",
        })
      const attentionChangedSet = new Set(attentionChangedChannelIds ?? [])

      const reconcileEventsByUser = new Map<string, unknown[]>()
      const queueReconcileEvent = (ownerUserId: string, event: unknown) => {
        const list = reconcileEventsByUser.get(ownerUserId)
        if (list) list.push(event)
        else reconcileEventsByUser.set(ownerUserId, [event])
      }

      for (const thread of reconciledActive) {
        if (state && startCloseEpochs) {
          const startClose = startCloseEpochs.get(thread.channelId) ?? 0
          const currentClose = state.channelCloseEpoch.get(thread.channelId) ?? 0
          if (currentClose !== startClose) {
            continue
          }
        }
        const reported = activeByChannel.get(thread.channelId)
        const currentDispatched = state?.dispatchedTurns.get(thread.channelId)
        if (currentDispatched && thread.activeTurnId && currentDispatched.turnId !== thread.activeTurnId) {
          continue
        }
        if (
          state
          && state.offlineEpoch === startOfflineEpoch
          && reported
          && thread.ownerUserId === identity.userId
          && thread.activeTurnId === reported.turnId
        ) {
          const currentLive = state.liveTurns.get(thread.channelId)
          if (!currentLive || currentLive.turnId !== reported.turnId || reported.streamSeq >= currentLive.streamSeq) {
            const sanitizedReportedBlocks = stripWorkTurnBlocksDetails(reported.blocks)
            const clampedBlocks = utf8ByteLength(JSON.stringify(sanitizedReportedBlocks)) <= 65_536 ? sanitizedReportedBlocks : []
            setLiveTurn(state, {
              channelId: reported.channelId,
              turnId: reported.turnId,
              runtime: reported.runtime,
              model: reported.model ?? thread.model,
              effort: reported.effort ?? thread.effort,
              streamSeq: reported.streamSeq,
              blocks: clampedBlocks,
              startedAt: reported.startedAt,
              ...(reported.pendingInput !== undefined ? { pendingInput: reported.pendingInput } : {}),
              ...(reported.sessionPhase !== undefined ? { sessionPhase: reported.sessionPhase } : {}),
              ...(reported.usage !== undefined ? { usage: reported.usage } : {}),
              ...(reported.subagents !== undefined ? { subagents: reported.subagents } : {}),
            })
          }
        }
        const live = state?.liveTurns.get(thread.channelId)
        const liveOverlay = !reported && live && live.turnId === thread.activeTurnId ? live : undefined
        const pendingInput = reported?.pendingInput !== undefined ? reported.pendingInput : liveOverlay?.pendingInput
        const sessionPhase = reported?.sessionPhase !== undefined ? reported.sessionPhase : liveOverlay?.sessionPhase
        const subagents = reported?.subagents !== undefined ? reported.subagents : liveOverlay?.subagents
        queueReconcileEvent(thread.ownerUserId, buildWorkThreadUpdatedEvent(thread, {
          ...(pendingInput !== undefined ? { pendingInput } : {}),
          ...(sessionPhase !== undefined ? { sessionPhase } : {}),
          ...(subagents !== undefined ? { subagents } : {}),
        }))
        if (attentionChangedSet.has(thread.channelId) || thread.status === "waiting_input") {
          queueReconcileEvent(thread.ownerUserId, buildWorkUnreadBumpEvent(thread.ownerUserId, thread.channelId))
        }
      }

      for (const thread of reconciledFailed) {
        if (state?.dispatchedTurns.has(thread.channelId)) {
          continue
        }
        if (state) {
          bumpChannelLifecycleEpoch(state, thread.channelId)
          state.liveTurns.delete(thread.channelId)
        }
        queueReconcileEvent(thread.ownerUserId, buildWorkThreadUpdatedEvent(thread))
        if (attentionChangedSet.has(thread.channelId)) {
          queueReconcileEvent(thread.ownerUserId, buildWorkUnreadBumpEvent(thread.ownerUserId, thread.channelId))
        }
      }

      if (reconcileEventsByUser.size > 0) {
        await Promise.all([...reconcileEventsByUser].map(([u, evs]) => notifyUserDOBatch(context, u, evs)))
      }

      // Offline delete convergence: close and purge local scratch for threads deleted from D1.
      const reportedChannelIds = [...new Set([...(frame.warmChannelIds ?? []), ...frame.activeTurns.map((t) => t.channelId)])]
      if (
        reportedChannelIds.length > 0
        && ws?.readyState === WebSocket.OPEN
        && typeof queries.communityWorkThread?.listExistingWorkThreadChannelIds === "function"
      ) {
        try {
          const existingIds = await queries.communityWorkThread.listExistingWorkThreadChannelIds(db, identity.machineId, reportedChannelIds)
          for (const channelId of reportedChannelIds) {
            if (existingIds.has(channelId)) continue
            if (state) {
              bumpChannelLifecycleEpoch(state, channelId)
              state.liveTurns.delete(channelId)
              state.dispatchedTurns.delete(channelId)
            }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "work:session_close", channelId, cleanupScratch: true }))
            }
          }
        } catch (err) {
          context.log.warn("work_reconcile_orphan_cleanup_failed", { machineId: identity.machineId, err: String(err) })
        }
      }
      return true
    })
  }

  // work:turn_done — serialize with work:reconcile per machine and bump lifecycleEpoch
  // before D1 persistence so in-flight work:stream recovery cannot resurrect liveTurns.
  return enqueueWorkLifecycle(state, async () => {
    let wasWaitingInput = false
    if (state) {
      state.lifecycleEpoch += 1
      bumpChannelLifecycleEpoch(state, frame.channelId)
      recordRecentlyFinishedTurn(state, frame.turnId)
      const live = state.liveTurns.get(frame.channelId)
      if (live && live.turnId === frame.turnId) {
        if (live.pendingInput) wasWaitingInput = true
        state.liveTurns.delete(frame.channelId)
      }
      const dispatched = state.dispatchedTurns.get(frame.channelId)
      if (dispatched && dispatched.turnId === frame.turnId && dispatched.status === "waiting_input") {
        wasWaitingInput = true
      }
    }
    let committed: Awaited<ReturnType<typeof queries.communityWorkThread.completeWorkTurn>> = null
    let reconciledLocal: Awaited<ReturnType<typeof queries.communityWorkThread.reconcileUnsyncedLocalWorkTurn>> = null
    const sanitizedBlocks = stripWorkTurnBlocksDetails(frame.blocks)
    try {
      committed = await queries.communityWorkThread.completeWorkTurn(db, {
        channelId: frame.channelId,
        machineId: identity.machineId,
        turnId: frame.turnId,
        status: frame.status,
        blocks: sanitizedBlocks,
        finalText: frame.finalText,
        resolvedModel: frame.resolvedModel,
        resolvedEffort: frame.resolvedEffort,
        gitBranch: frame.gitBranch,
        externalSessionId: frame.externalSessionId,
        usage: frame.usage,
        durationMs: frame.durationMs,
        attachmentIds: frame.attachmentIds,
        error: frame.error,
        ...(frame.localOrigin ? { requireActiveTurn: true } : {}),
      })
      if (!committed && frame.localOrigin) {
        reconciledLocal = await queries.communityWorkThread.reconcileUnsyncedLocalWorkTurn(db, {
          channelId: frame.channelId,
          machineId: identity.machineId,
          turnId: frame.turnId,
          status: frame.status,
          blocks: sanitizedBlocks,
          finalText: frame.finalText,
          resolvedModel: frame.resolvedModel,
          resolvedEffort: frame.resolvedEffort,
          gitBranch: frame.gitBranch,
          externalSessionId: frame.externalSessionId,
          usage: frame.usage,
          durationMs: frame.durationMs,
          attachmentIds: frame.attachmentIds,
          error: frame.error,
          localOrigin: frame.localOrigin,
        })
      }
    } finally {
      if (state) {
        const liveAfter = state.liveTurns.get(frame.channelId)
        if (liveAfter && liveAfter.turnId === frame.turnId) state.liveTurns.delete(frame.channelId)
        const dispatchedAfter = state.dispatchedTurns.get(frame.channelId)
        if (dispatchedAfter && dispatchedAfter.turnId === frame.turnId) state.dispatchedTurns.delete(frame.channelId)
      }
    }
    if (!committed && !reconciledLocal) return true
    if (reconciledLocal?.alreadyPersisted) {
      if (reconciledLocal.wasWaitingInput) {
        await broadcastWorkThreadUpdated(context, identity.userId, reconciledLocal.thread, {
          pendingInput: null,
          sessionPhase: "warm",
        })
        await emitWorkUnreadBump(context, identity.userId, reconciledLocal.thread.channelId)
      }
      return true
    }

    const isDuplicate = committed ? committed.isDuplicate : false
    const thread = committed ? committed.thread : reconciledLocal!.thread
    if (!isDuplicate) {
      recordWsDoAnalyticsEvent(
        context.env,
        {
          kind: "operation",
          name: "work.turn",
          surface: frame.localOrigin ? "local_bridge" : "cloud_ws",
          target: frame.status,
          outcome: frame.status === "completed" ? "ok" : frame.status === "interrupted" ? "cancelled" : "error",
          durationMs: frame.durationMs ?? 0,
        },
        readMachineSocketAnalyticsDefaults(ws, identity),
      )
    }

    const localSockets = getLiveMachineSockets(context) ?? (ws ? new Set([ws]) : null)
    if (reconciledLocal && !reconciledLocal.alreadyPersisted && reconciledLocal.userMessage) {
      await broadcastUserWorkMessage(
        context,
        identity.userId,
        thread.channelId,
        reconciledLocal.userMessage,
        reconciledLocal.userAttachments,
        reconciledLocal.userMessage.clientNonce ?? null,
      )
      if (
        "readStateRevision" in reconciledLocal.userMessage
        && reconciledLocal.userMessage.readStateRevision !== undefined
      ) {
        await notifyUserDO(context, identity.userId, {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: reconciledLocal.userMessage.readStateRevision,
          inboxChanged: true,
        })
      }
      await notifyWorkMentions(context, db, identity, localSockets, {
        channelId: thread.channelId,
        ownerUserId: thread.ownerUserId,
        messageId: reconciledLocal.userMessage.id,
        seq: reconciledLocal.userMessage.seq,
        authorId: reconciledLocal.userMessage.authorId,
        scanText: reconciledLocal.userMessage.content,
      })
    }

    const persistedAssistantMsg =
      reconciledLocal && !reconciledLocal.alreadyPersisted
        ? reconciledLocal.assistantMessage
        : committed && !committed.isDuplicate
          ? committed.message
          : null
    if (persistedAssistantMsg) {
      await broadcastAssistantWorkMessage(
        context,
        identity.userId,
        thread.channelId,
        persistedAssistantMsg,
        await loadAssistantWorkAttachments(db, thread.channelId, persistedAssistantMsg.id, frame.attachmentIds),
      )
    }

    if (persistedAssistantMsg && frame.status === "completed") {
      await notifyWorkMentions(context, db, identity, localSockets, {
        channelId: thread.channelId,
        ownerUserId: thread.ownerUserId,
        messageId: persistedAssistantMsg.id,
        seq: persistedAssistantMsg.seq,
        authorId: persistedAssistantMsg.authorId,
        scanText: extractTrailingWorkTextForMentions(sanitizedBlocks, persistedAssistantMsg.content),
        allowEnroll: false,
      })
    }

    await broadcastWorkThreadUpdated(context, identity.userId, thread, {
      pendingInput: null,
      sessionPhase: "warm",
    })

    const hasNewAssistantMessage =
      (committed !== null && !committed.isDuplicate && committed.message !== null)
      || (reconciledLocal !== null && !reconciledLocal.alreadyPersisted && reconciledLocal.assistantMessage !== null)
    const clearedWaitingInput =
      wasWaitingInput
      || Boolean(committed && !committed.isDuplicate && committed.wasWaitingInput)
      || Boolean(reconciledLocal && !reconciledLocal.alreadyPersisted && reconciledLocal.wasWaitingInput)
    if (clearedWaitingInput && !isDuplicate) {
      await emitWorkUnreadBump(context, identity.userId, thread.channelId)
    } else if (hasNewAssistantMessage) {
      await emitWorkUnreadBump(context, identity.userId, thread.channelId, { passive: true })
    }

    // Auto-drain next queued follow-up prompt after a normal completed turn (never after Stop/interrupted).
    if (
      !isDuplicate
      && frame.status === "completed"
      && (thread.queuedPrompts?.length ?? 0) > 0
      && ws
      && ws.readyState === WebSocket.OPEN
    ) {
      const nextTurnId = crypto.randomUUID().replaceAll("-", "").slice(0, 21)
      const popped = await queries.communityWorkThread.popAndStartQueuedWorkTurn(db, {
        channelId: thread.channelId,
        machineId: identity.machineId,
        turnId: nextTurnId,
      })
      if (popped) {
        if (state) {
          state.lifecycleEpoch += 1
          bumpChannelLifecycleEpoch(state, popped.thread.channelId)
          setLiveTurn(state, {
            channelId: popped.thread.channelId,
            turnId: nextTurnId,
            runtime: popped.thread.runtime,
            model: popped.thread.model,
            effort: popped.thread.effort,
            streamSeq: -1,
            blocks: [],
            startedAt: popped.thread.updatedAt,
            sessionPhase: "running",
          })
          setDispatchedTurn(state, popped.thread.channelId, {
            turnId: nextTurnId,
            status: "running",
            sockets: new Set([ws]),
          })
        }
        await broadcastUserWorkMessage(
          context,
          identity.userId,
          popped.thread.channelId,
          popped.message,
          popped.prompt.attachments,
        )
        await notifyWorkMentions(context, db, identity, localSockets, {
          channelId: popped.thread.channelId,
          ownerUserId: popped.thread.ownerUserId,
          messageId: popped.message.id,
          seq: popped.message.seq,
          authorId: popped.message.authorId,
          scanText: popped.prompt.content,
        })
        await broadcastWorkThreadUpdated(context, identity.userId, popped.thread, { sessionPhase: "running" })
        const ownerProfile = popped.message.authorProfile?.resourceProfile
        const ownerName = ownerProfile?.name?.trim()
        const ownerDisc = ownerProfile?.discriminator?.trim()
        const queuedOwnerHandle = ownerName && ownerDisc ? `${ownerName}#${ownerDisc}` : undefined
        try {
          if (ws.readyState !== WebSocket.OPEN) {
            throw new Error("WebSocket is not open")
          }
          ws.send(JSON.stringify({
            type: "work:send",
            channelId: popped.thread.channelId,
            turnId: nextTurnId,
            cwd: popped.thread.cwd,
            runtime: popped.thread.runtime,
            model: popped.thread.model,
            effort: popped.thread.effort,
            externalSessionId: popped.thread.externalSessionId,
            prompt: popped.prompt.content,
            ...(popped.prompt.attachments?.length ? { attachments: popped.prompt.attachments } : {}),
            ...(queuedOwnerHandle
              ? { ownerHandle: queuedOwnerHandle, sender: { role: "owner", handle: queuedOwnerHandle } }
              : {}),
          }))
        } catch (err) {
          if (state) rollbackTrackedWorkTurn(state, popped.thread.channelId, nextTurnId)
          const failed = await queries.communityWorkThread.failWorkTurn(db, {
            channelId: popped.thread.channelId,
            ownerUserId: popped.thread.ownerUserId,
            turnId: nextTurnId,
            error: "Target machine is offline",
          })
          if (failed) {
            await broadcastWorkThreadUpdated(context, identity.userId, failed)
          }
          context.log.warn("failed to dispatch queued work turn", { channelId: popped.thread.channelId, err: String(err) })
        }
      }
    }
    return true
  })
}

export async function clearWorkStateOnMachineOffline(
  context: WsDurableContext,
  _identity: CommunityMachineIdentity,
): Promise<void> {
  // Daemon is the execution source of truth: a transient WS blip must NOT kill D1 activeTurnId
  // or mark running/waiting_input turns failed. Reconnection reconciles via `work:reconcile` + buffered `work:turn_done`.
  const state = getWorkState(context)
  if (state) {
    state.lifecycleEpoch += 1
    state.offlineEpoch += 1
    state.liveTurns.clear()
    state.dispatchedTurns.clear()
    state.pendingStreamRecoveries.clear()
    rejectAllPendingRequests(state.pendingCwdChecks, { ok: false, exists: false, isGitRepo: false, error: "Machine disconnected" })
    rejectAllPendingRequests(state.pendingDirLists, { ok: false, baseDir: "", entries: [], error: "Machine disconnected" })
  }
}
