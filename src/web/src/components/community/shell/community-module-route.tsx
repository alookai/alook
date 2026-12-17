"use client"

import { useMeRouteMemory } from "@/hooks/community/use-me-route-memory"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { useMemo } from "react"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { normalizeCommunityHref, resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { CommunityPendingFrame } from "./community-pending-frame"
import { ServerConversationRoute } from "../channels/server-conversation-route"
import CommunityRootRoute from "./community-root-route"
import MeRootRoute from "./me-root-route"
import ServerLandingRoute from "./server-landing-route"
import { CommunityServerRouteContext } from "@/contexts/community/route-frame"

const loadMeRoutesBundle = () => import("./community-me-routes-bundle")

const FriendsRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.FriendsRoute), undefined, { view: ViewRecovery }).Component
const BotsRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.BotsRoute), undefined, { view: ViewRecovery }).Component
const MachinesRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.MachinesRoute), undefined, { view: ViewRecovery }).Component
const WorkThreadsRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.WorkThreadsRoute), undefined, { view: ViewRecovery }).Component
const MessageRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.MessageRoute), undefined, { view: ViewRecovery }).Component
const PrivacyRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.PrivacyRoute), undefined, { view: ViewRecovery }).Component
const ScheduleRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.ScheduleRoute), undefined, { view: ViewRecovery }).Component
const ServerSettingsRoute = createPreloadableLazy(() => loadMeRoutesBundle().then(m => m.ServerSettingsRoute), undefined, { view: ViewRecovery }).Component

export function CommunityModuleRoute({ href, routeCommitted }: { href: string; routeCommitted: boolean }) {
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

  const loadControl = {
    scope: target.pathname,
    fallback: <CommunityPendingFrame href={target.href} reserveBackSlot={target.surface === "detail"} />,
  }
  const content = plan.route === "community-root-redirect" ? <CommunityRootRoute />
    : plan.main.kind === "server-conversation" ? (
    <ServerConversationRoute serverId={plan.main.serverId} serverParam={encodeURIComponent(plan.main.serverId)}
      channelId={plan.main.leafId} href={target.href} routeCommitted={routeCommitted} />
  ) : plan.main.kind === "friends" ? <FriendsRoute loadControl={loadControl} />
    : plan.main.kind === "privacy" ? <PrivacyRoute loadControl={loadControl} />
    : plan.main.kind === "schedule" ? <ScheduleRoute loadControl={loadControl} />
    : plan.main.kind === "work-threads" ? <WorkThreadsRoute loadControl={loadControl} routeCommitted={routeCommitted} />
    : plan.main.kind === "work-thread" ? <WorkThreadsRoute loadControl={loadControl} channelId={plan.main.channelId} routeCommitted={routeCommitted} />
    : plan.main.kind === "bots" ? <BotsRoute loadControl={loadControl} />
      : plan.main.kind === "machines" ? <MachinesRoute loadControl={loadControl} />
        : plan.main.kind === "me-root" ? <MeRootRoute />
          : plan.main.kind === "server-landing" ? (
            <CommunityServerRouteContext value={serverRouteContextValue!}>
              <ServerConversationRoute serverId={plan.main.serverId} serverParam={encodeURIComponent(plan.main.serverId)}
                channelId={null} href={target.href} routeCommitted={routeCommitted}>
                {plan.route === "server-settings-redirect" ? <ServerSettingsRoute loadControl={loadControl} /> : <ServerLandingRoute />}
              </ServerConversationRoute>
            </CommunityServerRouteContext>
          ) : plan.route === "message-resolution" ? <MessageRoute loadControl={loadControl} messageId={decodeURIComponent(target.pathname.split("/")[3]!)} /> : null
  return <CommunityModuleRouteContext value={moduleRouteContextValue}>
    <CommunityChunkErrorBoundary
      resetKey={`${plan.route}:${target.pathname}`}
    >
      {content}
    </CommunityChunkErrorBoundary>
  </CommunityModuleRouteContext>
}
