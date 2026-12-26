"use client"

import { useCallback, useMemo } from "react"
import { isDashboardStateFresh, mergeDashboardLiveState, parseDashboardContent } from "@alook/shared/dashboard"
import { ArtifactCornerActions, ArtifactErrorState, PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { useDashboardLiveState } from "@/hooks/community/use-dashboard-live-state"
import { useAlookDocQuery } from "@/hooks/community/use-page-viewer-prefetch"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { classifyPageViewerError, type AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { tid } from "@/lib/community/testids"
import { AlookDashboardView, type DashboardFilterChangeKind } from "./alook-dashboard-view"

function formatLiveUpdated(updatedAt?: string | null): string | undefined {
  if (!updatedAt) return undefined
  const ms = Date.parse(updatedAt)
  if (!Number.isFinite(ms)) return updatedAt
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  }).format(new Date(ms)) + " UTC"
}

export function AlookDashboardSheetSurface({
  openNonce: _openNonce,
  page,
  sourceMessageId,
  open,
  fullscreen,
  onToggleFullscreen,
  onClose,
  titleSlot,
  shareTrigger,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
  titleSlot: (title: string) => React.ReactNode
  shareTrigger: (pageId: string) => React.ReactNode
}) {
  const docQuery = useAlookDocQuery(page?.id ?? null, sourceMessageId, open)
  const doc = docQuery.data ?? null
  const displayTitle = doc?.title ?? page?.title ?? "Dashboard"

  const parsed = useMemo(() => (doc ? parseDashboardContent(doc.markdown) : null), [doc])
  const parseError = parsed && !parsed.ok ? parsed.error : null
  const fetchError = docQuery.isError && !doc ? classifyPageViewerError(docQuery.error) : null

  useFinishAnalyticsTimerOnPaint("page.open", open && Boolean(parseError), page?.id ?? undefined, {
    outcome: "error",
    errorCode: "dashboard_parse_failed",
  })

  const { liveState, refreshing, triggerRefresh } = useDashboardLiveState({
    pageId: page?.id ?? null,
    sourceMessageId,
    enabled: open && Boolean(parsed?.ok),
  })

  const freshLiveState = isDashboardStateFresh(liveState, doc?.updatedAt) ? liveState : null
  const mergedContent = useMemo(() => {
    if (!parsed?.ok) return null
    return freshLiveState ? mergeDashboardLiveState(parsed.data, freshLiveState.state) : parsed.data
  }, [freshLiveState, parsed])

  const liveUpdatedLabel = formatLiveUpdated(freshLiveState?.updatedAt ?? doc?.updatedAt)
  const refreshPrompt = mergedContent?.refresh?.prompt
  const handleRefresh = useCallback(() => {
    if (refreshPrompt) void triggerRefresh(refreshPrompt)
  }, [refreshPrompt, triggerRefresh])

  const handleFilterChange = useCallback((kind: DashboardFilterChangeKind) => {
    trackAnalyticsEvent({ kind: "interaction", name: "dashboard.filter", surface: "dashboard", target: kind })
  }, [])

  return (
    <>
      <div className="sr-only">{titleSlot(displayTitle)}</div>
      <ArtifactCornerActions
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
        closeTooltip="Close dashboard"
        leading={page && doc?.canManageShare ? shareTrigger(page.id) : undefined}
      />

      <div className="relative flex min-h-0 flex-1 flex-col bg-background">
        {docQuery.isPending && !doc ? (
          <PageLoadingOverlay compact label="Opening Dashboard…" testId={tid.openArtifactStatus} />
        ) : null}

        {fetchError ? (
          <ArtifactErrorState error={fetchError} onRetry={() => { void docQuery.refetch() }} onClose={onClose} />
        ) : null}

        {parseError ? (
          <ArtifactErrorState
            error={{ kind: "error", title: "Could not display dashboard", description: parseError, retryable: true }}
            onRetry={() => { void docQuery.refetch() }}
            onClose={onClose}
          />
        ) : null}

        {mergedContent && doc ? (
          <ScrollArea className="min-h-0 flex-1">
            <AlookDashboardView
              title={displayTitle}
              content={mergedContent}
              schemaKey={doc.etag}
              liveUpdatedLabel={liveUpdatedLabel}
              refreshing={refreshing}
              onRefresh={refreshPrompt ? handleRefresh : undefined}
              onFilterChange={handleFilterChange}
            />
          </ScrollArea>
        ) : null}
      </div>
    </>
  )
}
