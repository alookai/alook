"use client"

import { useCallback, useMemo, useSyncExternalStore } from "react"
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

interface Sub {
  channelId: string | undefined
  ids: readonly string[] | undefined
  listener: () => void
  watchedReplyIds: Set<string>
  snapshot: JoinedMessageSnapshot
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

  private buildRows(channelId: string | undefined, ids: readonly string[] | undefined): readonly JoinedMessageRow[] {
    if (ids !== undefined && ids.length === 0) return EMPTY_ROWS
    const source: Iterable<MessageRow> = ids !== undefined
      ? ids.flatMap((id) => { const m = this.readMsg(id); return m ? [m] : [] })
      : this.readAllMsgs()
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
    const offM = messages.on("status:change", () => this.notifyAll())
    const offC = channels.on("status:change", () => { if (channels.status === "ready") this.seedChannelIndex(); this.notifyAll() })
    const offQc = this.registry.queryClient.getQueryCache().subscribe((event) => {
      const k = event.query.queryKey
      if (!isCommunityDbCollectionKey(k, this.registry.scopeId, "messages", "channels")) return
      if (k[3] === "messages") { if (messages.status !== "ready") this.notifyAll() }
      else if (channels.status !== "ready") { this.seedChannelIndex(); this.notifyAll() }
    })
    this.unsubAll = () => {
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
    const sub: Sub = { channelId, ids, listener, watchedReplyIds: new Set(), snapshot: EMPTY_IDLE }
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
        delFrom(this.subsByKey, subKey, sub)
        if (ids === undefined) this.allSubs.delete(sub)
        else {
          for (const id of ids) delFrom(this.byMsgId, id, sub)
          for (const id of sub.watchedReplyIds) delFrom(this.byReplyId, id, sub)
          sub.watchedReplyIds.clear()
        }
        if (--this.totalSubs === 0) { this.unsubAll?.(); this.unsubAll = null }
      },
    }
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
  const subKey = useMemo(() => makeSubKey(scopedChannelId, stableIds), [scopedChannelId, stableIds])
  const subscribe = useCallback((listener: () => void) => (hub ? hub.subscribe(scopedChannelId, stableIds, listener).unsubscribe : noopSubscribe()), [hub, scopedChannelId, stableIds])
  const getSnapshot = useCallback((): JoinedMessageSnapshot | undefined => (!active ? undefined : emptyList ? EMPTY_READY : hub?.getSnapshot(subKey, scopedChannelId, stableIds)), [active, emptyList, hub, subKey, scopedChannelId, stableIds])
  const snap = useSyncExternalStore(subscribe, getSnapshot, emptyList ? serverEmpty : serverUndefined)
  return { registry, data: snap?.rows, status: snap?.status ?? "idle" }
}
