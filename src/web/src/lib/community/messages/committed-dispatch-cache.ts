import type { Database } from "@alook/shared/db"

/**
 * Request-scoped coordination cache keyed by `(db, messageId)`.
 *
 * Each HTTP request creates a fresh `Database` wrapper via `getPrimaryDb(env.DB)`,
 * so WeakMap entries live only for the request + `waitUntil` lifetime and cannot
 * leak across requests. Sharing the in-flight committed dispatch handle lets:
 * - `message-handler` reuse `dispatchCommittedMessage`'s `getMessage` read-back
 * - `buildLocalMachineWakeCommands` reuse `core`, `audience`, and `sharedChannelRef`
 *   without executing the delivery SQL chain a second time.
 */
export type InFlightCommittedDispatch<TCore = unknown, TAudience = unknown, TChannelRef = unknown, TMessage = unknown> = {
  readonly messageId: string
  readonly messagePromise: Promise<TMessage>
  readonly corePromise: Promise<TCore>
  readonly audiencePromise: Promise<TAudience>
  readonly sharedChannelRefPromise: Promise<TChannelRef>
}

const MAX_ENTRIES_PER_DB = 16
const cacheByDb = new WeakMap<object, Map<string, InFlightCommittedDispatch>>()

export function setInFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>(
  db: Database,
  entry: InFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>,
): void {
  const key = db as unknown as object
  if (typeof key !== "object" || key === null) return
  let byMessage = cacheByDb.get(key)
  if (!byMessage) {
    byMessage = new Map()
    cacheByDb.set(key, byMessage)
  }
  byMessage.delete(entry.messageId)
  byMessage.set(entry.messageId, entry)
  if (byMessage.size > MAX_ENTRIES_PER_DB) {
    const oldestKey = byMessage.keys().next().value
    if (oldestKey !== undefined) byMessage.delete(oldestKey)
  }
}

export function getInFlightCommittedDispatch<TCore = unknown, TAudience = unknown, TChannelRef = unknown, TMessage = unknown>(
  db: Database,
  messageId: string,
): InFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage> | undefined {
  const key = db as unknown as object
  if (typeof key !== "object" || key === null) return undefined
  return cacheByDb.get(key)?.get(messageId) as
    | InFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>
    | undefined
}

export function clearInFlightCommittedDispatch(
  db: Database,
  messageId: string,
  entry: InFlightCommittedDispatch,
): void {
  const key = db as unknown as object
  if (typeof key !== "object" || key === null) return
  const byMessage = cacheByDb.get(key)
  if (byMessage?.get(messageId) === entry) {
    byMessage.delete(messageId)
  }
}
