"use client"

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { useSelector } from "@tanstack/react-store"
import { hashKey, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { useCommunityOnlineAccount } from "@/hooks/community/community-origin"
import { webSdk } from "@/lib/alook-sdk"
import { loadCommunityRequest } from "@/lib/community/account-cache-lifecycle"
import {
  channelRefAccessQualification,
  parseChannelRefDestination,
  type ChannelRefAccessState,
  type ChannelRefResources,
  type ChannelRefTarget,
} from "@/lib/community/messages/channel-ref"
import {
  isChannelRefPointersKey,
  pruneChannelRefPointers,
  readLiveChannelRefTarget,
  resolveChannelRefFromCommunityDb,
} from "@/lib/community/messages/channel-ref-pointers"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { isCommunityDbCollectionKey } from "@/lib/community-db/schema"
import {
  captureCommunityLiveSnapshotToken,
  assertCommunityLiveSnapshotOwnerCurrent,
  publishCommunityChannelRefResolution,
  type ChannelRefQueryResource,
} from "@/lib/community-db/sync"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityRuntime } from "@/stores/community/runtime"

export type ChannelRefTargetState = "loading" | "ready" | "missing" | "forbidden" | "error"

function resourceTarget(resource: ChannelRefQueryResource | undefined): ChannelRefTarget | undefined {
  return resource && resource.status === "ready" ? resource.target : undefined
}

function assertReferenceResource(client: QueryClient, state: ChannelRefAccessState, resource: ChannelRefQueryResource) {
  assertCommunityLiveSnapshotOwnerCurrent(client, resource.token, undefined)
  if (resource.access !== channelRefAccessQualification(state, resourceTarget(resource))) throw new DOMException("Stale reference access", "AbortError")
}

function isResourceValid(client: QueryClient, state: ChannelRefAccessState, resource: ChannelRefQueryResource | undefined): boolean {
  if (!resource) return false
  try {
    assertReferenceResource(client, state, resource)
    return true
  } catch {
    return false
  }
}

type ChannelRefDbSnapshot = readonly [
  ReturnType<typeof resolveChannelRefFromCommunityDb>,
  ChannelRefTarget | null,
]

const EMPTY_DB_SNAPSHOT: ChannelRefDbSnapshot = [{ status: "miss" }, null]

type RegistryLike = NonNullable<ReturnType<typeof useOptionalCommunityDbRegistry>>
type ChannelStruct = { id: string; serverId?: string | null; name?: string | null; parentChannelId?: string | null; type?: string | null; pending?: boolean; archived?: boolean }
type ServerStruct = { id: string; name?: string | null; discriminator?: string | null }
const channelSig = (ch: ChannelStruct) => `${ch.serverId ?? ""}\0${ch.name ?? ""}\0${ch.parentChannelId ?? ""}\0${ch.type ?? ""}\0${ch.pending ? 1 : 0}\0${ch.archived ? 1 : 0}`
const serverSig = (srv: ServerStruct) => `${srv.name ?? ""}\0${srv.discriminator ?? ""}`

function syncSigBatch<T extends { id: string }>(map: Map<string, string>, batch: readonly { type: string; key: unknown; value?: T }[], sigFn: (row: T) => string): boolean {
  let changed = false
  for (const item of batch) {
    const id = typeof item.key === "string" ? item.key : item.value?.id
    if (!id) continue
    if (item.type === "delete") { if (map.delete(id)) changed = true }
    else if (item.value) { const sig = sigFn(item.value); if (map.get(id) !== sig) { map.set(id, sig); changed = true } }
  }
  return changed
}

class ChannelRefDbHub {
  private readonly listeners = new Set<() => void>()
  private readonly colSig = { channels: new Map<string, string>(), servers: new Map<string, string>() }
  private readonly pendingQuerySync = { channels: false, servers: false }
  private unsubAll: (() => void) | null = null

  constructor(private readonly client: QueryClient, private readonly registry: RegistryLike | null) {}
  private notifyAll() { for (const listener of this.listeners) listener() }

  private attach() {
    if (this.unsubAll !== null) return
    const registry = this.registry
    if (registry) {
      for (const row of registry.collections.channels.values()) this.colSig.channels.set(row.id, channelSig(row))
      for (const row of registry.collections.servers.values()) this.colSig.servers.set(row.id, serverSig(row))
    }
    const offQuery = this.client.getQueryCache().subscribe((event) => {
      const k = event.query.queryKey
      if (isChannelRefPointersKey(k)) { this.notifyAll(); return }
      if (!registry || !isCommunityDbCollectionKey(k, registry.scopeId, "channels", "servers")) return
      const name = k[3] as "channels" | "servers"
      if (registry.collections[name].status === "ready") {
        if (!this.pendingQuerySync[name]) return
        this.pendingQuerySync[name] = false
      }
      this.notifyAll()
    })
    const srvSub = registry?.collections.servers.subscribeChanges((batch) => {
      if (syncSigBatch(this.colSig.servers, batch, serverSig)) { this.pendingQuerySync.servers = true; this.notifyAll() }
    }, { includeInitialState: false })
    const chSub = registry?.collections.channels.subscribeChanges((batch) => {
      if (syncSigBatch(this.colSig.channels, batch, channelSig)) { this.pendingQuerySync.channels = true; this.notifyAll() }
    }, { includeInitialState: false })
    this.unsubAll = () => {
      offQuery(); srvSub?.unsubscribe(); chSub?.unsubscribe()
      this.colSig.channels.clear(); this.colSig.servers.clear()
      this.pendingQuerySync.channels = false; this.pendingQuerySync.servers = false
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    if (this.listeners.size === 1) this.attach()
    return () => { if (this.listeners.delete(listener) && this.listeners.size === 0) { this.unsubAll?.(); this.unsubAll = null } }
  }
}

const channelRefHubsByClient = new WeakMap<QueryClient, { noRegistry?: ChannelRefDbHub; byRegistry: WeakMap<RegistryLike, ChannelRefDbHub> }>()
function getChannelRefDbHub(client: QueryClient, registry: RegistryLike | null): ChannelRefDbHub {
  let bucket = channelRefHubsByClient.get(client)
  if (!bucket) { bucket = { byRegistry: new WeakMap() }; channelRefHubsByClient.set(client, bucket) }
  if (!registry) return (bucket.noRegistry ??= new ChannelRefDbHub(client, null))
  let hub = bucket.byRegistry.get(registry)
  if (!hub) { hub = new ChannelRefDbHub(client, registry); bucket.byRegistry.set(registry, hub) }
  return hub
}

function channelRefTargetsEqual(a: ChannelRefTarget | null, b: ChannelRefTarget | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    (a.server?.id ?? null) === (b.server?.id ?? null)
    && (a.server?.name ?? null) === (b.server?.name ?? null)
    && a.channel.id === b.channel.id
    && a.channel.name === b.channel.name
    && (a.channel.parentChannelId ?? null) === (b.channel.parentChannelId ?? null)
  )
}

function channelRefLookupEqual(
  a: ReturnType<typeof resolveChannelRefFromCommunityDb>,
  b: ReturnType<typeof resolveChannelRefFromCommunityDb>,
): boolean {
  if (a === b) return true
  if (a.status !== b.status) return false
  if (a.status === "ready" && b.status === "ready") {
    return channelRefTargetsEqual(a.target, b.target)
  }
  return true
}

function readDbState(
  registry: ReturnType<typeof useOptionalCommunityDbRegistry>,
  destination: ReturnType<typeof parseChannelRefDestination>,
  lifetime: number,
  queryTarget: ChannelRefTarget | undefined,
): ChannelRefDbSnapshot {
  if (!destination || lifetime < 0) return EMPTY_DB_SNAPSHOT
  const lookup = resolveChannelRefFromCommunityDb(registry, destination)
  const live = queryTarget ? readLiveChannelRefTarget(registry, queryTarget) : null
  return [lookup, live]
}

export function useChannelRefTarget(ref: string) {
  const client = useQueryClient()
  const runtime = useCommunityRuntime()
  const registry = useOptionalCommunityDbRegistry()
  const onlineAccount = useCommunityOnlineAccount()
  const destination = useMemo(() => parseChannelRefDestination(ref), [ref])
  const lifetime = useSelector(runtime.lifecycle, state => state.active ? state.generation : -1)
  const accountEpoch = useSelector(runtime.ws, state => state.profileAccountEpoch)
  const qualification = useMemo(() => ({ accountEpoch, accessEpoch: 0, lifetime, scopes: [] }), [accountEpoch, lifetime])
  const queryKey = useMemo(() => communityKeys.channelRefTarget(destination?.ref ?? "", qualification), [destination?.ref, qualification])
  const query = useQuery<ChannelRefQueryResource>({
    queryKey,
    queryFn: async ({ signal }) => {
      const token = captureCommunityLiveSnapshotToken(client), snapshot = runtime.ws.get()
      const known = resourceTarget(client.getQueryData<ChannelRefQueryResource>(queryKey))
      const access = channelRefAccessQualification(snapshot, known)
      const assert = () => {
        assertCommunityLiveSnapshotOwnerCurrent(client, token, signal)
        if (access !== channelRefAccessQualification(runtime.ws.get(), known)) throw new DOMException("Stale reference request", "AbortError")
      }
      try {
        type RefRes = { target: ChannelRefTarget; resources?: ChannelRefResources }
        const data = await loadCommunityRequest(
          (o) => webSdk.channels.resolveRef<RefRes>(destination!.ref, o), token, signal, assert,
        )
        const resource: ChannelRefQueryResource = {
          status: "ready",
          target: data.target,
          token,
          access: channelRefAccessQualification(snapshot, data.target),
        }
        assertReferenceResource(client, runtime.ws.get(), resource)
        if (token.registry) {
          await publishCommunityChannelRefResolution(client, destination!.ref, data.target, data.resources, { token, signal })
        }
        return resource
      } catch (error) {
        if (token.registry && error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          try {
            assert()
            pruneChannelRefPointers(token.registry, { refs: new Set([destination!.ref]) })
          } catch {}
        }
        throw error
      }
    },
    enabled: !!destination && lifetime >= 0 && onlineAccount,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })

  const queryTarget = resourceTarget(query.data)
  const access = useSelector(runtime.ws, state => channelRefAccessQualification(state, queryTarget))
  const key = hashKey(queryKey)
  const observed = useRef<{ key: string; access: string } | undefined>(undefined)
  const enabled = !!destination && lifetime >= 0 && onlineAccount
  useEffect(() => {
    const previous = observed.current
    observed.current = { key, access }
    if (!previous || previous.key !== key || previous.access === access || !enabled) return
    const current = client.getQueryCache().find({ queryKey, exact: true })
    if (!current) return
    const resource = current.state.data as ChannelRefQueryResource | undefined
    if (resource) {
      try { assertReferenceResource(client, runtime.ws.get(), resource); return } catch {}
    }
    let active = true
    const filters = { queryKey, exact: true, predicate: (candidate: typeof current) => candidate === current }
    void client.cancelQueries(filters).then(() => {
      if (active && runtime.lifecycle.get().active && client.getQueryCache().get(current.queryHash) === current) return client.invalidateQueries(filters)
    }).catch(() => undefined)
    return () => { active = false }
  }, [key, access, enabled, client, queryKey, runtime.ws, runtime.lifecycle])

  const subscribeDb = useCallback(
    (notify: () => void) => getChannelRefDbHub(client, registry).subscribe(notify),
    [client, registry],
  )

  const cachedSnapshotRef = useRef<ChannelRefDbSnapshot>(EMPTY_DB_SNAPSHOT)

  const readDbSnapshot = useCallback((): ChannelRefDbSnapshot => {
    const next = readDbState(registry, destination, lifetime, queryTarget)
    const prev = cachedSnapshotRef.current
    if (channelRefLookupEqual(prev[0], next[0]) && channelRefTargetsEqual(prev[1], next[1])) {
      return prev
    }
    cachedSnapshotRef.current = next
    return next
  }, [destination, lifetime, queryTarget, registry])

  const [dbLookup, liveQueryTarget] = useSyncExternalStore(
    subscribeDb,
    readDbSnapshot,
    () => EMPTY_DB_SNAPSHOT,
  )

  // Strict click navigation gate: only confirmed in-session, settled, non-fetching, non-revoked targets may navigate.
  const currentTarget = () => {
    const current = client.getQueryState<ChannelRefQueryResource>(queryKey)
    if (!query.data || query.data.status !== "ready" || query.isFetching || lifetime < 0
      || current?.status !== "success" || current.fetchStatus !== "idle" || current.data !== query.data) return null
    try {
      assertReferenceResource(client, runtime.ws.get(), query.data)
      const target = readLiveChannelRefTarget(registry, query.data.target)
      if (runtime.ws.actions.isChannelAccessRevoked(target.channel.id, target.server?.id ?? null, target.channel.parentChannelId ?? undefined)) return null
      return target
    } catch {
      return null
    }
  }

  const verifiedTarget = currentTarget()
  const queryRevoked = !!liveQueryTarget && runtime.ws.actions.isChannelAccessRevoked(
    liveQueryTarget.channel.id,
    liveQueryTarget.server?.id ?? null,
    liveQueryTarget.channel.parentChannelId ?? undefined,
  )
  const revoked = queryRevoked || dbLookup.status === "revoked"
  const authoritativeForbidden = !query.isFetching && (
    (query.data?.status === "forbidden" && isResourceValid(client, runtime.ws.get(), query.data))
    || (query.error instanceof ApiError && query.error.status === 403)
  )
  const authoritativeMissing = !query.isFetching && (
    (query.data?.status === "missing" && isResourceValid(client, runtime.ws.get(), query.data))
    || (query.error instanceof ApiError && (query.error.status === 404 || query.error.status === 400))
  )

  // SWR display target: renders cached community-db / previous label without reverting to loading during revalidation.
  const swrTarget = !destination || lifetime < 0 || revoked || authoritativeForbidden || authoritativeMissing
    ? null
    : verifiedTarget
      ?? (query.isFetching && liveQueryTarget && isResourceValid(client, runtime.ws.get(), query.data) ? liveQueryTarget : null)
      ?? (dbLookup.status === "ready" ? dbLookup.target : null)

  const state: ChannelRefTargetState = !destination ? "missing"
    : lifetime < 0 ? "loading"
      : revoked || authoritativeForbidden ? "forbidden"
        : authoritativeMissing ? "missing"
          : swrTarget ? "ready"
            : !query.isFetching && query.isError ? "error"
              : "loading"

  return {
    target: state === "ready" ? swrTarget : null,
    state,
    messageSeq: destination?.messageSeq,
    currentTarget,
    retry: () => query.refetch(),
  }
}
