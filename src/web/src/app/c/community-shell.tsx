"use client"

import { common_action_reload } from "#paraglide/messages/common_action_reload"
import { common_action_try_again } from "#paraglide/messages/common_action_try_again"
import { community_shell_profile_timeout } from "#paraglide/messages/community_shell_profile_timeout"
import { errors_profile_load_failed } from "#paraglide/messages/errors_profile_load_failed"
import { errors_lazy_target_desktop_runtime } from "#paraglide/messages/errors_lazy_target_desktop_runtime"
import { errors_lazy_target_device_approval } from "#paraglide/messages/errors_lazy_target_device_approval"
import { loadAndSeedProfiles } from "@/lib/community/account-cache-lifecycle"
import { CommunitySelfProfileReadSchema, parseCommunitySelfProfileRead } from "@alook/shared/community-profile-reads"
import {
  analyticsNowMs,
  claimAccountSwitchTimer,
  classifyOperationError,
  failAnalyticsTimer,
  finishAnalyticsTimer,
  markAnalyticsTimerPhase,
  peekAnalyticsTimerToken,
  readInitialBootPreMountMs,
  startAnalyticsTimer,
  trackDailyActivePing,
} from "@/lib/analytics-foundation"
import { hydratePendingFirstHumanMessageActivation } from "@/lib/product-analytics"
import { webSdk } from "@/lib/alook-sdk"
import { BusinessSchemaMismatch } from "@/lib/business-schema-lifecycle"
import { isAbortError } from "@/lib/errors"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { useCanonicalProfilesProjection } from "@/lib/community-db/projections"
import { Button } from "@/components/ui/button"

import { useCommunityRuntime } from "@/stores/community/runtime"


import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { usePathname } from "next/navigation"
import { useBootGateTimeout } from "@/hooks/use-boot-gate-timeout"
import {
  reportOnlineRetryAction,
  useOnlineErrorSurfaceTelemetry,
} from "@/hooks/use-client-error-telemetry"
import { useCommunityBootStageSignal } from "@/hooks/use-community-boot-stall"

import { QueryProvider } from "./query-provider"
import {
  CurrentUserProvider,
  type CurrentUserIdentity,
} from "@/contexts/community/current-user"
import { useCommunityWs } from "@/hooks/community/use-community-ws"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useWarmSafeAreaBoundary } from "@/hooks/use-safe-area-boundary"
import { useAccountReadState } from "@/lib/community/ws/read-state-reconciliation"
import { useAccountAttention } from "@/hooks/community/use-account-attention"
import { useCommunityOnlineAccount } from "@/hooks/community/community-origin"
import { PerfTraceBootstrap } from "@/components/perf/perf-trace-bootstrap"
import { CommunityWsReconnectBoundary } from "@/components/community/shell/community-ws-reconnect-overlay"
import { useCommunityWsStore } from "@/stores/community/ws"
import { OwnerServerDeleteRouteGuard } from "@/components/community/shell/owner-server-delete-route-guard"
import { CommunityRestoreBoundary } from "@/components/community/shell/community-restore-bootstrap"
import { isDesktop } from "@alook/shared/mode"
import { useOwnerAuthHostGate } from "@/hooks/community/use-owner-auth-host-gate"
import { useBotProfileOwnerAuthBackfill } from "@/hooks/community/use-bot-profile-owner-auth-backfill"
import { useOwnerSecurityBlocksSync } from "@/lib/owner-auth/security-blocks"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { CommunitySessionPendingFrame } from "@/components/community/shell/community-session-pending-frame"

const LazyDesktopRuntimeBootHost = createPreloadableLazy(
  () => import("@/components/community/shell/desktop-runtime-boot-host").then(mod => mod.DesktopRuntimeBootHost),
  undefined,
  { stage: "desktop runtime", displayLabel: errors_lazy_target_desktop_runtime },
).Component
const LazyOwnerDeviceAuthHost = createPreloadableLazy(
  () => import("@/components/community/shell/owner-device-auth-host").then(m => m.OwnerDeviceAuthHost),
  undefined,
  { stage: "device approval", displayLabel: errors_lazy_target_device_approval },
).Component

const canonicalSelfProfileSchema = CommunitySelfProfileReadSchema.strip()
const SELF_PROFILE_FETCH_TIMEOUT_MS = 15_000
const SELF_PROFILE_BOOT_STALL_TIMEOUT_MS = 20_000

export function CommunityShell({
  currentUser,
  children,
}: {
  currentUser: CurrentUserIdentity
  children: ReactNode
}) {
  return (
    <QueryProvider userId={currentUser.id}>
      <CommunityRestoreBoundary>
        <ProfileAccountBoundary viewerId={currentUser.id}>
          <CurrentUserProvider initialUser={currentUser}>
            <CommunityBootstrap viewerId={currentUser.id}>{children}</CommunityBootstrap>
          </CurrentUserProvider>
        </ProfileAccountBoundary>
      </CommunityRestoreBoundary>
    </QueryProvider>
  )
}

function ProfileAccountBoundary({
  children,
  viewerId,
}: {
  children: ReactNode
  viewerId: string
}) {
  const communityRuntime = useCommunityRuntime()
  const activeViewerId = useCommunityWsStore((state) => state.profileViewerId)
  const pathname = usePathname()
  useLayoutEffect(() => {
    if (activeViewerId !== viewerId) {
      communityRuntime.ws.actions.activateProfileAccount(viewerId)
    }
  }, [activeViewerId, communityRuntime.ws.actions, viewerId])
  return activeViewerId === viewerId
    ? children
    : <CommunitySessionPendingFrame pathname={pathname} />
}

function CommunityBootstrap({ children, viewerId }: { children: ReactNode; viewerId: string }) {
  const profileQueryClient = useQueryClient()
  const pathname = usePathname()
  const registry = getCommunityDbRegistry(profileQueryClient)
  const onlineAccount = useCommunityOnlineAccount()

  useNotificationSettings()
  useWarmSafeAreaBoundary()
  const attentionQuery = useAccountAttention({
    enabled: onlineAccount,
    includeReadState: true,
    observeProjection: false,
  })
  const needsReadStateFallback = onlineAccount && (
    attentionQuery.isError
    || (attentionQuery.isSuccess && !attentionQuery.hasEmbeddedReadState)
  )
  const readStateQuery = useAccountReadState({ enabled: needsReadStateFallback })
  useCommunityWs({ viewerUserId: viewerId, deferInitialReadStateToAttention: true })
  const readStateFetching = Boolean(readStateQuery?.isFetching)
  const attentionFetching = Boolean(attentionQuery?.isFetching)
  const readStateConverged = !onlineAccount
    || Boolean(attentionQuery?.isSuccess && attentionQuery?.hasEmbeddedReadState)
    || Boolean(readStateQuery?.isSuccess)
  const readStateFailed = needsReadStateFallback && Boolean(readStateQuery?.isError)

  const projection = useCanonicalProfilesProjection([viewerId])
  const rawProjectedSelf = projection.resourceProfiles.get(viewerId)
  const projectedSelf = useMemo(
    () => (rawProjectedSelf ? canonicalSelfProfileSchema.safeParse(rawProjectedSelf) : null),
    [rawProjectedSelf],
  )
  const selfReady =
    projection.isReady
    && !projection.isError
    && Boolean(projectedSelf?.success && projectedSelf.data.id === viewerId)
  const rawCanonicalSelf = registry?.collections.profiles.get(viewerId)
  const canonicalSelf = useMemo(
    () => (rawCanonicalSelf ? canonicalSelfProfileSchema.safeParse(rawCanonicalSelf) : null),
    [rawCanonicalSelf],
  )
  const hasCanonicalSelf = Boolean(canonicalSelf?.success && canonicalSelf.data.id === viewerId)
  const desktopHostEnabled = isDesktop()
  const [desktopBootBlocking, setDesktopBootBlocking] = useState(desktopHostEnabled)
  const ownerAuthHostGate = useOwnerAuthHostGate(viewerId, desktopHostEnabled, onlineAccount)
  useBotProfileOwnerAuthBackfill(viewerId, onlineAccount)
  const runtimeBootBlocking = desktopHostEnabled && desktopBootBlocking
  const [stallRetry, setStallRetry] = useState(0)
  const bootMeasuredViewerRef = useRef<string | null>(null)
  useState(() => claimAccountSwitchTimer(viewerId))
  const accountSwitchClaimedViewerRef = useRef<string | null>(viewerId)
  const selfFetchedViewerRef = useRef<string | null>(null)
  const { isSuccess, isFetching, isError, error: selfProfileError, fetchStatus, refetch } = useQuery({
    queryKey: communityKeys.selfProfile(),
    queryFn: async ({ signal }) => {
      const timeoutController = new AbortController()
      let timedOut = false
      const onSignalAbort = () => timeoutController.abort(signal.reason)
      if (signal.aborted) timeoutController.abort(signal.reason)
      else signal.addEventListener("abort", onSignalAbort, { once: true })
      const timer = setTimeout(() => {
        timedOut = true
        timeoutController.abort(new DOMException(community_shell_profile_timeout(), "TimeoutError"))
      }, SELF_PROFILE_FETCH_TIMEOUT_MS)
      const isInitialBoot = bootMeasuredViewerRef.current !== viewerId
      const trackColdBootFetch = !hasCanonicalSelf
        && (isInitialBoot || peekAnalyticsTimerToken("app.boot", viewerId) > 0)
      try {
        const loadProfile = () => loadAndSeedProfiles(
          async (origin) => parseCommunitySelfProfileRead(
            await webSdk.me.getProfile<unknown>({ ...origin, signal: timeoutController.signal }),
            viewerId,
          ),
          (profile) => {
            selfFetchedViewerRef.current = viewerId
            return [{
              id: profile.id,
              identityAbout: {
                name: profile.name,
                discriminator: profile.discriminator,
                aboutMe: profile.aboutMe,
                bannerColor: profile.bannerColor,
              },
              avatar: {
                avatar: profile.avatar,
                avatarVersion: profile.avatarVersion,
              },
              status: {
                statusEmoji: profile.statusEmoji,
                statusText: profile.statusText,
              },
            }]
          }, registry, timeoutController.signal,
        )
        if (isInitialBoot) {
          bootMeasuredViewerRef.current = viewerId
          startAnalyticsTimer("app.boot", "app.boot", {
            surface: "community",
            target: hasCanonicalSelf ? "warm" : "cold",
            matchId: viewerId,
            preMountMs: readInitialBootPreMountMs(),
          })
        }
        if (peekAnalyticsTimerToken("account_switch.converge", viewerId) > 0) {
          markAnalyticsTimerPhase("account_switch.converge", "fetch_start", viewerId)
        }
        if (trackColdBootFetch) markAnalyticsTimerPhase("app.boot", "fetch_start", viewerId)
        const profile = await loadProfile()
        if (trackColdBootFetch) markAnalyticsTimerPhase("app.boot", "fetch_ready", viewerId)
        const published = canonicalSelfProfileSchema.parse(registry?.collections.profiles.get(viewerId))
        if (published.id !== viewerId) throw new Error("Self profile publication mismatch")
        trackDailyActivePing(profile.id)
        if (profile.notifyBotMemoryUpdates !== undefined) {
          profileQueryClient.setQueryData(communityKeys.notificationPreferences(), {
            notifyBotMemoryUpdates: profile.notifyBotMemoryUpdates,
          })
        }
        if (profile.pendingFirstHumanMessage) {
          hydratePendingFirstHumanMessageActivation({
            accountId: profile.id,
            entrySource: profile.pendingFirstHumanMessage,
          })
        }
        return { id: profile.id }
      } catch (error) {
        const effectiveError = timedOut
          ? new DOMException(community_shell_profile_timeout(), "TimeoutError")
          : error
        if (
          trackColdBootFetch
          && (timedOut || isAbortError(effectiveError) || !(effectiveError instanceof BusinessSchemaMismatch))
        ) {
          failAnalyticsTimer("app.boot", effectiveError)
        }
        throw effectiveError
      } finally {
        clearTimeout(timer)
        signal.removeEventListener("abort", onSignalAbort)
      }
    },
    enabled: onlineAccount && registry?.accountId === viewerId,
    networkMode: "always",
    retry: (failureCount, error) =>
      failureCount < 1
      && !isAbortError(error)
      && !(error instanceof BusinessSchemaMismatch)
      && !(error instanceof DOMException && error.name === "TimeoutError"),
    staleTime: hasCanonicalSelf ? 5 * 60_000 : 0,
  })
  const schemaUpdating = selfProfileError instanceof BusinessSchemaMismatch
  const selfBootstrapFailed = !selfReady && isError && !schemaUpdating
  const accountSwitchFailed = !runtimeBootBlocking && (selfBootstrapFailed || (selfReady && readStateFailed))
  const accountSwitchReady = !runtimeBootBlocking && ((selfReady && readStateConverged) || accountSwitchFailed)
  const accountSwitchError = accountSwitchFailed
    ? classifyOperationError(selfBootstrapFailed ? selfProfileError : (readStateQuery?.error ?? attentionQuery?.error))
    : null
  useFinishAnalyticsTimerOnPaint(
    "account_switch.converge",
    accountSwitchReady,
    viewerId,
    {
      matchId: viewerId,
      waiting: !accountSwitchReady && (attentionFetching || readStateFetching || isFetching),
      ...(accountSwitchError
        ? { outcome: accountSwitchError.outcome, errorCode: accountSwitchError.errorCode }
        : {}),
    },
  )
  const stalled = useBootGateTimeout(
    !runtimeBootBlocking && !selfReady && !projection.isError && !isError && !schemaUpdating,
    SELF_PROFILE_BOOT_STALL_TIMEOUT_MS,
    stallRetry,
  )
  const bootstrapFailed = projection.isError || (isError && !schemaUpdating) || fetchStatus === "paused" || stalled
  const bootstrapContext = {
    error: selfProfileError,
    endpoint: "/api/community/users/me/profile",
    state: {
      stallStage: "profile_bootstrap",
      recoveryAttempt: stallRetry,
      ...(stalled ? { elapsedMs: SELF_PROFILE_BOOT_STALL_TIMEOUT_MS } : {}),
    },
  }
  useCommunityBootStageSignal("profile_bootstrap", !runtimeBootBlocking && bootstrapFailed, selfReady)
  useOnlineErrorSurfaceTelemetry(
    !runtimeBootBlocking && !selfReady && bootstrapFailed,
    "community_shell_bootstrap",
    stalled ? "profile_stall" : projection.isError ? "projection_error" : "profile_load_failed",
    bootstrapContext,
  )

  useOwnerSecurityBlocksSync({
    enabled: onlineAccount,
    viewerId: onlineAccount ? viewerId : null,
    registry,
    registerToast: true,
  })

  const wasRuntimeBootBlockingRef = useRef(runtimeBootBlocking)
  const handleDesktopBootBlockingChange = useCallback((blocking: boolean) => {
    if (desktopHostEnabled && wasRuntimeBootBlockingRef.current && !blocking) {
      markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", viewerId)
    }
    setDesktopBootBlocking(blocking)
  }, [desktopHostEnabled, viewerId])
  useEffect(() => {
    if (onlineAccount && bootMeasuredViewerRef.current !== viewerId) {
      bootMeasuredViewerRef.current = viewerId
      startAnalyticsTimer("app.boot", "app.boot", {
        surface: "community",
        target: hasCanonicalSelf ? "warm" : "cold",
        matchId: viewerId,
        preMountMs: readInitialBootPreMountMs(),
      })
    }
    if (accountSwitchClaimedViewerRef.current !== viewerId) {
      accountSwitchClaimedViewerRef.current = viewerId
      claimAccountSwitchTimer(viewerId)
    }
    const wasBlocking = wasRuntimeBootBlockingRef.current
    wasRuntimeBootBlockingRef.current = runtimeBootBlocking
    if (wasBlocking && !runtimeBootBlocking) {
      markAnalyticsTimerPhase("app.boot", "runtime_boot_ready", viewerId)
    }
    if (!runtimeBootBlocking && selfReady && peekAnalyticsTimerToken("app.boot", viewerId)) {
      finishAnalyticsTimer("app.boot", {
        target: selfFetchedViewerRef.current === viewerId ? "cold" : "warm",
        afterPaint: true,
        matchId: viewerId,
        paintStartAt: analyticsNowMs(),
      })
    }
    if (
      wasBlocking
      && !runtimeBootBlocking
      && !selfReady
      && isError
      && !isFetching
      && selfProfileError instanceof DOMException
      && selfProfileError.name === "TimeoutError"
    ) {
      void refetch()
      return
    }
    if (projection.isReady && !projection.isError && !hasCanonicalSelf && isSuccess && !isFetching) {
      void refetch()
    }
  }, [
    hasCanonicalSelf,
    isError,
    isFetching,
    isSuccess,
    onlineAccount,
    projection.isError,
    projection.isReady,
    refetch,
    runtimeBootBlocking,
    selfProfileError,
    selfReady,
    viewerId,
  ])

  const desktopBootHost = desktopHostEnabled ? (
    <LazyDesktopRuntimeBootHost
      accountId={viewerId}
      onlineAccount={onlineAccount}
      pathname={pathname}
      onBlockingChange={handleDesktopBootBlockingChange}
      loadControl={{
        active: true,
        fallback: <CommunitySessionPendingFrame pathname={pathname} />,
      }}
    />
  ) : null

  const handleReload = () => {
    reportOnlineRetryAction("community_shell_bootstrap", "reload", bootstrapContext)
    window.location.reload()
  }
  const handleRetry = () => {
    reportOnlineRetryAction("community_shell_bootstrap", "try_again", bootstrapContext)
    setStallRetry(value => value + 1)
    void refetch()
  }

  return (
    <>
      {desktopBootHost}
      {runtimeBootBlocking ? null : !selfReady ? (
        <CommunitySessionPendingFrame pathname={pathname}>
          {bootstrapFailed ? <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-8" role="alert">
            <p>{errors_profile_load_failed()}</p>
            {projection.isError
              ? <Button size="lg" onClick={handleReload}>{common_action_reload()}</Button>
              : stalled && !isError
                ? <div className="flex items-center gap-2">
                    <Button size="lg" onClick={handleRetry}>{common_action_try_again()}</Button>
                    <Button size="lg" variant="outline" onClick={handleReload}>
                      {common_action_reload()}
                    </Button>
                  </div>
                : (
                  <Button size="lg" disabled={isFetching} onClick={handleRetry}>
                    {common_action_try_again()}
                  </Button>
                )}
          </div> : undefined}
        </CommunitySessionPendingFrame>
      ) : (
        <>
          <PerfTraceBootstrap />
          <CommunityWsReconnectBoundary>
            <OwnerServerDeleteRouteGuard />
            {ownerAuthHostGate.shouldMount ? (
              <LazyOwnerDeviceAuthHost
                viewerId={viewerId}
                initialAuthEvent={ownerAuthHostGate.initialAuthEvent}
                onlineAccount={onlineAccount}
              />
            ) : null}
            {children}
          </CommunityWsReconnectBoundary>
        </>
      )}
    </>
  )
}
