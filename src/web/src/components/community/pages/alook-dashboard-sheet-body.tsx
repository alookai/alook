"use client"

import { useCallback, useMemo } from "react"
import { formatDashboardUpdated, parseDashboardContent } from "@alook/shared/dashboard"
import { ArtifactCornerActions, ArtifactErrorState, PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useAlookDocQuery } from "@/hooks/community/use-page-viewer-prefetch"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { classifyPageViewerError, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import { AlookDashboardView, type DashboardFilterChangeKind } from "./alook-dashboard-view"

const DASHBOARD_POLL_MS = 10_000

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
  shareTrigger: (pageId: string) => React.ReactNode
}) {
  const docQuery = useAlookDocQuery(page?.id ?? null, sourceMessageId, open, { refetchInterval: DASHBOARD_POLL_MS })
  const doc = docQuery.data ?? null
  const displayTitle = doc?.title ?? page?.title ?? "Dashboard"
  const parsed = useMemo(() => (doc ? parseDashboardContent(doc.markdown) : null), [doc])
  const parseError = parsed && !parsed.ok ? parsed.error : null
  const fetchError = docQuery.isError && !doc ? classifyPageViewerError(docQuery.error) : null
  useFinishAnalyticsTimerOnPaint("page.open", open && Boolean(parseError), page?.id ?? undefined, {
    outcome: "error", errorCode: "dashboard_parse_failed",
  })
  const handleFilterChange = useCallback((kind: DashboardFilterChangeKind) => {
    trackAnalyticsEvent({ kind: "interaction", name: "dashboard.filter", surface: "dashboard", target: kind })
  }, [])
  const activeError = fetchError ?? (parseError
    ? { kind: "error" as const, title: "Could not display dashboard", description: parseError, retryable: true }
    : null)
  return (
    <>
      <div className="sr-only">{titleSlot(displayTitle)}</div>
      <ArtifactCornerActions
        fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose} closeTooltip="Close dashboard"
        leading={page && doc?.canManageShare ? shareTrigger(page.id) : undefined}
      />
      <div className="relative flex min-h-0 flex-1 flex-col bg-background">
        {docQuery.isPending && !doc ? <PageLoadingOverlay compact label="Opening Dashboard…" testId={tid.openArtifactStatus} /> : null}
        {activeError ? <ArtifactErrorState error={activeError} onRetry={() => { void docQuery.refetch() }} onClose={onClose} /> : null}
        {parsed?.ok && doc ? (
          <ScrollArea className="min-h-0 flex-1">
            <AlookDashboardView
              title={displayTitle} content={parsed.data} schemaKey={doc.etag}
              updatedLabel={formatDashboardUpdated(doc.updatedAt)} onFilterChange={handleFilterChange}
            />
          </ScrollArea>
        ) : null}
      </div>
    </>
  )
}
