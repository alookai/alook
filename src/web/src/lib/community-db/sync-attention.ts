import { CommunityResourceBundleSchema, attachDecisionCardViewerDismissed, extractDecisionCardFromEmbeds, markDecisionCardViewerDismissed, AttentionIncludedSchema, type AccountAttentionSnapshot, type AccountReadStateSnapshot } from "@alook/shared"
import type { Transaction } from "@tanstack/react-db"
import { notifyManager, type QueryClient, type Query } from "@tanstack/react-query"
import { createStore } from "@tanstack/store"
import type { NotificationSettings } from "@/lib/community/models/notification"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { canonicalChannelMembershipRow, notificationSettingKey, type AttentionItemRow, type AttentionScopeRow, type NotificationSettingRow, type ReadStateClockRow, type ReadStateRow } from "./schema"
import { type CommunityFreshQueryProof, type CommunityLiveSnapshot, type CommunityLiveSnapshotPublication, type SnapshotIngestMode, afterCanonicalWrites, assertCommunityLiveSnapshotTokenCurrent, canonicalEntityKey, canonicalRevisionState, collectionRows, deleteRows, isProtectedFromQueryWrite, patchRows, registerAttentionWriteHook, replaceRows, upsertRows, withCanonicalWriteContext, withCommunityQueryProof } from "./sync-internal"
import { ingestCommunityResources, ingestDms, ingestFolders, ingestServerDetail, ingestServers, retireCanonicalFriendRequests } from "./sync-structure"
import { getIncludedWorkThreads, replaceIncludedWorkThreads } from "./work-thread-attention"
import { runWorkChannelsMarkedReadHooks } from "../community/work/work-lifecycle-hooks"
import { readCommunityCollectionRow } from "./write"

export function ingestReadStateSnapshot(
  registry: CommunityDbRegistry,
  snapshot: AccountReadStateSnapshot,
) {
  const existingRows = collectionRows(registry, "readStates")
  const previousReads = new Map(existingRows.map(row => [row.channelId, row.lastReadSeq]))
  const currentRevision = collectionRows(registry, "readStateClock")
    .find((row) => row.id === "account")?.revision ?? -1
  if (snapshot.revision <= currentRevision) return
  const clock: ReadStateClockRow = { id: "account", revision: snapshot.revision }
  if (snapshot.mode === "delta" && currentRevision >= 0) {
    const existingByChannel = new Map(existingRows.map((row) => [row.channelId, row]))
    const upserts: ReadStateRow[] = []
    const changedReads = new Set<string>()
    for (const row of snapshot.readStates) {
      const existing = existingByChannel.get(row.channelId)
      if (existing && (existing.observedRevision ?? -1) > snapshot.revision) continue
      upserts.push({ ...row, observedRevision: snapshot.revision })
      if ((previousReads.get(row.channelId) ?? 0) !== row.lastReadSeq) {
        changedReads.add(row.channelId)
      }
    }
    notifyManager.batch(() => {
      if (upserts.length > 0) upsertRows(registry, "readStates", upserts)
      replaceRows(registry, "readStateClock", [clock], () => true)
      void afterCanonicalWrites(registry, () => projectConfirmedAttention(registry, changedReads))
    })
    return
  }
  const newer = existingRows.filter((row) => (row.observedRevision ?? -1) > snapshot.revision)
  const newerIds = new Set(newer.map((row) => row.channelId))
  const readStates: ReadStateRow[] = [
    ...snapshot.readStates.filter((row) => !newerIds.has(row.channelId)).map((row) => ({ ...row, observedRevision: snapshot.revision })),
    ...newer,
  ]
  const nextReadSeq = new Map(readStates.map(row => [row.channelId, row.lastReadSeq]))
  const changedReads = new Set([...previousReads.keys(), ...nextReadSeq.keys()].filter(id => (previousReads.get(id) ?? 0) !== (nextReadSeq.get(id) ?? 0)))
  notifyManager.batch(() => {
    replaceRows(registry, "readStates", readStates, () => true)
    replaceRows(registry, "readStateClock", [clock], () => true)
    void afterCanonicalWrites(registry, () => projectConfirmedAttention(registry, changedReads))
  })
}

export type ContiguousReadClockAdvanceOptions = {
  changed: boolean
  isAttentionEligible: (previousClock: number, nextRevision: number) => boolean
  onClockAdvanced?: (previousClock: number, nextRevision: number) => void
}

function canAdvanceReadStateClockContiguously(
  registry: CommunityDbRegistry,
  readState: ReadStateRow,
  clock: number,
  revision: number,
  changedReads: ReadonlySet<string>,
  options: ContiguousReadClockAdvanceOptions,
): boolean {
  // Guard 1: strict contiguity (changed === true, clock >= 0, revision === clock + 1).
  if (!options.changed || clock < 0 || revision !== clock + 1) return false
  // Guard 2: accountReadStateSnapshot query must not be in error status.
  const readStateQuery = registry.queryClient.getQueryCache().find({
    queryKey: communityKeys.accountReadStateSnapshot(),
    exact: true,
  })
  if (readStateQuery?.state.status === "error") return false
  // Guard 3: never skip reconciliation for forum parent channels (child openerUnread).
  const targetChannel = readCommunityCollectionRow(registry, "channels", readState.channelId)
  if (targetChannel?.type === "forum") return false
  // Guard 4: target channel must have no unresolved items lacking a known seq
  // and no remaining partial-read/unread scope after applying the read floor.
  const scopes = collectionRows(registry, "attentionScopes")
  const items = collectionRows(registry, "attentionItems")
  const scopeById = new Map(scopes.map((scope) => [scope.scopeId, scope]))
  for (const item of items) {
    if (item.kind === "friend_request" || item.kind === "question") continue
    const scope = item.scopeId ? scopeById.get(item.scopeId) : undefined
    const channelId = item.readTarget?.channelId ?? scope?.channelId
    if (channelId !== readState.channelId) continue
    let seq = item.readTarget?.seq
    if (seq === undefined && item.messageId) {
      const message = readCommunityCollectionRow(registry, "messages", item.messageId)
      if (message && message.channelId === channelId) seq = message.seq
    }
    if (seq === undefined) return false
  }
  const projected = confirmedAttentionProjection(
    registry,
    scopes,
    items,
    changedReads,
    new Map([[readState.channelId, readState.lastReadSeq]]),
  )
  for (const scope of projected.scopes) {
    if (scope.channelId !== readState.channelId) continue
    if (
      scope.ordinaryUnread
      || scope.passiveUnread
      || scope.attentionCount > 0
      || scope.lastUnreadSeq > readState.lastReadSeq
      || (scope.lastAttentionSeq != null && scope.lastAttentionSeq > readState.lastReadSeq)
    ) {
      return false
    }
  }
  // Guards 5 & 6: idle, non-invalidated, non-truncated accountAttention at prior clock
  // and no pending attention reconcile scheduled for another scope.
  return options.isAttentionEligible(clock, revision)
}

export function publishCommunityConversationReadState(
  queryClient: QueryClient,
  readState: ReadStateRow,
  revision: number,
  proof: CommunityFreshQueryProof,
  mode: "snapshot" | "advance" = "snapshot",
  contiguousAdvance?: ContiguousReadClockAdvanceOptions,
) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    const clock = collectionRows(registry, "readStateClock").find((row) => row.id === "account")?.revision ?? -1
    const current = collectionRows(registry, "readStates").find((row) => row.channelId === readState.channelId)
    if (clock > revision || (current?.observedRevision ?? -1) > revision
      || (mode === "snapshot" ? (current?.observedRevision ?? -1) === revision : (current?.lastReadSeq ?? -1) >= readState.lastReadSeq)) return "superseded" as const
    const changedReads = (current?.lastReadSeq ?? 0) !== readState.lastReadSeq
      ? new Set([readState.channelId])
      : new Set<string>()
    const advanceClock = mode === "advance"
      && contiguousAdvance !== undefined
      && canAdvanceReadStateClockContiguously(registry, readState, clock, revision, changedReads, contiguousAdvance)
    if (advanceClock) {
      notifyManager.batch(() => {
        upsertRows(registry, "readStates", [{ ...readState, observedRevision: revision }])
        replaceRows(registry, "readStateClock", [{ id: "account", revision }], () => true)
        void afterCanonicalWrites(registry, () => {
          projectConfirmedAttention(registry, changedReads)
          const fullyReadIds = [...changedReads].filter((id) => !isChannelStillUnreadAfterRead(registry, id, readState.lastReadSeq))
          if (fullyReadIds.length > 0) notifyWorkChannelsMarkedRead(registry, fullyReadIds)
          if (queryClient.getQueryData(communityKeys.accountReadStateSnapshot()) !== undefined) {
            queryClient.setQueryData(communityKeys.accountReadStateSnapshot(), { revision })
          }
          contiguousAdvance.onClockAdvanced?.(clock, revision)
        })
      })
      return "published" as const
    }
    upsertRows(registry, "readStates", [{ ...readState, observedRevision: revision }])
    void afterCanonicalWrites(registry, () => {
      projectConfirmedAttention(registry, changedReads)
      const fullyReadIds = [...changedReads].filter((id) => !isChannelStillUnreadAfterRead(registry, id, readState.lastReadSeq))
      if (fullyReadIds.length > 0) notifyWorkChannelsMarkedRead(registry, fullyReadIds)
    })
    return "published" as const
  })
}

export type AttentionDomain = "channels" | "dms" | "mentions"

type AttentionFloor = {
  throughSeq: number
  clearedCount: number
  domain: "channels" | "dms"
  ordinary: boolean
  mentions: boolean
}

export type AttentionIntent = {
  token: symbol
  generation: number
  scopesQuery: Query | undefined
  itemsQuery: Query | undefined
  floors: ReadonlyMap<string, AttentionFloor>
  itemIds: ReadonlySet<string>
  itemDomains: ReadonlyMap<string, AttentionDomain>
  scopeId?: string
  targetSeq?: number
  clearedAttentionCount: number
  onRollback?: () => void
  outcome: Promise<ReadonlySet<AttentionDomain> | undefined>
  resolveOutcome: (domains: ReadonlySet<AttentionDomain> | undefined) => void
  settled: Promise<boolean>
  resolveSettled: (success: boolean) => void
}

type AttentionTransaction = Transaction<Record<string, unknown>>

type AttentionTransactionState = {
  intents: ReadonlyMap<symbol, AttentionIntent>
  transactions: ReadonlyMap<symbol, AttentionTransaction>
  rebasing: boolean
  preload: Promise<void> | null
}

const attentionTransactionStores = new WeakMap<CommunityDbRegistry, ReturnType<typeof createStore<AttentionTransactionState>>>()

function attentionTransactionStore(registry: CommunityDbRegistry) {
  let store = attentionTransactionStores.get(registry)
  if (store) return store
  store = createStore<AttentionTransactionState>({ intents: new Map(), transactions: new Map(), rebasing: false, preload: null })
  attentionTransactionStores.set(registry, store)
  const original = store
  const unsubscribe = registry.queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "removed" && (event.type !== "updated" || event.action.type !== "success")) return
    if (original.get().intents.size === 0) return
    const key = event.query.queryKey
    if (
      key.length !== 4
      || key[0] !== "community"
      || key[1] !== "db"
      || key[2] !== registry.scopeId
      || (key[3] !== "attentionScopes" && key[3] !== "attentionItems")
    ) return
    if (!original.get().rebasing) queueMicrotask(() => rebaseAttentionTransactions(registry))
  })
  const retire = registry.runtime.lifecycle.subscribe(() => {
    if (registry.runtime.lifecycle.get().active) return
    for (const intent of original.get().intents.values()) { intent.resolveOutcome(undefined); intent.resolveSettled(false) }
    original.setState((state) => ({ ...state, rebasing: true, intents: new Map() }))
    for (const transaction of original.get().transactions.values()) if (transaction.state !== "completed" && transaction.state !== "failed") transaction.rollback({ isSecondaryRollback: true })
    original.setState(() => ({ intents: new Map(), transactions: new Map(), rebasing: false, preload: null }))
    attentionTransactionStores.delete(registry)
    unsubscribe()
    retire.unsubscribe()
  })
  return store
}

function attentionIntentActive(registry: CommunityDbRegistry, intent: AttentionIntent) {
  const lifecycle = registry.runtime.lifecycle.get()
  return lifecycle.active && lifecycle.generation === intent.generation
    && getCommunityDbRegistry(registry.queryClient) === registry
    && registry.queryClient.getQueryCache().find({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "attentionScopes"), exact: true }) === intent.scopesQuery
    && registry.queryClient.getQueryCache().find({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "attentionItems"), exact: true }) === intent.itemsQuery
}

function confirmedAttentionProjection(
  registry: CommunityDbRegistry,
  scopes: AttentionScopeRow[],
  items: AttentionItemRow[],
  changedReads: ReadonlySet<string> = new Set(),
  floorOverrides?: ReadonlyMap<string, number>,
) {
  const scopeById = new Map(scopes.map((scope) => [scope.scopeId, scope]))
  const readFloorOf = (channelId: string | undefined) => {
    if (!channelId) return undefined
    const override = floorOverrides?.get(channelId)
    if (override !== undefined) return override
    return readCommunityCollectionRow(registry, "readStates", channelId)?.lastReadSeq
  }
  const removedByScope = new Map<string, number>()
  const survivingByScope = new Map<string, number>()
  const nextItems = items.filter((item) => {
    if (item.kind === "friend_request" || item.kind === "question") return true
    const scope = item.scopeId ? scopeById.get(item.scopeId) : undefined
    const channelId = item.readTarget?.channelId ?? scope?.channelId
    let seq = item.readTarget?.seq
    if (seq === undefined && item.messageId) {
      const message = readCommunityCollectionRow(registry, "messages", item.messageId)
      if (message && message.channelId === channelId) seq = message.seq
    }
    const floor = readFloorOf(channelId)
    const removed = seq !== undefined && floor !== undefined && seq <= floor
    if (item.scopeId && (item.kind === "mention" || item.kind === "reply")) {
      const counts = removed ? removedByScope : survivingByScope
      counts.set(item.scopeId, (counts.get(item.scopeId) ?? 0) + 1)
    }
    return !removed
  })
  const nextScopes = scopes.flatMap((scope): AttentionScopeRow[] => {
    const floor = readFloorOf(scope.channelId)
    if (floor === undefined) return [changedReads.has(scope.channelId) ? { ...scope, unreadCount: undefined } : scope]
    const ordinaryUnread = scope.ordinaryUnread && scope.lastUnreadSeq > floor
    const passiveUnread = Boolean(scope.passiveUnread) && scope.lastUnreadSeq > floor
    const needsInput = Boolean(scope.needsInput)
    const remaining = scope.lastAttentionSeq != null && scope.lastAttentionSeq <= floor
      ? 0
      : Math.max(0, scope.attentionCount - (removedByScope.get(scope.scopeId) ?? 0))
    const attentionCount = Math.min(scope.attentionCount, Math.max(remaining, survivingByScope.get(scope.scopeId) ?? 0))
    if (!ordinaryUnread && !passiveUnread && !needsInput && attentionCount === 0) return []
    const unreadCleared = !ordinaryUnread && !passiveUnread && scope.lastUnreadSeq <= floor
    return [{
      ...scope,
      ordinaryUnread,
      ...(scope.passiveUnread !== undefined ? { passiveUnread } : {}),
      ...(unreadCleared ? { lastUnreadSeq: 0, unreadCount: undefined } : {}),
      attentionCount,
      ...(changedReads.has(scope.channelId) ? { unreadCount: undefined } : {}),
      lastAttentionSeq: attentionCount === 0 ? null : scope.lastAttentionSeq,
    }]
  })
  return { scopes: nextScopes, items: nextItems }
}

function writeAttentionProjection(registry: CommunityDbRegistry, scopes: AttentionScopeRow[], items: AttentionItemRow[], projected: ReturnType<typeof confirmedAttentionProjection>) {
  const nextScopes = new Map(projected.scopes.map((scope) => [scope.scopeId, scope]))
  const previousScopes = new Map(scopes.map((scope) => [scope.scopeId, scope]))
  const nextItems = new Set(projected.items.map((item) => item.id))
  const removedScopes = new Set(scopes.filter((scope) => !nextScopes.has(scope.scopeId)).map((scope) => scope.scopeId))
  const removedItems = new Set(items.filter((item) => !nextItems.has(item.id)).map((item) => item.id))
  withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => {
    if (removedScopes.size) deleteRows(registry, "attentionScopes", (row) => removedScopes.has(row.scopeId))
    upsertRows(registry, "attentionScopes", projected.scopes.filter((scope) => JSON.stringify(scope) !== JSON.stringify(previousScopes.get(scope.scopeId))))
    if (removedItems.size) deleteRows(registry, "attentionItems", (row) => removedItems.has(row.id))
  })
  return { nextScopes, previousScopes }
}

function projectConfirmedAttention(registry: CommunityDbRegistry, changedReads: ReadonlySet<string> = new Set()) {
  notifyManager.batch(() => {
    const scopes = collectionRows(registry, "attentionScopes")
    const items = collectionRows(registry, "attentionItems")
    writeAttentionProjection(registry, scopes, items, confirmedAttentionProjection(registry, scopes, items, changedReads))
  })
}

function attentionProjection(
  registry: CommunityDbRegistry,
  scopes: AttentionScopeRow[],
  items: AttentionItemRow[],
  intents: Iterable<AttentionIntent>,
) {
  const confirmed = confirmedAttentionProjection(registry, scopes, items)
  scopes = confirmed.scopes
  items = confirmed.items
  const floors = new Map<string, { ordinary: number; mentions: number; cleared: number }>()
  const itemIds = new Set<string>()
  for (const intent of intents) {
    for (const id of intent.itemIds) itemIds.add(id)
    for (const [id, floor] of intent.floors) {
      const previous = floors.get(id) ?? { ordinary: -1, mentions: -1, cleared: 0 }
      floors.set(id, {
        ordinary: floor.ordinary ? Math.max(previous.ordinary, floor.throughSeq) : previous.ordinary,
        mentions: floor.mentions ? Math.max(previous.mentions, floor.throughSeq) : previous.mentions,
        cleared: floor.mentions ? Math.max(previous.cleared, floor.clearedCount) : previous.cleared,
      })
    }
  }
  const seqOf = (item: AttentionItemRow) =>
    item.readTarget?.seq
    ?? item.openerSeq
    ?? (item.messageId ? readCommunityCollectionRow(registry, "messages", item.messageId)?.seq : undefined)
  const removedByScope = new Map<string, number>()
  const survivingByScope = new Map<string, number>()
  const nextItems = items.filter((item) => {
    if (item.kind === "question") return !itemIds.has(item.id)
    const floor = item.scopeId ? floors.get(item.scopeId) : undefined
    const seq = seqOf(item)
    const read = floor && (seq !== undefined ? seq <= floor.mentions : floor.mentions >= 0 && itemIds.has(item.id))
    const removed = itemIds.has(item.id) || read
    if (item.scopeId && (item.kind === "mention" || item.kind === "reply")) {
      if (removed && !read) removedByScope.set(item.scopeId, (removedByScope.get(item.scopeId) ?? 0) + 1)
      if (!removed) survivingByScope.set(item.scopeId, (survivingByScope.get(item.scopeId) ?? 0) + 1)
    }
    return !removed
  })
  const nextScopes = scopes.flatMap((scope): AttentionScopeRow[] => {
    const floor = floors.get(scope.scopeId)
    const ordinaryUnread = scope.ordinaryUnread && (!floor || scope.lastUnreadSeq > floor.ordinary)
    const passiveUnread = Boolean(scope.passiveUnread) && (!floor || scope.lastUnreadSeq > floor.ordinary)
    const needsInput = Boolean(scope.needsInput)
    const lastAttentionSeq = floor && (scope.lastAttentionSeq ?? -1) <= floor.mentions ? null : scope.lastAttentionSeq
    const cleared = floor?.mentions !== undefined && floor.mentions >= 0 ? floor.cleared : 0
    const remaining = lastAttentionSeq === null ? 0 : Math.max(
      survivingByScope.get(scope.scopeId) ?? 0,
      scope.attentionCount - cleared,
    )
    const attentionCount = Math.max(0, Math.min(scope.attentionCount, remaining) - (removedByScope.get(scope.scopeId) ?? 0))
    if (!ordinaryUnread && !passiveUnread && !needsInput && attentionCount === 0) return []
    const unreadCleared = !ordinaryUnread && !passiveUnread && Boolean(floor && scope.lastUnreadSeq <= floor.ordinary)
    return [{
      ...scope,
      ordinaryUnread,
      ...(scope.passiveUnread !== undefined ? { passiveUnread } : {}),
      ...(unreadCleared ? { lastUnreadSeq: 0, unreadCount: undefined } : {}),
      ...(floor && floor.ordinary > (readCommunityCollectionRow(registry, "readStates", scope.channelId)?.lastReadSeq ?? 0) ? { unreadCount: undefined } : {}),
      lastAttentionSeq: attentionCount === 0 ? null : lastAttentionSeq,
      attentionCount,
    }]
  })
  return { scopes: nextScopes, items: nextItems }
}

function rebaseAttentionTransactions(registry: CommunityDbRegistry) {
  const store = attentionTransactionStores.get(registry)
  if (!store || store.get().rebasing) return
  store.setState((state) => ({ ...state, rebasing: true }))
  try {
    const terminal = new Set<symbol>()
    for (const [token, transaction] of store.get().transactions) {
      if (transaction.state === "completed" || transaction.state === "failed") {
        terminal.add(token)
        store.get().intents.get(token)?.resolveSettled(transaction.state === "completed")
      } else transaction.rollback({ isSecondaryRollback: true })
    }
    const intents = new Map([...store.get().intents].filter(([token, intent]) => !terminal.has(token) && attentionIntentActive(registry, intent)))
    for (const [token, intent] of store.get().intents) if (!intents.has(token) && !terminal.has(token)) { intent.resolveOutcome(undefined); intent.resolveSettled(false) }
    const transactions = new Map<symbol, AttentionTransaction>()
    store.setState((state) => ({ ...state, intents, transactions }))
    if (registry.collections.attentionScopes.status !== "ready" || registry.collections.attentionItems.status !== "ready") {
      if (!store.get().preload && intents.size > 0) {
        const original = store
        const preload = Promise.all([registry.collections.attentionScopes.preload(), registry.collections.attentionItems.preload()]).then(() => {
          if (attentionTransactionStores.get(registry) !== original) return
          original.setState((state) => ({ ...state, preload: null }))
          rebaseAttentionTransactions(registry)
        }, () => {
          if (attentionTransactionStores.get(registry) !== original) return
          for (const intent of original.get().intents.values()) { intent.resolveOutcome(undefined); intent.resolveSettled(false) }
          original.setState((state) => ({ ...state, intents: new Map(), transactions: new Map(), preload: null }))
        })
        original.setState((state) => ({ ...state, preload }))
      }
      return
    }
    const scopes = collectionRows(registry, "attentionScopes")
    const items = collectionRows(registry, "attentionItems")
    const prefix: AttentionIntent[] = []
    for (const intent of intents.values()) {
      prefix.push(intent)
      const projected = attentionProjection(registry, scopes, items, prefix)
      const persist = async () => {
        const committed = await intent.outcome
        if (!committed || store.get().transactions.get(intent.token) !== transaction || !attentionIntentActive(registry, intent)) return
        store.setState((state) => ({ ...state, rebasing: true }))
        try { publishAttentionConfirmation(registry, store.get().intents.get(intent.token) ?? intent, committed) }
        catch {
          transaction.rollback({ isSecondaryRollback: true })
          finishAttentionTransaction(registry, intent, transaction, false)
        } finally { store.setState((state) => ({ ...state, rebasing: false })) }
      }
      const transaction = registry.dbClient.createTransaction({ autoCommit: false, mutationFn: persist })
      void transaction.when("settled").catch(() => undefined)
      transaction.mutate(() => {
        const nextScopes = new Map(projected.scopes.map((scope) => [scope.scopeId, scope]))
        for (const scope of registry.collections.attentionScopes.values()) {
          const next = nextScopes.get(scope.scopeId)
          if (!next) registry.collections.attentionScopes.delete(scope.scopeId)
          else if (Object.entries(next).some(([key, value]) => (scope as unknown as Record<string, unknown>)[key] !== value)) registry.collections.attentionScopes.update(scope.scopeId, (draft) => Object.assign(draft, next))
        }
        const nextIds = new Set(projected.items.map((item) => item.id))
        for (const item of registry.collections.attentionItems.values()) if (!nextIds.has(item.id)) registry.collections.attentionItems.delete(item.id)
      })
      transactions.set(intent.token, transaction)
    }
    store.setState((state) => ({ ...state, transactions }))
    for (const intent of intents.values()) {
      const transaction = transactions.get(intent.token)!
      if (transaction.mutations.length > 0) {
        void transaction.commit().then(() => finishAttentionTransaction(registry, intent, transaction, transaction.state === "completed"), () => finishAttentionTransaction(registry, intent, transaction, false))
      } else {
        void intent.outcome.then((committed) => {
          if (!committed || store.get().transactions.get(intent.token) !== transaction || !attentionIntentActive(registry, intent)) return
          store.setState((state) => ({ ...state, rebasing: true }))
          try { publishAttentionConfirmation(registry, store.get().intents.get(intent.token) ?? intent, committed) }
          finally { store.setState((state) => ({ ...state, rebasing: false })) }
          return transaction.commit().then(() => finishAttentionTransaction(registry, intent, transaction, true))
        }).catch(() => finishAttentionTransaction(registry, intent, transaction, false))
      }
    }
  } finally {
    store.setState((state) => ({ ...state, rebasing: false }))
  }
}

function beginAttentionIntent(registry: CommunityDbRegistry, values: Pick<AttentionIntent, "floors" | "itemIds" | "itemDomains" | "scopeId" | "targetSeq" | "clearedAttentionCount" | "onRollback">) {
  const store = attentionTransactionStore(registry)
  let resolveOutcome!: AttentionIntent["resolveOutcome"], resolveSettled!: AttentionIntent["resolveSettled"]
  const outcome = new Promise<ReadonlySet<AttentionDomain> | undefined>((resolve) => { resolveOutcome = resolve })
  const settled = new Promise<boolean>((resolve) => { resolveSettled = resolve })
  const intent: AttentionIntent = {
    ...values, outcome, resolveOutcome, settled, resolveSettled, token: Symbol("attention-command"), generation: registry.runtime.lifecycle.get().generation,
    scopesQuery: registry.queryClient.getQueryCache().find({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "attentionScopes"), exact: true }),
    itemsQuery: registry.queryClient.getQueryCache().find({ queryKey: communityKeys.communityDbCollection(registry.scopeId, "attentionItems"), exact: true }),
  }
  notifyManager.batch(() => {
    store.setState((state) => ({ ...state, intents: new Map(state.intents).set(intent.token, intent) }))
    rebaseAttentionTransactions(registry)
  })
  return intent
}

function publishAttentionConfirmation(registry: CommunityDbRegistry, current: AttentionIntent, committed: ReadonlySet<AttentionDomain>) {
  const floors = new Map([...current.floors].map(([id, floor]) => [id, {
    ...floor,
    ordinary: floor.ordinary && committed.has(floor.domain),
    mentions: floor.mentions && committed.has(floor.domain === "dms" ? "dms" : "mentions"),
  }]))
  const confirmed = { ...current, floors, itemIds: new Set([...current.itemIds].filter((id) => committed.has(current.itemDomains.get(id) ?? "mentions"))) }
  const scopes = collectionRows(registry, "attentionScopes")
  const items = collectionRows(registry, "attentionItems")
  const projected = attentionProjection(registry, scopes, items, [confirmed])
  const { nextScopes, previousScopes } = writeAttentionProjection(registry, scopes, items, projected)
  const store = attentionTransactionStores.get(registry)
  store?.setState((state) => ({ ...state, intents: new Map([...state.intents].map(([token, intent]) => {
    if (token === current.token) return [token, intent]
    const remaining = new Map([...intent.floors].map(([id, floor]) => {
      const applied = floors.get(id)
      if (!applied?.mentions || !floor.mentions) return [id, floor]
      const removed = Math.max(0, (previousScopes.get(id)?.attentionCount ?? 0) - (nextScopes.get(id)?.attentionCount ?? 0))
      return [id, { ...floor, clearedCount: applied.throughSeq >= floor.throughSeq ? 0 : Math.max(0, floor.clearedCount - removed) }]
    }))
    return [token, { ...intent, floors: remaining }]
  })) }))
}

function finishAttentionTransaction(registry: CommunityDbRegistry, intent: AttentionIntent, transaction: AttentionTransaction, success: boolean) {
  const store = attentionTransactionStores.get(registry)
  if (!store || store.get().transactions.get(intent.token) !== transaction) return
  notifyManager.batch(() => {
    store.setState((state) => {
      const intents = new Map(state.intents), transactions = new Map(state.transactions)
      intents.delete(intent.token)
      transactions.delete(intent.token)
      return { ...state, intents, transactions }
    })
    intent.resolveSettled(success)
    rebaseAttentionTransactions(registry)
  })
}

function settleAttentionIntent(registry: CommunityDbRegistry, intent: AttentionIntent, committed?: ReadonlySet<AttentionDomain>) {
  const store = attentionTransactionStores.get(registry)
  const current = store?.get().intents.get(intent.token)
  if (!store || !current || !attentionIntentActive(registry, current)) { intent.resolveSettled(false); return false }
  if (committed) {
    current.resolveOutcome(committed)
    return true
  }
  const transaction = store.get().transactions.get(intent.token)
  if (transaction?.state === "completed" || transaction?.state === "failed") {
    finishAttentionTransaction(registry, current, transaction, transaction.state === "completed")
    return false
  }
  const superseded = current.scopeId && [...store.get().intents.values()].some((other) => other.token !== current.token && other.scopeId === current.scopeId && (other.targetSeq ?? -1) >= (current.targetSeq ?? -1))
  notifyManager.batch(() => {
    store.setState((state) => ({ ...state, rebasing: true }))
    try {
      store.get().transactions.get(intent.token)?.rollback({ isSecondaryRollback: true })
      store.setState((state) => {
        const intents = new Map(state.intents), transactions = new Map(state.transactions)
        intents.delete(intent.token)
        transactions.delete(intent.token)
        return { ...state, intents, transactions }
      })
      current.resolveOutcome(undefined)
      current.resolveSettled(false)
    } finally { store.setState((state) => ({ ...state, rebasing: false })) }
    rebaseAttentionTransactions(registry)
  })
  return !superseded
}

export function hasAttentionScopeOptimisticFence(queryClient: QueryClient, scopeId: string, targetSeq: number) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  return [...(attentionTransactionStores.get(registry)?.get().intents.values() ?? [])]
    .some((intent) => intent.scopeId === scopeId && (intent.targetSeq ?? -1) >= targetSeq)
}

export function absorbPassiveUnreadBumpInMemory(
  queryClient: QueryClient,
  channelId: string,
  incomingSeq?: number,
): boolean {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  const scope = collectionRows(registry, "attentionScopes").find((row) => row.channelId === channelId)
  if (!scope || scope.kind === "work_thread" || scope.needsInput || (!scope.ordinaryUnread && !scope.passiveUnread)) return false
  const readFloor = readCommunityCollectionRow(registry, "readStates", channelId)?.lastReadSeq ?? -1
  let optimisticFloor = -1
  for (const intent of attentionTransactionStores.get(registry)?.get().intents.values() ?? []) {
    const floor = intent.floors.get(scope.scopeId)
    if (floor?.ordinary) optimisticFloor = Math.max(optimisticFloor, floor.throughSeq)
  }
  const effectiveFloor = Math.max(readFloor, optimisticFloor)
  if (scope.lastUnreadSeq <= effectiveFloor) return false
  if (typeof incomingSeq === "number" && Number.isSafeInteger(incomingSeq) && incomingSeq > scope.lastUnreadSeq) {
    withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => {
      upsertRows(registry, "attentionScopes", [{ ...scope, lastUnreadSeq: incomingSeq }])
    })
  }
  return true
}

export function ingestAttentionSnapshot(
  registry: CommunityDbRegistry,
  snapshot: AccountAttentionSnapshot,
  options?: { alreadyValidated?: boolean },
) {
  const included = options?.alreadyValidated ? snapshot.included : AttentionIncludedSchema.parse(snapshot.included)
  const resources = options?.alreadyValidated ? snapshot.resources : CommunityResourceBundleSchema.parse(snapshot.resources)
  const channels = new Map(resources.channels.map(channel => [channel.id, channel]))
  const profileIds = new Set(resources.profiles.map(profile => profile.id))
  const includedGroupDms = included.groupDms ?? []
  const includedWorkThreads = included.workThreads ?? []
  if (included.dms.some(dm => channels.get(dm.id)?.type !== "dm" || dm.userId === resources.viewerId || !profileIds.has(dm.userId))
    || includedGroupDms.some(group => channels.get(group.id)?.type !== "group_dm" || group.memberPreviewIds.some(memberId => !profileIds.has(memberId)))
    || includedWorkThreads.some(wt => channels.get(wt.channelId)?.type !== "work_thread")
    || included.channels.some(summary => {
      const channel = channels.get(summary.id)
      return !channel || channel.serverId !== summary.serverId || channel.type !== summary.type
        || channel.parentChannelId !== summary.parentChannelId || channel.parentMessageId !== summary.parentMessageId
    })) throw new Error("Attention presentation resource mismatch")
  const openerHints = new Map(included.channels.flatMap(channel => channel.openerSeq === undefined && channel.openerUnread === undefined ? [] : [[channel.id, {
    ...(channel.openerSeq === undefined ? {} : { openerSeq: channel.openerSeq }),
    ...(channel.openerUnread === undefined ? {} : { openerUnread: channel.openerUnread }),
  }] as const]))
  const groupHints = new Map(includedGroupDms.map(group => [group.id, {
    memberCount: group.memberCount,
    memberPreviewIds: group.memberPreviewIds,
  }] as const))
  notifyManager.batch(() => {
    const pending = collectionRows(registry, "friendships").filter((row) => row.kind === "incoming" && row.needsOwnerApproval == null)
    const blocked = new Set(collectionRows(registry, "friendships").filter((row) => row.kind === "blocked").map((row) => row.userId))
    ingestCommunityResources(registry, resources, { alreadyValidated: true })
    upsertRows(registry, "channelMemberships", included.dms.map(dm => canonicalChannelMembershipRow(dm.id, dm.userId, "access", { source: "added" })))
    patchRows(registry, "channels", row => ({ ...row, ...openerHints.get(row.id), ...groupHints.get(row.id) }), row => openerHints.has(row.id) || groupHints.has(row.id))
    const confirmed = confirmedAttentionProjection(registry, snapshot.scopes, snapshot.items)
    replaceIncludedWorkThreads(registry, includedWorkThreads)
    replaceRows(registry, "attentionScopes", confirmed.scopes, () => true)
    replaceRows(registry, "attentionItems", confirmed.items.filter((row) => row.kind !== "friend_request" || !row.actorUserId || (!blocked.has(row.actorUserId) && !isProtectedFromQueryWrite(registry, "friendships", `user:${row.actorUserId}`))), () => true)
    const requests = collectionRows(registry, "attentionItems").filter((row) => row.kind === "friend_request" && row.actorUserId)
    upsertRows(registry, "friendships", requests.filter((row) => !blocked.has(row.actorUserId!)).map((row) => ({ id: row.sourceId, userId: row.actorUserId!, kind: "incoming" as const })))
    if (!snapshot.truncated) retireCanonicalFriendRequests(registry, pending.filter((row) => !requests.some((item) => item.sourceId === row.id)).map((row) => row.id))
    rebaseAttentionTransactions(registry)
  })
  return "applied" as const
}

export type AttentionScopeOptimisticSnapshot = AttentionIntent & { scopeId: string; targetSeq: number }

function pickLatestIsoTimestamp(a?: string | null, b?: string | null): string | undefined {
  if (a && b) return a > b ? a : b
  return a || b || undefined
}

function isChannelStillUnreadAfterRead(registry: CommunityDbRegistry, channelId: string, readSeq: number): boolean {
  return collectionRows(registry, "attentionScopes").some((scope) =>
    scope.channelId === channelId
    && (scope.ordinaryUnread || scope.passiveUnread || scope.attentionCount > 0 || scope.lastUnreadSeq > readSeq || (scope.lastAttentionSeq != null && scope.lastAttentionSeq > readSeq)),
  )
}

function notifyWorkChannelsMarkedRead(
  registry: CommunityDbRegistry,
  channelIds: readonly string[] | "all",
): (() => void) | undefined {
  const includedWorkThreads = getIncludedWorkThreads(registry)
  const timestamps = new Map<string, string>()
  const recordTs = (channelId: string, ts?: string | null) => {
    if (!ts) return
    const existing = timestamps.get(channelId)
    if (!existing || ts > existing) timestamps.set(channelId, ts)
  }
  if (channelIds === "all") {
    const rebaselineIds = new Set<string>()
    for (const [channelId, wt] of includedWorkThreads) {
      const ts = pickLatestIsoTimestamp(
        wt.lastMessageAt,
        readCommunityCollectionRow(registry, "channels", channelId)?.lastMessageAt,
      )
      if (ts) recordTs(channelId, ts)
      else rebaselineIds.add(channelId)
    }
    for (const scope of collectionRows(registry, "attentionScopes")) {
      if (scope.kind === "work_thread") {
        const ts = pickLatestIsoTimestamp(
          includedWorkThreads.get(scope.channelId)?.lastMessageAt,
          readCommunityCollectionRow(registry, "channels", scope.channelId)?.lastMessageAt,
        )
        if (ts) recordTs(scope.channelId, ts)
        else rebaselineIds.add(scope.channelId)
      }
    }
    for (const channel of collectionRows(registry, "channels")) {
      if (channel.type === "work_thread") recordTs(channel.id, channel.lastMessageAt)
    }
    for (const channelId of timestamps.keys()) rebaselineIds.delete(channelId)
    return runWorkChannelsMarkedReadHooks(
      "all",
      timestamps,
      rebaselineIds.size > 0 ? rebaselineIds : undefined,
    )
  }
  const scopes = collectionRows(registry, "attentionScopes")
  const targets: string[] = []
  for (const channelId of channelIds) {
    const channel = readCommunityCollectionRow(registry, "channels", channelId)
    const scope = scopes.find((row) => row.scopeId === channelId || row.channelId === channelId)
    const isWorkThread = channel?.type === "work_thread" || scope?.kind === "work_thread" || includedWorkThreads.has(channelId)
    const isKnownNonWork = (channel !== undefined && channel.type !== "work_thread") || (scope !== undefined && scope.kind !== "work_thread")
    if (isKnownNonWork && !isWorkThread) continue
    targets.push(channelId)
    const ts = pickLatestIsoTimestamp(includedWorkThreads.get(channelId)?.lastMessageAt, channel?.lastMessageAt)
    if (ts) timestamps.set(channelId, ts)
  }
  if (targets.length === 0) return undefined
  return runWorkChannelsMarkedReadHooks(targets, timestamps)
}

export function clearAttentionOptimistically(registry: CommunityDbRegistry): AttentionIntent {
  const onRollback = notifyWorkChannelsMarkedRead(registry, "all")
  const floors = new Map(collectionRows(registry, "attentionScopes").map((scope) => [scope.scopeId, {
    throughSeq: Math.max(scope.lastUnreadSeq, scope.lastAttentionSeq ?? 0),
    clearedCount: scope.attentionCount, domain: scope.serverId == null ? "dms" as const : "channels" as const,
    ordinary: true, mentions: true,
  }]))
  const items = collectionRows(registry, "attentionItems").filter((item) => item.kind !== "friend_request" && item.kind !== "question")
  return beginAttentionIntent(registry, { floors, itemIds: new Set(items.map((item) => item.id)), itemDomains: new Map(items.map((item) => [item.id, "mentions" as const])), clearedAttentionCount: 0, onRollback })
}

export function commitAttentionOptimisticSnapshot(registry: CommunityDbRegistry, snapshot: AttentionIntent) {
  snapshot.onRollback = undefined
  settleAttentionIntent(registry, snapshot, new Set(["channels", "dms", "mentions"]))
  return snapshot.settled
}

export function restoreAttentionOptimisticDomains(registry: CommunityDbRegistry, snapshot: AttentionIntent, failedDomains: ReadonlySet<AttentionDomain>) {
  const rollback = snapshot.onRollback
  snapshot.onRollback = undefined
  const settled = settleAttentionIntent(registry, snapshot, new Set((["channels", "dms", "mentions"] as const).filter((domain) => !failedDomains.has(domain))))
  if (settled && failedDomains.has("dms")) rollback?.()
  return snapshot.settled
}

export function restoreAttentionOptimisticSnapshot(registry: CommunityDbRegistry, snapshot: AttentionIntent) {
  const rollback = snapshot.onRollback
  snapshot.onRollback = undefined
  const restored = settleAttentionIntent(registry, snapshot)
  if (restored) rollback?.()
  return restored
}

export function clearAttentionScopeOptimistically(registry: CommunityDbRegistry, scopeId: string, targetSeq: number): AttentionScopeOptimisticSnapshot {
  const scope = collectionRows(registry, "attentionScopes").find((row) => row.scopeId === scopeId)
  const latestSeq = Math.max(scope?.lastUnreadSeq ?? 0, scope?.lastAttentionSeq ?? 0)
  const onRollback = targetSeq >= latestSeq ? notifyWorkChannelsMarkedRead(registry, [scopeId]) : undefined
  const items = collectionRows(registry, "attentionItems").filter((item) => item.scopeId === scopeId && item.kind !== "question")
  const itemIds = new Set<string>()
  const itemDomains = new Map<string, "mentions">()
  let surviving = 0
  if (items.length > 0) {
    for (const item of items) {
      const seq = item.readTarget?.seq
        ?? item.openerSeq
        ?? (item.messageId ? readCommunityCollectionRow(registry, "messages", item.messageId)?.seq : undefined)
      if ((seq ?? scope?.lastUnreadSeq ?? 0) <= targetSeq) {
        itemIds.add(item.id)
        itemDomains.set(item.id, "mentions")
      }
      if ((item.kind === "mention" || item.kind === "reply") && (seq ?? -1) > targetSeq) {
        surviving += 1
      }
    }
  }
  const clearedAttentionCount = Math.max(0, (scope?.attentionCount ?? 0) - surviving)
  return beginAttentionIntent(registry, {
    scopeId, targetSeq, clearedAttentionCount, onRollback,
    floors: new Map([[scopeId, { throughSeq: targetSeq, clearedCount: clearedAttentionCount, domain: scope?.serverId == null ? "dms" : "channels", ordinary: true, mentions: true }]]),
    itemIds, itemDomains,
  }) as AttentionScopeOptimisticSnapshot
}

export function commitConfirmedAttentionScopeRead(
  registry: CommunityDbRegistry,
  scopeId: string,
  targetSeq: number,
) {
  const snapshot = clearAttentionScopeOptimistically(registry, scopeId, targetSeq)
  return commitAttentionOptimisticSnapshot(registry, snapshot)
}

export function removeAttentionItemsOptimistically(registry: CommunityDbRegistry, remove: (item: AttentionItemRow) => boolean): AttentionIntent {
  const items = collectionRows(registry, "attentionItems").filter(remove)
  return beginAttentionIntent(registry, { floors: new Map(), itemIds: new Set(items.map((item) => item.id)), itemDomains: new Map(items.map((item) => [item.id, "mentions" as const])), clearedAttentionCount: 0 })
}

export type DecisionCardDismissOptimisticSnapshot = {
  messageId: string
  previousViewerDismissed: boolean | undefined
}

export function markDecisionCardDismissedOptimistically(
  registry: CommunityDbRegistry,
  messageId: string,
): DecisionCardDismissOptimisticSnapshot | undefined {
  const existing = registry.collections.messages.get(messageId)
  if (!existing) return undefined
  const previousCard = extractDecisionCardFromEmbeds(existing.embeds).card
  const updatedEmbeds = markDecisionCardViewerDismissed(existing.embeds)
  if (!updatedEmbeds) return undefined
  upsertRows(registry, "messages", [{ ...existing, embeds: updatedEmbeds }])
  return { messageId, previousViewerDismissed: previousCard?.viewerDismissed }
}

export function restoreDecisionCardDismissedOptimistically(
  registry: CommunityDbRegistry,
  snapshot: DecisionCardDismissOptimisticSnapshot,
) {
  const current = registry.collections.messages.get(snapshot.messageId)
  if (!current) return
  const restored = attachDecisionCardViewerDismissed(current.embeds, snapshot.previousViewerDismissed ?? false)
  if (!restored) return
  upsertRows(registry, "messages", [{ ...current, embeds: restored }])
}

function ingestNotificationSettings(
  registry: CommunityDbRegistry,
  settings: NotificationSettings,
  mode: SnapshotIngestMode = "authoritative",
) {
  const rows: NotificationSettingRow[] = settings.raw.flatMap((row) => {
    if (Boolean(row.serverId) === Boolean(row.channelId)) return []
    const target = { serverId: row.serverId ?? null, channelId: row.channelId ?? null }
    return [{ id: notificationSettingKey(target), ...target, level: row.level }]
  })
  if (mode === "authoritative") {
    replaceRows(
      registry,
      "notificationSettings",
      rows,
      () => true,
    )
  } else {
    upsertRows(
      registry,
      "notificationSettings",
      rows,
    )
  }
}

export function publishCommunityLiveSnapshot(
  queryClient: QueryClient,
  publication: CommunityLiveSnapshotPublication,
) {
  const { proof, snapshot } = publication
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    if (proof.kind === "read-state") {
      const readStateData = (snapshot as Extract<CommunityLiveSnapshot, { kind: "read-state" }>).data
      const currentClock = collectionRows(registry, "readStateClock")
        .find((row) => row.id === "account")?.revision ?? -1
      if (
        proof.requestGeneration !== proof.currentRequestGeneration
        || (readStateData.mode === "delta" && currentClock < 0)
        || (
          proof.targetRevision !== null
          && readStateData.revision < proof.targetRevision
        )
      ) return "superseded" as const
    }
    switch (snapshot.kind) {
      case "servers":
        for (const server of snapshot.data.servers) registry.runtime.ws.actions.grantServerAccess(server.id)
        ingestServers(registry, snapshot.data)
        break
      case "server-detail":
        ingestServerDetail(registry, snapshot.data)
        break
      case "folders":
        ingestFolders(registry, snapshot.data)
        break
      case "dms":
        ingestDms(registry, snapshot.data)
        break
      case "read-state":
        ingestReadStateSnapshot(registry, snapshot.data)
        break
      case "notification-settings":
        ingestNotificationSettings(registry, snapshot.data)
        break
    }
    return "published" as const
  })
}

export function publishAccountAttentionSnapshot(
  queryClient: QueryClient,
  publication: {
    snapshot: AccountAttentionSnapshot
    proof: CommunityFreshQueryProof
    alreadyValidated?: boolean
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    ingestAttentionSnapshot(registry, publication.snapshot, { alreadyValidated: publication.alreadyValidated })
    return "published" as const
  })
}

export function publishCommunityNotificationSetting(queryClient: QueryClient, target: Pick<NotificationSettingRow, "serverId" | "channelId">, level: string | null, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!, id = notificationSettingKey(target)
  if ((canonicalRevisionState(queryClient).entityRevisions.get(canonicalEntityKey("notificationSettings", id)) ?? 0) > proof.token.canonicalRevision) return false
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    if (level === null) deleteRows(registry, "notificationSettings", (row) => row.id === id, [id], [id])
    else upsertRows(registry, "notificationSettings", [{ id, ...target, level }])
    return true
  })
}

registerAttentionWriteHook(rebaseAttentionTransactions)
