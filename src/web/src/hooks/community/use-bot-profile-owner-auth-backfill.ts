"use client"

import { useEffect } from "react"
import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query"
import { COMMUNITY_BOT_DESCRIPTION_MAX } from "@alook/shared"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { webSdk } from "@/lib/alook-sdk"
import { classifyOperationError, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import { isAbortError } from "@/lib/errors"
import {
  getDesktopRole,
  getOwnerAccountEpoch,
  hasAuthorizedDeviceCertHint,
  subscribeAccountProtection,
} from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"

const BACKFILL_EVENT_NAME = "owner_auth.bot_profile_backfill"
const BACKFILL_SURFACE = "web_boot"
const MAX_TRACKED_ENTRIES = 512

const inFlightByAccount = new Map<string, { promise: Promise<void>; signal: AbortSignal }>()
const attemptedBots = new Set<string>()
const skipTelemetrySent = new Set<string>()

registerAccountStorageResetListener(() => {
  attemptedBots.clear()
  skipTelemetrySent.clear()
})

function trackBounded(set: Set<string>, key: string): void {
  if (set.has(key)) return
  if (set.size >= MAX_TRACKED_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
  set.add(key)
}

const attemptKey = (accountId: string, botId: string) => `${accountId}:${botId}`

function readPendingBackfillBots(
  queryClient: QueryClient,
  accountId: string,
): BotsResourceResponse["bots"] {
  const data = queryClient.getQueryData<BotsResourceResponse>(communityKeys.bots())
  if (!data || data.source !== "network") return []
  return data.bots.filter(
    (bot) =>
      bot.needsProfileOwnerAuthBackfill === true
      && Boolean(bot.machineId?.trim())
      && !attemptedBots.has(attemptKey(accountId, bot.id)),
  )
}

function recordSkipOnce(dedupKey: string, target: "skipped_primary_desktop" | "skipped_no_cert"): void {
  if (skipTelemetrySent.has(dedupKey)) return
  trackBounded(skipTelemetrySent, dedupKey)
  trackAnalyticsEvent({
    kind: "operation",
    name: BACKFILL_EVENT_NAME,
    surface: BACKFILL_SURFACE,
    target,
    outcome: "ok",
  })
}

async function runAccountBackfill(input: {
  accountId: string
  queryClient: QueryClient
  registry: CommunityDbRegistry
  signal: AbortSignal
}): Promise<void> {
  const { accountId, queryClient, registry, signal } = input
  const existing = inFlightByAccount.get(accountId)
  if (existing && !existing.signal.aborted) return existing.promise

  const startEpoch = getOwnerAccountEpoch()
  const isStillActive = () =>
    !signal.aborted
    && getOwnerAccountEpoch() === startEpoch
    && registry.accountId === accountId

  const run = (async () => {
    const initialCandidates = readPendingBackfillBots(queryClient, accountId)
    if (initialCandidates.length === 0 || !isStillActive()) return

    if (isTauri() && isDesktop() && getDesktopRole(accountId) !== "secondary_desktop") {
      recordSkipOnce(`primary:${accountId}`, "skipped_primary_desktop")
      return
    }

    const [deviceAuthMod, ownerAuthShared] = await Promise.all([
      import("@/lib/owner-auth/device-auth"),
      import("@alook/shared/owner-auth"),
    ])
    if (!isStillActive()) return

    const stored = await deviceAuthMod.getStoredDeviceAuth(accountId).catch(() => null)
    if (!isStillActive()) return

    const hasUsableCert = Boolean(
      stored
      && deviceAuthMod.isStoredDeviceCertUnexpired(stored)
      && stored.ownerUserId === accountId
      && stored.cert?.ownerUserId === accountId
      && ownerAuthShared.isScopeAllowedByCert(stored.cert.allowedScopes, "bot:bind"),
    )
    if (!hasUsableCert) {
      recordSkipOnce(
        `nocert:${accountId}:${hasAuthorizedDeviceCertHint(accountId) ? 1 : 0}`,
        "skipped_no_cert",
      )
      return
    }

    const batchStartedAt = Date.now()
    let okCount = 0
    const emittedErrorCodes = new Set<string>()
    const emitErrorOnce = (errorCode: string) => {
      if (emittedErrorCodes.has(errorCode)) return
      emittedErrorCodes.add(errorCode)
      trackAnalyticsEvent({
        kind: "operation",
        name: BACKFILL_EVENT_NAME,
        surface: BACKFILL_SURFACE,
        target: "device_cert",
        outcome: "error",
        errorCode,
        durationMs: Math.max(0, Date.now() - batchStartedAt),
      })
    }

    for (const candidate of initialCandidates) {
      if (!isStillActive()) break
      if (queryClient.isMutating({ mutationKey: communityKeys.bots() }) > 0) break

      const key = attemptKey(accountId, candidate.id)
      if (attemptedBots.has(key)) continue

      const latest = queryClient
        .getQueryData<BotsResourceResponse>(communityKeys.bots())
        ?.bots.find((item) => item.id === candidate.id)
      if (!latest || latest.needsProfileOwnerAuthBackfill !== true || !latest.machineId?.trim()) {
        continue
      }

      const profile = registry.collections.profiles.get(candidate.id)
      const trimmedName = profile?.name?.trim() ?? ""
      const rawAboutMe = profile?.aboutMe
      if (!trimmedName || rawAboutMe === undefined) continue

      trackBounded(attemptedBots, key)
      const includeDescription = rawAboutMe.length <= COMMUNITY_BOT_DESCRIPTION_MAX
      const trimmedDescription = rawAboutMe.trim()
      try {
        const ownerAuth = await deviceAuthMod.signEnvelopeWithDeviceCert({
          ownerUserId: accountId,
          scope: "bot:bind",
          machineId: latest.machineId,
          payload: {
            type: "bot:updated",
            botId: candidate.id,
            name: trimmedName,
            ...(includeDescription ? { description: trimmedDescription } : {}),
          },
        })
        if (!isStillActive()) break
        if (!ownerAuth) {
          emitErrorOnce("sign_failed")
          continue
        }
        await webSdk.bots.update(
          candidate.id,
          {
            name: trimmedName,
            ...(includeDescription ? { description: rawAboutMe } : {}),
            profileOwnerAuthBackfill: true,
            ownerAuth,
          },
          { signal, authenticationAccount: accountId },
        )
        if (!isStillActive()) break
        okCount += 1
        queryClient.setQueryData<BotsResourceResponse>(communityKeys.bots(), (current) => {
          if (!current) return current
          let changed = false
          const nextBots = current.bots.map((item) => {
            if (item.id !== candidate.id || item.needsProfileOwnerAuthBackfill !== true) return item
            changed = true
            return { ...item, needsProfileOwnerAuthBackfill: false }
          })
          return changed ? { ...current, bots: nextBots } : current
        })
      } catch (err) {
        if (!isStillActive() || isAbortError(err)) break
        emitErrorOnce(classifyOperationError(err).errorCode ?? "unknown")
      }
    }

    if (okCount > 0) {
      trackAnalyticsEvent({
        kind: "operation",
        name: BACKFILL_EVENT_NAME,
        surface: BACKFILL_SURFACE,
        target: "device_cert",
        outcome: "ok",
        value: okCount,
        durationMs: Math.max(0, Date.now() - batchStartedAt),
      })
    }
  })()

  const entry = { promise: run, signal }
  inFlightByAccount.set(accountId, entry)
  void run.finally(() => {
    if (inFlightByAccount.get(accountId) === entry) {
      inFlightByAccount.delete(accountId)
    }
  })
  return run
}

export function useBotProfileOwnerAuthBackfill(viewerId: string, onlineAccount: boolean): void {
  const queryClient = useQueryClient()

  useEffect(() => {
    if (!viewerId || !onlineAccount) return
    const registry = getCommunityDbRegistry(queryClient)
    if (!registry || registry.accountId !== viewerId) return

    const controller = new AbortController()
    const botsQueryHash = hashKey(communityKeys.bots())
    const schedule = () => {
      if (controller.signal.aborted) return
      if (readPendingBackfillBots(queryClient, viewerId).length === 0) return
      void runAccountBackfill({
        accountId: viewerId,
        queryClient,
        registry,
        signal: controller.signal,
      })
    }

    const unsubQuery = queryClient.getQueryCache().subscribe((event) => {
      if (event.query.queryHash === botsQueryHash) schedule()
    })
    const unsubProtection = subscribeAccountProtection(schedule)
    const profileSub = registry.collections.profiles.subscribeChanges(schedule, {
      includeInitialState: false,
    })

    schedule()

    return () => {
      controller.abort()
      unsubQuery()
      unsubProtection()
      profileSub.unsubscribe()
    }
  }, [onlineAccount, queryClient, viewerId])
}

export function resetBotProfileBackfillForTest(): void {
  inFlightByAccount.clear()
  attemptedBots.clear()
  skipTelemetrySent.clear()
}
