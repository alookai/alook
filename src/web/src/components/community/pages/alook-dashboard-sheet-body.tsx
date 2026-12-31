"use client"

import {
  community_messages_artifact_type_dashboard,
} from "#paraglide/messages/community_messages_artifact_type_dashboard"
import { community_pages_dashboard_close_tooltip } from "#paraglide/messages/community_pages_dashboard_close_tooltip"
import { useCallback } from "react"
import { ArtifactCornerActions } from "@/components/community/pages/page-loading-overlay"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useAlookDocQuery } from "@/hooks/community/use-page-viewer-prefetch"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { classifyPageViewerError, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import {
  DashboardSurfaceState,
  dashboardPollInterval,
  isTerminalDashboardStatus,
  type DashboardFilterChangeKind,
} from "./alook-dashboard-view"

export function AlookDashboardSheetSurface({
  page, sourceMessageId, open, fullscreen, onToggleFullscreen, onClose, titleSlot, shareTrigger,
}: {
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
  titleSlot: (title: string) => React.ReactNode
  shareTrigger: (pageId: string, canManageShare?: boolean) => React.ReactNode
}) {
  const docQuery = useAlookDocQuery(page?.id ?? null, sourceMessageId, open, {
    refetchInterval: (q) => dashboardPollInterval(q.state.error),
    conditionalPoll: true,
  })
  const doc = docQuery.data ?? null
  const errStatus = (docQuery.error as { status?: number } | null)?.status
  const fetchError = docQuery.isError && (!doc || isTerminalDashboardStatus(errStatus))
    ? classifyPageViewerError(docQuery.error)
    : null
  const handleFilterChange = useCallback((kind: DashboardFilterChangeKind) => {
    trackAnalyticsEvent({ kind: "interaction", name: "dashboard.filter", surface: "dashboard", target: kind })
  }, [])
  return (
    <>
      <div className="sr-only">
        {titleSlot(doc?.title ?? page?.title ?? community_messages_artifact_type_dashboard())}
      </div>
      <ArtifactCornerActions
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
        closeTooltip={community_pages_dashboard_close_tooltip()}
        leading={page && doc ? shareTrigger(page.id, Boolean(doc.canManageShare)) : undefined}
      />
      <div className="relative flex min-h-0 flex-1 flex-col alook-rounded-inherit bg-background">
        <DashboardSurfaceState
          loading={docQuery.isPending}
          loadingTestId={tid.openArtifactStatus}
          fetchError={fetchError}
          data={doc}
          dashboardId={page?.id}
          hasCornerActions
          onFilterChange={handleFilterChange}
          onRetry={() => { void docQuery.refetch() }}
          onClose={onClose}
          renderView={(view) => <ScrollArea className="min-h-0 flex-1">{view}</ScrollArea>}
        />
      </div>
    </>
  )
}
