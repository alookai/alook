import { createStore } from "@tanstack/store"
import { scheduleBlobUrlRevoke } from "@/lib/community/media/blob-url-lease"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"
import {
  getOutboxRetryPayload,
  reduceMessageOverlay,
  type MessageOverlayEvent,
  type MessageOverlayIds,
  emptyMessageOverlay,
  type MessageStreamScope,
  type NewOutboxIntent,
  type OutboxRetryPayload,
  type CanonicalMessage,
} from "@/lib/community/messages/message-stream"

type ScopeEntry = { scope: MessageStreamScope; state: MessageOverlayIds }

type MessageStreamStoreState = {
  entries: ReadonlyMap<string, ScopeEntry>
  nextOrdinal: number
  accept: (scope: MessageStreamScope, intent: Omit<NewOutboxIntent, "localOrdinal">) => boolean
  dispatch: (scope: MessageStreamScope, event: MessageOverlayEvent) => void
  getRetryPayload: (scope: MessageStreamScope, nonce: string) => OutboxRetryPayload | undefined
  removeScope: (scope: MessageStreamScope) => void
  removeServer: (serverId: string) => void
  resetAll: () => void
}
export const EMPTY_STORED = emptyMessageOverlay()

export function messageScopeKey(scope: Pick<MessageStreamScope, "kind" | "id">): string {
  return `${scope.kind}:${scope.id}`
}

function executeEffects(effects: ReturnType<typeof reduceMessageOverlay>["effects"]): void {
  for (const effect of effects) scheduleBlobUrlRevoke(effect.url)
}

export function createMessageStreamStore(readMessages: () => Pick<ReadonlyMap<string, CanonicalMessage>, "get"> = () => new Map()) {
  return createStore({ entries: new Map<string, ScopeEntry>() as ReadonlyMap<string, ScopeEntry>, nextOrdinal: 1 }, ({ setState, get }): Omit<MessageStreamStoreState, "entries" | "nextOrdinal"> => ({

  accept: (scope, intent) => {
    const key = messageScopeKey(scope)
    const current = get()
    const overlay = current.entries.get(key)?.state ?? EMPTY_STORED
    if (overlay.outboxByNonce.has(intent.nonce)) return false
    const transition = reduceMessageOverlay(overlay, {
      type: "submit",
      intent: { ...intent, localOrdinal: current.nextOrdinal },
    })
    const entries = new Map(current.entries)
    entries.set(key, { scope, state: transition.state })
    setState((state) => ({ ...state, ...{ entries, nextOrdinal: current.nextOrdinal + 1 } }))
    executeEffects(transition.effects)
    notifyAutoReloadBlockerChanged()
    return true
  },

  dispatch: (scope, event) => {
    const key = messageScopeKey(scope)
    const current = get()
    const overlay = current.entries.get(key)?.state ?? EMPTY_STORED
    const applied = event.type === "postAck" ? { type: "wsMessage" as const, message: { ...event.message, clientNonce: event.nonce } } : event
    const transition = reduceMessageOverlay(overlay, applied, readMessages())
    if (transition.state !== overlay) {
      const outboxChanged = transition.state.outboxByNonce !== overlay.outboxByNonce
      const entries = new Map(current.entries)
      if (transition.state.liveIds.length === 0 && transition.state.outboxByNonce.size === 0) {
        entries.delete(key)
      } else {
        entries.set(key, { scope, state: transition.state })
      }
      setState((state) => ({ ...state, ...{ entries } }))
      if (outboxChanged) notifyAutoReloadBlockerChanged()
    }
    executeEffects(transition.effects)
  },

  getRetryPayload: (scope, nonce) => {
    const entry = get().entries.get(messageScopeKey(scope))
    return entry ? getOutboxRetryPayload(entry.state, nonce) : undefined
  },

  removeScope: (scope) => {
    const key = messageScopeKey(scope)
    const current = get()
    const entry = current.entries.get(key)
    if (!entry) return
    const hadOutbox = entry.state.outboxByNonce.size > 0
    const transition = reduceMessageOverlay(entry.state, { type: "clear" })
    const entries = new Map(current.entries)
    entries.delete(key)
    setState((state) => ({ ...state, ...{ entries } }))
    if (hadOutbox) notifyAutoReloadBlockerChanged()
    executeEffects(transition.effects)
  },

  removeServer: (serverId) => {
    const current = get()
    const entries = new Map(current.entries)
    const effects: ReturnType<typeof reduceMessageOverlay>["effects"] = []
    let changed = false
    let hadOutbox = false
    for (const [key, entry] of current.entries) {
      if (entry.scope.kind !== "channel" || entry.scope.serverId !== serverId) continue
      if (entry.state.outboxByNonce.size > 0) hadOutbox = true
      effects.push(...reduceMessageOverlay(entry.state, { type: "clear" }).effects)
      entries.delete(key)
      changed = true
    }
    if (changed) setState((state) => ({ ...state, ...{ entries } }))
    if (hadOutbox) notifyAutoReloadBlockerChanged()
    executeEffects(effects)
  },

  resetAll: () => {
    const current = get()
    let hadOutbox = false
    for (const entry of current.entries.values()) {
      if (entry.state.outboxByNonce.size > 0) { hadOutbox = true; break }
    }
    const effects = [...current.entries.values()].flatMap((entry) =>
      reduceMessageOverlay(entry.state, { type: "clear" }).effects)
    setState((state) => ({ ...state, ...{ entries: new Map(), nextOrdinal: 1 } }))
    if (hadOutbox) notifyAutoReloadBlockerChanged()
    executeEffects(effects)
  },
  }))
}
