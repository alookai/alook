import type { Database } from "@alook/shared/db"

export interface ApiInFlightCommittedDispatch<
  TCore = unknown,
  TAudience = unknown,
  TChannelRef = unknown,
  TMessage = unknown,
> {
  readonly messageId: string
  readonly messagePromise: Promise<TMessage>
  readonly corePromise: Promise<TCore>
  readonly audiencePromise: Promise<TAudience>
  readonly sharedChannelRefPromise: Promise<TChannelRef>
}

const MAX_ENTRIES_PER_DB = 16
const cacheByDb = new WeakMap<object, Map<string, ApiInFlightCommittedDispatch>>()

export function setInFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>(
  db: Database,
  entry: ApiInFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>,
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

export function getInFlightCommittedDispatch<
  TCore = unknown,
  TAudience = unknown,
  TChannelRef = unknown,
  TMessage = unknown,
>(
  db: Database,
  messageId: string,
): ApiInFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage> | undefined {
  const key = db as unknown as object
  if (typeof key !== "object" || key === null) return undefined
  return cacheByDb.get(key)?.get(messageId) as
    | ApiInFlightCommittedDispatch<TCore, TAudience, TChannelRef, TMessage>
    | undefined
}

export function clearInFlightCommittedDispatch(
  db: Database,
  messageId: string,
  entry: ApiInFlightCommittedDispatch,
): void {
  const key = db as unknown as object
  if (typeof key !== "object" || key === null) return
  const byMessage = cacheByDb.get(key)
  if (byMessage?.get(messageId) === entry) {
    byMessage.delete(messageId)
  }
}
