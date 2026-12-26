import { appendDecisionCardResponder, mergeDecisionCardEmbeds, CommunityChannelResourceSchema, CommunityMessageRefsSchema, CommunityServerResourceSchema, CommunityMessageResourceSchema, CommunityMessageResourcesSchema, communityMessageProfileIds, CommunityResourceProfileSchema, type CommunityChannelResource, type CommunityMessageRefs, type CommunityResourceProfile, type CommunityMessageResource, type CommunityServerResource } from "@alook/shared"
import type { Transaction } from "@tanstack/react-db"
import { notifyManager, type QueryClient } from "@tanstack/react-query"
import { applyMessageReaction, type Msg, type MessageInput } from "@/lib/community/models/message"
import { communityKeys } from "@/lib/query-keys"
import { messageProfilePatches } from "@/lib/community/social/profile-seed"
import { channelRefAccessQualification, type ChannelRefTarget } from "@/lib/community/messages/channel-ref"
import { upsertChannelRefPointers } from "@/lib/community/messages/channel-ref-pointers"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { canonicalChannelMembershipRow, canonicalChannelRow, canonicalServerRow, channelMembershipKey, messageSchema, serverMembershipKey, type CommunityCollectionRows, type MessageRow } from "./schema"
import { readCommunityCollectionRow, afterCommunityCollectionWrites } from "./write"
import { canonicalMessageResources } from "./resources"
import { type CommunityFreshQueryProof, type CommunityLiveSnapshotToken, afterCanonicalWrites, assertCommunityLiveSnapshotTokenCurrent, canonicalEntityKey, canonicalRevisionState, canonicalWriteContexts, collectionRows, ingestResourceProfiles, patchRows, publishConfirmedFields, recordEventPatches, upsertRows, withCanonicalWriteContext, withCommunityQueryProof, writeCanonicalProfilePatches } from "./sync-internal"

const retainedThreadResources = new WeakSet<CommunityMessageResource>()

function effectiveMessageResource(registry: CommunityDbRegistry, resource: CommunityMessageResource) {
  const previous = readCommunityCollectionRow(registry, "messages", resource.id)
  const sameMessage = previous?.channelId === resource.channelId && previous.authorId === resource.authorId
  const retainReply = sameMessage
    && previous.clientNonce === resource.clientNonce
    && previous.replyToId === resource.replyToId && resource.replyToId !== null && !("replyTo" in resource)
  const retainThread = sameMessage
    && previous.thread !== undefined
    && resource.thread === undefined
    && !registry.runtime.ws.actions.isChannelAccessRevoked(previous.thread.id)
  if (!retainReply && !retainThread) return resource
  const effective = messageSchema.parse({
    ...resource,
    ...(retainReply && previous.replyTo ? { replyTo: previous.replyTo } : {}),
    ...(retainThread ? { thread: previous.thread } : {}),
  })
  if (retainThread) retainedThreadResources.add(effective)
  return effective
}

export function getCanonicalCommunityMessageResources(queryClient: QueryClient, messages: readonly unknown[], window?: object, additionalProfiles?: readonly string[]) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return
  return canonicalMessageResources(registry, messages, window, additionalProfiles)
}

const StrippedCommunityResourceProfileSchema = CommunityResourceProfileSchema.strip()
const StrippedCommunityChannelResourceSchema = CommunityChannelResourceSchema.strip()

export function validateCommunityMessagePublication(
  registry: CommunityDbRegistry,
  messages: readonly unknown[],
  profiles: readonly CommunityResourceProfile[],
  options?: { alreadyValidated?: boolean },
) {
  const graph = options?.alreadyValidated
    ? { messages: messages as CommunityMessageResource[], profiles: profiles as CommunityResourceProfile[] }
    : CommunityMessageResourcesSchema.parse({ messages, profiles })
  const retained = graph.messages.map(message => effectiveMessageResource(registry, message))
  const retainedProfileIds = communityMessageProfileIds(retained)
  const available = new Set<string>(graph.profiles.map(profile => profile.id))
  for (const id of retainedProfileIds) {
    if (available.has(id)) continue
    const profile = StrippedCommunityResourceProfileSchema.safeParse(readCommunityCollectionRow(registry, "profiles", id))
    if (profile.success) available.add(id)
  }
  if (retainedProfileIds.some(id => !available.has(id))) throw new Error("Retained message profile resource missing")
  return { messages: retained, profiles: graph.profiles }
}

function retainIncomingMessage(
  registry: CommunityDbRegistry,
  resource: CommunityMessageResource,
  incomingThreadRetained: boolean,
): CommunityMessageResource {
  const effective = effectiveMessageResource(registry, resource)
  if (incomingThreadRetained) retainedThreadResources.add(effective)
  return effective
}

export function ingestMessages(
  registry: CommunityDbRegistry,
  channelId: string,
  messages: readonly unknown[],
  profiles: readonly CommunityResourceProfile[] = [],
  options?: { alreadyValidated?: boolean },
) {
  const verifiedProfiles = options?.alreadyValidated
    ? profiles
    : profiles.map(profile => CommunityResourceProfileSchema.parse(profile))
  const resources = messages.map(message => {
    const incomingThreadRetained = typeof message === "object" && message !== null
      && retainedThreadResources.has(message as CommunityMessageResource)
    const resource = options?.alreadyValidated
      ? (message as CommunityMessageResource)
      : CommunityMessageResourceSchema.parse(message)
    if (resource.channelId !== channelId) throw new Error("Message channel mismatch")
    return retainIncomingMessage(registry, resource, incomingThreadRetained)
  })
  return ingestMessageResources(registry, resources, verifiedProfiles)
}

export function ingestValidatedChannelMessages(
  registry: CommunityDbRegistry,
  channelIds: ReadonlySet<string>,
  messages: readonly CommunityMessageResource[],
  profiles: readonly CommunityResourceProfile[],
) {
  const resources: CommunityMessageResource[] = []
  for (const message of messages) {
    if (!channelIds.has(message.channelId)) continue
    resources.push(retainIncomingMessage(registry, message, retainedThreadResources.has(message)))
  }
  if (resources.length === 0) return
  return ingestMessageResources(registry, resources, profiles)
}

function ingestMessageResources(registry: CommunityDbRegistry, resources: readonly CommunityMessageResource[], profiles: readonly CommunityResourceProfile[]) {
  const fullProfiles = new Map(profiles.map(profile => [profile.id, profile]))
  const viewerId = registry.accountId
  const pendingResponders = pendingDecisionCardResponderStates.get(registry)
  notifyManager.batch(() => {
    if (pendingResponders) rollbackPendingResponderTransaction(pendingResponders)
    try {
      const incomingById = new Map<string, CommunityMessageResource>()
      const nextRows = resources.map(resource => {
        const existing = registry.collections.messages.get(resource.id)
        const mergedEmbeds = resource.deletedAt ? undefined : mergeDecisionCardEmbeds(existing?.embeds, resource.embeds)
        const next: CommunityMessageResource = {
          ...resource,
          ...(mergedEmbeds !== undefined ? { embeds: mergedEmbeds } : {}),
          ...(resource.reactions ? {
            reactions: resource.reactions.map(reaction => ({ ...reaction, me: viewerId !== null && reaction.userIds.includes(viewerId) })),
          } : {}),
        }
        incomingById.set(next.id, next)
        return next
      })

      // Fold live committed direct replies onto cached/incoming decision-card targets
      // so window-evicted history responders and new live responders stay merged.
      const responderPatches = new Map<string, CommunityMessageResource>()
      for (const reply of nextRows) {
        if (!reply.replyToId || reply.seq <= 0) continue
        const target = responderPatches.get(reply.replyToId)
          ?? incomingById.get(reply.replyToId)
          ?? registry.collections.messages.get(reply.replyToId)
        if (!target || target.channelId !== reply.channelId || target.authorId === reply.authorId) continue
        const updatedEmbeds = appendDecisionCardResponder(target.embeds, reply.authorId)
        if (!updatedEmbeds) continue
        const patched: CommunityMessageResource = { ...target, embeds: updatedEmbeds }
        responderPatches.set(patched.id, patched)
        if (incomingById.has(patched.id)) incomingById.set(patched.id, patched)
      }

      const finalRows = [
        ...nextRows.map(row => responderPatches.get(row.id) ?? row),
        ...[...responderPatches.values()].filter(patch => !incomingById.has(patch.id)),
      ]
      upsertRows(registry, "messages", finalRows)
    } finally {
      if (pendingResponders) rebasePendingDecisionCardResponderOverlay(registry)
    }
  })
  void afterCanonicalWrites(registry, () => {
  const threads = new Map<string, CommunityCollectionRows["channels"]>()
  const memberships = new Map<string, CommunityCollectionRows["channelMemberships"]>()
  const accountId = registry.accountId
  for (const resource of resources) {
    if (retainedThreadResources.has(resource)) continue
    const thread = resource.thread
    if (!thread) continue
    const previous = threads.get(thread.id) ?? readCommunityCollectionRow(registry, "channels", thread.id)
    if (previous && StrippedCommunityChannelResourceSchema.safeParse(previous).success) {
      const incomingOlder = Boolean(
        previous.lastMessageAt && thread.lastReplyAt && thread.lastReplyAt < previous.lastMessageAt,
      ) || (
        thread.messageCount < previous.messageCount
        && (!thread.lastReplyAt || !previous.lastMessageAt || thread.lastReplyAt <= previous.lastMessageAt)
      )
      threads.set(thread.id, canonicalChannelRow({ ...previous,
        name: thread.name,
        messageCount: incomingOlder ? previous.messageCount : thread.messageCount,
        ...(incomingOlder || thread.lastReplyAt === undefined ? {} : { lastMessageAt: thread.lastReplyAt }),
        ...(thread.creatorId === undefined ? {} : { creatorId: thread.creatorId }),
        ...(thread.createdAt === undefined ? {} : { createdAt: thread.createdAt }),
        ...(thread.archived === undefined ? {} : { archived: previous.archived || thread.archived }),
        ...(thread.tags === undefined ? {} : { tags: thread.tags }),
        ...(thread.firstMessageId === undefined ? {} : { firstMessageId: thread.firstMessageId }),
        ...(thread.participantCount === undefined ? {} : { participantCount: thread.participantCount }),
      }))
      continue
    }
    const parent = readCommunityCollectionRow(registry, "channels", resource.channelId)
    if (!parent || parent.pending || (parent.type !== "text" && parent.type !== "forum" && parent.type !== "group_dm")) continue
    if (registry.runtime.ws.actions.isChannelAccessRevoked(thread.id, parent.serverId, parent.id)) continue
    threads.set(thread.id, canonicalChannelRow({
      id: thread.id,
      serverId: parent.serverId,
      categoryId: null,
      name: thread.name,
      type: "thread",
      topic: "",
      position: 0,
      parentChannelId: parent.id,
      parentMessageId: resource.id,
      creatorId: thread.creatorId ?? null,
      messageCount: thread.messageCount,
      archived: thread.archived ?? false,
      lastMessageAt: thread.lastReplyAt ?? null,
      createdAt: thread.createdAt ?? resource.createdAt,
      ...(thread.tags === undefined ? {} : { tags: thread.tags }),
      ...(thread.firstMessageId === undefined ? {} : { firstMessageId: thread.firstMessageId }),
      ...(thread.participantCount === undefined ? {} : { participantCount: thread.participantCount }),
      pending: false,
    }, previous))
    if (
      accountId
      && readCommunityCollectionRow(registry, "channelMemberships", channelMembershipKey(parent.id, accountId, "access"))
      && !readCommunityCollectionRow(registry, "channelMemberships", channelMembershipKey(thread.id, accountId, "access"))
    ) {
      const membership = canonicalChannelMembershipRow(thread.id, accountId, "access", { source: "inherited" })
      memberships.set(membership.id, membership)
    }
  }
  if (threads.size) upsertRows(registry, "channels", [...threads.values()])
  if (memberships.size) upsertRows(registry, "channelMemberships", [...memberships.values()])
  })
  const publishProfiles = () => writeCanonicalProfilePatches(registry, messageProfilePatches(resources).filter(patch => {
    const previous = registry.collections.profiles.get(patch.id)
    return previous !== undefined && StrippedCommunityResourceProfileSchema.safeParse(previous).success
  }).map(patch => {
    const full = fullProfiles.get(patch.id)
    if (!full) return patch
    const hints = { ...patch }
    delete hints.identityAbout
    if (hints.avatar && hints.avatar.avatarVersion <= full.avatarVersion) delete hints.avatar
    return hints
  }), canonicalWriteContexts.get(registry.queryClient)?.kind === "event")
  void afterCanonicalWrites(registry, publishProfiles)
}

export type DecisionCardResponderOptimisticSnapshot = {
  messageId: string
  responderUserId: string
}

type PendingResponderOverlayState = {
  intents: Set<DecisionCardResponderOptimisticSnapshot>
  transaction: Transaction<Record<string, unknown>> | null
}

const pendingDecisionCardResponderStates = new WeakMap<
  CommunityDbRegistry,
  PendingResponderOverlayState
>()

function rollbackPendingResponderTransaction(state: PendingResponderOverlayState) {
  const transaction = state.transaction
  state.transaction = null
  if (transaction && transaction.state !== "completed" && transaction.state !== "failed") {
    transaction.rollback({ isSecondaryRollback: true })
  }
}

function rebasePendingDecisionCardResponderOverlay(registry: CommunityDbRegistry) {
  const state = pendingDecisionCardResponderStates.get(registry)
  if (!state) return
  rollbackPendingResponderTransaction(state)
  if (state.intents.size === 0 || registry.collections.messages.status !== "ready") return

  const patches = new Map<string, unknown[]>()
  for (const intent of state.intents) {
    const base = registry.collections.messages.get(intent.messageId)
    if (!base || base.authorId === intent.responderUserId) continue
    const currentEmbeds = patches.get(intent.messageId) ?? base.embeds
    const nextEmbeds = appendDecisionCardResponder(currentEmbeds, intent.responderUserId)
    if (nextEmbeds) patches.set(intent.messageId, nextEmbeds)
  }
  if (patches.size === 0) return

  const transaction = registry.dbClient.createTransaction({
    autoCommit: false,
    mutationFn: async () => undefined,
  })
  void transaction.when("settled").catch(() => undefined)
  transaction.mutate(() => {
    for (const [messageId, embeds] of patches) {
      registry.collections.messages.update(messageId, (draft) => {
        draft.embeds = embeds as typeof draft.embeds
      })
    }
  })
  state.transaction = transaction
}

export function commitDecisionCardRespondedOptimistically(
  registry: CommunityDbRegistry,
  snapshot: DecisionCardResponderOptimisticSnapshot,
) {
  const state = pendingDecisionCardResponderStates.get(registry)
  if (!state || !state.intents.delete(snapshot)) return
  rebasePendingDecisionCardResponderOverlay(registry)
}

export function markDecisionCardRespondedOptimistically(
  registry: CommunityDbRegistry,
  messageId: string,
  responderUserId: string,
): DecisionCardResponderOptimisticSnapshot | undefined {
  const existing = registry.collections.messages.get(messageId)
  if (!existing || existing.authorId === responderUserId) return undefined
  if (!appendDecisionCardResponder(existing.embeds, responderUserId)) return undefined
  let state = pendingDecisionCardResponderStates.get(registry)
  if (!state) {
    state = { intents: new Set(), transaction: null }
    pendingDecisionCardResponderStates.set(registry, state)
  }
  const snapshot: DecisionCardResponderOptimisticSnapshot = { messageId, responderUserId }
  state.intents.add(snapshot)
  rebasePendingDecisionCardResponderOverlay(registry)
  return snapshot
}

export function restoreDecisionCardRespondedOptimistically(
  registry: CommunityDbRegistry,
  snapshot: DecisionCardResponderOptimisticSnapshot,
) {
  commitDecisionCardRespondedOptimistically(registry, snapshot)
}

export type ChannelRefQueryResource =
  | { status: "ready"; target: ChannelRefTarget; token: CommunityLiveSnapshotToken; access: string }
  | { status: "forbidden" | "missing"; token: CommunityLiveSnapshotToken; access: string }

function mergeChannelRefEntities(
  registry: CommunityDbRegistry,
  resources: { servers: readonly CommunityServerResource[]; channels: readonly CommunityChannelResource[] },
) {
  const mergedServers = resources.servers.map((raw) => {
    const server = CommunityServerResourceSchema.parse(raw)
    const existing = readCommunityCollectionRow(registry, "servers", server.id)
    return canonicalServerRow(
      existing ? { ...server, position: existing.position } : server,
      existing,
    )
  })
  if (mergedServers.length > 0) upsertRows(registry, "servers", mergedServers)

  const mergedChannels = resources.channels.map((raw) => {
    const channel = CommunityChannelResourceSchema.parse(raw)
    const existing = readCommunityCollectionRow(registry, "channels", channel.id)
    if (!existing) return canonicalChannelRow({ ...channel, pending: false })
    return canonicalChannelRow({
      ...existing,
      type: channel.type,
      serverId: channel.serverId,
      name: channel.name,
      parentChannelId: channel.parentChannelId,
      parentMessageId: channel.parentMessageId,
      archived: channel.archived,
    }, existing)
  })
  if (mergedChannels.length > 0) upsertRows(registry, "channels", mergedChannels)
}

function isRefTargetCurrentForProof(
  registry: CommunityDbRegistry,
  token: CommunityLiveSnapshotToken,
  target: ChannelRefTarget,
) {
  const ws = registry.runtime.ws.get()
  if (ws.profileAccountEpoch !== token.accountEpoch) return false
  if (registry.runtime.ws.actions.isChannelAccessRevoked(target.channel.id, target.server?.id ?? null, target.channel.parentChannelId ?? undefined)) return false
  const channelGeneration = ws.channelAccessScopes.get(target.channel.id)?.generation ?? 0
  if (channelGeneration !== (token.channelScopes.get(target.channel.id)?.generation ?? 0)) return false
  if (target.channel.parentChannelId) {
    const parentGeneration = ws.channelAccessScopes.get(target.channel.parentChannelId)?.generation ?? 0
    if (parentGeneration !== (token.channelScopes.get(target.channel.parentChannelId)?.generation ?? 0)) return false
  }
  return true
}

function ingestMessageRefs(
  registry: CommunityDbRegistry,
  input: CommunityMessageRefs,
  proof: CommunityFreshQueryProof,
) {
  const refs = CommunityMessageRefsSchema.parse(input)
  if (refs.resolvedRefs.length === 0) return
  const serverById = new Map(refs.servers.map((server) => [server.id, server]))
  const channelById = new Map(refs.channels.map((channel) => [channel.id, channel]))
  const eligibleServers = new Map<string, CommunityServerResource>()
  const eligibleChannels = new Map<string, CommunityChannelResource>()
  const pointerUpdates: Array<{ ref: string; serverId: string; channelId: string }> = []
  const pointerRemovals: string[] = []
  const seededResources: Array<{ ref: string; resource: ChannelRefQueryResource }> = []
  const ws = registry.runtime.ws.get()

  for (const resolved of refs.resolvedRefs) {
    if (resolved.status !== "ready") {
      pointerRemovals.push(resolved.ref)
      if (ws.profileAccountEpoch === proof.token.accountEpoch && ws.accessEpoch === proof.token.accessEpoch) {
        seededResources.push({
          ref: resolved.ref,
          resource: {
            status: resolved.status,
            token: proof.token,
            access: channelRefAccessQualification(ws, undefined),
          },
        })
      }
      continue
    }
    const server = resolved.serverId ? serverById.get(resolved.serverId) : null
    const channel = channelById.get(resolved.channelId)
    if (!channel || (resolved.serverId !== null && !server)) continue
    const target: ChannelRefTarget = {
      server: server ? { id: server.id, name: server.name } : null,
      channel: { id: channel.id, name: channel.name ?? "", parentChannelId: channel.parentChannelId },
    }
    if (!isRefTargetCurrentForProof(registry, proof.token, target)) continue
    if (server) eligibleServers.set(server.id, server)
    if (channel.parentChannelId) {
      const parent = channelById.get(channel.parentChannelId)
      if (parent) eligibleChannels.set(parent.id, parent)
    }
    eligibleChannels.set(channel.id, channel)
    if (server) pointerUpdates.push({ ref: resolved.ref, serverId: server.id, channelId: channel.id })
    seededResources.push({
      ref: resolved.ref,
      resource: {
        status: "ready",
        target,
        token: proof.token,
        access: channelRefAccessQualification(ws, target),
      },
    })
  }

  mergeChannelRefEntities(registry, {
    servers: [...eligibleServers.values()],
    channels: [...eligibleChannels.values()],
  })
  upsertChannelRefPointers(registry, pointerUpdates, pointerRemovals)
  const qualification = {
    accountEpoch: proof.token.accountEpoch,
    accessEpoch: 0,
    lifetime: proof.token.ownerGeneration,
    scopes: [] as readonly (readonly [string, number, boolean])[],
  }
  for (const { ref, resource } of seededResources) {
    registry.queryClient.setQueryData(communityKeys.channelRefTarget(ref, qualification), resource)
  }
}

export function publishCommunityChannelRefResolution(
  queryClient: QueryClient,
  normalizedRef: string,
  target: ChannelRefTarget,
  resources: { servers: readonly CommunityServerResource[]; channels: readonly CommunityChannelResource[] } | undefined,
  proof: CommunityFreshQueryProof,
) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    if (!isRefTargetCurrentForProof(registry, proof.token, target)) return "stale" as const
    notifyManager.batch(() => {
      if (resources) mergeChannelRefEntities(registry, resources)
      const hasServer = target.server !== null && (
        (resources?.servers.some((row) => row.id === target.server!.id) ?? false)
        || readCommunityCollectionRow(registry, "servers", target.server.id) !== undefined
      )
      const hasChannel = (resources?.channels.some((row) => row.id === target.channel.id) ?? false)
        || readCommunityCollectionRow(registry, "channels", target.channel.id) !== undefined
      if (target.server && hasServer && hasChannel) {
        upsertChannelRefPointers(registry, [{ ref: normalizedRef, serverId: target.server.id, channelId: target.channel.id }])
      }
    })
    return "published" as const
  })
}

export function publishCommunityMessages(
  queryClient: QueryClient,
  publication: {
    channelId: string
    messages: MessageInput[]
    relatedMessages?: readonly CommunityMessageResource[]
    profiles: readonly CommunityResourceProfile[]
    refs?: CommunityMessageRefs
    proof: CommunityFreshQueryProof
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    const graph = validateCommunityMessagePublication(registry, [...publication.messages, ...(publication.relatedMessages ?? [])], publication.profiles)
    if (graph.messages.some(message => message.channelId !== publication.channelId)) throw new Error("Message channel mismatch")
    notifyManager.batch(() => {
      ingestResourceProfiles(registry, graph.profiles, publication.proof)
      ingestMessageResources(registry, graph.messages, graph.profiles)
      if (publication.refs) ingestMessageRefs(registry, publication.refs, publication.proof)
      void afterCommunityCollectionWrites(registry, () => {
        if (!getCanonicalCommunityMessageResources(queryClient, graph.messages)) throw new Error("Message profile publication incomplete")
      })
    })
    return "published" as const
  })
}

export function publishCommunityEmbeddedMessages(
  queryClient: QueryClient,
  publication: {
    entries: Array<{ channelId: string; message: MessageInput | CommunityMessageResource }>
    profiles: readonly CommunityResourceProfile[]
    proof: CommunityFreshQueryProof
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    const graph = validateCommunityMessagePublication(registry, publication.entries.map(entry => entry.message), publication.profiles)
    if (publication.entries.some(entry => entry.channelId !== entry.message.channelId)) throw new Error("Message channel mismatch")
    notifyManager.batch(() => {
      ingestResourceProfiles(registry, graph.profiles, publication.proof)
      ingestMessageResources(registry, graph.messages, graph.profiles)
      void afterCommunityCollectionWrites(registry, () => {
        if (!getCanonicalCommunityMessageResources(queryClient, graph.messages)) throw new Error("Message profile publication incomplete")
      })
    })
    return "published" as const
  })
}

export function confirmCommunityConversationPresence(queryClient: QueryClient, channelId: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  const channel = collectionRows(registry, "channels").find(row => row.id === channelId)
  if (!channel || channel.archived || channel.pending) return
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    recordEventPatches(registry, "channels", [channelId], row => row, new Set([channelId]), [])
    const memberships = collectionRows(registry, "channelMemberships").filter(row => row.channelId === channelId && row.relation === "access")
    const keys = memberships.map(row => row.id)
    recordEventPatches(registry, "channelMemberships", keys, row => row, new Set(keys), [])
    if (channel.serverId && registry.accountId) {
      recordEventPatches(registry, "servers", [channel.serverId], row => row,
        new Set(collectionRows(registry, "servers").map(row => row.id)), [])
      const key = serverMembershipKey(channel.serverId, registry.accountId)
      recordEventPatches(registry, "serverMemberships", [key], row => row,
        new Set(collectionRows(registry, "serverMemberships").map(row => row.id)), [])
    }
  })
}

export function publishCommunityMessageFields(
  queryClient: QueryClient,
  messageId: string,
  changes: Partial<MessageRow>,
  proof: CommunityFreshQueryProof,
) {
  return publishConfirmedFields(queryClient, "messages", messageId, changes, proof)
}

export function publishCommunityMessageReaction(queryClient: QueryClient, messageId: string, emoji: string, userId: string, add: boolean, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const state = canonicalRevisionState(queryClient), registry = proof.token.registry!, field = `reaction:${emoji}:${userId}`
  const revisions = state.fieldRevisions.get(canonicalEntityKey("messages", messageId))
  if ((revisions?.get("*") ?? 0) > proof.token.canonicalRevision || (revisions?.get(field) ?? 0) > proof.token.canonicalRevision) return false
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => patchRows(registry, "messages", (row) => ({
    ...row, reactions: applyMessageReaction((row as MessageRow & Msg).reactions, emoji, userId, add, registry.accountId || null),
  }), (row) => row.id === messageId, [messageId], ["reactions", field]))
}

export function patchCanonicalCommunityMessage(
  queryClient: QueryClient,
  messageId: string,
  patch: (row: MessageRow) => MessageRow,
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => (
    patchRows(
      registry,
      "messages",
      patch,
      (row) => row.id === messageId,
      undefined, undefined, [messageId],
    )
  ))
}
