import { isValidCommunityUserTarget, WS_EVENTS, type HostAgentCloneSnapshot } from "@alook/shared"
import { settleInBatches } from "../settle-in-batches"
import { setBoundedMapEntry } from "./bounded-map"
import type { WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"
import { channelRoomDoName } from "./scope-room"
import { resolveWakeTypingTargets } from "./ws-actor-egress"

const BOT_WAKE_TYPING_TTL_MS = 30_000
const MAX_WAKE_TYPING_BOTS = 64
const MAX_WAKE_TYPING_CHANNELS_PER_BOT = 32

type WakeTarget = { agentId: string; channelId: string; name?: string; discriminator?: string }
type WakeRoute = { route: "channel_room" } | { route: "owner_unicast"; ownerUserId: string }
type RoutedTarget = WakeTarget & WakeRoute
type TrackedChannel = { exp: number; route: WakeRoute; wakeSeq: number }
type BotState = {
  mainWorking: boolean
  channels: Map<string, TrackedChannel>
  working: Set<string>
  known: Set<string>
}
type ReadyReconcileSnapshot = {
  maxWakeSeq: number
  running: ReadonlySet<string>
  runningMain: ReadonlySet<string> | null
  superseded?: ReadonlySet<string>
}
type DoStore = {
  bots: Map<string, BotState>
  gen: Map<string, number>
  resetGen: number
  wakeSeq: number
  lastReadyReconcile?: ReadyReconcileSnapshot
}

const wakeTypingByDo = new WeakMap<DurableObjectState, DoStore>()

function getStore(ctx: DurableObjectState): DoStore {
  let store = wakeTypingByDo.get(ctx)
  if (!store) wakeTypingByDo.set(ctx, (store = { bots: new Map(), gen: new Map(), resetGen: 0, wakeSeq: 0 }))
  return store
}

export function getWakeTypingSeq(ctx: DurableObjectState): number {
  return wakeTypingByDo.get(ctx)?.wakeSeq ?? 0
}

function ensureBot(store: DoStore, agentId: string): BotState {
  let state = store.bots.get(agentId)
  if (!state) {
    state = { mainWorking: false, channels: new Map(), working: new Set(), known: new Set() }
    setBoundedMapEntry(store.bots, agentId, state, MAX_WAKE_TYPING_BOTS)
  }
  return state
}

function pruneExpired(channels: Map<string, TrackedChannel>, nowMs: number): void {
  for (const [ch, entry] of channels) if (entry.exp <= nowMs) channels.delete(ch)
}

const isTracked = (ctx: DurableObjectState, agentId: string, channelId: string): boolean =>
  Boolean(wakeTypingByDo.get(ctx)?.bots.get(agentId)?.channels.has(channelId))

async function deliverWakeTyping(
  context: WsDurableContext, routed: readonly RoutedTarget[], kind: "start" | "stop",
): Promise<void> {
  const chains = context.typingFanoutChains
  await settleInBatches(routed, async (t) => {
    const event = kind === "start"
      ? {
          type: WS_EVENTS.TYPING_START, channelId: t.channelId, userId: t.agentId, ttlMs: BOT_WAKE_TYPING_TTL_MS,
          ...(t.name ? { name: t.name } : {}), ...(t.discriminator ? { discriminator: t.discriminator } : {}),
        }
      : { type: WS_EVENTS.TYPING_STOP, channelId: t.channelId, userId: t.agentId }
    const send = () => {
      const tracked = isTracked(context.ctx, t.agentId, t.channelId)
      if (kind === "start" ? !tracked : tracked) return Promise.resolve()
      const post = t.route === "channel_room"
        ? context.env.WS_DO.get(context.env.WS_DO.idFromName(channelRoomDoName(t.channelId))).fetch(
            new Request("http://internal/room/typing", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ senderUserId: t.agentId, event }),
            }),
          ).then((resp) => resp.body?.cancel?.().catch?.(() => { }))
        : notifyUserDO(context, t.ownerUserId, event)
      return post.then(() => { }, () => { })
    }
    const key = `${t.channelId}\u0000${t.agentId}`
    const next = (chains.get(key) ?? Promise.resolve()).then(send, send)
    chains.set(key, next)
    try {
      await next
    } finally {
      if (chains.get(key) === next) chains.delete(key)
    }
  }, context.subrequestBatchSize)
}

async function emitStop(context: WsDurableContext, targets: readonly RoutedTarget[]): Promise<void> {
  if (targets.length === 0) return
  const pending = targets.filter((t) => !isTracked(context.ctx, t.agentId, t.channelId))
  if (pending.length > 0) await deliverWakeTyping(context, pending, "stop")
}

export async function clearWakeTypingState(
  context: WsDurableContext, botId?: string, options?: { emitStop?: boolean },
): Promise<void> {
  const store = wakeTypingByDo.get(context.ctx)
  if (!store) return
  const entries: Array<[string, BotState]> = botId === undefined
    ? [...store.bots.entries()]
    : store.bots.has(botId) ? [[botId, store.bots.get(botId)!]] : []
  if (botId !== undefined) {
    setBoundedMapEntry(store.gen, botId, (store.gen.get(botId) ?? 0) + 1, MAX_WAKE_TYPING_BOTS)
    store.bots.delete(botId)
  } else {
    store.resetGen += 1
    store.bots.clear()
    store.gen.clear()
    store.lastReadyReconcile = undefined
  }
  if (!options?.emitStop || entries.length === 0) return
  const nowMs = Date.now()
  const toStop: RoutedTarget[] = entries.flatMap(([agentId, state]) => {
    pruneExpired(state.channels, nowMs)
    return [...state.channels.entries()].map(([channelId, entry]) => ({ agentId, channelId, ...entry.route }))
  })
  await emitStop(context, toStop)
}

export async function reconcileWakeTypingFromReady(
  context: WsDurableContext,
  input: {
    runningAgents: readonly string[]
    runningMainAgents?: readonly string[]
    supersededBotIds?: ReadonlySet<string>
    maxWakeSeq?: number
    nowMs?: number
  },
): Promise<void> {
  const store = input.maxWakeSeq !== undefined ? getStore(context.ctx) : wakeTypingByDo.get(context.ctx)
  if (!store) return
  const runningSet = new Set(input.runningAgents)
  const runningMainSet = input.runningMainAgents !== undefined ? new Set(input.runningMainAgents) : null
  if (
    input.maxWakeSeq !== undefined
    && (!store.lastReadyReconcile || input.maxWakeSeq >= store.lastReadyReconcile.maxWakeSeq)
  ) {
    store.lastReadyReconcile = {
      maxWakeSeq: input.maxWakeSeq,
      running: runningSet,
      runningMain: runningMainSet,
      ...(input.supersededBotIds?.size ? { superseded: new Set(input.supersededBotIds) } : {}),
    }
  }
  if (store.bots.size === 0) return
  const nowMs = input.nowMs ?? Date.now()
  const canReconcile = (entry: TrackedChannel): boolean =>
    input.maxWakeSeq === undefined || entry.wakeSeq <= input.maxWakeSeq
  const toStop: RoutedTarget[] = []
  for (const [agentId, state] of [...store.bots.entries()]) {
    if (input.supersededBotIds?.has(agentId)) continue
    pruneExpired(state.channels, nowMs)
    if (!runningSet.has(agentId)) {
      for (const [channelId, entry] of [...state.channels.entries()]) {
        if (canReconcile(entry) && state.channels.delete(channelId)) {
          toStop.push({ agentId, channelId, ...entry.route })
        }
      }
      state.mainWorking = false
      state.working.clear()
      state.known.clear()
      if (state.channels.size === 0) store.bots.delete(agentId)
      continue
    }
    if (runningMainSet !== null && !runningMainSet.has(agentId)) {
      state.mainWorking = false
      for (const [channelId, entry] of [...state.channels.entries()]) {
        if (!state.known.has(channelId) && canReconcile(entry) && state.channels.delete(channelId)) {
          toStop.push({ agentId, channelId, ...entry.route })
        }
      }
      if (state.channels.size === 0 && state.known.size === 0) store.bots.delete(agentId)
    }
  }
  await emitStop(context, toStop)
}

export async function reconcileWakeTypingOnActivity(
  context: WsDurableContext,
  input: {
    agentId: string; aggregateState: "idle" | "starting" | "running" | "stopping"
    mainWorking: boolean; clones?: readonly HostAgentCloneSnapshot[]; nowMs?: number
  },
): Promise<void> {
  const nowMs = input.nowMs ?? Date.now()
  const store = getStore(context.ctx)
  setBoundedMapEntry(store.gen, input.agentId, (store.gen.get(input.agentId) ?? 0) + 1, MAX_WAKE_TYPING_BOTS)
  let state = store.bots.get(input.agentId)
  const prevMain = state?.mainWorking ?? false
  const prevWorking = state?.working
  const prevKnown = state?.known
  const nextKnown = input.clones !== undefined ? new Set<string>() : (prevKnown ?? new Set<string>())
  const keepWorking = input.aggregateState !== "idle" && input.aggregateState !== "stopping"
  const nextWorking = input.clones !== undefined
    ? new Set<string>()
    : (keepWorking && prevWorking ? prevWorking : new Set<string>())
  if (input.clones !== undefined) {
    for (const c of input.clones) {
      const ch = c.channelId?.trim()
      if (!ch) continue
      nextKnown.add(ch)
      if (c.status === "working") nextWorking.add(ch)
    }
  }
  if (!state) {
    if (!input.mainWorking && nextKnown.size === 0) return
    state = ensureBot(store, input.agentId)
  }
  pruneExpired(state.channels, nowMs)
  const toStop: RoutedTarget[] = []
  const stopChannel = (ch: string) => {
    const entry = state!.channels.get(ch)
    if (entry && state!.channels.delete(ch)) toStop.push({ agentId: input.agentId, channelId: ch, ...entry.route })
  }
  for (const ch of prevWorking ?? []) if (!nextWorking.has(ch)) stopChannel(ch)
  if (prevMain && !input.mainWorking) {
    for (const ch of [...state.channels.keys()]) {
      if (!nextKnown.has(ch) && !prevKnown?.has(ch)) stopChannel(ch)
    }
  }
  for (const ch of input.clones !== undefined && prevKnown ? prevKnown : []) {
    if (!nextKnown.has(ch)) stopChannel(ch)
  }
  state.mainWorking = input.mainWorking
  state.working = nextWorking
  state.known = nextKnown
  if (state.channels.size === 0 && !state.mainWorking && state.known.size === 0) store.bots.delete(input.agentId)
  await emitStop(context, toStop)
}

export async function broadcastWakeTyping(context: WsDurableContext, commands: readonly unknown[]): Promise<void> {
  const dedup = new Map<string, WakeTarget>()
  const store = getStore(context.ctx)
  const startResetGen = store.resetGen
  const startGen = new Map<string, number>()
  for (const raw of commands) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const cmd = raw as Record<string, unknown>
    const notice = cmd.unreadNotice as Record<string, unknown> | undefined
    if (
      cmd.type !== "agent:wake" || !isValidCommunityUserTarget(cmd.agentId)
      || typeof notice?.channelId !== "string" || !notice.channelId
    ) continue
    const cfg = cmd.config && typeof cmd.config === "object" ? cmd.config as Record<string, unknown> : null
    const name = typeof cfg?.agentName === "string" ? cfg.agentName.trim() || undefined : undefined
    const handle = typeof cfg?.agentHandle === "string" ? cfg.agentHandle : ""
    const hash = handle.lastIndexOf("#")
    const discriminator = hash >= 0 ? handle.slice(hash + 1).trim() || undefined : undefined
    if (!startGen.has(cmd.agentId)) startGen.set(cmd.agentId, store.gen.get(cmd.agentId) ?? 0)
    dedup.set(`${cmd.agentId}\u0000${notice.channelId}`, {
      agentId: cmd.agentId, channelId: notice.channelId,
      ...(name ? { name } : {}), ...(discriminator ? { discriminator } : {}),
    })
  }
  if (dedup.size === 0) return
  const wakeSeq = ++store.wakeSeq
  const routed = await resolveWakeTypingTargets(context, [...dedup.values()])
  const nowMs = Date.now()
  const active = routed.filter((t) => {
    const s = store.bots.get(t.agentId)
    const rec = store.lastReadyReconcile
    if (
      rec
      && wakeSeq <= rec.maxWakeSeq
      && !rec.superseded?.has(t.agentId)
      && (
        !rec.running.has(t.agentId)
        || (rec.runningMain !== null && !rec.runningMain.has(t.agentId) && !s?.known.has(t.channelId))
      )
    ) {
      return false
    }
    if (store.resetGen === startResetGen && (store.gen.get(t.agentId) ?? 0) === (startGen.get(t.agentId) ?? 0)) {
      return true
    }
    return s !== undefined && (s.known.has(t.channelId) ? s.working.has(t.channelId) : s.mainWorking)
  })
  if (active.length === 0) return
  for (const t of active) {
    const state = ensureBot(store, t.agentId)
    pruneExpired(state.channels, nowMs)
    const route: WakeRoute = t.route === "channel_room"
      ? { route: "channel_room" }
      : { route: "owner_unicast", ownerUserId: t.ownerUserId }
    setBoundedMapEntry(
      state.channels,
      t.channelId,
      { exp: nowMs + BOT_WAKE_TYPING_TTL_MS, route, wakeSeq },
      MAX_WAKE_TYPING_CHANNELS_PER_BOT,
    )
  }
  await deliverWakeTyping(context, active, "start")
}
