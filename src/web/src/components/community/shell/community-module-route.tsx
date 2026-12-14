"use client"

import { useMeRouteMemory } from "@/hooks/community/use-me-route-memory"
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react"
import { CommunityModuleRouteContext, useCommunityRouter } from "@/contexts/community/module-route"
import { normalizeCommunityHref, resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { CommunityPendingFrame } from "./community-pending-frame"
import { ServerConversationRoute } from "../channels/server-conversation-route"
import CommunityRootRoute from "./community-root-route"
import MeRootRoute from "./me-root-route"
import ServerLandingRoute from "./server-landing-route"
import { CommunityServerRouteContext } from "@/contexts/community/route-frame"

const loadMeRoutesBundle = () => import("./community-me-routes-bundle")

function loadFriendsRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.FriendsRoute }))
    .catch((error: unknown) => {
      FriendsRoute = lazy(loadFriendsRoute)
      throw error
    })
}
function loadBotsRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.BotsRoute }))
    .catch((error: unknown) => {
      BotsRoute = lazy(loadBotsRoute)
      throw error
    })
}
function loadMachinesRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.MachinesRoute }))
    .catch((error: unknown) => {
      MachinesRoute = lazy(loadMachinesRoute)
      throw error
    })
}
function loadWorkThreadsRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.WorkThreadsRoute }))
    .catch((error: unknown) => {
      WorkThreadsRoute = lazy(loadWorkThreadsRoute)
      throw error
    })
}
function loadMessageRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.MessageRoute }))
    .catch((error: unknown) => {
      MessageRoute = lazy(loadMessageRoute)
      throw error
    })
}
function loadPrivacyRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.PrivacyRoute }))
    .catch((error: unknown) => {
      PrivacyRoute = lazy(loadPrivacyRoute)
      throw error
    })
}
function loadScheduleRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.ScheduleRoute }))
    .catch((error: unknown) => {
      ScheduleRoute = lazy(loadScheduleRoute)
      throw error
    })
}
function loadServerSettingsRoute() {
  return loadMeRoutesBundle()
    .then((m) => ({ default: m.ServerSettingsRoute }))
    .catch((error: unknown) => {
      ServerSettingsRoute = lazy(loadServerSettingsRoute)
      throw error
    })
}

let FriendsRoute = lazy(loadFriendsRoute)
let BotsRoute = lazy(loadBotsRoute)
let MachinesRoute = lazy(loadMachinesRoute)
let WorkThreadsRoute = lazy(loadWorkThreadsRoute)
let MessageRoute = lazy(loadMessageRoute)
let PrivacyRoute = lazy(loadPrivacyRoute)
let ScheduleRoute = lazy(loadScheduleRoute)
let ServerSettingsRoute = lazy(loadServerSettingsRoute)

function resetLazyRoutes() {
  FriendsRoute = lazy(loadFriendsRoute)
  BotsRoute = lazy(loadBotsRoute)
  MachinesRoute = lazy(loadMachinesRoute)
  WorkThreadsRoute = lazy(loadWorkThreadsRoute)
  MessageRoute = lazy(loadMessageRoute)
  PrivacyRoute = lazy(loadPrivacyRoute)
  ScheduleRoute = lazy(loadScheduleRoute)
  ServerSettingsRoute = lazy(loadServerSettingsRoute)
}

export function CommunityModuleRoute({ href, routeCommitted }: { href: string; routeCommitted: boolean }) {
  const [retryNonce, setRetryNonce] = useState(0)
  const handleChunkRetry = useCallback(() => {
    resetLazyRoutes()
    setRetryNonce((nonce) => nonce + 1)
  }, [])
  const target = normalizeCommunityHref(href)
  const plan = resolveCommunityModulePlan(target.href)
  useMeRouteMemory(target.pathname, routeCommitted)
  const landingServerId = plan.main.kind === "server-landing" ? plan.main.serverId : null
  const serverRouteContextValue = useMemo(
    () => landingServerId ? { serverId: landingServerId, serverParam: encodeURIComponent(landingServerId) } : null,
    [landingServerId],
  )
  const moduleRouteContextValue = useMemo(
    () => ({ href: target.href, routeCommitted }),
    [routeCommitted, target.href],
  )

  const content = plan.route === "community-root-redirect" ? <CommunityRootRoute />
    : plan.route === "onboarding-preview" ? <CommunityRouteRedirect href={plan.canonicalHref!} />
    : plan.main.kind === "server-conversation" ? (
    <ServerConversationRoute serverId={plan.main.serverId} serverParam={encodeURIComponent(plan.main.serverId)}
      channelId={plan.main.leafId} href={target.href} routeCommitted={routeCommitted} />
  ) : plan.main.kind === "friends" ? <FriendsRoute />
    : plan.main.kind === "privacy" ? <PrivacyRoute />
    : plan.main.kind === "schedule" ? <ScheduleRoute />
    : plan.main.kind === "work-threads" ? <WorkThreadsRoute routeCommitted={routeCommitted} />
    : plan.main.kind === "work-thread" ? <WorkThreadsRoute channelId={plan.main.channelId} routeCommitted={routeCommitted} />
    : plan.main.kind === "bots" ? <BotsRoute />
      : plan.main.kind === "machines" ? <MachinesRoute />
        : plan.main.kind === "me-root" ? <MeRootRoute />
          : plan.main.kind === "server-landing" ? (
            <CommunityServerRouteContext value={serverRouteContextValue!}>
              <ServerConversationRoute serverId={plan.main.serverId} serverParam={encodeURIComponent(plan.main.serverId)}
                channelId={null} href={target.href} routeCommitted={routeCommitted}>
                {plan.route === "server-settings-redirect" ? <ServerSettingsRoute /> : <ServerLandingRoute />}
              </ServerConversationRoute>
            </CommunityServerRouteContext>
          ) : plan.route === "message-resolution" ? <MessageRoute messageId={decodeURIComponent(target.pathname.split("/")[3]!)} /> : null
  return <CommunityModuleRouteContext value={moduleRouteContextValue}>
    <CommunityChunkErrorBoundary
      resetKey={`${plan.route}:${target.pathname}`}
      onRetry={handleChunkRetry}
      onError={resetLazyRoutes}
    >
      <Suspense key={retryNonce} fallback={<CommunityPendingFrame href={target.href} reserveBackSlot={target.surface === "detail"} />}>
        {content}
      </Suspense>
    </CommunityChunkErrorBoundary>
  </CommunityModuleRouteContext>
}

function CommunityRouteRedirect({ href }: { href: string }) {
  const router = useCommunityRouter()
  useEffect(() => { router.replace(href) }, [href, router])
  return <CommunityPendingFrame href={href} />
}
