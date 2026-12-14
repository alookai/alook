import { BotCloneSummarySchema, MAX_AGENT_CLONE_SNAPSHOTS, type BotCloneSummary } from "@alook/shared"
import { setBoundedMapEntry } from "./bounded-map"
import { MAX_OWNED_BOT_CLONES_ENTRIES, type WsDurableContext } from "./internal"

export const OWNED_BOT_CLONES_KEY = "owned-bot-clones"

export type OwnedBotClonesState = {
  hydrated: boolean
  hydratePromise: Promise<void> | null
  byBotId: Map<string, readonly BotCloneSummary[]>
}

export function createOwnedBotClonesState(): OwnedBotClonesState {
  return {
    hydrated: false,
    hydratePromise: null,
    byBotId: new Map(),
  }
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
    if (parsedClones.length > 0) {
      entries.push([botId, parsedClones])
    }
  }
  return entries
}

export async function ensureOwnedBotClonesHydrated(
  context: WsDurableContext,
): Promise<OwnedBotClonesState | null> {
  const state = context.ownedBotClones
  if (!state) return null
  if (state.hydrated) return state
  if (!state.hydratePromise) {
    state.hydratePromise = (async () => {
      const storage = context.ctx.storage
      if (storage?.get) {
        const stored = await storage.get<Record<string, unknown>>(OWNED_BOT_CLONES_KEY)
        for (const [botId, clones] of parseOwnedBotClonesRecord(stored)) {
          if (!state.byBotId.has(botId)) {
            setBoundedMapEntry(state.byBotId, botId, clones, MAX_OWNED_BOT_CLONES_ENTRIES)
          }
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

export async function persistOwnedBotClones(
  context: WsDurableContext,
  state: OwnedBotClonesState,
): Promise<void> {
  const storage = context.ctx.storage
  if (!storage?.put) return
  try {
    if (state.byBotId.size === 0 && storage.delete) {
      await storage.delete(OWNED_BOT_CLONES_KEY)
      return
    }
    await storage.put(OWNED_BOT_CLONES_KEY, Object.fromEntries(state.byBotId))
  } catch (err) {
    context.log.warn("owned_bot_clones_persist_failed", { err: String(err) })
  }
}
