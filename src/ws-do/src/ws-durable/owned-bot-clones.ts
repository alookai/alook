import {
  BotCloneSummarySchema,
  MAX_AGENT_CLONE_SNAPSHOTS,
  type AgentActivityState,
  type BotCloneSummary,
} from "@alook/shared"
import { setBoundedMapEntry } from "./bounded-map"
import { MAX_OWNED_BOT_CLONES_ENTRIES, type WsDurableContext } from "./internal"

export const OWNED_BOT_CLONES_KEY = "owned-bot-clones"
const OWNED_BOT_ACTIVITY_KEY = "owned-bot-activity"

const VALID_ACTIVITY_STATES = new Set<AgentActivityState>(["idle", "starting", "running", "stopping"])

export function isValidAgentActivityState(value: unknown): value is AgentActivityState {
  return typeof value === "string" && VALID_ACTIVITY_STATES.has(value as AgentActivityState)
}

export type OwnedBotRuntimeEntry = {
  activityState?: AgentActivityState
  workingClones: number
  totalClones: number
}

export type OwnedBotClonesState = {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  byBotId: Map<string, readonly BotCloneSummary[]>
  activityByBotId: Map<string, AgentActivityState>
}

export function createOwnedBotClonesState(): OwnedBotClonesState {
  return { hydrated: false, hydratePromise: null, byBotId: new Map(), activityByBotId: new Map() }
}

function parseOwnedBotClonesRecord(raw: unknown): Array<[string, readonly BotCloneSummary[]]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return []
  const entries: Array<[string, readonly BotCloneSummary[]]> = []
  for (const [botId, rawClones] of Object.entries(raw as Record<string, unknown>)) {
    if (!botId || !Array.isArray(rawClones) || rawClones.length === 0) continue
    const parsedClones: BotCloneSummary[] = []
    for (const item of rawClones) {
      const parsed = BotCloneSummarySchema.safeParse(item)
      if (parsed.success) {
        parsedClones.push(parsed.data)
        if (parsedClones.length >= MAX_AGENT_CLONE_SNAPSHOTS) break
      }
    }
    if (parsedClones.length > 0) entries.push([botId, parsedClones])
  }
  return entries
}

function parseOwnedBotActivityRecord(raw: unknown): Array<[string, AgentActivityState]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return []
  return Object.entries(raw as Record<string, unknown>).filter(
    (entry): entry is [string, AgentActivityState] => Boolean(entry[0]) && isValidAgentActivityState(entry[1]),
  )
}

export async function ensureOwnedBotClonesHydrated(context: WsDurableContext): Promise<OwnedBotClonesState | null> {
  const state = context.ownedBotClones
  if (!state) return null
  if (state.hydrated) return state
  if (!state.hydratePromise) {
    state.hydratePromise = (async () => {
      const storage = context.ctx.storage
      if (storage?.get) {
        const [storedClones, storedActivity] = await Promise.all([
          storage.get<Record<string, unknown>>(OWNED_BOT_CLONES_KEY),
          storage.get<Record<string, unknown>>(OWNED_BOT_ACTIVITY_KEY),
        ])
        for (const [botId, clones] of parseOwnedBotClonesRecord(storedClones)) {
          if (!state.byBotId.has(botId)) setBoundedMapEntry(state.byBotId, botId, clones, MAX_OWNED_BOT_CLONES_ENTRIES)
        }
        for (const [botId, activity] of parseOwnedBotActivityRecord(storedActivity)) {
          if (!state.activityByBotId.has(botId)) setBoundedMapEntry(state.activityByBotId, botId, activity, MAX_OWNED_BOT_CLONES_ENTRIES)
        }
      }
      state.hydrated = true
    })().finally(() => {
      state.hydratePromise = null
    })
  }
  await state.hydratePromise
  return state
}

async function persistOwnedBotMap(
  context: WsDurableContext,
  key: string,
  map: Map<string, unknown>,
  logEvent: string,
): Promise<void> {
  const storage = context.ctx.storage
  if (!storage?.put) return
  try {
    if (map.size === 0 && storage.delete) {
      await storage.delete(key)
      return
    }
    await storage.put(key, Object.fromEntries(map))
  } catch (err) {
    context.log.warn(logEvent, { err: String(err) })
  }
}

export async function persistOwnedBotClones(context: WsDurableContext, state: OwnedBotClonesState): Promise<void> {
  await persistOwnedBotMap(context, OWNED_BOT_CLONES_KEY, state.byBotId, "owned_bot_clones_persist_failed")
}

export async function persistOwnedBotActivity(context: WsDurableContext, state: OwnedBotClonesState): Promise<void> {
  await persistOwnedBotMap(context, OWNED_BOT_ACTIVITY_KEY, state.activityByBotId, "owned_bot_activity_persist_failed")
}

export async function clearOwnedBotActivityInUserDo(
  context: WsDurableContext,
  ownerUserId: string,
  botIds: readonly string[],
): Promise<void> {
  if (!ownerUserId || botIds.length === 0) return
  try {
    const userStub = context.env.WS_DO.get(context.env.WS_DO.idFromName("user:" + ownerUserId))
    const resp = await userStub.fetch(new Request("http://internal/owned-bot-activity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botIds: [...botIds], state: null }),
    }))
    void resp.body?.cancel()
  } catch (err) {
    context.log.warn("owned_bot_activity_clear_failed", { ownerUserId, err: String(err) })
  }
}

export function summarizeOwnedBotRuntime(state: OwnedBotClonesState): Record<string, OwnedBotRuntimeEntry> {
  const out: Record<string, OwnedBotRuntimeEntry> = {}
  for (const botId of new Set([...state.byBotId.keys(), ...state.activityByBotId.keys()])) {
    const clones = state.byBotId.get(botId) ?? []
    const activityState = state.activityByBotId.get(botId)
    const workingClones = clones.reduce((n, clone) => n + (clone.status === "working" ? 1 : 0), 0)
    out[botId] = { ...(activityState ? { activityState } : {}), workingClones, totalClones: clones.length }
  }
  return out
}
