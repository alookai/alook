"use client"

import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react"
import type { CommunityDbRegistry } from "./collections"
import { isCommunityDbCollectionKey, type ChannelRow, type MessageRow } from "./schema"
import { readCommunityCollectionRow, readCommunityCollectionRows } from "./write"

interface JoinedMessageRow { message: MessageRow; child?: ChannelRow; reply?: MessageRow }
type JoinedMessageStatus = "idle" | "loading" | "ready" | "error"
interface JoinedMessageSnapshot { rows: readonly JoinedMessageRow[]; status: JoinedMessageStatus }

const EMPTY_ROWS: readonly JoinedMessageRow[] = Object.freeze([])
const EMPTY_IDLE: JoinedMessageSnapshot = Object.freeze({ rows: EMPTY_ROWS, status: "idle" })
const EMPTY_READY: JoinedMessageSnapshot = Object.freeze({ rows: EMPTY_ROWS, status: "ready" })

const deriveStatus = (registry: CommunityDbRegistry): JoinedMessageStatus => {
  const m = registry.collections.messages.status
  const c = registry.collections.channels.status
  return m === "error" || c === "error" ? "error" : m === "ready" && c === "ready" ? "ready" : "loading"
}

const rowsEqual = (a: readonly JoinedMessageRow[], b: readonly JoinedMessageRow[]): boolean =>
  a === b || (a.length === b.length && a.every((r, i) => r.message === b[i]!.message && r.child === b[i]!.child && r.reply === b[i]!.reply))

const addTo = <K, V>(map: Map<K, Set<V>>, key: K, val: V) => { (map.get(key) ?? map.set(key, new Set()).get(key)!).add(val) }
const delFrom = <K, V>(map: Map<K, Set<V>>, key: K, val: V) => { const s = map.get(key); if (s?.delete(val) && s.size === 0) map.delete(key) }
const makeSubKey = (channelId: string | undefined, ids: readonly string[] | undefined) => `${channelId ?? ""}\0${ids === undefined ? "*" : ids.join("\0")}`

function idsEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function isTailAppend(prev: readonly string[] | undefined, next: readonly string[] | undefined): boolean {
  if (!prev || !next || prev.length === 0 || next.length <= prev.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false
  }
  return true
}

interface Sub {
  channelId: string | undefined
  ids: readonly string[] | undefined
  subKey: string | null
  listener: () => void
  watchedReplyIds: Set<string>
  snapshot: JoinedMessageSnapshot
}

interface ManagedJoinedMessageSubscription {
  subscribe: (listener: () => void) => () => void
  getSnapshot: (channelId: string | undefined, ids: readonly string[] | undefined) => JoinedMessageSnapshot
  sync: (channelId: string | undefined, ids: readonly string[] | undefined) => void
}

class MessageJoinSubscriptionHub {
  private readonly byMsgId = new Map<string, Set<Sub>>()
  private readonly byReplyId = new Map<string, Set<Sub>>()
  private readonly allSubs = new Set<Sub>()
  private readonly subsByKey = new Map<string, Set<Sub>>()
  private readonly previewByKey = new Map<string, JoinedMessageSnapshot>()
  private readonly childByParent = new Map<string, ChannelRow>()
  private readonly parentByCh = new Map<string, string>()
  private totalSubs = 0
  private mutationEpoch = 0
  private unsubAll: (() => void) | null = null

  constructor(private readonly registry: CommunityDbRegistry) {}

  private readMsg(id: string): MessageRow | undefined {
    const col = this.registry.collections.messages
    return col.status === "ready" ? col.get(id) : (col.get(id) ?? readCommunityCollectionRow(this.registry, "messages", id))
  }

  private readAllMsgs(): Iterable<MessageRow> {
    const col = this.registry.collections.messages
    if (col.status === "ready") return col.values()
    const warm = readCommunityCollectionRows(this.registry, "messages")
    if (col.size === 0) return warm
    const merged = new Map<string, MessageRow>()
    for (const r of warm) merged.set(r.id, r)
    for (const r of col.values()) merged.set(r.id, r)
    return merged.values()
  }

  private seedChannelIndex() {
    this.childByParent.clear(); this.parentByCh.clear()
    const col = this.registry.collections.channels
    for (const src of col.status === "ready" ? [col.values()] : [readCommunityCollectionRows(this.registry, "channels"), col.values()]) {
      for (const ch of src) if (ch.parentMessageId) { this.childByParent.set(ch.parentMessageId, ch); this.parentByCh.set(ch.id, ch.parentMessageId) }
    }
  }

  private buildRowsForIds(
    channelId: string | undefined,
    ids: readonly string[],
    startIndex: number,
  ): JoinedMessageRow[] {
    let childMap = this.childByParent
    if (this.unsubAll === null) {
      childMap = new Map<string, ChannelRow>()
      const chCol = this.registry.collections.channels
      for (const ch of chCol.status === "ready" ? chCol.values() : readCommunityCollectionRows(this.registry, "channels")) {
        if (ch.parentMessageId) childMap.set(ch.parentMessageId, ch)
      }
    }
    const rows: JoinedMessageRow[] = []
    for (let i = startIndex; i < ids.length; i += 1) {
      const msg = this.readMsg(ids[i]!)
      if (!msg) continue
      if (channelId !== undefined && msg.channelId !== channelId) continue
      rows.push({ message: msg, child: childMap.get(msg.id), reply: msg.replyToId ? this.readMsg(msg.replyToId) : undefined })
    }
    return rows
  }

  private buildRows(channelId: string | undefined, ids: readonly string[] | undefined): readonly JoinedMessageRow[] {
    if (ids !== undefined && ids.length === 0) return EMPTY_ROWS
    if (ids !== undefined) {
      const rows = this.buildRowsForIds(channelId, ids, 0)
      return rows.length === 0 ? EMPTY_ROWS : rows
    }
    const source: Iterable<MessageRow> = this.readAllMsgs()
    let childMap = this.childByParent
    if (this.unsubAll === null) {
      childMap = new Map<string, ChannelRow>()
      const chCol = this.registry.collections.channels
      for (const ch of chCol.status === "ready" ? chCol.values() : readCommunityCollectionRows(this.registry, "channels")) {
        if (ch.parentMessageId) childMap.set(ch.parentMessageId, ch)
      }
    }
    const rows: JoinedMessageRow[] = []
    for (const msg of source) {
      if (channelId !== undefined && msg.channelId !== channelId) continue
      rows.push({ message: msg, child: childMap.get(msg.id), reply: msg.replyToId ? this.readMsg(msg.replyToId) : undefined })
    }
    return rows.length === 0 ? EMPTY_ROWS : rows
  }

  private syncReplies(sub: Sub, rows: readonly JoinedMessageRow[]) {
    if (sub.ids === undefined) return
    const next = new Set<string>()
    for (const r of rows) if (r.message.replyToId) next.add(r.message.replyToId)
    for (const id of sub.watchedReplyIds) if (!next.has(id)) delFrom(this.byReplyId, id, sub)
    for (const id of next) if (!sub.watchedReplyIds.has(id)) addTo(this.byReplyId, id, sub)
    sub.watchedReplyIds = next
  }

  private notify(targets: Iterable<Sub>) {
    const status = deriveStatus(this.registry)
    for (const sub of targets) {
      const nextRows = this.buildRows(sub.channelId, sub.ids)
      this.syncReplies(sub, nextRows)
      const same = rowsEqual(sub.snapshot.rows, nextRows)
      if (same && sub.snapshot.status === status) continue
      sub.snapshot = { rows: same ? sub.snapshot.rows : nextRows, status }
      sub.listener()
    }
  }

  private notifyAll() {
    const all = new Set<Sub>(this.allSubs)
    for (const bucket of this.byMsgId.values()) for (const sub of bucket) all.add(sub)
    if (all.size > 0) this.notify(all)
  }

  private attach() {
    if (this.unsubAll !== null) return
    const { messages, channels } = this.registry.collections
    const msgSub = messages.subscribeChanges((batch) => {
      this.mutationEpoch += 1
      const affected = new Set<Sub>(this.allSubs)
      for (const change of batch) {
        const id = typeof change.key === "string" ? change.key : change.value?.id
        if (!id) continue
        for (const sub of this.byMsgId.get(id) ?? []) affected.add(sub)
        for (const sub of this.byReplyId.get(id) ?? []) affected.add(sub)
      }
      if (affected.size > 0) this.notify(affected)
    }, { includeInitialState: false })
    const chSub = channels.subscribeChanges((batch) => {
      this.mutationEpoch += 1
      const touched = new Set<string>()
      for (const change of batch) {
        const chId = typeof change.key === "string" ? change.key : change.value?.id
        if (!chId) continue
        const prev = this.parentByCh.get(chId)
        const next = change.type === "delete" ? undefined : (change.value?.parentMessageId ?? undefined)
        if (prev && prev !== next) {
          if (this.childByParent.get(prev)?.id === chId) this.childByParent.delete(prev)
          touched.add(prev)
        }
        if (next && change.value) { this.parentByCh.set(chId, next); this.childByParent.set(next, change.value); touched.add(next) }
        else this.parentByCh.delete(chId)
      }
      if (touched.size === 0) return
      const affected = new Set<Sub>(this.allSubs)
      for (const id of touched) for (const sub of this.byMsgId.get(id) ?? []) affected.add(sub)
      if (affected.size > 0) this.notify(affected)
    }, { includeInitialState: false })
    const offM = messages.on("status:change", () => {
      this.mutationEpoch += 1
      this.notifyAll()
    })
    const offC = channels.on("status:change", () => {
      this.mutationEpoch += 1
      if (channels.status === "ready") this.seedChannelIndex()
      this.notifyAll()
    })
    const offQc = this.registry.queryClient.getQueryCache().subscribe((event) => {
      this.mutationEpoch += 1
      const k = event.query.queryKey
      if (!isCommunityDbCollectionKey(k, this.registry.scopeId, "messages", "channels")) return
      if (k[3] === "messages") { if (messages.status !== "ready") this.notifyAll() }
      else if (channels.status !== "ready") { this.seedChannelIndex(); this.notifyAll() }
    })
    this.unsubAll = () => {
      this.mutationEpoch += 1
      msgSub.unsubscribe(); chSub.unsubscribe(); offM(); offC(); offQc()
      this.childByParent.clear(); this.parentByCh.clear(); this.previewByKey.clear()
    }
    this.seedChannelIndex()
    if (messages.status === "idle") void messages.preload().catch(() => undefined)
    if (channels.status === "idle") void channels.preload().catch(() => undefined)
  }

  subscribe(channelId: string | undefined, ids: readonly string[] | undefined, listener: () => void) {
    if (ids !== undefined && ids.length === 0) return { getSnapshot: () => EMPTY_READY, unsubscribe: () => {} }
    const subKey = makeSubKey(channelId, ids)
    const prev = this.previewByKey.get(subKey)
    const sub: Sub = { channelId, ids, subKey, listener, watchedReplyIds: new Set(), snapshot: EMPTY_IDLE }
    if (++this.totalSubs === 1) this.attach()
    addTo(this.subsByKey, subKey, sub)
    if (ids === undefined) this.allSubs.add(sub)
    else for (const id of ids) addTo(this.byMsgId, id, sub)
    const rows = this.buildRows(channelId, ids)
    const status = deriveStatus(this.registry)
    sub.snapshot = prev && prev.status === status && rowsEqual(prev.rows, rows) ? prev : { rows, status }
    this.previewByKey.delete(subKey)
    this.syncReplies(sub, rows)
    let disposed = false
    return {
      getSnapshot: () => sub.snapshot,
      unsubscribe: () => {
        if (disposed) return
        disposed = true
        if (sub.subKey !== null) delFrom(this.subsByKey, sub.subKey, sub)
        if (sub.ids === undefined) this.allSubs.delete(sub)
        else {
          for (const id of sub.ids) delFrom(this.byMsgId, id, sub)
          for (const id of sub.watchedReplyIds) delFrom(this.byReplyId, id, sub)
          sub.watchedReplyIds.clear()
        }
        if (--this.totalSubs === 0) { this.unsubAll?.(); this.unsubAll = null }
      },
    }
  }

  createManagedSubscription(): ManagedJoinedMessageSubscription {
    let targetChannelId: string | undefined
    let targetIds: readonly string[] | undefined
    let activeSub: Sub | null = null
    let preview: {
      channelId: string | undefined
      ids: readonly string[] | undefined
      attachedEpoch: number
      snapshot: JoinedMessageSnapshot
    } | null = null

    const canTrustPreview = (
      channelId: string | undefined,
      ids: readonly string[] | undefined,
      status: JoinedMessageStatus,
    ): boolean => Boolean(
      preview
      && this.unsubAll !== null
      && preview.attachedEpoch >= 0
      && preview.attachedEpoch === this.mutationEpoch
      && preview.channelId === channelId
      && idsEqual(preview.ids, ids)
      && preview.snapshot.status === status,
    )

    const reconcileSnapshot = (
      channelId: string | undefined,
      ids: readonly string[] | undefined,
      freshRows: readonly JoinedMessageRow[],
      status: JoinedMessageStatus,
      existingSnapshot?: JoinedMessageSnapshot,
    ): JoinedMessageSnapshot => {
      if (
        preview
        && preview.channelId === channelId
        && idsEqual(preview.ids, ids)
        && preview.snapshot.status === status
        && rowsEqual(preview.snapshot.rows, freshRows)
      ) {
        return preview.snapshot
      }
      if (
        existingSnapshot
        && existingSnapshot.status === status
        && rowsEqual(existingSnapshot.rows, freshRows)
      ) {
        return existingSnapshot
      }
      return { rows: freshRows, status }
    }

    const computeSnapshot = (
      channelId: string | undefined,
      ids: readonly string[] | undefined,
    ): JoinedMessageSnapshot => {
      if (ids !== undefined && ids.length === 0) return EMPTY_READY
      const status = deriveStatus(this.registry)
      if (
        activeSub
        && activeSub.channelId === channelId
        && activeSub.snapshot.status === status
        && isTailAppend(activeSub.ids, ids)
      ) {
        const tailRows = this.buildRowsForIds(channelId, ids!, activeSub.ids!.length)
        const rows = tailRows.length === 0
          ? activeSub.snapshot.rows
          : [...activeSub.snapshot.rows, ...tailRows]
        return { rows, status }
      }
      return { rows: this.buildRows(channelId, ids), status }
    }

    const sync = (channelId: string | undefined, ids: readonly string[] | undefined) => {
      targetChannelId = channelId
      targetIds = ids
      const sub = activeSub
      if (!sub) return
      if (sub.channelId === channelId && idsEqual(sub.ids, ids)) {
        preview = null
        return
      }
      const prevChannelId = sub.channelId
      const prevIds = sub.ids
      const status = deriveStatus(this.registry)
      if (prevChannelId === channelId && isTailAppend(prevIds, ids)) {
        const start = prevIds!.length
        for (let i = start; i < ids!.length; i += 1) {
          addTo(this.byMsgId, ids![i]!, sub)
        }
        sub.ids = ids
        if (canTrustPreview(channelId, ids, status)) {
          sub.snapshot = preview!.snapshot
          for (let i = sub.snapshot.rows.length - (ids!.length - start); i < sub.snapshot.rows.length; i += 1) {
            const replyToId = i >= 0 ? sub.snapshot.rows[i]?.message.replyToId : undefined
            if (replyToId && !sub.watchedReplyIds.has(replyToId)) {
              sub.watchedReplyIds.add(replyToId)
              addTo(this.byReplyId, replyToId, sub)
            }
          }
        } else {
          const tailRows = sub.snapshot.status === status
            ? this.buildRowsForIds(channelId, ids!, start)
            : null
          const freshRows = tailRows !== null
            ? (tailRows.length === 0 ? sub.snapshot.rows : [...sub.snapshot.rows, ...tailRows])
            : this.buildRows(channelId, ids)
          sub.snapshot = reconcileSnapshot(channelId, ids, freshRows, status, sub.snapshot)
          if (tailRows !== null) {
            for (const row of tailRows) {
              const replyToId = row.message.replyToId
              if (replyToId && !sub.watchedReplyIds.has(replyToId)) {
                sub.watchedReplyIds.add(replyToId)
                addTo(this.byReplyId, replyToId, sub)
              }
            }
          } else {
            this.syncReplies(sub, sub.snapshot.rows)
          }
        }
        preview = null
        return
      }

      if (prevIds === undefined && ids !== undefined) {
        this.allSubs.delete(sub)
        for (const id of ids) addTo(this.byMsgId, id, sub)
      } else if (prevIds !== undefined && ids === undefined) {
        for (const id of prevIds) delFrom(this.byMsgId, id, sub)
        for (const id of sub.watchedReplyIds) delFrom(this.byReplyId, id, sub)
        sub.watchedReplyIds.clear()
        this.allSubs.add(sub)
      } else if (prevIds !== undefined && ids !== undefined) {
        const prevSet = new Set(prevIds)
        const nextSet = new Set(ids)
        for (const id of prevSet) if (!nextSet.has(id)) delFrom(this.byMsgId, id, sub)
        for (const id of nextSet) if (!prevSet.has(id)) addTo(this.byMsgId, id, sub)
      }
      sub.channelId = channelId
      sub.ids = ids
      if (canTrustPreview(channelId, ids, status)) {
        sub.snapshot = preview!.snapshot
      } else {
        const freshRows = this.buildRows(channelId, ids)
        sub.snapshot = reconcileSnapshot(channelId, ids, freshRows, status, sub.snapshot)
      }
      this.syncReplies(sub, sub.snapshot.rows)
      preview = null
    }

    const subscribe = (listener: () => void) => {
      const sub: Sub = {
        channelId: targetChannelId,
        ids: targetIds,
        subKey: null,
        listener,
        watchedReplyIds: new Set(),
        snapshot: EMPTY_IDLE,
      }
      if (++this.totalSubs === 1) this.attach()
      if (targetIds === undefined) this.allSubs.add(sub)
      else for (const id of targetIds) addTo(this.byMsgId, id, sub)
      const status = deriveStatus(this.registry)
      const freshRows = this.buildRows(targetChannelId, targetIds)
      sub.snapshot = reconcileSnapshot(targetChannelId, targetIds, freshRows, status)
      preview = null
      this.syncReplies(sub, sub.snapshot.rows)
      activeSub = sub
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        if (activeSub === sub) activeSub = null
        if (sub.ids === undefined) this.allSubs.delete(sub)
        else {
          for (const id of sub.ids) delFrom(this.byMsgId, id, sub)
          for (const id of sub.watchedReplyIds) delFrom(this.byReplyId, id, sub)
          sub.watchedReplyIds.clear()
        }
        if (--this.totalSubs === 0) { this.unsubAll?.(); this.unsubAll = null }
      }
    }

    const getSnapshot = (
      channelId: string | undefined,
      ids: readonly string[] | undefined,
    ): JoinedMessageSnapshot => {
      if (activeSub && activeSub.channelId === channelId && idsEqual(activeSub.ids, ids)) {
        return activeSub.snapshot
      }
      const epochBefore = this.unsubAll !== null ? this.mutationEpoch : -1
      const next = computeSnapshot(channelId, ids)
      const attachedEpoch = this.unsubAll !== null && this.mutationEpoch === epochBefore ? epochBefore : -1
      if (
        preview
        && preview.channelId === channelId
        && idsEqual(preview.ids, ids)
        && preview.snapshot.status === next.status
        && rowsEqual(preview.snapshot.rows, next.rows)
      ) {
        preview.attachedEpoch = attachedEpoch
        return preview.snapshot
      }
      preview = { channelId, ids, attachedEpoch, snapshot: next }
      return next
    }

    return { subscribe, getSnapshot, sync }
  }

  getSnapshot(subKey: string, channelId: string | undefined, ids: readonly string[] | undefined): JoinedMessageSnapshot {
    const active = this.subsByKey.get(subKey)?.values().next().value
    if (active) return active.snapshot
    const prev = this.previewByKey.get(subKey)
    const rows = this.buildRows(channelId, ids)
    const status = deriveStatus(this.registry)
    if (prev && prev.status === status && rowsEqual(prev.rows, rows)) return prev
    const next: JoinedMessageSnapshot = { rows, status }
    if (this.previewByKey.size >= 32) this.previewByKey.clear()
    this.previewByKey.set(subKey, next)
    return next
  }
}

const hubs = new WeakMap<CommunityDbRegistry, MessageJoinSubscriptionHub>()
export function getMessageJoinSubscriptionHub(registry: CommunityDbRegistry): MessageJoinSubscriptionHub {
  return hubs.get(registry) ?? hubs.set(registry, new MessageJoinSubscriptionHub(registry)).get(registry)!
}

const noopSubscribe = () => () => {}
const serverUndefined = (): JoinedMessageSnapshot | undefined => undefined
const serverEmpty = (): JoinedMessageSnapshot => EMPTY_READY

export function useJoinedMessageSubscription(
  registry: CommunityDbRegistry | null,
  channelId: string | null | undefined,
  stableIds: readonly string[] | undefined,
) {
  const active = Boolean(registry && (channelId === undefined || !!channelId))
  const emptyList = active && stableIds !== undefined && stableIds.length === 0
  const hub = active && !emptyList && registry ? getMessageJoinSubscriptionHub(registry) : null
  const scopedChannelId = channelId ?? undefined
  const managed = useMemo(
    () => (hub ? hub.createManagedSubscription() : null),
    [hub],
  )
  useLayoutEffect(() => {
    managed?.sync(scopedChannelId, stableIds)
  }, [managed, scopedChannelId, stableIds])
  const subscribe = useCallback((listener: () => void) => (managed ? managed.subscribe(listener) : noopSubscribe()), [managed])
  const getSnapshot = useCallback(
    (): JoinedMessageSnapshot | undefined => (!active ? undefined : emptyList ? EMPTY_READY : managed?.getSnapshot(scopedChannelId, stableIds)),
    [active, emptyList, managed, scopedChannelId, stableIds],
  )
  const snap = useSyncExternalStore(subscribe, getSnapshot, emptyList ? serverEmpty : serverUndefined)
  return { registry, data: snap?.rows, status: snap?.status ?? "idle" }
}
