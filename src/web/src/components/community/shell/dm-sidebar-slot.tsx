"use client"

import { Activity, lazy, Suspense, useCallback, useState } from "react"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { DmSidebarSkeleton } from "@/components/community/channels/dm/dm-sidebar-skeleton"
import { CommunityChunkErrorBoundary } from "./community-chunk-error-boundary"
import { useCommunityRouteFrame } from "./community-route-context"

function loadMeSidebar() {
  return import("./community-me-routes-bundle")
    .then((m) => ({ default: m.MeSidebar }))
    .catch((error: unknown) => {
      LazyMeSidebar = lazy(loadMeSidebar)
      throw error
    })
}
let LazyMeSidebar = lazy(loadMeSidebar)

function resetMeSidebar() {
  LazyMeSidebar = lazy(loadMeSidebar)
}

export function DmSidebarSlot({ visible = true, href, routeCommitted = true }: { visible?: boolean; href?: string; routeCommitted?: boolean }) {
  const [retryNonce, setRetryNonce] = useState(0)
  const handleChunkRetry = useCallback(() => {
    resetMeSidebar()
    setRetryNonce((nonce) => nonce + 1)
  }, [])
  const { frame } = useCommunityRouteFrame()
  const target = normalizeCommunityHref(href ?? frame.href)
  const inMe = target.scope.kind === "me"
  const [visitedMe, setVisitedMe] = useState(inMe)
  if (inMe && !visitedMe) setVisitedMe(true)
  if (!inMe && !visitedMe) return null
  const MeSidebar = LazyMeSidebar
  return (
    <Activity mode={inMe && visible ? "visible" : "hidden"}>
      <CommunityChunkErrorBoundary
        resetKey={target.pathname}
        compact
        onRetry={handleChunkRetry}
        onError={resetMeSidebar}
      >
        <Suspense key={retryNonce} fallback={<DmSidebarSkeleton />}>
          <MeSidebar pathname={target.pathname} routeCommitted={routeCommitted} />
        </Suspense>
      </CommunityChunkErrorBoundary>
    </Activity>
  )
}
