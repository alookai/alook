"use client"

import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { ViewRecovery } from "@/lib/view-recovery"
import { Activity, memo, useState } from "react"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { DmSidebarSkeleton } from "@/components/community/channels/dm/dm-sidebar-skeleton"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { useCommunityRouteFrame } from "./community-route-context"

const MeSidebar = createPreloadableLazy(
  () => import("./community-me-routes-bundle").then(m => m.MeSidebar),
  () => <DmSidebarSkeleton />,
  { view: ViewRecovery, compact: true },
).Component

export const DmSidebarSlot = memo(function DmSidebarSlot({
  visible = true,
  href,
  routeCommitted = true,
}: { visible?: boolean; href?: string; routeCommitted?: boolean }) {
  const { frame } = useCommunityRouteFrame()
  const target = normalizeCommunityHref(href ?? frame.href)
  const inMe = target.scope.kind === "me"
  const [visitedMe, setVisitedMe] = useState(inMe)
  if (inMe && !visitedMe) setVisitedMe(true)
  if (!inMe && !visitedMe) return null
  return (
    <Activity mode={inMe && visible ? "visible" : "hidden"}>
      <CommunityChunkErrorBoundary
        resetKey={target.pathname}
        compact
      >
        <MeSidebar loadControl={{ active: inMe && visible, scope: target.pathname }}
          pathname={target.pathname} routeCommitted={routeCommitted} />
      </CommunityChunkErrorBoundary>
    </Activity>
  )
})
