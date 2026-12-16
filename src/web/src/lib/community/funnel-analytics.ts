"use client"

import { COMMUNITY_CONTRACT_HEADER, BUSINESS_SCHEMA_VERSION, type CommunityFunnelAnalyticsEvent } from "@alook/shared"
import { readAnalyticsConsent } from "@/lib/analytics-consent"
import { allowsProductAnalyticsPlatform, captureProductAnalytics } from "@/lib/product-analytics"
import type { CommunityRuntime } from "@/stores/community/runtime"
import {
  trackCommunityRuntimeConnected,
  trackFirstAgentReplyPersisted,
} from "@/lib/analytics"


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
  const allowed = new Set(keys)
  return Object.keys(value).every((key) => allowed.has(key))
}

export function decodeCommunityFunnelEvents(value: unknown): CommunityFunnelAnalyticsEvent[] {
  if (!isRecord(value) || !Array.isArray(value.events)) return []
  return value.events.flatMap<CommunityFunnelAnalyticsEvent>((candidate) => {
    if (!isRecord(candidate) || candidate.surface !== "community") return []
    if (
      candidate.event === "runtime_connected"
      && candidate.connection_type === "local_daemon"
      && hasOnlyKeys(candidate, ["event", "surface", "connection_type"])
    ) {
      return [{
        event: "runtime_connected",
        surface: "community",
        connection_type: "local_daemon",
      }]
    }
    if (
      candidate.event === "first_agent_reply_persisted"
      && (candidate.conversation_type === "dm"
        || candidate.conversation_type === "channel"
        || candidate.conversation_type === "thread")
      && hasOnlyKeys(candidate, ["event", "surface", "conversation_type"])
    ) {
      return [{
        event: "first_agent_reply_persisted",
        surface: "community",
        conversation_type: candidate.conversation_type,
      }]
    }
    if (
      candidate.event === "invited_human_joined"
      && hasOnlyKeys(candidate, ["event", "surface"])
    ) {
      return [{ event: "invited_human_joined", surface: "community" }]
    }
    return []
  })
}

export function _resetCommunityFunnelAnalyticsForTesting() {
  legacyDrains = new WeakMap()
  joinDrains = new WeakMap()
}

type Lifecycle = CommunityRuntime["lifecycle"]
type FunnelDrainOptions = { onResult?: (succeeded: boolean) => void }
type FunnelDrain = {
  generation: number
  rerun: boolean
  inFlight: Promise<void>
  callbacks: Array<(succeeded: boolean) => void>
}
let legacyDrains = new WeakMap<Lifecycle, FunnelDrain>()
let joinDrains = new WeakMap<Lifecycle, FunnelDrain>()

export function drainCommunityFunnelEvents(lifecycle: Lifecycle, options?: FunnelDrainOptions): Promise<void> {
  return drainFunnelEvents(lifecycle, "legacy", legacyDrains, options)
}

export function drainInvitedHumanJoined(lifecycle: Lifecycle, options?: FunnelDrainOptions): Promise<void> {
  return drainFunnelEvents(lifecycle, "invited_human_joined", joinDrains, options)
}

function invokeResultCallback(cb: ((succeeded: boolean) => void) | undefined, succeeded: boolean): void {
  if (!cb) return
  try {
    cb(succeeded)
  } catch {
    // Keep funnel drain strictly fail-open.
  }
}

function drainFunnelEvents(
  lifecycle: Lifecycle,
  scope: "legacy" | "invited_human_joined",
  drains: WeakMap<Lifecycle, FunnelDrain>,
  options?: FunnelDrainOptions,
): Promise<void> {
  const generation = lifecycle.get().generation
  const eligible = () => typeof window !== "undefined" && window.location.origin === "https://alook.ai" && allowsProductAnalyticsPlatform()
    && readAnalyticsConsent() !== "denied"
    && lifecycle.get().active && lifecycle.get().generation === generation
  if (!eligible()) {
    invokeResultCallback(options?.onResult, false)
    return Promise.resolve()
  }
  const existing = drains.get(lifecycle)
  if (existing?.generation === generation) {
    existing.rerun = true
    if (options?.onResult) existing.callbacks.push(options.onResult)
    return existing.inFlight
  }
  const assertCurrent = () => {
    if (!eligible()) throw new DOMException("Retired community analytics owner", "AbortError")
  }
  const controller = new AbortController()
  const subscription = lifecycle.subscribe(() => {
    if (!lifecycle.get().active || lifecycle.get().generation !== generation) controller.abort()
  })
  const drain: FunnelDrain = {
    generation,
    rerun: false,
    inFlight: Promise.resolve(),
    callbacks: options?.onResult ? [options.onResult] : [],
  }
  let lastSucceeded = false
  let settled = false
  // Keep try/catch/finally INSIDE the async IIFE so `drains.delete(lifecycle)`
  // executes synchronously in the exact microtask that `while (drain.rerun)`
  // exits — preventing a coalesced call from attaching to a finished loop.
  drain.inFlight = (async () => {
    try {
      do {
        drain.rerun = false
        lastSucceeded = false
        assertCurrent()
        const response = await fetch(scope === "legacy" ? "/api/community/analytics/funnel-events" : "/api/community/analytics/funnel-events?event=invited_human_joined", {
          method: "POST",
          headers: { [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION) },
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        })
        assertCurrent()
        if (!response.ok || response.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(BUSINESS_SCHEMA_VERSION)) return
        const payload: unknown = await response.json()
        assertCurrent()
        lastSucceeded = true
        for (const event of decodeCommunityFunnelEvents(payload)) {
          if (scope === "invited_human_joined" && event.event === "invited_human_joined") {
            await captureProductAnalytics({ event: "invited_human_joined" }, assertCurrent)
          } else if (scope === "legacy" && event.event === "runtime_connected") {
            await trackCommunityRuntimeConnected(assertCurrent)
          } else if (scope === "legacy" && event.event === "first_agent_reply_persisted") {
            await trackFirstAgentReplyPersisted(event.conversation_type, assertCurrent)
          }
        }
      } while (drain.rerun)
    } catch {
      lastSucceeded = false
    } finally {
      settled = true
      subscription.unsubscribe()
      controller.abort()
      if (drains.get(lifecycle) === drain) drains.delete(lifecycle)
      for (const cb of drain.callbacks) invokeResultCallback(cb, lastSucceeded)
    }
  })()
  if (!settled) drains.set(lifecycle, drain)
  return drain.inFlight
}
