import {
  WORK_COMMAND_MAX_BYTES,
  WORK_STREAM_PATCH_MAX_BYTES,
  WS_EVENTS,
  WorkHostCommandSchema,
  WorkUplinkFrameSchema,
  applyWorkStreamPatch,
  clampWorkTurnEmbed,
  createDb,
  encodeCommunityBrowserEvent,
  queries,
  truncateUtf8,
  utf8ByteLength,
  type CommunityMessageCreate,
  type WorkLiveTurnSnapshot,
  type WorkTurnEmbed,
} from "@alook/shared"
import { readBoundedJsonRequest } from "../community-browser-event-ingress"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

const MAX_LIVE_TURNS_PER_MACHINE = 64
const CHECK_CWD_TIMEOUT_MS = 10_000

export type CheckCwdResult = {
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

export interface WorkMachineState {
  liveTurns: Map<string, WorkLiveTurnSnapshot>
  pendingCwdChecks: Map<string, PendingCwdCheck>
  /** Monotonic counter bumped on every live-turn lifecycle transition (send/done/close/offline). */
  lifecycleEpoch: number
}

export function createWorkMachineState(): WorkMachineState {
  return {
    liveTurns: new Map(),
    pendingCwdChecks: new Map(),
    lifecycleEpoch: 0,
  }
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

    if (cmd.type === "work:send" && state) {
      state.lifecycleEpoch += 1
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
    } else if (cmd.type === "work:session_close" && state) {
      state.lifecycleEpoch += 1
      state.liveTurns.delete(cmd.channelId)
    }

    const receipt = forward(JSON.stringify(cmd))
    if (cmd.type === "work:send" && receipt.sent === 0 && state) {
      state.lifecycleEpoch += 1
      state.liveTurns.delete(cmd.channelId)
    }
    return Response.json(receipt)
  }

  return null
}

function isWorkUplinkType(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false
  const t = (parsed as { type?: unknown }).type
  return t === "work:session" || t === "work:stream" || t === "work:turn_done" || t === "work:check_cwd_result"
}

export async function handleWorkUplinkFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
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

  if (frame.type === "work:stream") {
    if (utf8ByteLength(JSON.stringify(frame.patch)) > WORK_STREAM_PATCH_MAX_BYTES) {
      context.log.warn("dropped oversized work:stream patch", { machineId: identity.machineId, channelId: frame.channelId })
      return true
    }
    if (!state) return true
    let existing = state.liveTurns.get(frame.channelId)
    if (!existing || existing.turnId !== frame.turnId) {
      const startEpoch = state.lifecycleEpoch
      // Cold-start / DO-eviction recovery: verify against D1 that this machine owns the active turn.
      const db = createDb(context.env.DB)
      const row = await queries.communityWorkThread.getWorkThreadByChannelId(db, frame.channelId)
      if (!row || row.ownerUserId !== identity.userId || row.machineId !== identity.machineId || row.activeTurnId !== frame.turnId) {
        return true
      }
      // Drop if any turn lifecycle event (send/done/close/offline) occurred while the D1 read was in flight.
      if (state.lifecycleEpoch !== startEpoch) return true
      const current = state.liveTurns.get(frame.channelId)
      if (current && current.turnId === frame.turnId) {
        existing = current
      } else {
        existing = {
          channelId: frame.channelId,
          turnId: frame.turnId,
          runtime: row.runtime,
          model: row.model,
          effort: row.effort,
          streamSeq: -1,
          blocks: [],
          startedAt: row.updatedAt,
        }
        setLiveTurn(state, existing)
      }
    }
    if (frame.streamSeq <= existing.streamSeq) return true
    existing.streamSeq = frame.streamSeq
    const nextBlocks = applyWorkStreamPatch(existing.blocks, frame.patch)
    // Cap accumulated live-turn memory in DO to <= 64 KiB.
    if (utf8ByteLength(JSON.stringify(nextBlocks)) <= 65_536) {
      existing.blocks = nextBlocks
    }
    await notifyUserDO(context, identity.userId, {
      type: WS_EVENTS.WORK_STREAM,
      channelId: frame.channelId,
      turnId: frame.turnId,
      streamSeq: frame.streamSeq,
      patch: frame.patch,
    })
    return true
  }

  const db = createDb(context.env.DB)

  if (frame.type === "work:session") {
    if (state) {
      const live = state.liveTurns.get(frame.channelId)
      if (live && live.turnId === frame.turnId) {
        if (frame.resolvedModel !== undefined) live.model = frame.resolvedModel
        if (frame.resolvedEffort !== undefined) live.effort = frame.resolvedEffort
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
    })
    if (updated) {
      await notifyUserDO(context, identity.userId, {
        type: WS_EVENTS.WORK_THREAD_UPDATED,
        channelId: updated.channelId,
        thread: queries.communityWorkThread.toWorkThreadSummary(updated),
      })
    }
    return true
  }

  // work:turn_done — bump lifecycleEpoch synchronously so in-flight work:stream recovery cannot resurrect liveTurns.
  if (state) {
    state.lifecycleEpoch += 1
    const live = state.liveTurns.get(frame.channelId)
    if (live && live.turnId === frame.turnId) state.liveTurns.delete(frame.channelId)
  }
  const committed = await queries.communityWorkThread.completeWorkTurn(db, {
    channelId: frame.channelId,
    machineId: identity.machineId,
    turnId: frame.turnId,
    status: frame.status,
    blocks: frame.blocks,
    finalText: frame.finalText,
    resolvedModel: frame.resolvedModel,
    resolvedEffort: frame.resolvedEffort,
    gitBranch: frame.gitBranch,
    externalSessionId: frame.externalSessionId,
    error: frame.error,
  })
  if (state) {
    const liveAfter = state.liveTurns.get(frame.channelId)
    if (liveAfter && liveAfter.turnId === frame.turnId) state.liveTurns.delete(frame.channelId)
  }
  if (!committed) return true

  if (!committed.isDuplicate && committed.message.authorProfile) {
    const profile = committed.message.authorProfile.resourceProfile
    let parsedEmbeds: unknown[] | undefined
    if (committed.message.embeds) {
      try {
        const raw = JSON.parse(committed.message.embeds) as unknown
        if (Array.isArray(raw)) parsedEmbeds = raw
      } catch { /* ignore malformed */ }
    }
    const buildMessageCreate = (content: string, embeds?: unknown[]): CommunityMessageCreate => ({
      type: WS_EVENTS.MESSAGE_CREATE,
      channelId: committed.thread.channelId,
      message: {
        id: committed.message.id,
        channelId: committed.thread.channelId,
        seq: committed.message.seq,
        authorId: committed.message.authorId,
        authorName: profile.name,
        authorAvatar: profile.avatar,
        authorAvatarVersion: profile.avatarVersion,
        createdAt: committed.message.createdAt,
        type: "chat",
        content,
        replyToId: null,
        clientNonce: null,
        attachments: [],
        ...(embeds ? { embeds } : {}),
      },
      profiles: [profile],
    })
    const primaryEmbed = parsedEmbeds?.[0] && typeof parsedEmbeds[0] === "object"
      ? (parsedEmbeds[0] as WorkTurnEmbed)
      : undefined
    const slimEmbed = primaryEmbed ? clampWorkTurnEmbed(primaryEmbed, 8_192) : undefined
    const minimalEmbed: WorkTurnEmbed | undefined = primaryEmbed
      ? clampWorkTurnEmbed({ ...primaryEmbed, blocks: [] }, 1_024)
      : undefined
    let msgEvent = buildMessageCreate(committed.message.content, parsedEmbeds)
    if (!encodeCommunityBrowserEvent(msgEvent).ok && slimEmbed) {
      // Fit within 64 KiB browser WS frame by compacting tool previews in the live push (full embed remains in D1).
      msgEvent = buildMessageCreate(committed.message.content, [slimEmbed])
    }
    if (!encodeCommunityBrowserEvent(msgEvent).ok) {
      // Multi-byte or heavily escaped finalText can exceed 64 KiB: preserve the work_turn discriminator
      // embed while trimming the live WS content preview (full content + embed stay intact in D1).
      const preservedEmbeds = minimalEmbed ? [minimalEmbed] : undefined
      for (const byteBudget of [32_000, 12_000, 4_000, 512]) {
        const preview = truncateUtf8(committed.message.content, byteBudget)
        msgEvent = buildMessageCreate(preview, preservedEmbeds)
        if (encodeCommunityBrowserEvent(msgEvent).ok) break
      }
    }
    if (encodeCommunityBrowserEvent(msgEvent).ok) {
      await notifyUserDO(context, identity.userId, msgEvent)
    }
  }

  await notifyUserDO(context, identity.userId, {
    type: WS_EVENTS.WORK_THREAD_UPDATED,
    channelId: committed.thread.channelId,
    thread: queries.communityWorkThread.toWorkThreadSummary(committed.thread),
  })
  return true
}

export async function clearWorkStateOnMachineOffline(
  context: WsDurableContext,
  identity: CommunityMachineIdentity,
): Promise<void> {
  const state = getWorkState(context)
  if (state) {
    state.lifecycleEpoch += 1
    state.liveTurns.clear()
    for (const [reqId, pending] of state.pendingCwdChecks) {
      clearTimeout(pending.timer)
      pending.resolve({ ok: false, exists: false, isGitRepo: false, error: "Machine disconnected" })
      state.pendingCwdChecks.delete(reqId)
    }
  }
  try {
    const db = createDb(context.env.DB)
    const interrupted = await queries.communityWorkThread.interruptRunningWorkThreadsForMachine(
      db,
      identity.machineId,
      "Machine disconnected",
    )
    for (const item of interrupted) {
      const thread = await queries.communityWorkThread.getWorkThreadForOwner(db, item.ownerUserId, item.channelId)
      if (thread) {
        await notifyUserDO(context, item.ownerUserId, {
          type: WS_EVENTS.WORK_THREAD_UPDATED,
          channelId: thread.channelId,
          thread: queries.communityWorkThread.toWorkThreadSummary(thread),
        })
      }
    }
  } catch (err) {
    context.log.warn("work thread offline cleanup failed", { machineId: identity.machineId, err: String(err) })
  }
}
