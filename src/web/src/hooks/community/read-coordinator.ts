"use client"

import type { CommunityReadAdvanceSchema } from "@alook/shared"
import type { z } from "zod"
import { createStore } from "@tanstack/react-store"
import type { Mutation, QueryClient } from "@tanstack/react-query"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import { webSdk } from "@/lib/alook-sdk"
import { withMobilePushInstallationHeader } from "@/lib/community/notifications/mobile-system-notification"
import type { ApiRequestOptions } from "@/lib/api/client"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { reconcileAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import {
  projectReadCoordinatorSnapshot as projectRegisteredReadCoordinatorSnapshot,
  registerReadCoordinatorSnapshotProjector,
  type ReadCoordinatorSnapshot,
  unregisterReadCoordinatorSnapshotProjector,
} from "./read-coordinator-snapshot-projection"
import {
  disposeInboxReadReservation,
  publishInboxProjectionGenerationTerminal,
  settleInboxReadReservationGeneration,
} from "./inbox-read-reservation"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import type { ReadStateRow } from "@/lib/community-db/schema"
import {
  clearAttentionScopeOptimistically,
  captureCommunityLiveSnapshotToken,
  commitAttentionOptimisticSnapshot,
  hasAttentionScopeOptimisticFence,
  publishCommunityConversationReadState,
  restoreAttentionOptimisticSnapshot,
  type AttentionScopeOptimisticSnapshot,
} from "@/lib/community-db/sync"
import {
  advanceAccountAttentionReadRevisionIfContiguous,
  isAccountAttentionContiguousEligible,
  reconcileAccountAttention,
} from "./use-account-attention"

export const READ_COORDINATOR_DEBOUNCE_MS = 500

export type ReadIntent = {
  kind: "timeline"
  channelId: string
  messageId: string
  seq: number
}

export type ReadSurface = { kind: "timeline"; channelId: string }
type ReadTarget = Pick<ReadIntent, "channelId" | "messageId" | "seq">

type QueuedReadIntent = {
  intent: ReadIntent
  generation: number
  dueAt: number
  ownerToken: symbol
  request: ReturnType<typeof communityRequestOptions>
  proof: ReturnType<typeof captureCommunityLiveSnapshotToken>
  messageCreatedAt?: string
}

export type PendingReadFlushOutcome = {
  consumed: boolean
  cutoff: number | null
  deferred?: true
}

type ReadAttemptOutcome = {
  committed: boolean
  reconciled: boolean
  deferred?: true
}

type PendingReadFlushOptions = {
  deferInboxDms?: () => boolean
}

type ReadMutationResponse = Pick<z.infer<typeof CommunityReadAdvanceSchema>, "changed" | "revision" | "targetSeq">

type SurfaceLease = {
  coordinator: ReadCoordinator
  key: string
  token: symbol
  epoch: number
  releasePolicy: "flush" | "cancel-uncommitted"
}

type ScopeState = {
  surface: ReadSurface
  authority: ReturnType<typeof communityRequestOptions>
  proof: ReturnType<typeof captureCommunityLiveSnapshotToken>
  localPosition: QueuedReadIntent | null
  epoch: number
  leases: Set<symbol>
  releaseTimer: ReturnType<typeof setTimeout> | null
  timer: ReturnType<typeof setTimeout> | null
  accepted: QueuedReadIntent | null
  dirty: QueuedReadIntent | null
  inFlight: {
    target: QueuedReadIntent
    controller: AbortController
    attemptEpoch: number
    phase: "mutation" | "reconciling"
    completion: Promise<ReadAttemptOutcome>
    mutation: Mutation<ReadMutationResponse, Error, void, unknown>
    drainCutoff?: number
    deferInboxDms?: () => boolean
  } | null
  attemptEpoch: number
  confirmedSeq: number
  attentionOptimistic: {
    registry: CommunityDbRegistry
    snapshot: AttentionScopeOptimisticSnapshot
  } | null
}

const coordinators = new WeakMap<QueryClient, ReadCoordinator>()
const disposedClients = new WeakSet<QueryClient>()

function scopeKey(surface: ReadSurface) {
  return `timeline:${surface.channelId}`
}

function sameIntent(left: QueuedReadIntent, right: QueuedReadIntent) {
  return left.intent.channelId === right.intent.channelId
    && left.intent.seq === right.intent.seq
}

function laterIntent(current: QueuedReadIntent | null, incoming: QueuedReadIntent) {
  if (!current) return incoming
  return incoming.intent.seq > current.intent.seq ? incoming : current
}

function retryable(error: unknown) {
  if (!(error instanceof ApiError)) return true
  return error.status === 0
    || error.status === 408
    || error.status === 429
    || error.status >= 500
}


class ReadCoordinator {
  private readonly scopesMap = new Map<string, ScopeState>()
  private disposed = false
  private identityEpoch = 0
  private latestIntentGeneration = 0
  readonly state = createStore({
    scopes: this.scopesMap as ReadonlyMap<string, ScopeState>,
    disposed: false,
    identityEpoch: 0,
    latestIntentGeneration: 0,
    localPositionRevision: 0,
  })

  constructor(private readonly queryClient: QueryClient, readonly ownerUserId: string) {}

  private notifyLocalPositionChange() {
    this.state.setState((owner) => ({
      ...owner,
      disposed: this.disposed,
      identityEpoch: this.identityEpoch,
      latestIntentGeneration: this.latestIntentGeneration,
      localPositionRevision: owner.localPositionRevision + 1,
    }))
  }
  private scope(key: string) { return this.scopesMap.get(key) }
  private update(key: string, change: (state: ScopeState) => ScopeState) {
    const previous = this.scopesMap.get(key)
    if (!previous) return
    const next = change(previous)
    if (next === previous) return
    this.scopesMap.set(key, next)
    if (next.localPosition !== previous.localPosition) {
      this.notifyLocalPositionChange()
    }
  }

  register(surface: ReadSurface, confirmedSeq: number, releasePolicy: SurfaceLease["releasePolicy"]): SurfaceLease {
    this.assertActive()
    const registry = getCommunityDbRegistry(this.queryClient)
    const canonical = this.queryClient.getQueryData<ReadStateRow[]>(communityKeys.communityDbCollection(registry?.scopeId ?? "anon", "readStates"))?.find(row => row.channelId === surface.channelId)
      ?? registry?.collections.readStates.get(surface.channelId)
    confirmedSeq = Math.max(confirmedSeq, canonical?.lastReadSeq ?? 0)
    const key = scopeKey(surface), token = Symbol(key), previous = this.scope(key)
    const current = previous && this.authorityCurrent(previous) ? previous : undefined
    if (previous && !current) {
      if (previous.timer !== null) clearTimeout(previous.timer)
      if (previous.releaseTimer !== null) clearTimeout(previous.releaseTimer)
      previous.inFlight?.controller.abort()
      if (previous.attentionOptimistic) void commitAttentionOptimisticSnapshot(previous.attentionOptimistic.registry, previous.attentionOptimistic.snapshot)
    }
    if (current?.releaseTimer !== null && current?.releaseTimer !== undefined) clearTimeout(current.releaseTimer)
    const proof = current?.proof ?? captureCommunityLiveSnapshotToken(this.queryClient, surface.channelId)
    const state: ScopeState = current
      ? { ...current, confirmedSeq: Math.max(current.confirmedSeq, confirmedSeq), releaseTimer: null, leases: new Set([...current.leases, token]) }
      : { surface: { ...surface }, proof, authority: communityRequestOptions(this.queryClient, proof), localPosition: null,
        epoch: (previous?.epoch ?? -1) + 1, leases: new Set([token]), releaseTimer: null, timer: null, accepted: null, dirty: null, inFlight: null, attemptEpoch: (previous?.attemptEpoch ?? -1) + 1, confirmedSeq, attentionOptimistic: null }
    this.scopesMap.set(key, state)
    if ((previous?.localPosition ?? null) !== state.localPosition) {
      this.notifyLocalPositionChange()
    }
    if ([state.accepted, state.dirty, state.inFlight?.target].some(target => target && target.intent.seq <= state.confirmedSeq)) this.cancelConfirmedWork(key)
    return { coordinator: this, key, token, epoch: state.epoch, releasePolicy }
  }

  release(lease: SurfaceLease) {
    const state = this.validState(lease)
    if (!state) return
    const leases = new Set(state.leases)
    leases.delete(lease.token)
    this.update(lease.key, (current) => ({ ...current, leases }))
    if (lease.releasePolicy === "cancel-uncommitted") {
      const canceled = new Set<number>()
      const current = this.scope(lease.key)!
      const accepted = current.accepted?.ownerToken === lease.token ? null : current.accepted
      const dirty = current.dirty?.ownerToken === lease.token ? null : current.dirty
      if (current.accepted && !accepted) canceled.add(current.accepted.generation)
      if (current.dirty && !dirty) canceled.add(current.dirty.generation)
      const cancelFlight = current.inFlight?.target.ownerToken === lease.token && current.inFlight.phase === "mutation"
      if (cancelFlight) canceled.add(current.inFlight!.target.generation)
      this.update(lease.key, (scope) => ({ ...scope, accepted, dirty, ...(cancelFlight ? { attemptEpoch: scope.attemptEpoch + 1, inFlight: null } : {}) }))
      if (cancelFlight) current.inFlight!.controller.abort()
      const remaining = this.scope(lease.key)!
      if (!remaining.accepted && remaining.timer !== null) {
        clearTimeout(remaining.timer)
        this.update(lease.key, (scope) => ({ ...scope, timer: null }))
      }
      for (const generation of canceled) {
        void settleInboxReadReservationGeneration(this.queryClient, generation, false, state.surface.channelId).catch(() => undefined)
      }
      if (!remaining.accepted && !remaining.dirty && !remaining.inFlight) this.rollbackAttentionOptimisticRead(lease.key)
      return
    }
    if (leases.size || this.scope(lease.key)?.releaseTimer !== null) return
    const timer = setTimeout(() => {
      const current = this.scope(lease.key)
      if (!current) return
      this.update(lease.key, (scope) => ({ ...scope, releaseTimer: null }))
      if (current.leases.size || this.disposed) return
      this.update(lease.key, (scope) => ({ ...scope, epoch: scope.epoch + 1 }))
      this.flush(lease.key)
    }, 0)
    this.update(lease.key, (scope) => ({ ...scope, releaseTimer: timer }))
  }

  submit(lease: SurfaceLease, intent: ReadIntent): number | null {
    const state = this.validState(lease)
    if (!state || state.surface.channelId !== intent.channelId || state.confirmedSeq >= intent.seq) return null
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return null
    if (Math.max(state.accepted?.intent.seq ?? 0, state.dirty?.intent.seq ?? 0, state.inFlight?.target.intent.seq ?? 0) >= intent.seq) return null
    const generation = this.latestIntentGeneration + 1
    const message = getCommunityDbRegistry(this.queryClient)?.collections.messages.get(intent.messageId)
    const queued: QueuedReadIntent = { messageCreatedAt: message?.channelId === intent.channelId && message.seq === intent.seq ? message.createdAt : undefined, intent: { ...intent }, generation, dueAt: Date.now() + READ_COORDINATOR_DEBOUNCE_MS, ownerToken: lease.token, request: state.authority, proof: state.proof }
    queued.request.assertActive()
    this.latestIntentGeneration = generation
    this.update(lease.key, (scope) => ({ ...scope, accepted: laterIntent(scope.accepted, queued), dirty: laterIntent(scope.dirty, queued),
      localPosition: lease.releasePolicy === "flush" ? laterIntent(scope.localPosition, queued) : scope.localPosition }))
    this.beginAttentionOptimisticRead(lease.key)
    this.schedule(lease.key, READ_COORDINATOR_DEBOUNCE_MS)
    return generation
  }

  confirm(lease: SurfaceLease, confirmedSeq: number) {
    if (!this.validState(lease)) return
    this.update(lease.key, (scope) => ({ ...scope, confirmedSeq: Math.max(scope.confirmedSeq, confirmedSeq) }))
    this.cancelConfirmedWork(lease.key)
  }

  resume() {
    if (this.disposed) return
    for (const [key, scope] of this.scopesMap) {
      if (!this.authorityCurrent(scope) || !scope.dirty || scope.confirmedSeq >= scope.dirty.intent.seq) continue
      this.update(key, (current) => ({ ...current, accepted: laterIntent(current.accepted, current.dirty!) }))
      this.schedule(key, 0)
    }
  }

  applySnapshot(snapshot: ReadCoordinatorSnapshot) {
    if (this.disposed) return
    const byChannel = new Map(snapshot.readStates.map((row) => [row.channelId, row.lastReadSeq]))
    for (const [key, scope] of this.scopesMap) {
      if (!this.authorityCurrent(scope)) continue
      this.update(key, (current) => ({ ...current, confirmedSeq: Math.max(current.confirmedSeq, byChannel.get(scope.surface.channelId) ?? 0) }))
      this.cancelConfirmedWork(key)
    }
  }

  localReadingPosition(channelId: string): ReadIntent | null {
    const scope = this.scope(scopeKey({ kind: "timeline", channelId }))
    const message = scope?.localPosition ? getCommunityDbRegistry(this.queryClient)?.collections.messages.get(scope.localPosition.intent.messageId) : undefined
    if (message && (message.channelId !== channelId || message.seq !== scope?.localPosition?.intent.seq)) return null
    return !this.disposed && scope && this.authorityCurrent(scope) && scope.localPosition
      ? { ...scope.localPosition.intent } : null
  }

  dispose() {
    if (this.disposed) return
    const scopes = [...this.scopesMap.values()]
    this.disposed = true
    this.identityEpoch += 1
    this.scopesMap.clear()
    this.notifyLocalPositionChange()
    for (const scope of scopes) {
      if (scope.timer !== null) clearTimeout(scope.timer)
      if (scope.releaseTimer !== null) clearTimeout(scope.releaseTimer)
      scope.inFlight?.controller.abort()
      if (scope.attentionOptimistic) void commitAttentionOptimisticSnapshot(scope.attentionOptimistic.registry, scope.attentionOptimistic.snapshot)
    }
  }

  async markChannelRead(
    target: Pick<ReadTarget, "channelId" | "seq">,
    request: ApiRequestOptions,
    resolveMessageId: () => Promise<string>,
  ) {
    const assertActive = () => {
      request.assertActive?.()
      if (this.disposed || request.signal?.aborted) throw new DOMException("Retired read intent", "AbortError")
    }
    assertActive()
    const registry = getCommunityDbRegistry(this.queryClient)
    const snapshot = registry && clearAttentionScopeOptimistically(registry, target.channelId, target.seq)
    let confirmed = false
    try {
      return await this.queryClient.getMutationCache().build<ReadMutationResponse, Error, void, unknown>(this.queryClient, {
        ...this.readMutationOptions(target.channelId),
        retry: false,
        mutationFn: async () => {
          assertActive()
          const messageId = await resolveMessageId()
          assertActive()
          const receipt = await this.sendRead({ ...target, messageId }, { ...request, assertActive })
          assertActive()
          if (receipt.targetSeq !== target.seq) throw new Error("Unread receipt mismatch")
          confirmed = true
          await reconcileAccountReadState(this.queryClient, { targetRevision: receipt.revision })
          assertActive()
          return receipt
        },
      }).execute(undefined)
    } finally {
      if (registry && snapshot) {
        if (confirmed) await commitAttentionOptimisticSnapshot(registry, snapshot)
        else this.restoreAttention(registry, snapshot)
      }
    }
  }

  private readMutationOptions(channelId: string) {
    const mutationKey = ["community", "read-command", this.ownerUserId, channelId]
    return { mutationKey, scope: { id: JSON.stringify(mutationKey) }, gcTime: 0 }
  }

  private sendRead(target: ReadTarget, request: ApiRequestOptions) {
    return webSdk.channels.advanceRead<ReadMutationResponse>(
      target.channelId,
      target.messageId,
      withMobilePushInstallationHeader(request),
    )
  }

  waitForInFlightOwnReadIfContiguous(targetRevision: number): Promise<void> | null {
    if (this.disposed) return null
    const clock = getCommunityDbRegistry(this.queryClient)?.collections.readStateClock.get("account")?.revision
    if (clock === undefined || clock < 0 || targetRevision !== clock + 1) return null
    const pending: Promise<unknown>[] = []
    for (const scope of this.scopesMap.values()) {
      if (scope.inFlight?.phase === "mutation") {
        pending.push(scope.inFlight.completion)
      }
    }
    if (pending.length === 0) return null
    return Promise.allSettled(pending).then(() => undefined)
  }

  private schedule(key: string, delay: number) {
    const scope = this.scope(key)
    if (this.disposed || !scope || scope.inFlight || scope.timer !== null) return
    const timer = setTimeout(() => {
      this.update(key, (current) => ({ ...current, timer: null }))
      void this.startSend(key).catch(() => undefined)
    }, delay)
    this.update(key, (current) => ({ ...current, timer }))
  }

  private flush(key: string) {
    const scope = this.scope(key)
    if (!scope) return
    if (scope.timer !== null) {
      clearTimeout(scope.timer)
      this.update(key, (current) => ({ ...current, timer: null }))
    }
    if (scope.accepted && !scope.inFlight) void this.startSend(key).catch(() => undefined)
  }

  async flushPending(options: PendingReadFlushOptions = {}): Promise<PendingReadFlushOutcome> {
    if (this.disposed || this.latestIntentGeneration === 0) return { consumed: false, cutoff: null }
    const cutoff = this.latestIntentGeneration
    const results = await Promise.all([...this.scopesMap.keys()].map((key) => this.flushState(key, cutoff, options)))
    const eligible = results.filter((result) => result.eligible)
    const settled = eligible.length > 0 && eligible.every((result) => result.consumed || result.deferred)
    const consumed = eligible.length > 0 && eligible.every((result) => result.consumed)
    return { consumed, cutoff, ...(settled && !consumed ? { deferred: true as const } : {}) }
  }

  private async flushState(key: string, cutoff: number, options: PendingReadFlushOptions) {
    let eligible = false, deferred = false
    while (!this.disposed) {
      const scope = this.scope(key)
      if (!scope) break
      const active = scope.inFlight
      if (active) {
        if (active.target.generation > cutoff) break
        this.update(key, (current) => ({ ...current, inFlight: current.inFlight ? { ...current.inFlight, drainCutoff: Math.max(current.inFlight.drainCutoff ?? cutoff, cutoff), deferInboxDms: options.deferInboxDms ?? current.inFlight.deferInboxDms } : null }))
        eligible = true
        const outcome = await this.waitForAttempt(active.mutation, active.completion)
        if (!outcome.committed || !outcome.reconciled && !outcome.deferred) return { eligible, consumed: false, deferred }
        deferred ||= outcome.deferred === true
        continue
      }
      const target = scope.accepted ?? scope.dirty
      if (!target || target.generation > cutoff) break
      eligible = true
      if (scope.timer !== null) {
        clearTimeout(scope.timer)
        this.update(key, (current) => ({ ...current, timer: null }))
      }
      const outcome = await this.startSend(key, cutoff, options)
      if (!outcome.committed || !outcome.reconciled && !outcome.deferred) return { eligible, consumed: false, deferred }
      deferred ||= outcome.deferred === true
    }
    return { eligible, consumed: eligible && !deferred, deferred }
  }

  private startSend(key: string, drainCutoff?: number, options: PendingReadFlushOptions = {}): Promise<ReadAttemptOutcome> {
    const scope = this.scope(key), target = scope?.accepted ?? scope?.dirty
    if (this.disposed || !scope) return Promise.resolve({ committed: false, reconciled: false })
    if (scope.inFlight) return scope.inFlight.completion
    if (!target || scope.confirmedSeq >= target.intent.seq) {
      this.cancelConfirmedWork(key)
      return Promise.resolve({ committed: false, reconciled: false })
    }
    this.beginAttentionOptimisticRead(key)
    const controller = new AbortController(), attemptEpoch = scope.attemptEpoch + 1, identityEpoch = this.identityEpoch
    let resolve!: (outcome: ReadAttemptOutcome) => void
    const completion = new Promise<ReadAttemptOutcome>((done) => { resolve = done })
    const assertActive = () => {
      target.request.assertActive()
      if (controller.signal.aborted || !this.attemptActive(key, attemptEpoch, identityEpoch)) throw new DOMException("Retired read intent", "AbortError")
    }
    const mutation = this.queryClient.getMutationCache().build<ReadMutationResponse, Error, void, unknown>(this.queryClient, {
      ...this.readMutationOptions(target.intent.channelId),
      retry: (count, error) => !controller.signal.aborted && this.attemptActive(key, attemptEpoch, identityEpoch) && retryable(error) && count < 3,
      retryDelay: (count) => 250 * 2 ** count,
      mutationFn: async () => {
        assertActive()
        try {
          const response = await this.sendRead(target.intent, { ...target.request, signal: controller.signal, assertActive })
          assertActive()
          return response
        } catch (error) {
          assertActive()
          const current = this.scope(key)!
          if (![current.accepted, current.dirty].some((pending) => pending && pending.generation > target.generation)) this.rollbackAttentionOptimisticRead(key)
          await settleInboxReadReservationGeneration(this.queryClient, target.generation, false, target.intent.channelId)
          assertActive()
          throw error
        }
      },
    })
    this.update(key, (current) => ({ ...current, accepted: null, attemptEpoch, inFlight: { target, controller, attemptEpoch, phase: "mutation", completion, mutation, drainCutoff, deferInboxDms: options.deferInboxDms } }))
    void this.performSend(key, target, attemptEpoch, identityEpoch, () => mutation.execute(undefined)).then(resolve, () => {
      if (this.attemptActive(key, attemptEpoch, identityEpoch)) {
        this.rollbackAttentionOptimisticRead(key)
        this.finishAttempt(key, attemptEpoch)
      }
      resolve({ committed: false, reconciled: false })
    })
    return drainCutoff === undefined ? completion : this.waitForAttempt(mutation, completion)
  }

  private waitForAttempt(mutation: Mutation<ReadMutationResponse, Error, void, unknown>, completion: Promise<ReadAttemptOutcome>): Promise<ReadAttemptOutcome> {
    if (mutation.state.status === "pending" && mutation.state.failureCount > 0) return Promise.resolve({ committed: false, reconciled: false })
    return new Promise((resolve) => {
      const unsubscribe = this.queryClient.getMutationCache().subscribe((event) => {
        if (event.type !== "updated" || event.mutation !== mutation || event.action.type !== "failed") return
        unsubscribe()
        resolve({ committed: false, reconciled: false })
      })
      void completion.then((outcome) => { unsubscribe(); resolve(outcome) })
    })
  }

  private async performSend(key: string, target: QueuedReadIntent, attemptEpoch: number, identityEpoch: number, request: () => Promise<ReadMutationResponse>): Promise<ReadAttemptOutcome> {
    let response: ReadMutationResponse
    try { response = await request() }
    catch (error) {
      if (!this.attemptActive(key, attemptEpoch, identityEpoch)) return { committed: false, reconciled: false }
      await settleInboxReadReservationGeneration(this.queryClient, target.generation, false, target.intent.channelId)
      if (!this.attemptActive(key, attemptEpoch, identityEpoch)) return { committed: false, reconciled: false }
      const current = this.scope(key)!
      if (![current.accepted, current.dirty].some((pending) => pending && pending.generation > target.generation)) this.rollbackAttentionOptimisticRead(key)
      if (!retryable(error)) this.update(key, (scope) => ({ ...scope, dirty: scope.dirty && sameIntent(scope.dirty, target) ? null : scope.dirty }))
      this.finishAttempt(key, attemptEpoch)
      return { committed: false, reconciled: false }
    }
    if (!this.attemptActive(key, attemptEpoch, identityEpoch)) return { committed: false, reconciled: false }
    let contiguousClockAdvanced = false
    if (target.intent.seq === response.targetSeq && target.messageCreatedAt) await publishCommunityConversationReadState(this.queryClient, {
      channelId: target.intent.channelId,
      lastReadMessageId: target.intent.messageId,
      lastReadAt: target.messageCreatedAt!,
      lastReadSeq: response.targetSeq,
    }, response.revision, { token: target.proof, signal: target.request.signal ?? undefined }, "advance", {
      changed: response.changed,
      isAttentionEligible: (previousClock) => isAccountAttentionContiguousEligible(this.queryClient, previousClock),
      onClockAdvanced: (previousClock, nextRevision) => {
        if (advanceAccountAttentionReadRevisionIfContiguous(this.queryClient, previousClock, nextRevision)) {
          contiguousClockAdvanced = true
        }
      },
    })
    await settleInboxReadReservationGeneration(this.queryClient, target.generation, true, target.intent.channelId)
    if (!this.attemptActive(key, attemptEpoch, identityEpoch)) return { committed: false, reconciled: false }
    this.update(key, (scope) => ({ ...scope, confirmedSeq: Math.max(scope.confirmedSeq, response.targetSeq), dirty: sameIntent(scope.dirty ?? target, target) ? null : scope.dirty, inFlight: scope.inFlight ? { ...scope.inFlight, phase: "reconciling" } : null }))
    const current = this.scope(key)!, active = current.inFlight!
    const defer = active.deferInboxDms?.() === true || active.drainCutoff !== undefined && current.accepted !== null && current.accepted.generation > active.drainCutoff
    try {
      target.request.assertActive()
      if (contiguousClockAdvanced) {
        const registry = getCommunityDbRegistry(this.queryClient)
        if (registry) {
          projectRegisteredReadCoordinatorSnapshot(this.queryClient, {
            readStates: [...registry.collections.readStates.values()],
          })
        }
      } else {
        await reconcileAccountReadState(this.queryClient, { targetRevision: response.revision })
      }
      if (!this.attemptActive(key, attemptEpoch, identityEpoch)) return { committed: true, reconciled: false }
      target.request.assertActive()
      publishInboxProjectionGenerationTerminal(this.queryClient, target.generation, defer ? "deferred" : "success")
      return defer ? { committed: true, reconciled: false, deferred: true } : { committed: true, reconciled: true }
    } catch {
      if (this.attemptActive(key, attemptEpoch, identityEpoch)) publishInboxProjectionGenerationTerminal(this.queryClient, target.generation, "error")
      return { committed: true, reconciled: false }
    } finally {
      if (this.attemptActive(key, attemptEpoch, identityEpoch)) {
        const latest = this.scope(key)!
        if (!latest.accepted && !latest.dirty) await this.commitAttentionOptimisticRead(key)
        this.finishAttempt(key, attemptEpoch)
      }
    }
  }

  private finishAttempt(key: string, attemptEpoch: number) {
    const scope = this.scope(key)
    if (!scope || scope.inFlight?.attemptEpoch !== attemptEpoch) return
    const cutoff = scope.inFlight.drainCutoff
    this.update(key, (current) => ({ ...current, inFlight: null }))
    if (this.disposed || !scope.accepted) return
    this.schedule(key, cutoff !== undefined && scope.accepted.generation <= cutoff ? 0 : Math.max(0, scope.accepted.dueAt - Date.now()))
  }

  private cancelConfirmedWork(key: string) {
    const scope = this.scope(key)
    if (!scope) return
    const accepted = scope.accepted && scope.confirmedSeq >= scope.accepted.intent.seq ? null : scope.accepted
    const dirty = scope.dirty && scope.confirmedSeq >= scope.dirty.intent.seq ? null : scope.dirty
    const canceled = scope.inFlight?.phase === "mutation" && scope.confirmedSeq >= scope.inFlight.target.intent.seq
    if (!accepted && scope.timer !== null) clearTimeout(scope.timer)
    this.update(key, (current) => ({ ...current, accepted, dirty, timer: accepted ? current.timer : null, ...(canceled ? { attemptEpoch: current.attemptEpoch + 1, inFlight: null } : {}) }))
    if (canceled) scope.inFlight!.controller.abort()
    const latest = this.scope(key)!
    if (accepted && !latest.inFlight) this.schedule(key, Math.max(0, accepted.dueAt - Date.now()))
    if (!accepted && !dirty && !latest.inFlight && scope.attentionOptimistic) {
      void this.commitAttentionOptimisticRead(key)
      const registry = getCommunityDbRegistry(this.queryClient)
      if (registry) void reconcileAccountAttention(registry).catch(() => undefined)
    }
  }

  private beginAttentionOptimisticRead(key: string) {
    const scope = this.scope(key)
    if (!scope) return
    const targetSeq = scope.accepted?.intent.seq ?? scope.dirty?.intent.seq ?? 0
    if (scope.attentionOptimistic && scope.attentionOptimistic.snapshot.targetSeq >= targetSeq) return
    if (scope.attentionOptimistic) this.rollbackAttentionOptimisticRead(key)
    const registry = getCommunityDbRegistry(this.queryClient)
    if (!registry || hasAttentionScopeOptimisticFence(this.queryClient, scope.surface.channelId, targetSeq)) return
    const snapshot = clearAttentionScopeOptimistically(registry, scope.surface.channelId, targetSeq)
    this.update(key, (current) => ({ ...current, attentionOptimistic: { registry, snapshot } }))
  }

  private async commitAttentionOptimisticRead(key: string) {
    const optimistic = this.scope(key)?.attentionOptimistic
    if (!optimistic) return
    this.update(key, (current) => ({ ...current, attentionOptimistic: null }))
    await commitAttentionOptimisticSnapshot(optimistic.registry, optimistic.snapshot)
  }

  private rollbackAttentionOptimisticRead(key: string) {
    const optimistic = this.scope(key)?.attentionOptimistic
    if (!optimistic) return
    this.update(key, (current) => ({ ...current, attentionOptimistic: null }))
    this.restoreAttention(optimistic.registry, optimistic.snapshot)
  }

  private restoreAttention(registry: CommunityDbRegistry, snapshot: AttentionScopeOptimisticSnapshot) {
    if (!restoreAttentionOptimisticSnapshot(registry, snapshot) && getCommunityDbRegistry(this.queryClient) === registry) {
      void reconcileAccountAttention(registry).catch(() => undefined)
    }
  }

  private validState(lease: SurfaceLease) {
    const scope = this.scope(lease.key)
    return !this.disposed && lease.coordinator === this && scope?.epoch === lease.epoch && scope.leases.has(lease.token) && this.authorityCurrent(scope) ? scope : null
  }
  private authorityCurrent(scope: ScopeState) {
    try { scope.authority.assertActive(); return true } catch { return false }
  }
  private attemptActive(key: string, attemptEpoch: number, identityEpoch: number) {
    const scope = this.scope(key)
    return !this.disposed && this.identityEpoch === identityEpoch && scope?.inFlight?.attemptEpoch === attemptEpoch && scope.attemptEpoch === attemptEpoch && this.authorityCurrent(scope)
  }
  private assertActive() { if (this.disposed) throw new Error("read coordinator disposed") }
}

export function getReadCoordinator(
  queryClient: QueryClient,
  ownerUserId: string,
) {
  if (disposedClients.has(queryClient)) throw new Error("read coordinator disposed")
  const current = coordinators.get(queryClient)
  if (current) {
    if (current.ownerUserId !== ownerUserId) {
      throw new Error("read coordinator owner mismatch")
    }
    return current
  }
  const created = new ReadCoordinator(queryClient, ownerUserId)
  coordinators.set(queryClient, created)
  registerReadCoordinatorSnapshotProjector(queryClient, (snapshot) => {
    created.applySnapshot(snapshot)
  })
  return created
}

export function disposeReadCoordinator(queryClient: QueryClient) {
  disposedClients.add(queryClient)
  coordinators.get(queryClient)?.dispose()
  disposeInboxReadReservation(queryClient)
  unregisterReadCoordinatorSnapshotProjector(queryClient)
}

export function getLocalReadingPosition(queryClient: QueryClient, channelId: string) {
  return coordinators.get(queryClient)?.localReadingPosition(channelId) ?? null
}

export function projectReadCoordinatorSnapshot(
  queryClient: QueryClient,
  snapshot: ReadCoordinatorSnapshot,
) {
  projectRegisteredReadCoordinatorSnapshot(queryClient, snapshot)
}

export function registerReadSurface(
  queryClient: QueryClient,
  ownerUserId: string,
  surface: ReadSurface,
  confirmedSeq = 0,
  releasePolicy: SurfaceLease["releasePolicy"] = "flush",
) {
  return getReadCoordinator(queryClient, ownerUserId).register(
    surface,
    confirmedSeq,
    releasePolicy,
  )
}

export function releaseReadSurface(lease: SurfaceLease) {
  lease.coordinator.release(lease)
}

export function confirmReadSurface(lease: SurfaceLease, confirmedSeq: number) {
  lease.coordinator.confirm(lease, confirmedSeq)
}

export function submitReadIntent(lease: SurfaceLease, intent: ReadIntent) {
  return lease.coordinator.submit(lease, intent) !== null
}

export function submitReadIntentGeneration(lease: SurfaceLease, intent: ReadIntent) {
  return lease.coordinator.submit(lease, intent)
}

export function flushPendingReadIntents(
  queryClient: QueryClient,
  options?: PendingReadFlushOptions,
): Promise<PendingReadFlushOutcome> {
  const coordinator = coordinators.get(queryClient)
  if (!coordinator) return Promise.resolve({ consumed: false, cutoff: null })
  return coordinator.flushPending(options)
}

export function resumeReadCoordinator(queryClient: QueryClient) {
  coordinators.get(queryClient)?.resume()
}

export function waitForInFlightOwnReadIfContiguous(
  queryClient: QueryClient,
  targetRevision: number,
): Promise<void> | null {
  return coordinators.get(queryClient)?.waitForInFlightOwnReadIfContiguous(targetRevision) ?? null
}
