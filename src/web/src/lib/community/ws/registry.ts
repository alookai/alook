import { handleBotPii } from "./pii-events"
import { handleBotImStatus } from "./im-status-events"
import { handleMachineAccounts } from "./machine-accounts-events"
import { handleMachineUpdateStatus } from "./machine-update-status-events"
import { handleScheduleChanged } from "./schedule-events"
import { handleServerRailChanged } from "./server-rail-reconciliation"
import { emitPageStateUpdated } from "@/lib/community/media/open-artifact"

import { communityKeys } from "@/lib/query-keys"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { discoverDocumentUpdate, isChunkLoadError } from "@/lib/business-schema-lifecycle"

import type { CommunityWsEvent } from "@alook/shared"
import type { CommunityWsReconcilePolicy } from "@/lib/community/ws/ws-connection-types"
import type {
  CommunityWsDispatchContext,
  CommunityWsHandlerContext,
} from "@/lib/community/ws/handler-context"
import { runCommunityWsProjectionTransaction } from "@/lib/community/ws/projection-transaction"
import {
  handleBotFollowUpdate,
  handleMessageCreate,
  handleMessageDelete,
  handleMessageUpdated,
  handlePinEvent,
} from "@/lib/community/ws/message-events"
import { handleTypingStart, handleTypingStop } from "@/lib/community/ws/typing-events"
import {
  handleCategoryEvent,
  handleChannelEvent,
  handleChildChannelCreate,
  handleChildChannelUpdate,
  handleChannelPinChanged,
  handleInviteCreate,
  handleServerDelete,
  handleServerUpdate,
} from "@/lib/community/ws/structure-tree-events"
import {
  handleChannelMembershipChange,
  handleChannelPermissionChange,
  handleChannelPosterChange,
  handleMemberJoin,
  handleMemberLeave,
  handleMemberUpdate,
} from "@/lib/community/ws/membership-events"
import {
  handleFriendEvent,
  handleInboxChanged,
  handleMentionCreate,
  handleReadStateAdvanced,
  handleUnreadBump,
} from "@/lib/community/ws/social-events"
import {
  handleBotAuditEvent,
  handleBotModelChanged,
  handleBotRuntimeSnapshot,
  handleBotRuntimeUpdate,
  handleBotTaskUpdate,
  handleMachineCreated,
  handleMachineQuotaUpdated,
  handleMachineRemoved,
  handleMachineStatus,
  handleMachineUpdated,
  handlePresenceSnapshot,
  handlePresenceUpdate,
  handleRuntimeModels,
} from "@/lib/community/ws/presence-machine-events"
import type { QueryClient } from "@tanstack/react-query"
import { projectCommunityWsEventToDb } from "@/lib/community-db/sync"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { withCommunityCollectionWrites } from "@/lib/community-db/write"
import {
  registerWorkLifecycleHooks,
  runWorkMessagePersistedHooks,
  runWorkPruneChannelHooks,
  type WorkPersistedMessagePayload,
} from "@/lib/community/work/work-lifecycle-hooks"
import { scheduleAccountAttentionReconcile } from "@/hooks/community/use-account-attention"

type CommunityEventType = CommunityWsEvent["type"]
type CommunityEventFor<T extends CommunityEventType> = Extract<CommunityWsEvent, { type: T }>
type WorkWsEvent = CommunityEventFor<"community:work.stream"> | CommunityEventFor<"community:work_thread.updated">
type LazyWorkEventsModule = {
  handleWorkStream: (event: CommunityEventFor<"community:work.stream">, context: CommunityWsHandlerContext) => void
  handleWorkThreadUpdated: (event: CommunityEventFor<"community:work_thread.updated">, context: CommunityWsHandlerContext) => void
}
type PendingLifecycleGuard =
  | { kind: "runtime"; registry: CommunityDbRegistry; generation: number }
  | { kind: "unmanaged" }
type PendingWorkQueueItem =
  | {
      kind: "ws-event"
      queryClient: QueryClient
      lifecycleGuard: PendingLifecycleGuard
      event: WorkWsEvent
      context: CommunityWsHandlerContext
    }
  | {
      kind: "message-persisted"
      queryClient: QueryClient
      lifecycleGuard: PendingLifecycleGuard
      payload: WorkPersistedMessagePayload
    }
  | {
      kind: "prune-channel"
      queryClient: QueryClient
      lifecycleGuard: PendingLifecycleGuard
      channelId: string
    }

const MAX_PENDING_WORK_EVENTS = 512

let loadedWorkEvents: LazyWorkEventsModule | null = null
let workEventsLoadPromise: Promise<void> | null = null
let isDrainingPendingWorkEvents = false
const pendingWorkEvents: PendingWorkQueueItem[] = []

function capturePendingLifecycleGuard(queryClient: QueryClient): PendingLifecycleGuard | null {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return { kind: "unmanaged" }
  const lifecycle = registry.runtime.lifecycle.get()
  if (!lifecycle.active) return null
  return { kind: "runtime", registry, generation: lifecycle.generation }
}

function isPendingLifecycleCurrent(queryClient: QueryClient, guard: PendingLifecycleGuard): boolean {
  if (guard.kind === "unmanaged") return true
  const currentRegistry = getCommunityDbRegistry(queryClient)
  if (currentRegistry !== guard.registry) return false
  const lifecycle = guard.registry.runtime.lifecycle.get()
  return lifecycle.active && lifecycle.generation === guard.generation
}

function enqueuePendingWorkItem(item: PendingWorkQueueItem): void {
  if (pendingWorkEvents.length >= MAX_PENDING_WORK_EVENTS) {
    pendingWorkEvents.shift()
  }
  pendingWorkEvents.push(item)
}

function clearPendingWorkEvents(queryClient: QueryClient | null): void {
  if (!queryClient) {
    pendingWorkEvents.length = 0
    return
  }
  let writeIndex = 0
  for (let i = 0; i < pendingWorkEvents.length; i += 1) {
    const item = pendingWorkEvents[i]!
    if (item.queryClient !== queryClient) {
      pendingWorkEvents[writeIndex] = item
      writeIndex += 1
    }
  }
  pendingWorkEvents.length = writeIndex
}

registerWorkLifecycleHooks("ws-registry-pending", {
  onResetAccount: (queryClient) => {
    clearPendingWorkEvents(queryClient)
  },
  onPruneChannel: (queryClient, channelId) => {
    if (isDrainingPendingWorkEvents || loadedWorkEvents || !workEventsLoadPromise) return
    const lifecycleGuard = capturePendingLifecycleGuard(queryClient)
    if (!lifecycleGuard) return
    enqueuePendingWorkItem({
      kind: "prune-channel",
      queryClient,
      lifecycleGuard,
      channelId,
    })
  },
  onMessagePersisted: (queryClient, payload) => {
    if (isDrainingPendingWorkEvents || loadedWorkEvents || !workEventsLoadPromise) return
    const lifecycleGuard = capturePendingLifecycleGuard(queryClient)
    if (!lifecycleGuard) return
    enqueuePendingWorkItem({
      kind: "message-persisted",
      queryClient,
      lifecycleGuard,
      payload,
    })
  },
})

function dispatchWorkEventWithModule(
  mod: LazyWorkEventsModule,
  event: WorkWsEvent,
  context: CommunityWsHandlerContext,
): void {
  if (event.type === "community:work.stream") {
    mod.handleWorkStream(event, context)
  } else {
    mod.handleWorkThreadUpdated(event, context)
  }
}

function dispatchLazyWorkEvent(
  event: WorkWsEvent,
  context: CommunityWsHandlerContext,
): void | Promise<void> {
  const lifecycleGuard = capturePendingLifecycleGuard(context.queryClient)
  if (!lifecycleGuard) return
  if (loadedWorkEvents && pendingWorkEvents.length === 0 && !isDrainingPendingWorkEvents) {
    dispatchWorkEventWithModule(loadedWorkEvents, event, context)
    return
  }
  enqueuePendingWorkItem({
    kind: "ws-event",
    queryClient: context.queryClient,
    lifecycleGuard,
    event,
    context,
  })
  if (!workEventsLoadPromise) {
    workEventsLoadPromise = import("./work-events")
      .then((mod) => {
        loadedWorkEvents = mod
        isDrainingPendingWorkEvents = true
        try {
          while (pendingWorkEvents.length > 0) {
            const queued = pendingWorkEvents.splice(0, pendingWorkEvents.length)
            for (const item of queued) {
              if (!isPendingLifecycleCurrent(item.queryClient, item.lifecycleGuard)) continue
              if (item.kind === "ws-event") {
                dispatchWorkEventWithModule(mod, item.event, item.context)
              } else if (item.kind === "message-persisted") {
                runWorkMessagePersistedHooks(item.queryClient, item.payload)
              } else {
                runWorkPruneChannelHooks(item.queryClient, item.channelId)
              }
            }
          }
        } finally {
          isDrainingPendingWorkEvents = false
        }
      })
      .catch((error: unknown) => {
        pendingWorkEvents.length = 0
        if (isChunkLoadError(error)) void discoverDocumentUpdate({ reloadIfClean: true, force: true })
      })
      .finally(() => {
        workEventsLoadPromise = null
      })
  }
  return workEventsLoadPromise
}

type RegistryEntry<T extends CommunityEventType> = {
  handler?: (event: CommunityEventFor<T>, context: CommunityWsHandlerContext) => void | Promise<void>
  reconnectPolicies: readonly [CommunityWsReconcilePolicy, ...CommunityWsReconcilePolicy[]]
}
type CommunityWsRegistry = { [T in CommunityEventType]: RegistryEntry<T> }

export const communityWsRegistry = {
  "community:message.create": { handler: handleMessageCreate, reconnectPolicies: ["focused-messages", "inbox-dms"] },
  "community:message.updated": { handler: handleMessageUpdated, reconnectPolicies: ["focused-messages", "friends"] },
  "community:message.delete": { handler: handleMessageDelete, reconnectPolicies: ["focused-messages", "focused-pins", "inbox-dms"] },
  "community:reaction.add": { reconnectPolicies: ["focused-messages", "focused-opener"] },
  "community:reaction.remove": { reconnectPolicies: ["focused-messages", "focused-opener"] },
  "community:pin.add": { handler: handlePinEvent, reconnectPolicies: ["focused-messages", "focused-pins"] },
  "community:pin.remove": { handler: handlePinEvent, reconnectPolicies: ["focused-messages", "focused-pins"] },
  "community:bot_follow.update": { handler: handleBotFollowUpdate, reconnectPolicies: ["focused-following-bots"] },
  "community:typing.start": { handler: handleTypingStart, reconnectPolicies: ["ephemeral-typing"] },
  "community:typing.stop": { handler: handleTypingStop, reconnectPolicies: ["ephemeral-typing"] },
  "community:channel.child_create": { handler: handleChildChannelCreate, reconnectPolicies: ["focused-threads", "all-cached-servers"] },
  "community:channel.child_update": { handler: handleChildChannelUpdate, reconnectPolicies: ["focused-threads", "all-cached-servers"] },
  "community:server_rail.changed": { handler: handleServerRailChanged, reconnectPolicies: ["server-rail"] },
  "community:channel_pin.changed": { handler: handleChannelPinChanged, reconnectPolicies: ["inbox-dms", "all-cached-servers", "focused-threads"] },
  "community:server.update": { handler: handleServerUpdate, reconnectPolicies: ["all-cached-servers"] },
  "community:server.delete": { handler: handleServerDelete, reconnectPolicies: ["all-cached-servers"] },
  "community:channel.create": { handler: handleChannelEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:channel.update": { handler: handleChannelEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:channel.delete": { handler: handleChannelEvent, reconnectPolicies: ["all-cached-servers", "focused-messages"] },
  "community:channel.reorder": { handler: handleChannelEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:channel.membership.change": { handler: handleChannelMembershipChange, reconnectPolicies: ["focused-channel-roster", "all-cached-servers"] },
  "community:channel.poster.change": { handler: handleChannelPosterChange, reconnectPolicies: ["focused-channel-roster"] },
  "community:channel.permission.change": { handler: handleChannelPermissionChange, reconnectPolicies: ["focused-channel-roster"] },
  "community:category.create": { handler: handleCategoryEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:category.update": { handler: handleCategoryEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:category.delete": { handler: handleCategoryEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:category.reorder": { handler: handleCategoryEvent, reconnectPolicies: ["all-cached-servers"] },
  "community:member.join": { handler: handleMemberJoin, reconnectPolicies: ["all-cached-servers"] },
  "community:member.leave": { handler: handleMemberLeave, reconnectPolicies: ["all-cached-servers"] },
  "community:member.update": { handler: handleMemberUpdate, reconnectPolicies: ["all-cached-servers"] },
  "community:friend.request": { handler: handleFriendEvent, reconnectPolicies: ["friends", "inbox-dms"] },
  "community:friend.accept": { handler: handleFriendEvent, reconnectPolicies: ["friends", "inbox-dms"] },
  "community:friend.reject": { handler: handleFriendEvent, reconnectPolicies: ["friends", "inbox-dms"] },
  "community:friend.remove": { handler: handleFriendEvent, reconnectPolicies: ["friends", "inbox-dms"] },
  "community:friend.block": { handler: handleFriendEvent, reconnectPolicies: ["friends", "inbox-dms"] },
  "community:invite.create": { handler: handleInviteCreate, reconnectPolicies: ["all-cached-servers"] },
  "community:mention.create": { handler: handleMentionCreate, reconnectPolicies: ["inbox-dms"] },
  "community:unread.bump": { handler: handleUnreadBump, reconnectPolicies: ["inbox-dms", "all-cached-servers"] },
  "community:read_state.advanced": { handler: handleReadStateAdvanced, reconnectPolicies: ["cached-read-state", "inbox-dms", "all-cached-servers"] },
  "community:inbox.changed": { handler: handleInboxChanged, reconnectPolicies: ["cached-read-state", "inbox-dms", "all-cached-servers"] },
  "community:presence.update": { handler: handlePresenceUpdate, reconnectPolicies: ["friends", "all-cached-servers", "focused-channel-roster"] },
  "community:presence.snapshot": { handler: handlePresenceSnapshot, reconnectPolicies: ["friends", "all-cached-servers", "focused-channel-roster"] },
  "community:status.update": { reconnectPolicies: ["status-overlay", "focused-following-bots", "friends", "all-cached-servers"] },
  "community:identity.update": { reconnectPolicies: ["identity-surfaces", "status-overlay"] },
  "community:profile.update": { reconnectPolicies: ["identity-surfaces", "status-overlay"] },
  "community:machine.created": { handler: handleMachineCreated, reconnectPolicies: ["machines"] },
  "community:machine.status": { handler: handleMachineStatus, reconnectPolicies: ["machines"] },
  "community:machine.updated": { handler: handleMachineUpdated, reconnectPolicies: ["machines"] },
  "community:machine.removed": { handler: handleMachineRemoved, reconnectPolicies: ["machines"] },
  "community:machine.quota_updated": { handler: handleMachineQuotaUpdated, reconnectPolicies: ["machines"] },
  "community:machine.update_status": { handler: handleMachineUpdateStatus, reconnectPolicies: ["machines"] },
  "community:machine_accounts": { handler: handleMachineAccounts, reconnectPolicies: ["machines"] },
  "community:bot.pii": { handler: handleBotPii, reconnectPolicies: ["machines"] },
  "community:bot.im_status": { handler: handleBotImStatus, reconnectPolicies: ["machines"] },
  "community:runtime.models": { handler: handleRuntimeModels, reconnectPolicies: ["machines"] },
  "community:bot.model_changed": { handler: handleBotModelChanged, reconnectPolicies: ["identity-surfaces"] },
  "community:bot.audit_event": { handler: handleBotAuditEvent, reconnectPolicies: ["bot-audits"] },
  "community:bot.runtime_snapshot": { handler: handleBotRuntimeSnapshot, reconnectPolicies: ["status-overlay"] },
  "community:bot.runtime_update": { handler: handleBotRuntimeUpdate, reconnectPolicies: ["status-overlay"] },
  "community:schedule.changed": { handler: handleScheduleChanged, reconnectPolicies: ["schedule"] },
  "community:work.stream": { handler: dispatchLazyWorkEvent, reconnectPolicies: ["work-threads"] },
  "community:work_thread.updated": { handler: dispatchLazyWorkEvent, reconnectPolicies: ["work-threads"] },
  "community:bot_task.update": { handler: handleBotTaskUpdate, reconnectPolicies: ["bot-tasks"] },
  "community:page.state_updated": { handler: (event) => { emitPageStateUpdated(event) }, reconnectPolicies: ["ephemeral-typing"] },
} satisfies CommunityWsRegistry

export function dispatchCommunityWsEvent(
  event: CommunityWsEvent,
  context: CommunityWsDispatchContext,
) {
  return dispatchCommunityWsEvents([event], context)
}

export function dispatchCommunityWsEvents(
  events: readonly CommunityWsEvent[],
  context: CommunityWsDispatchContext,
) {
  const createsByChannel = new Map<string, Array<Extract<CommunityWsEvent, {
    type: "community:message.create"
  }>>>()
  for (const event of events) {
    if (event.type !== "community:message.create") continue
    const creates = createsByChannel.get(event.channelId) ?? []
    creates.push(event)
    createsByChannel.set(event.channelId, creates)
  }
  const unreadBumpEvidence = new Map<CommunityWsEvent, {
    messageId: string
    seq: number
    createdAt: string
    messageEvent: Extract<CommunityWsEvent, { type: "community:message.create" }>
  }>()
  const messageEvidenceByChannel = new Map<string, {
    messageId: string
    seq: number
    createdAt: string
  }>()
  for (const [channelId, creates] of createsByChannel) {
    if (creates.length !== 1) continue
    const message = creates[0]!.message
    messageEvidenceByChannel.set(channelId, {
      messageId: message.id,
      seq: message.seq,
      createdAt: message.createdAt,
    })
  }
  for (const event of events) {
    if (event.type !== "community:unread.bump") continue
    const creates = createsByChannel.get(event.channelId) ?? []
    if (creates.length !== 1) continue
    const message = creates[0]!.message
    unreadBumpEvidence.set(event, {
      messageId: message.id,
      seq: message.seq,
      createdAt: message.createdAt,
      messageEvent: creates[0]!,
    })
  }
  const publications: Promise<void>[] = []
  try {
    const registry = getCommunityDbRegistry(context.queryClient)
    const publish = () => runCommunityWsProjectionTransaction(context.queryClient, (projection) => {
    const handlerContext: CommunityWsHandlerContext = {
      ...context,
      projection,
      unreadBumpEvidence,
      messageEvidenceByChannel,
    }
    for (const event of events) {
      const channelId = "channelId" in event ? event.channelId
        : event.type === "community:channel.child_create" ? event.channel.id
        : event.type === "community:channel.create" ? event.channel.id
        : undefined
      const rawServerId = "serverId" in event
        ? event.serverId
        : event.type === "community:channel.child_create"
          ? event.channel.serverId
          : undefined
      const parentChannelId = "parentChannelId" in event ? event.parentChannelId : undefined
      const wsActions = getCommunityRuntime(context.queryClient).ws.actions
      const knownServerId = rawServerId !== undefined
        ? rawServerId
        : channelId
          ? (registry?.collections.channels.get(channelId)?.serverId
            ?? (parentChannelId ? registry?.collections.channels.get(parentChannelId)?.serverId : undefined)
            ?? getCommunityRuntime(context.queryClient).ws.get().channelAccessScopes.get(channelId)?.serverId
            ?? (parentChannelId
              ? getCommunityRuntime(context.queryClient).ws.get().channelAccessScopes.get(parentChannelId)?.serverId
              : undefined))
          : undefined
      if (channelId
        && !["community:channel.membership.change", "community:channel.permission.change", "community:channel.delete"].includes(event.type)
        && wsActions.isChannelAccessRevoked(channelId, knownServerId, parentChannelId ?? undefined)) continue
      if (channelId && (knownServerId !== undefined || parentChannelId !== undefined)) {
        wsActions.observeChannelScope(knownServerId ?? null, channelId, parentChannelId)
      }
      const entry = communityWsRegistry[event.type] as RegistryEntry<typeof event.type>
      const publication = entry.handler?.(event, handlerContext)
      if (publication) publications.push(publication)
      if (event.type !== "community:message.create") projectCommunityWsEventToDb(context.queryClient, event, context.contract)
      const viewerUserId = context.viewerUserIdRef.current
      if (
        event.type === "community:server.delete"
        || event.type === "community:channel.delete"
        || (event.type === "community:member.leave" && event.userId === viewerUserId)
        || (event.type === "community:channel.membership.change" && !event.present && event.userId === viewerUserId)
        || (event.type === "community:channel.permission.change" && event.permission === "none" && event.userId === viewerUserId)
      ) {
        scheduleAccountAttentionReconcile(context.queryClient)
        void context.queryClient.invalidateQueries({ queryKey: communityKeys.botTasks(), refetchType: "active" })
      }
    }
    })
    const publication = registry ? withCommunityCollectionWrites(registry, publish) : publish()
    if (publication instanceof Promise) publications.push(publication.then(() => undefined))
  } catch (error) {
    void Promise.allSettled(publications)
    throw error
  }
  if (publications.length) return Promise.all(publications).then(() => undefined)
}

export const communityWsReconnectPolicies = Array.from(new Set(
  Object.values(communityWsRegistry).flatMap((entry) => entry.reconnectPolicies),
))
