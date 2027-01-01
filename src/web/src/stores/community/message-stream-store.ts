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
  type OutboxIntent,
  type OutboxRetryPayload,
  type CanonicalMessage,
} from "@/lib/community/messages/message-stream"

type MessageOutboxPersistence = {
  save: (scope: MessageStreamScope, intent: OutboxIntent, writeBlobs: boolean) => void
  remove: (channelId: string, nonce: string) => void
}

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

export function createMessageStreamStore(
  readMessages: () => Pick<ReadonlyMap<string, CanonicalMessage>, "get"> = () => new Map(),
  persistence?: MessageOutboxPersistence,
) {
  return createStore(
    { entries: new Map<string, ScopeEntry>() as ReadonlyMap<string, ScopeEntry>, nextOrdinal: 1 },
    ({ setState, get }): Omit<MessageStreamStoreState, "entries" | "nextOrdinal"> => ({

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
    const saved = transition.state.outboxByNonce.get(intent.nonce)
    if (saved) persistence?.save(scope, saved, true)
    notifyAutoReloadBlockerChanged()
    return true
  },

  dispatch: (scope, event) => {
    const key = messageScopeKey(scope)
    const current = get()
    const overlay = current.entries.get(key)?.state ?? EMPTY_STORED
    const applied = event.type === "postAck"
      ? { type: "wsMessage" as const, message: { ...event.message, clientNonce: event.nonce } }
      : event
    const transition = reduceMessageOverlay(overlay, applied, readMessages())
    if (transition.state !== overlay) {
      const outboxChanged = transition.state.outboxByNonce !== overlay.outboxByNonce
      const entries = new Map(current.entries)
      if (transition.state.liveIds.length === 0 && transition.state.outboxByNonce.size === 0) {
        entries.delete(key)
      } else {
        entries.set(key, { scope, state: transition.state })
      }
      const nextOrdinal = event.type === "hydrateFailed"
        ? Math.max(current.nextOrdinal, event.intent.localOrdinal + 1)
        : current.nextOrdinal
      setState((state) => ({ ...state, entries, nextOrdinal }))
      if (outboxChanged) {
        if (persistence && event.type !== "hydrateFailed") {
          for (const nonce of overlay.outboxByNonce.keys()) {
            if (!transition.state.outboxByNonce.has(nonce)) persistence.remove(scope.id, nonce)
          }
          const resetUploads = event.type === "postFail" && event.resetUploads === true
          if (event.type === "uploadFileSettled" || event.type === "uploadSettled" || resetUploads) {
            for (const [nonce, nextIntent] of transition.state.outboxByNonce) {
              if (overlay.outboxByNonce.get(nonce) !== nextIntent) persistence.save(scope, nextIntent, resetUploads)
            }
          }
        }
        notifyAutoReloadBlockerChanged()
      }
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
    const removedNonces = [...entry.state.outboxByNonce.keys()]
    const transition = reduceMessageOverlay(entry.state, { type: "clear" })
    const entries = new Map(current.entries)
    entries.delete(key)
    setState((state) => ({ ...state, ...{ entries } }))
    if (persistence) {
      for (const nonce of removedNonces) persistence.remove(scope.id, nonce)
    }
    if (hadOutbox) notifyAutoReloadBlockerChanged()
    executeEffects(transition.effects)
  },

  removeServer: (serverId) => {
    const current = get()
    const entries = new Map(current.entries)
    const effects: ReturnType<typeof reduceMessageOverlay>["effects"] = []
    const removedItems: Array<{ channelId: string; nonce: string }> = []
    let changed = false
    let hadOutbox = false
    for (const [key, entry] of current.entries) {
      if (entry.scope.kind !== "channel" || entry.scope.serverId !== serverId) continue
      if (entry.state.outboxByNonce.size > 0) {
        hadOutbox = true
        for (const nonce of entry.state.outboxByNonce.keys()) {
          removedItems.push({ channelId: entry.scope.id, nonce })
        }
      }
      effects.push(...reduceMessageOverlay(entry.state, { type: "clear" }).effects)
      entries.delete(key)
      changed = true
    }
    if (changed) setState((state) => ({ ...state, ...{ entries } }))
    if (persistence) {
      for (const item of removedItems) persistence.remove(item.channelId, item.nonce)
    }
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
