import { CommunityResourceError } from "@/lib/errors"
import { ZodError, type z } from "zod"
import type { CommunityProfilePatch } from "@/lib/community/models/people"
import { CommunityResourceProfileSchema, type CommunityResourceProfile, type CommunityDmsRead as DmsResponse } from "@alook/shared"
import type { queries } from "@alook/shared/db"
import { reconcileExistingServerDirectoryWindows, type ServerDirectorySnapshot } from "@/lib/community/channels/server-directory-window"
import { getCommunityRuntime } from "@/stores/community/runtime-owner"
import { notifyManager, type QueryClient } from "@tanstack/react-query"
import type { FoldersResponse, ServersResponse } from "@/lib/community/models/navigation"
import { messageProfileIds, type Msg } from "@/lib/community/models/message"
import type { NotificationSettings } from "@/lib/community/models/notification"
import { communityKeys } from "@/lib/query-keys"
import { beginCommunityProfileSeed, type CommunityProfileSeedSnapshot, communityUserProfilePatch, patchProfilePreservingGlobalBot, writeCommunityProfilePatches, isCommunityProfileRetired } from "@/lib/community/social/profile-seed"
import { pruneChannelRefPointersAgainstDb } from "@/lib/community/messages/channel-ref-pointers"
import { clearTypingIndicator } from "@/lib/community/messages/typing"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { channelMembershipKey, serverMembershipKey, communityCollectionSchemas, type CommunityCollectionRows, type ChannelRow, type MessageRow, type ProfileRow, type ServerMembershipRow } from "./schema"
import { writeCommunityCollectionRows, writeCommunityCollectionChanges, readCommunityCollectionRow, readCommunityCollectionRows, withCommunityCollectionWrites, afterCommunityCollectionWrites, parseCommunityCollectionRows } from "./write"
import { canonicalChannelMessages } from "./resources"
import type { CommunityRestoredCollections } from "@/lib/query-persister"
import { directoryWindowComplete, directoryWindowProfileIds, projectDirectoryWindow, readLiveDirectoryWindow } from "@/lib/community/directory-window-persistence"
import type { AuxiliaryWindowScope } from "@/lib/community/auxiliary-window-contract"
import { retireBotCaches } from "@/lib/community/bots/bot-cache-lifecycle"
import { readBotDirectoryWindow } from "@/lib/community/bots/bot-directory-window"

type CollectionName = keyof CommunityDbRegistry["collections"]

export type SnapshotIngestMode = "authoritative" | "merge"

export function completeCommunityPublication<T>(owner: QueryClient | CommunityDbRegistry, publish: () => T) {
  const registry = "collections" in owner ? owner : getCommunityDbRegistry(owner)
  return registry ? withCommunityCollectionWrites(registry, publish) : publish()
}

type CanonicalRevisionState = {
  revision: number
  entityRevisions: Map<string, number>
  fieldRevisions: Map<string, Map<string, number>>
  pendingOperations: Map<string, CanonicalPendingOperation[]>
  restoreReplacements: Array<{ name: CollectionName; owns: (row: object) => boolean }>
}

type CanonicalPendingOperation =
  | { revision: number; kind: "patch"; apply: (row: object) => object }
  | { revision: number; kind: "delete" }

type CanonicalWriteContext =
  | { kind: "event" }
  | { kind: "query"; requestRevision: number; profileSnapshot: CommunityProfileSeedSnapshot }

const MAX_TRACKED_ENTITY_REVISIONS = 4096

const canonicalRevisionStates = new WeakMap<QueryClient, CanonicalRevisionState>()

export const canonicalWriteContexts = new WeakMap<QueryClient, CanonicalWriteContext>()

export function writeCanonicalProfilePatches(registry: CommunityDbRegistry, patches: readonly CommunityProfilePatch[], resourceSeed = false) {
  const context = canonicalWriteContexts.get(registry.queryClient)
  return writeCommunityProfilePatches(patches, registry, context?.kind === "query" ? { snapshot: context.profileSnapshot } : { event: context?.kind === "event", resourceSeed })
}

export function canonicalRevisionState(queryClient: QueryClient) {
  let state = canonicalRevisionStates.get(queryClient)
  if (!state) {
    state = { revision: 0, entityRevisions: new Map(), fieldRevisions: new Map(), pendingOperations: new Map(), restoreReplacements: [] }
    canonicalRevisionStates.set(queryClient, state)
  }
  return state
}

function setBoundedRevisionEntry(state: CanonicalRevisionState, entityKey: string, revision: number, fields: readonly string[]) {
  state.entityRevisions.delete(entityKey)
  state.entityRevisions.set(entityKey, revision)
  let fieldMap = state.fieldRevisions.get(entityKey)
  if (!fieldMap) {
    fieldMap = new Map()
  } else {
    state.fieldRevisions.delete(entityKey)
  }
  for (const field of fields) fieldMap.set(field, revision)
  state.fieldRevisions.set(entityKey, fieldMap)
  while (state.entityRevisions.size > MAX_TRACKED_ENTITY_REVISIONS) {
    const oldestKey = state.entityRevisions.keys().next().value as string | undefined
    if (!oldestKey) break
    state.entityRevisions.delete(oldestKey)
    state.fieldRevisions.delete(oldestKey)
    state.pendingOperations.delete(oldestKey)
  }
}

function updateCanonicalRevisions(queryClient: QueryClient, update: (state: CanonicalRevisionState) => void) {
  update(canonicalRevisionState(queryClient))
}

export function canonicalEntityKey(name: CollectionName, key: string) {
  return `${name}:${key}`
}

type CompleteChannelRoster = { channelId: string; relation: "access" | "notify" }

function canonicalMembershipPresence(
  registry: CommunityDbRegistry,
  name: "channelMemberships" | "serverMemberships",
  key: string,
) {
  if (registry.collections[name].get(key) !== undefined || readCommunityCollectionRow(registry, name, key) !== undefined) return true
  if (canonicalRevisionState(registry.queryClient).pendingOperations.get(canonicalEntityKey(name, key))?.some((operation) => operation.kind === "delete")) return false
  return undefined
}

export function getCanonicalCommunityTypingMembership(
  queryClient: QueryClient,
  channelId: string,
  userId: string,
  completeRoster?: CompleteChannelRoster,
): boolean | undefined {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.runtime.lifecycle.get().active) return undefined
  const readChannel = (id: string) => registry.collections.channels.get(id) ?? readCommunityCollectionRow(registry, "channels", id)
  const channel = readChannel(channelId)
  const accessScope = registry.runtime.ws.get().channelAccessScopes.get(channelId)
  const serverId = channel?.serverId ?? accessScope?.serverId
  const parentChannelId = channel?.parentChannelId ?? accessScope?.parentChannelId
  const relationPresence = (id: string, relation: "access" | "notify") => {
    const presence = canonicalMembershipPresence(registry, "channelMemberships", channelMembershipKey(id, userId, relation))
    if (presence !== undefined) return presence
    if (completeRoster?.channelId === id && completeRoster.relation === relation) return false
    const roster = queryClient.getQueryData<{ serverId: string | null; relation: "access" | "notify"; members: readonly { userId: string }[]; hasMore?: boolean }>(communityKeys.channelMembers(id, relation))
    const rosterChannel = readChannel(id)
    if (roster?.relation === relation && (!rosterChannel || roster.serverId === rosterChannel.serverId)
      && !roster.hasMore && !roster.members.some((member) => member.userId === userId)) return false
    return undefined
  }
  const serverPresence = serverId ? canonicalMembershipPresence(registry, "serverMemberships", serverMembershipKey(serverId, userId)) : undefined
  const anchor = parentChannelId ? readChannel(parentChannelId) : channel
  const categoryRow = anchor?.categoryId
    ? (registry.collections.categories.get(anchor.categoryId) ?? readCommunityCollectionRow(registry, "categories", anchor.categoryId))
    : undefined
  const category = categoryRow && categoryRow.serverId === serverId ? categoryRow : undefined
  const publicAnchor = !!serverId && !!anchor && (anchor.categoryId === null || category?.private === false)
  const accessPresence = publicAnchor && serverPresence !== undefined ? serverPresence
    : parentChannelId ? relationPresence(parentChannelId, "access") : relationPresence(channelId, "access")
  const membership = channel?.type === "thread" || parentChannelId
    ? [relationPresence(channelId, "notify"), accessPresence]
    : [accessPresence, channel ? true : relationPresence(channelId, "notify")]
  if (serverId) membership.push(serverPresence)
  return membership.includes(false) ? false : membership.every((present) => present === true) ? true : undefined
}

export function pruneCanonicalTypingMembership(registry: CommunityDbRegistry, completeRoster?: CompleteChannelRoster) {
  if (getCommunityDbRegistry(registry.queryClient) !== registry || !registry.runtime.lifecycle.get().active) return
  for (const [scopeKey, users] of registry.runtime.ui.get().typingByScope) {
    if (!scopeKey.startsWith("ch:") && !scopeKey.startsWith("dm:")) continue
    for (const userId of users.keys()) {
      if (getCanonicalCommunityTypingMembership(registry.queryClient, scopeKey.slice(3), userId, completeRoster) === false) {
        clearTypingIndicator(registry.queryClient, scopeKey, userId)
      }
    }
  }
}

export function isProtectedFromQueryWrite(
  registry: CommunityDbRegistry,
  name: CollectionName,
  key: string,
) {
  const context = canonicalWriteContexts.get(registry.queryClient)
  if (context?.kind !== "query") return false
  return (canonicalRevisionState(registry.queryClient).entityRevisions.get(
    canonicalEntityKey(name, key),
  ) ?? 0) > context.requestRevision
}

export function recordEventWrites(
  registry: CommunityDbRegistry,
  name: CollectionName,
  keys: Iterable<string>,
  fields: readonly string[] = ["*"],
) {
  if (canonicalWriteContexts.get(registry.queryClient)?.kind !== "event") return
  updateCanonicalRevisions(registry.queryClient, (state) => {
    for (const key of new Set(keys)) {
      state.revision += 1
      setBoundedRevisionEntry(state, canonicalEntityKey(name, key), state.revision, fields)
    }
  })
}

export function recordEventPatches<T extends object>(
  registry: CommunityDbRegistry,
  name: CollectionName,
  keys: Iterable<string>,
  patch: (row: T) => T,
  presentKeys: ReadonlySet<string>,
  fields: readonly string[] = ["*"],
) {
  if (canonicalWriteContexts.get(registry.queryClient)?.kind !== "event") return
  updateCanonicalRevisions(registry.queryClient, (state) => {
    for (const key of new Set(keys)) {
      state.revision += 1
      const entityKey = canonicalEntityKey(name, key)
      setBoundedRevisionEntry(state, entityKey, state.revision, fields)
      if (presentKeys.has(key)) {
        state.pendingOperations.delete(entityKey)
        continue
      }
      const pending = state.pendingOperations.get(entityKey) ?? []
      pending.push({
        revision: state.revision,
        kind: "patch",
        apply: patch as unknown as (row: object) => object,
      })
      state.pendingOperations.set(entityKey, pending)
    }
  })
}

function recordEventDeletes(
  registry: CommunityDbRegistry,
  name: CollectionName,
  keys: Iterable<string>,
) {
  if (canonicalWriteContexts.get(registry.queryClient)?.kind !== "event") return
  updateCanonicalRevisions(registry.queryClient, (state) => {
    for (const key of new Set(keys)) {
      state.revision += 1
      const entityKey = canonicalEntityKey(name, key)
      setBoundedRevisionEntry(state, entityKey, state.revision, ["*"])
      state.pendingOperations.set(entityKey, [{
        revision: state.revision,
        kind: "delete",
      }])
    }
  })
}

function clearPendingOperations(
  registry: CommunityDbRegistry,
  name: CollectionName,
  keys: Iterable<string>,
) {
  updateCanonicalRevisions(registry.queryClient, (state) => {
    for (const key of keys) state.pendingOperations.delete(canonicalEntityKey(name, key))
  })
}

function mergePendingOperationsIntoQueryRow<T extends object>(
  registry: CommunityDbRegistry,
  name: CollectionName,
  key: string,
  schema: z.ZodType<T>,
  incoming: T,
) {
  const context = canonicalWriteContexts.get(registry.queryClient)
  if (context?.kind !== "query") return incoming
  const operations = canonicalRevisionState(registry.queryClient).pendingOperations
    .get(canonicalEntityKey(name, key))
    ?.filter((operation) => operation.revision > context.requestRevision)
  if (!operations?.length) return undefined
  let next: object | undefined = incoming
  for (const operation of operations) {
    if (operation.kind === "delete") next = undefined
    else if (next) next = operation.apply(next)
  }
  if (!next) return undefined
  clearPendingOperations(registry, name, [key])
  return schema.parse(next)
}

export function withCanonicalWriteContext<T>(
  queryClient: QueryClient,
  context: CanonicalWriteContext,
  publish: () => T,
) {
  const previous = canonicalWriteContexts.get(queryClient)
  canonicalWriteContexts.set(queryClient, context)
  try {
    return publish()
  } finally {
    if (previous) canonicalWriteContexts.set(queryClient, previous)
    else canonicalWriteContexts.delete(queryClient)
  }
}

export function afterCanonicalWrites(registry: CommunityDbRegistry, publish: () => void | Promise<unknown>) {
  const context = canonicalWriteContexts.get(registry.queryClient)
  return afterCommunityCollectionWrites(registry, () => context ? withCanonicalWriteContext(registry.queryClient, context, publish) : publish())
}

function collectionSchema<N extends CollectionName>(name: N) {
  return communityCollectionSchemas[name] as unknown as z.ZodType<CommunityCollectionRows[N]>
}

export function collectionRows<N extends CollectionName>(registry: CommunityDbRegistry, name: N): CommunityCollectionRows[N][] {
  return readCommunityCollectionRows(registry, name)
}

function collectionKey<N extends CollectionName>(registry: CommunityDbRegistry, name: N) {
  const collection = registry.collections[name] as { getKeyFromItem: (row: CommunityCollectionRows[N]) => string }
  return (row: CommunityCollectionRows[N]) => collection.getKeyFromItem(row)
}

function reconcileDirectoryChanges<N extends CollectionName>(registry: CommunityDbRegistry, name: N, before: readonly CommunityCollectionRows[N][], after: readonly CommunityCollectionRows[N][]) {
  if (name === "serverMemberships") {
    const next = new Map((after as readonly ServerMembershipRow[]).map(row => [row.id, row]))
    const lost = (before as readonly ServerMembershipRow[]).filter(row => row.viewer && row.userId === registry.accountId
      && (row.role === "admin" || row.role === "owner") && !["admin", "owner"].includes(next.get(row.id)?.role ?? ""))
    if (lost.length) void retireBotCaches(registry, lost.map(row => ({ kind: "server-admin", id: row.serverId })))
      .catch(error => console.error("Admin directory retirement failed", error))
  }
  if (name !== "channels" && name !== "categories") return
  const scope = (row: CommunityCollectionRows[N]) => {
    const value = row as CommunityCollectionRows["channels"] | CommunityCollectionRows["categories"]
    return !value.pending && (name === "categories" || (value as CommunityCollectionRows["channels"]).parentChannelId === null) ? value.serverId : null
  }
  const previous = new Map(before.map(row => [(row as { id: string }).id, scope(row)]))
  const next = new Map(after.map(row => [(row as { id: string }).id, scope(row)]))
  const affected = new Set<string>()
  for (const id of new Set([...previous.keys(), ...next.keys()])) {
    const oldScope = previous.get(id), newScope = next.get(id)
    if (oldScope === newScope) continue
    if (oldScope) affected.add(oldScope)
    if (newScope) affected.add(newScope)
  }
  for (const serverId of affected) void afterCommunityCollectionWrites(registry, () => reconcileExistingServerDirectoryWindows(registry, new Set([serverId])), `directory:${serverId}`)
}

function retireAuxiliaryRows<N extends CollectionName>(registry: CommunityDbRegistry, name: N, removed: readonly CommunityCollectionRows[N][]) {
  if (!removed.length) return
  const scopes: AuxiliaryWindowScope[] = name === "serverMemberships"
    ? (removed as readonly CommunityCollectionRows["serverMemberships"][]).map(row => ({ kind: "server-member", serverId: row.serverId, memberId: row.memberId }))
    : name === "channelMemberships"
      ? (removed as readonly CommunityCollectionRows["channelMemberships"][]).map(row => ({ kind: "channel-member", channelId: row.channelId, userId: row.userId, relation: row.relation }))
      : name === "friendships" ? (removed as readonly CommunityCollectionRows["friendships"][]).filter(row => row.kind === "accepted").map(row => ({ kind: "friendship", id: row.id })) : []
  if (scopes.length) void registry.retireAuxiliaryDisk(scopes).catch((error: unknown) => console.error("Directory cache retirement failed", error))
}

let attentionWriteHook: ((registry: CommunityDbRegistry) => void) | null = null

export function registerAttentionWriteHook(hook: (registry: CommunityDbRegistry) => void) {
  attentionWriteHook = hook
}

function notifyAttentionCollectionWrite(registry: CommunityDbRegistry) {
  attentionWriteHook?.(registry)
}

function mergeProtectedQueryRow<T extends object>(
  previous: T,
  incoming: T,
  revisions: ReadonlyMap<string, number> | undefined,
  requestRevision: number,
): T {
  if (!revisions || revisions.size === 0) return incoming
  if ((revisions.get("*") ?? 0) > requestRevision) return previous
  let merged: Record<string, unknown> | null = null
  for (const [field, revision] of revisions) {
    if (revision <= requestRevision || !(field in previous)) continue
    merged ??= { ...(incoming as Record<string, unknown>) }
    merged[field] = (previous as Record<string, unknown>)[field]
  }
  return (merged ?? incoming) as T
}

export function replaceRows<N extends CollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  incoming: CommunityCollectionRows[N][],
  owns: (row: CommunityCollectionRows[N]) => boolean,
  eventFields?: readonly string[],
) {
  if (!registry.restoration.get().captured && canonicalWriteContexts.get(registry.queryClient)?.kind === "query") {
    updateCanonicalRevisions(registry.queryClient, (state) => {
      state.restoreReplacements = [...state.restoreReplacements, { name, owns: owns as (row: object) => boolean }]
    })
  }
  const schema = collectionSchema(name)
  const getKey = collectionKey(registry, name)
  const parsedIncoming = parseCommunityCollectionRows(registry, name, incoming)
  const current = collectionRows(registry, name)
  const nextByKey = new Map(current.flatMap((row) => {
    const key = getKey(row)
    return !owns(row) || isProtectedFromQueryWrite(registry, name, key)
      ? [[key, row] as const]
      : []
  }))
  for (const row of parsedIncoming) {
    const key = getKey(row)
    if (!isProtectedFromQueryWrite(registry, name, key)) {
      nextByKey.set(key, row)
      clearPendingOperations(registry, name, [key])
      continue
    }
    if (nextByKey.has(key)) {
      const context = canonicalWriteContexts.get(registry.queryClient)
      const revisions = canonicalRevisionState(registry.queryClient).fieldRevisions.get(canonicalEntityKey(name, key))
      if (context?.kind === "query") {
        const previous = nextByKey.get(key)!
        nextByKey.set(key, mergeProtectedQueryRow(previous, row, revisions, context.requestRevision))
      }
      clearPendingOperations(registry, name, [key])
      continue
    }
    const merged = mergePendingOperationsIntoQueryRow(registry, name, key, schema, row)
    if (merged) nextByKey.set(key, merged)
  }
  const next = [...nextByKey.values()]
  void writeCommunityCollectionRows(registry, name, next, getKey)
  const nextKeys = new Set(next.map(getKey))
  retireAuxiliaryRows(registry, name, current.filter(row => !nextKeys.has(getKey(row))))
  if (name === "attentionScopes" || name === "attentionItems") notifyAttentionCollectionWrite(registry)
  const touched = new Set([...current.filter(owns).map(getKey), ...parsedIncoming.map(getKey)])
  reconcileDirectoryChanges(registry, name, current.filter(row => touched.has(getKey(row))), next.filter(row => touched.has(getKey(row))))
  recordEventWrites(registry, name, [
    ...current.filter(owns).map(getKey),
    ...parsedIncoming.map(getKey),
  ], eventFields)
  if (name === "channelMemberships" || name === "serverMemberships") pruneCanonicalTypingMembership(registry)
}

export function upsertRows<N extends CollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  incoming: CommunityCollectionRows[N][],
  eventFields?: readonly string[],
) {
  const schema = collectionSchema(name), getKey = collectionKey(registry, name)
  const parsed = parseCommunityCollectionRows(registry, name, incoming)
  const before = new Map<string, CommunityCollectionRows[N]>(), next = new Map<string, CommunityCollectionRows[N]>()
  for (const row of parsed) {
    const key = getKey(row)
    const previous = next.get(key) ?? readCommunityCollectionRow(registry, name, key)
    if (previous && !before.has(key)) before.set(key, previous)
    if (!isProtectedFromQueryWrite(registry, name, key)) {
      next.set(key, row)
      clearPendingOperations(registry, name, [key])
    } else if (previous) {
      const context = canonicalWriteContexts.get(registry.queryClient)
      const revisions = canonicalRevisionState(registry.queryClient).fieldRevisions.get(canonicalEntityKey(name, key))
      if (context?.kind === "query") next.set(key, mergeProtectedQueryRow(previous, row, revisions, context.requestRevision))
      else next.set(key, previous)
      clearPendingOperations(registry, name, [key])
    } else {
      const merged = mergePendingOperationsIntoQueryRow(registry, name, key, schema, row)
      if (merged) next.set(key, merged)
    }
  }
  void writeCommunityCollectionChanges(registry, name, [...next.values()])
  if (name === "attentionScopes" || name === "attentionItems") notifyAttentionCollectionWrite(registry)
  reconcileDirectoryChanges(registry, name, [...before.values()], [...next.values()])
  recordEventWrites(registry, name, parsed.map(getKey), eventFields)
  if (name === "channelMemberships" || name === "serverMemberships") pruneCanonicalTypingMembership(registry)
}

export function discardCommunityRestoreReplacements(registry: CommunityDbRegistry) {
  updateCanonicalRevisions(registry.queryClient, (state) => { state.restoreReplacements = [] })
}

export async function restoreCommunityCollections(registry: CommunityDbRegistry, input: CommunityRestoredCollections) {
  const client = registry.queryClient
  const token = captureCommunityLiveSnapshotToken(client)
  assertCommunitySnapshotTokenCurrent(client, token, undefined)
  const replacements = canonicalRevisionState(client).restoreReplacements
  const excluded = (name: CollectionName, row: object) => replacements.some((replacement) => replacement.name === name && replacement.owns(row))
  const currentServers = new Set(collectionRows(registry, "servers").map((row) => row.id))
  const currentChannels = new Map(collectionRows(registry, "channels").map((row) => [row.id, row]))
  const blockedServers = new Set((input.servers?.rows ?? []).filter((row) => !currentServers.has(row.id) && excluded("servers", row)).map((row) => row.id))
  const blockedChannels = new Set((input.channels?.rows ?? []).filter((row) => !currentChannels.has(row.id) && (excluded("channels", row) || !!row.serverId && blockedServers.has(row.serverId))).map((row) => row.id))
  const channels = new Map([...(input.channels?.rows ?? []).map((row) => [row.id, row] as const), ...currentChannels])
  const isRetiredChannel = (id: string) => {
    const channel = channels.get(id)
    return blockedChannels.has(id)
      || !!channel?.parentChannelId && blockedChannels.has(channel.parentChannelId)
      || registry.runtime.ws.actions.isChannelAccessRevoked(id, channel?.serverId, channel?.parentChannelId ?? undefined)
  }
  const eligible = (name: CollectionName, row: object) => {
    const fields = row as Record<string, unknown>
    if (name === "profiles" && typeof fields.id === "string" && isCommunityProfileRetired(registry, fields.id)) return false
    const friendUserId = name === "friendships" ? fields.userId
      : name === "attentionItems" && fields.kind === "friend_request" ? fields.actorUserId : undefined
    if (typeof friendUserId === "string"
      && (canonicalRevisionState(client).entityRevisions.get(canonicalEntityKey("friendships", `user:${friendUserId}`)) ?? 0) > 0) return false
    if (typeof fields.serverId === "string" && (blockedServers.has(fields.serverId) || registry.runtime.ws.get().revokedServerIds.has(fields.serverId))) return false
    const channelIds = name === "channels" ? [fields.id] : [fields.channelId, fields.scopeId, fields.childChannelId,
      fields.readTarget && typeof fields.readTarget === "object" ? (fields.readTarget as { channelId?: unknown }).channelId : undefined]
    return !channelIds.some((id) => typeof id === "string" && isRetiredChannel(id))
  }
  const completions: Array<Promise<void> | undefined> = []
  const merge = <N extends CollectionName>(name: N) => {
    const restored = input[name]
    if (!restored) return
    const key = communityKeys.communityDbCollection(registry.scopeId, name)
    const state = client.getQueryState(key)
    const schema = collectionSchema(name)
    const getKey = collectionKey(registry, name)
    const next = new Map(collectionRows(registry, name).map((row) => [getKey(row), row]))
    for (const disk of restored.rows) {
      const row = disk as CommunityCollectionRows[N]
      const id = getKey(row)
      const current = next.get(id)
      if (!eligible(name, row)) continue
      if (current) {
        const present = Object.fromEntries(Object.entries(current).filter(([, value]) => value !== undefined))
        const merged = state && state.dataUpdatedAt > 0 ? { ...row, ...present } : { ...present, ...row }
        if (name === "profiles") {
          const currentProfile = current as ProfileRow
          const diskProfile = row as ProfileRow
          const currentVersion = currentProfile.avatarVersion ?? -1
          const diskVersion = diskProfile.avatarVersion ?? -1
          const newer = currentVersion > diskVersion ? currentProfile : diskVersion > currentVersion ? diskProfile : undefined
          if (newer) Object.assign(merged, { avatar: newer.avatar, avatarVersion: newer.avatarVersion })
          if (state && state.dataUpdatedAt > 0 && currentProfile.kind === "human" && diskProfile.kind === "bot") {
            Object.assign(merged, {
              ownerUserId: null,
              ownerHandle: null,
              ownedByViewer: false,
              botRuntime: null,
              aboutMe: currentProfile.aboutMe ?? "",
              statusEmoji: currentProfile.statusEmoji ?? null,
              statusText: currentProfile.statusText ?? null,
            })
          }
        }
        next.set(id, schema.parse(merged))
      } else if (!excluded(name, row)) {
        const merged = withCanonicalWriteContext(client, { kind: "query", requestRevision: 0, profileSnapshot: token.profileSnapshot }, () => (
          isProtectedFromQueryWrite(registry, name, id) ? mergePendingOperationsIntoQueryRow(registry, name, id, schema, row) : row
        ))
        if (merged) next.set(id, merged)
      }
    }
    if (name === "profiles") {
      const presence = registry.runtime.ws.get().presenceByUserId
      for (const [id, row] of next) if (presence.has(id)) next.set(id, schema.parse({ ...row, presence: presence.get(id) }))
    }
    completions.push(writeCommunityCollectionRows(registry, name, [...next.values()], getKey, { updatedAt: state && state.dataUpdatedAt > 0 ? state.dataUpdatedAt : restored.updatedAt }))
  }
  notifyManager.batch(() => {
    for (const name of Object.keys(registry.collections) as CollectionName[]) merge(name)
  })
  await Promise.all(completions)
  assertCommunitySnapshotTokenCurrent(client, token, undefined)
  pruneChannelRefPointersAgainstDb(registry, { blockedServers, isRetiredChannel })
}

export function patchRows<N extends CollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  patch: (row: CommunityCollectionRows[N]) => CommunityCollectionRows[N],
  matches: (row: CommunityCollectionRows[N]) => boolean,
  eventKeys?: Iterable<string>,
  eventFields?: readonly string[],
  candidateKeys?: readonly string[],
) {
  const getKey = collectionKey(registry, name)
  const keys = eventKeys ? [...eventKeys] : undefined
  const candidates = candidateKeys ?? keys
  const current = candidates ? candidates.flatMap(key => { const row = readCommunityCollectionRow(registry, name, key); return row ? [row] : [] }) : collectionRows(registry, name)
  let changed = false
  const changedKeys: string[] = []
  const before: CommunityCollectionRows[N][] = [], after: CommunityCollectionRows[N][] = []
  for (const row of current) {
    if (!matches(row)) continue
    const key = getKey(row)
    if (isProtectedFromQueryWrite(registry, name, key)) continue
    changed = true
    changedKeys.push(key)
    const updated = parseCommunityCollectionRows(registry, name, [patch(row)])[0]!
    before.push(row)
    after.push(updated)
  }
  if (changed) {
    void writeCommunityCollectionChanges(registry, name, after)
    if (name === "attentionScopes" || name === "attentionItems") notifyAttentionCollectionWrite(registry)
    reconcileDirectoryChanges(registry, name, before, after)
  }
  if (keys) {
    recordEventPatches(registry, name, keys, patch, new Set(changedKeys), eventFields)
  }
  else recordEventWrites(registry, name, changedKeys, eventFields)
  return changed
}

export function deleteRows<N extends CollectionName>(
  registry: CommunityDbRegistry,
  name: N,
  remove: (row: CommunityCollectionRows[N]) => boolean,
  eventKeys?: Iterable<string>,
  candidateKeys?: readonly string[],
) {
  const getKey = collectionKey(registry, name)
  const current = candidateKeys ? candidateKeys.flatMap(key => { const row = readCommunityCollectionRow(registry, name, key); return row ? [row] : [] }) : collectionRows(registry, name)
  const removedKeys: string[] = []
  const removed: CommunityCollectionRows[N][] = []
  for (const row of current) {
    if (!remove(row)) continue
    const key = getKey(row)
    if (isProtectedFromQueryWrite(registry, name, key)) continue
    removedKeys.push(key)
    removed.push(row)
  }
  void writeCommunityCollectionChanges(registry, name, [], removedKeys)
  retireAuxiliaryRows(registry, name, removed)
  if (name === "attentionScopes" || name === "attentionItems") notifyAttentionCollectionWrite(registry)
  reconcileDirectoryChanges(registry, name, removed, [])
  if (eventKeys) recordEventDeletes(registry, name, eventKeys)
  else recordEventWrites(registry, name, removedKeys)
  if (name === "channelMemberships" || name === "serverMemberships") pruneCanonicalTypingMembership(registry)
}

function referencedProfileIds(registry: CommunityDbRegistry) {
  const ids = new Set<string>(registry.accountId ? [registry.accountId] : [])
  for (const row of collectionRows(registry, "servers")) {
    if (row.ownerId) ids.add(row.ownerId)
  }
  for (const row of collectionRows(registry, "serverMemberships")) {
    ids.add(row.userId)
  }
  for (const row of collectionRows(registry, "channelMemberships")) {
    ids.add(row.userId)
  }
  for (const row of collectionRows(registry, "channels")) {
    for (const previewId of row.memberPreviewIds ?? []) ids.add(previewId)
  }
  for (const row of collectionRows(registry, "friendships")) ids.add(row.userId)
  for (const row of collectionRows(registry, "messages")) {
    for (const id of messageProfileIds(row as MessageRow & Msg)) ids.add(id)
  }
  const rows = { servers: collectionRows(registry, "servers"), channels: collectionRows(registry, "channels"), serverMemberships: collectionRows(registry, "serverMemberships"),
    channelMemberships: collectionRows(registry, "channelMemberships"), friendships: collectionRows(registry, "friendships"), profiles: collectionRows(registry, "profiles") }
  for (const query of registry.queryClient.getQueryCache().getAll()) {
    const input = readLiveDirectoryWindow(query.queryKey, query.state.data)
    const window = input && projectDirectoryWindow(input, rows)
    if (window && registry.accountId && directoryWindowComplete(window, rows, registry.accountId)) {
      for (const id of directoryWindowProfileIds(window, rows)) ids.add(id)
    }
  }
  return ids
}

export function garbageCollectCommunityProfiles(registry: CommunityDbRegistry) {
  const referenced = referencedProfileIds(registry)
  for (const query of registry.queryClient.getQueryCache().getAll()) {
    const window = readBotDirectoryWindow(query.queryKey, query.state.data)
    if (window && window.kind !== "admin-channels") {
      const profile = readCommunityCollectionRow(registry, "profiles", window.botId)
      if (profile?.kind === "bot" && profile.ownerUserId === registry.accountId) referenced.add(window.botId)
    }
  }
  deleteRows(
    registry,
    "profiles",
    (row) => !referenced.has(row.id),
  )
}

export type CommunityLiveSnapshot =
  | { kind: "servers"; data: ServersResponse }
  | { kind: "server-detail"; data: ServerDirectorySnapshot }
  | { kind: "folders"; data: FoldersResponse }
  | { kind: "dms"; data: DmsResponse }
  | { kind: "read-state"; data: queries.communityReadState.AccountReadStateSnapshot }
  | { kind: "notification-settings"; data: NotificationSettings }

declare const communityLiveSnapshotTokenBrand: unique symbol

export type CommunityLiveSnapshotToken = {
  readonly viewerId: string | null
  readonly accountEpoch: number
  readonly accessEpoch: number
  readonly disconnectEpoch: number | null
  readonly channelId?: string
  readonly channelLineage?: Pick<ChannelRow, "parentChannelId">
  readonly channelScopes: ReturnType<ReturnType<typeof getCommunityRuntime>["ws"]["get"]>["channelAccessScopes"]
  readonly profileSnapshot: CommunityProfileSeedSnapshot
  readonly canonicalRevision: number
  readonly queryClient: QueryClient
  readonly registry: CommunityDbRegistry | null
  readonly ownerGeneration: number
  readonly [communityLiveSnapshotTokenBrand]: true
}

type StructuralCommunityLiveSnapshot = Exclude<CommunityLiveSnapshot, { kind: "read-state" }>

export type CommunityLiveSnapshotPublication =
  | {
      snapshot: StructuralCommunityLiveSnapshot
      proof: {
        kind: "structural"
        token: CommunityLiveSnapshotToken
        signal: AbortSignal | undefined
      }
    }
  | {
      snapshot: Extract<CommunityLiveSnapshot, { kind: "read-state" }>
      proof: {
        kind: "read-state"
        token: CommunityLiveSnapshotToken
        signal: AbortSignal | undefined
        requestGeneration: number
        currentRequestGeneration: number
        targetRevision: number | null
        skipAttentionProjection?: boolean
      }
    }

export type CommunityFreshQueryProof = {
  token: CommunityLiveSnapshotToken
  signal?: AbortSignal
}

export function withCommunityQueryProof<T>(queryClient: QueryClient, proof: CommunityFreshQueryProof, publish: (registry: CommunityDbRegistry) => T) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const assertOwner = () => {
    const registry = getCommunityDbRegistry(queryClient), state = registry?.runtime.ws.get()
    if (proof.signal?.aborted || registry !== proof.token.registry || !registry?.runtime.lifecycle.get().active
      || registry.runtime.lifecycle.get().generation !== proof.token.ownerGeneration
      || state?.profileViewerId !== proof.token.viewerId || state.profileAccountEpoch !== proof.token.accountEpoch) throw new DOMException("Retired community publication", "AbortError")
    registry.assertOnlineAccount()
    if (proof.token.channelId) assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  }
  try {
  const result = withCommunityCollectionWrites(proof.token.registry!, () => withCanonicalWriteContext(queryClient, { kind: "query", requestRevision: proof.token.canonicalRevision, profileSnapshot: proof.token.profileSnapshot }, () => publish(proof.token.registry!)), assertOwner)
  return result instanceof Promise ? result.catch((error: unknown) => {
    assertOwner()
    if (error instanceof ZodError) throw new CommunityResourceError(error)
    throw error
  }) : result
  } catch (error) { assertOwner(); if (error instanceof ZodError) throw new CommunityResourceError(error); throw error }
}

export function ingestResourceProfiles(registry: CommunityDbRegistry, profiles: readonly CommunityResourceProfile[], proof: CommunityFreshQueryProof) {
  const resources = profiles.map(profile => CommunityResourceProfileSchema.parse(profile))
  const patches = resources.map((profile) =>
    patchProfilePreservingGlobalBot(
      registry,
      profile.id,
      profile,
      () => communityUserProfilePatch(profile.id, profile),
    ),
  )
  void writeCommunityProfilePatches(patches, registry, { snapshot: proof.token.profileSnapshot })
}

export function captureCommunityLiveSnapshotToken(
  queryClient: QueryClient,
  channelId?: string,
): CommunityLiveSnapshotToken {
  const state = getCommunityRuntime(queryClient).ws.get()
  const registry = getCommunityDbRegistry(queryClient)
  const row = channelId ? registry?.collections.channels.get(channelId) : undefined
  const scope = channelId ? state.channelAccessScopes.get(channelId) : undefined
  const parentChannelId = row?.parentChannelId ?? scope?.parentChannelId
  const lineageKnown = !!row && (row.type !== "thread" || !!parentChannelId) || scope?.serverId === null || !!parentChannelId
  return {
    channelLineage: lineageKnown ? { parentChannelId: parentChannelId ?? null } : undefined,
    viewerId: state.profileViewerId,
    accountEpoch: state.profileAccountEpoch,
    accessEpoch: state.accessEpoch,
    disconnectEpoch: state.accessConnected && state.connectionStatus === "connected" ? state.disconnectEpoch : null,
    channelId,
    channelScopes: state.channelAccessScopes,
    canonicalRevision: canonicalRevisionState(queryClient).revision,
    profileSnapshot: beginCommunityProfileSeed(getCommunityDbRegistry(queryClient)),
    queryClient,
    registry: getCommunityDbRegistry(queryClient),
    ownerGeneration: getCommunityRuntime(queryClient).lifecycle.get().generation,
  } as CommunityLiveSnapshotToken
}

export function assertCommunityLiveSnapshotTokenCurrent(
  queryClient: QueryClient,
  token: CommunityLiveSnapshotToken,
  signal: AbortSignal | undefined,
) {
  assertCommunitySnapshotTokenCurrent(queryClient, token, signal)
  token.registry!.assertOnlineAccount()
}

export function assertCommunitySnapshotTokenCurrent(
  queryClient: QueryClient,
  token: CommunityLiveSnapshotToken,
  signal: AbortSignal | undefined,
) {
  assertCommunitySnapshotOwnerCurrent(queryClient, token, signal)
  const state = getCommunityRuntime(queryClient).ws.get()
  if (
    state.accessEpoch !== token.accessEpoch
    || (token.channelId && token.channelLineage
      ? [token.channelId, token.channelLineage.parentChannelId].some((id) => id && (state.channelAccessScopes.get(id)?.generation ?? 0) !== (token.channelScopes.get(id)?.generation ?? 0))
      : [...state.channelAccessScopes].some(([id, scope]) => scope.generation !== (token.channelScopes.get(id)?.generation ?? 0)))
  ) throw new DOMException("Stale community live snapshot", "AbortError")
}

export function assertCommunityLiveSnapshotOwnerCurrent(queryClient: QueryClient, token: CommunityLiveSnapshotToken, signal: AbortSignal | undefined) {
  assertCommunitySnapshotOwnerCurrent(queryClient, token, signal)
  token.registry!.assertOnlineAccount()
}

function assertCommunitySnapshotOwnerCurrent(queryClient: QueryClient, token: CommunityLiveSnapshotToken, signal: AbortSignal | undefined) {
  const state = getCommunityRuntime(queryClient).ws.get()
  if (signal?.aborted || !token.registry?.runtime.lifecycle.get().active
    || token.registry.runtime.lifecycle.get().generation !== token.ownerGeneration
    || state.profileViewerId !== token.viewerId || state.profileAccountEpoch !== token.accountEpoch
    || queryClient !== token.queryClient || getCommunityDbRegistry(queryClient) !== token.registry) throw new DOMException("Stale community live snapshot", "AbortError")
}

export function beginCommunityCommandRevision(queryClient: QueryClient, token: CommunityLiveSnapshotToken): CommunityLiveSnapshotToken {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
  return { ...token, canonicalRevision: canonicalRevisionState(queryClient).revision }
}

/**
 * Publishes a newly settled live snapshot into the canonical DB.
 *
 * This is the only query-owned path allowed to replace or delete canonical
 * rows. Hydrated or manually written transport caches are never DB inputs;
 * only the fresh queryFn that owns this proof may publish its response.
 */

export function publishConfirmedFields<N extends CollectionName>(
  queryClient: QueryClient,
  name: N,
  id: string,
  changes: Partial<CommunityCollectionRows[N]>,
  proof: CommunityFreshQueryProof,
) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  const getKey = collectionKey(registry, name)
  if (!collectionRows(registry, name).some((row) => getKey(row) === id)) return false
  const revisions = canonicalRevisionState(queryClient).fieldRevisions.get(canonicalEntityKey(name, id))
  const fields = Object.keys(changes).filter((field) => (
    changes[field as keyof CommunityCollectionRows[N]] !== undefined
    && (revisions?.get("*") ?? 0) <= proof.token.canonicalRevision
    && (revisions?.get(field) ?? 0) <= proof.token.canonicalRevision
  ))
  if (!fields.length) return false
  const accepted = Object.fromEntries(fields.map((field) => [field, changes[field as keyof CommunityCollectionRows[N]]]))
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => notifyManager.batch(() => {
    const published = patchRows(registry, name, (row) => ({ ...row, ...accepted }), (row) => getKey(row) === id, [id], fields)
    if (name === "messages" && fields.includes("content")) {
      const message = collectionRows(registry, "messages").find((row) => row.id === id)
      if (message?.channelId && typeof message.content === "string") patchMessageFirstPreview(registry, message.channelId, id, message.content)
    }
    return published
  }))
}

function firstMessageChannel(registry: CommunityDbRegistry, channelId: string, messageId: string) {
  return collectionRows(registry, "channels").find((row) => row.id === channelId
    && row.type === "thread" && row.firstMessageId === messageId)
}

function patchMessageFirstPreview(registry: CommunityDbRegistry, channelId: string, messageId: string, content: string) {
  if (!firstMessageChannel(registry, channelId, messageId)) return
  patchRows(registry, "channels", (row) => ({ ...row, preview: content }),
    (row) => row.id === channelId && row.type === "thread" && row.firstMessageId === messageId,
    [channelId], ["preview"])
}

export function getCanonicalCommunityChannels(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  return registry ? collectionRows(registry, "channels") : []
}

export function getCanonicalCommunityAttentionScopes(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  return registry ? collectionRows(registry, "attentionScopes") : []
}

export function getCanonicalCommunityAttentionItems(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  return registry ? collectionRows(registry, "attentionItems") : []
}

export function getCanonicalCommunityChannelMemberships(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  return registry
    ? collectionRows(registry, "channelMemberships")
    : []
}

export function getCanonicalCommunityMessages(queryClient: QueryClient, channelId?: string) {
  const registry = getCommunityDbRegistry(queryClient)
  return registry ? channelId === undefined ? collectionRows(registry, "messages") : canonicalChannelMessages(registry, channelId) : []
}
