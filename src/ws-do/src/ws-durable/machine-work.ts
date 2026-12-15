import {
  WORK_COMMAND_MAX_BYTES,
  WORK_SERVER,
  WORK_STREAM_PATCH_MAX_BYTES,
  WS_EVENTS,
  WorkHostCommandSchema,
  WorkUplinkFrameSchema,
  formatRef,
  stripWorkStreamPatchDetails,
  stripWorkTurnBlocksDetails,
  utf8ByteLength,
  type CommunityMessageCreate,
  type HostCommand,
  type WorkDirEntry,
  type WorkLiveTurnSnapshot,
  type WorkStreamPatch,
  type WorkTurnBlock,
} from "@alook/shared"
import { createDb, queries, type Database } from "@alook/shared/db"
import { buildUnreadWakeCommandFromResolved } from "@alook/shared/wake-dispatch"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { broadcastWakeTyping } from "./machine-control"
import {
  broadcastAssistantWorkMessage,
  broadcastUserWorkMessage,
  broadcastWorkThreadUpdated,
  emitWorkUnreadBump,
} from "./machine-work-broadcast"
import { notifyUserDO } from "./presence-typing"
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

type CheckCwdResult = {
  ok: boolean
  exists: boolean
  isGitRepo: boolean
  gitBranch?: string | null
  error?: string
}

type PendingCwdCheck = {
  resolve: (res: CheckCwdResult) => void
  timer: ReturnType<typeof setTimeout>
}

type ListDirsResult = {
  ok: boolean
  baseDir: string
  entries: WorkDirEntry[]
  error?: string
}

type PendingDirList = {
  resolve: (res: ListDirsResult) => void
  timer: ReturnType<typeof setTimeout>
}

interface WorkDispatchedTurn {
  turnId: string
  status: "running" | "waiting_input"
  sockets: ReadonlySet<WebSocket> | null
}

export interface WorkMachineState {
  liveTurns: Map<string, WorkLiveTurnSnapshot>
  dispatchedTurns: Map<string, WorkDispatchedTurn>
  pendingCwdChecks: Map<string, PendingCwdCheck>
  pendingDirLists: Map<string, PendingDirList>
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
  state.recentlyFinishedTurns.delete(turnId)
  state.recentlyFinishedTurns.set(turnId, now)
  while (state.recentlyFinishedTurns.size > MAX_RECENTLY_FINISHED_TURNS) {
    const oldestKey = state.recentlyFinishedTurns.keys().next().value
    if (oldestKey === undefined) break
    state.recentlyFinishedTurns.delete(oldestKey)
  }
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
  if (!state.channelLifecycleEpoch.has(channelId) && state.channelLifecycleEpoch.size >= MAX_LIVE_TURNS_PER_MACHINE * 2) {
    const oldestKey = state.channelLifecycleEpoch.keys().next().value
    if (oldestKey !== undefined) state.channelLifecycleEpoch.delete(oldestKey)
  }
  state.channelLifecycleEpoch.set(channelId, next)
  return next
}

function getWorkState(context: WsDurableContext): WorkMachineState | null {
  return context.workState ?? null
}

function setLiveTurn(state: WorkMachineState, snapshot: WorkLiveTurnSnapshot): void {
  if (!state.liveTurns.has(snapshot.channelId) && state.liveTurns.size >= MAX_LIVE_TURNS_PER_MACHINE) {
    const oldestKey = state.liveTurns.keys().next().value
    if (oldestKey !== undefined) state.liveTurns.delete(oldestKey)
  }
  state.liveTurns.set(snapshot.channelId, snapshot)
}

function setDispatchedTurn(state: WorkMachineState, channelId: string, entry: WorkDispatchedTurn): void {
  if (!state.dispatchedTurns.has(channelId) && state.dispatchedTurns.size >= MAX_LIVE_TURNS_PER_MACHINE) {
    const oldestKey = state.dispatchedTurns.keys().next().value
    if (oldestKey !== undefined) state.dispatchedTurns.delete(oldestKey)
  }
  state.dispatchedTurns.set(channelId, entry)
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

function extractTrailingWorkTextForMentions(
  blocks: readonly WorkTurnBlock[] | undefined,
  fallbackText: string,
): string {
  if (!blocks || blocks.length === 0) return fallbackText
  const trailing: string[] = []
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]!
    if (block.kind !== "text") break
    trailing.push(block.text)
  }
  return trailing.reverse().join("\n")
}

async function notifyWorkMentions(
  context: WsDurableContext,
  db: Database,
  identity: CommunityMachineIdentity,
  ws: WebSocket | undefined,
  params: {
    channelId: string
    ownerUserId: string
    messageId: string
    seq: number
    authorId: string
    scanText: string
  },
): Promise<void> {
  try {
    const mentionedSet = new Set<string>()
    if (
      params.scanText.includes("@")
      && typeof queries.communityWorkThread?.enrollAndExtractOwnerBotMentions === "function"
    ) {
      const enrolled = await queries.communityWorkThread.enrollAndExtractOwnerBotMentions(db, {
        channelId: params.channelId,
        ownerUserId: params.ownerUserId,
        messageId: params.messageId,
        content: params.scanText,
      })
      for (const id of enrolled.mentionedBotUserIds) mentionedSet.add(id)
    }
    const allNotifyIds =
      typeof queries.communityWorkThread?.listWorkThreadAllNotifyBotIds === "function"
        ? await queries.communityWorkThread.listWorkThreadAllNotifyBotIds(db, params.channelId, params.ownerUserId)
        : []
    const targetBotIds = new Set<string>([...mentionedSet, ...allNotifyIds])
    if (targetBotIds.size === 0) return
    if (typeof queries.communityBot?.findWakeCandidates !== "function") return
    const candidates = await queries.communityBot.findWakeCandidates(db, {
      recipients: [...targetBotIds],
      channelId: params.channelId,
      newSeq: params.seq,
    })
    const eligible = candidates.filter((c) => targetBotIds.has(c.botUserId))
    if (eligible.length === 0) return

    const channelRef = formatRef({ server: WORK_SERVER, channel: params.channelId })
    const byMachine = new Map<string, HostCommand[]>()
    for (const candidate of eligible) {
      const built = await buildUnreadWakeCommandFromResolved({
        botUserId: candidate.botUserId,
        name: candidate.name,
        discriminator: candidate.discriminator,
        ownerUserId: candidate.ownerUserId ?? null,
        machineId: candidate.machineId,
        runtime: candidate.runtime,
        modelName: candidate.modelName ?? null,
        reasoningEffort: candidate.reasoningEffort ?? null,
        runtimeConfigRevision: candidate.runtimeConfigRevision ?? 0,
        messageId: params.messageId,
        channelId: params.channelId,
        channel: channelRef,
        seq: params.seq,
        authorId: params.authorId,
        isMention: mentionedSet.has(candidate.botUserId),
      })
      const list = byMachine.get(built.machineId) ?? []
      list.push(built.command)
      byMachine.set(built.machineId, list)
    }

    for (const [targetMachineId, commands] of byMachine) {
      if (targetMachineId === identity.machineId) {
        const sockets = getLiveMachineSockets(context) ?? (ws ? new Set([ws]) : null)
        if (!sockets) continue
        for (const socket of sockets) {
          if (socket.readyState !== WebSocket.OPEN) continue
          for (const command of commands) {
            try { socket.send(JSON.stringify(command)) } catch {}
          }
        }
        await broadcastWakeTyping(context, commands)
        continue
      }
      if (typeof queries.communityMachine?.getActiveDoNamesForMachine !== "function") continue
      const doNames = await queries.communityMachine.getActiveDoNamesForMachine(db, targetMachineId)
      const bodyText = JSON.stringify({ commands })
      await Promise.allSettled(
        doNames.map((doName) =>
          context.env.WS_DO.get(context.env.WS_DO.idFromName("community-machine:" + doName)).fetch(
            new Request("http://internal/forward-agent-wake-batch", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: bodyText,
            }),
          ),
        ),
      )
    }
  } catch (err) {
    context.log.warn("work_thread_bot_wake_failed", {
      channelId: params.channelId,
      messageId: params.messageId,
      err: String(err),
    })
  }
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
      if (!state) return Response.json({ ok: false, exists: false, isGitRepo: false, error: "Machine unavailable" })
      const waitPromise = new Promise<CheckCwdResult>((resolve) => {
        const timer = setTimeout(() => {
          state.pendingCwdChecks.delete(cmd.requestId)
          resolve({ ok: false, exists: false, isGitRepo: false, error: "Timed out waiting for machine" })
        }, CHECK_CWD_TIMEOUT_MS)
        state.pendingCwdChecks.set(cmd.requestId, { resolve, timer })
      })
      const receipt = forward(JSON.stringify(cmd))
      if (receipt.sent === 0) {
        const pending = state.pendingCwdChecks.get(cmd.requestId)
        if (pending) {
          clearTimeout(pending.timer)
          state.pendingCwdChecks.delete(cmd.requestId)
        }
        return Response.json({ ok: false, exists: false, isGitRepo: false, error: "Machine is offline" })
      }
      return Response.json(await waitPromise)
    }

    if (cmd.type === "work:list_dirs") {
      if (!state) return Response.json({ ok: false, baseDir: "", entries: [], error: "Machine unavailable" })
      const waitPromise = new Promise<ListDirsResult>((resolve) => {
        const timer = setTimeout(() => {
          state.pendingDirLists.delete(cmd.requestId)
          resolve({ ok: false, baseDir: "", entries: [], error: "Timed out waiting for machine" })
        }, CHECK_CWD_TIMEOUT_MS)
        state.pendingDirLists.set(cmd.requestId, { resolve, timer })
      })
      const receipt = forward(JSON.stringify(cmd))
      if (receipt.sent === 0) {
        const pending = state.pendingDirLists.get(cmd.requestId)
        if (pending) {
          clearTimeout(pending.timer)
          state.pendingDirLists.delete(cmd.requestId)
        }
        return Response.json({ ok: false, baseDir: "", entries: [], error: "Machine is offline" })
      }
      return Response.json(await waitPromise)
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
      if (cmd.skipDaemonForward) {
        if (state && !isRecentlyFinishedTurn(state, cmd.turnId)) {
          const existing = state.liveTurns.get(cmd.channelId)
          if (!existing || existing.turnId !== cmd.turnId) {
            setLiveTurn(state, {
              channelId: cmd.channelId,
              turnId: cmd.turnId,
              runtime: cmd.runtime,
              model: cmd.model,
              effort: cmd.effort,
              streamSeq: -1,
              blocks: [],
              startedAt: new Date().toISOString(),
            })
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
        setLiveTurn(state, {
          channelId: cmd.channelId,
          turnId: cmd.turnId,
          runtime: cmd.runtime,
          model: cmd.model,
          effort: cmd.effort,
          streamSeq: -1,
          blocks: [],
          startedAt: new Date().toISOString(),
        })
        setDispatchedTurn(state, cmd.channelId, {
          turnId: cmd.turnId,
          status: "running",
          sockets: getLiveMachineSockets(context),
        })
      }
      const { skipDaemonForward: _skip, ...wireCmd } = cmd
      const receipt = forward(JSON.stringify(wireCmd))
      if (receipt.sent === 0 && state) {
        state.lifecycleEpoch += 1
        bumpChannelLifecycleEpoch(state, cmd.channelId)
        const live = state.liveTurns.get(cmd.channelId)
        if (live && live.turnId === cmd.turnId) state.liveTurns.delete(cmd.channelId)
        const dispatched = state.dispatchedTurns.get(cmd.channelId)
        if (dispatched && dispatched.turnId === cmd.turnId) state.dispatchedTurns.delete(cmd.channelId)
      }
      return Response.json(receipt)
    } else if (cmd.type === "work:session_close" && state) {
      state.lifecycleEpoch += 1
      bumpChannelLifecycleEpoch(state, cmd.channelId)
      const nextCloseEpoch = (state.channelCloseEpoch.get(cmd.channelId) ?? 0) + 1
      if (!state.channelCloseEpoch.has(cmd.channelId) && state.channelCloseEpoch.size >= MAX_LIVE_TURNS_PER_MACHINE * 2) {
        const oldestKey = state.channelCloseEpoch.keys().next().value
        if (oldestKey !== undefined) state.channelCloseEpoch.delete(oldestKey)
      }
      state.channelCloseEpoch.set(cmd.channelId, nextCloseEpoch)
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
            let recovered = state.liveTurns.get(frame.channelId)
            if (!recovered || recovered.turnId !== frame.turnId) {
              recovered = {
                channelId: frame.channelId,
                turnId: frame.turnId,
                runtime: row.runtime,
                model: row.model,
                effort: row.effort,
                streamSeq: -1,
                blocks: [],
                startedAt: row.updatedAt,
              }
              setLiveTurn(state, recovered)
            }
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
        for (const item of toEmit) {
          if (
            state.offlineEpoch !== startOfflineEpoch
            || getChannelLifecycleEpoch(state, frame.channelId) !== startChannelEpoch
          ) {
            break
          }
          await notifyUserDO(context, identity.userId, {
            type: WS_EVENTS.WORK_STREAM,
            channelId: frame.channelId,
            turnId: frame.turnId,
            streamSeq: item.streamSeq,
            patch: item.patch,
          })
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
          const live = state.liveTurns.get(frame.channelId)
          if (!live || live.turnId !== frame.turnId) {
            setLiveTurn(state, {
              channelId: updated.channelId,
              turnId: frame.turnId,
              runtime: updated.runtime,
              model: frame.resolvedModel ?? updated.model,
              effort: frame.resolvedEffort ?? updated.effort,
              streamSeq: -1,
              blocks: [],
              startedAt: updated.updatedAt,
              ...(frame.sessionPhase !== undefined ? { sessionPhase: frame.sessionPhase } : {}),
              ...(frame.usage !== undefined ? { usage: frame.usage } : {}),
              ...(frame.subagents !== undefined ? { subagents: frame.subagents } : {}),
            })
          }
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
          const live = state.liveTurns.get(frame.channelId)
          if (!live || live.turnId !== frame.turnId) {
            setLiveTurn(state, {
              channelId: updated.channelId,
              turnId: frame.turnId,
              runtime: updated.runtime,
              model: updated.model,
              effort: updated.effort,
              streamSeq: -1,
              blocks: [],
              startedAt: updated.updatedAt,
              pendingInput: frame.pendingInput,
              sessionPhase: frame.pendingInput ? "waiting_input" : "running",
            })
          }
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
        await broadcastWorkThreadUpdated(context, thread.ownerUserId, thread, {
          ...(pendingInput !== undefined ? { pendingInput } : {}),
          ...(sessionPhase !== undefined ? { sessionPhase } : {}),
          ...(subagents !== undefined ? { subagents } : {}),
        })
        if (attentionChangedSet.has(thread.channelId) || thread.status === "waiting_input") {
          await emitWorkUnreadBump(context, thread.ownerUserId, thread.channelId)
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
        await broadcastWorkThreadUpdated(context, thread.ownerUserId, thread)
        if (attentionChangedSet.has(thread.channelId)) {
          await emitWorkUnreadBump(context, thread.ownerUserId, thread.channelId)
        }
      }

      // Offline delete convergence: for any daemon-reported warmChannelIds or activeTurns
      // whose work_thread_meta row no longer exists in D1, tell the daemon to close and
      // purge its local scratch directory.
      const reportedChannelIds = [
        ...new Set([
          ...(frame.warmChannelIds ?? []),
          ...frame.activeTurns.map((t) => t.channelId),
        ]),
      ]
      if (
        reportedChannelIds.length > 0
        && ws
        && ws.readyState === WebSocket.OPEN
        && typeof queries.communityWorkThread?.listExistingWorkThreadChannelIds === "function"
      ) {
        try {
          const existingIds = await queries.communityWorkThread.listExistingWorkThreadChannelIds(
            db,
            identity.machineId,
            reportedChannelIds,
          )
          for (const channelId of reportedChannelIds) {
            if (existingIds.has(channelId)) continue
            if (state) {
              bumpChannelLifecycleEpoch(state, channelId)
              state.liveTurns.delete(channelId)
              state.dispatchedTurns.delete(channelId)
            }
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "work:session_close",
                  channelId,
                  cleanupScratch: true,
                }),
              )
            }
          }
        } catch (err) {
          context.log.warn("work_reconcile_orphan_cleanup_failed", {
            machineId: identity.machineId,
            err: String(err),
          })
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

    const loadAssistantAttachments = async (
      messageId: string,
    ): Promise<CommunityMessageCreate["message"]["attachments"] | undefined> => {
      if (!frame.attachmentIds || frame.attachmentIds.length === 0) return undefined
      const rows = await queries.communityAttachment.listMessageAttachments(db, messageId)
      if (rows.length === 0) return undefined
      return rows.map((row) => ({
        id: row.id,
        name: row.filename,
        url: `/api/community/channels/${thread.channelId}/attachments/${row.id}`,
        thumbnailUrl: row.thumbnailR2Key
          ? `/api/community/channels/${thread.channelId}/attachments/${row.id}/thumbnail`
          : null,
        contentType: row.contentType ?? "application/octet-stream",
        sizeBytes: row.size ?? 0,
        width: row.width ?? null,
        height: row.height ?? null,
      }))
    }

    let persistedAssistantMsg: { id: string; seq: number; authorId: string; content: string } | null = null
    if (reconciledLocal && !reconciledLocal.alreadyPersisted) {
      if (reconciledLocal.userMessage) {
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
      }
      if (reconciledLocal.assistantMessage) {
        persistedAssistantMsg = reconciledLocal.assistantMessage
        await broadcastAssistantWorkMessage(
          context,
          identity.userId,
          thread.channelId,
          reconciledLocal.assistantMessage,
          await loadAssistantAttachments(reconciledLocal.assistantMessage.id),
        )
      }
    } else if (committed && !committed.isDuplicate && committed.message) {
      persistedAssistantMsg = committed.message
      await broadcastAssistantWorkMessage(
        context,
        identity.userId,
        thread.channelId,
        committed.message,
        await loadAssistantAttachments(committed.message.id),
      )
    }

    if (persistedAssistantMsg && frame.status === "completed") {
      await notifyWorkMentions(context, db, identity, ws, {
        channelId: thread.channelId,
        ownerUserId: thread.ownerUserId,
        messageId: persistedAssistantMsg.id,
        seq: persistedAssistantMsg.seq,
        authorId: persistedAssistantMsg.authorId,
        scanText: extractTrailingWorkTextForMentions(sanitizedBlocks, persistedAssistantMsg.content),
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
        await broadcastWorkThreadUpdated(context, identity.userId, popped.thread, { sessionPhase: "running" })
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
          }))
        } catch (err) {
          if (state) {
            state.lifecycleEpoch += 1
            bumpChannelLifecycleEpoch(state, popped.thread.channelId)
            const live = state.liveTurns.get(popped.thread.channelId)
            if (live && live.turnId === nextTurnId) state.liveTurns.delete(popped.thread.channelId)
            const dispatched = state.dispatchedTurns.get(popped.thread.channelId)
            if (dispatched && dispatched.turnId === nextTurnId) state.dispatchedTurns.delete(popped.thread.channelId)
          }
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
    for (const [reqId, pending] of state.pendingCwdChecks) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, exists: false, isGitRepo: false, error: "Machine disconnected" })
      state.pendingCwdChecks.delete(reqId)
    }
    for (const [reqId, pending] of state.pendingDirLists) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, baseDir: "", entries: [], error: "Machine disconnected" })
      state.pendingDirLists.delete(reqId)
    }
  }
}
