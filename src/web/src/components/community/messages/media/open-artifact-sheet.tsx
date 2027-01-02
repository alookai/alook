"use client"

import { community_messages_media_close_page } from "#paraglide/messages/community_messages_media_close_page"
import { auth_state_sending } from "#paraglide/messages/auth_state_sending"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_bots_tasks_close_tooltip } from "#paraglide/messages/community_bots_tasks_close_tooltip"
import { community_messages_artifact_blocked_desc } from "#paraglide/messages/community_messages_artifact_blocked_desc"
import { community_messages_artifact_blocked_title } from "#paraglide/messages/community_messages_artifact_blocked_title"
import { community_messages_artifact_close_label } from "#paraglide/messages/community_messages_artifact_close_label"
import { community_messages_artifact_confirm_aria } from "#paraglide/messages/community_messages_artifact_confirm_aria"
import { community_messages_artifact_contents } from "#paraglide/messages/community_messages_artifact_contents"
import {
  community_messages_artifact_dashboard_desc,
} from "#paraglide/messages/community_messages_artifact_dashboard_desc"
import { community_messages_artifact_doc_desc } from "#paraglide/messages/community_messages_artifact_doc_desc"
import { community_messages_artifact_loading_type } from "#paraglide/messages/community_messages_artifact_loading_type"
import { community_messages_artifact_notify_bot } from "#paraglide/messages/community_messages_artifact_notify_bot"
import { community_messages_artifact_opening_type } from "#paraglide/messages/community_messages_artifact_opening_type"
import {
  community_messages_artifact_quoted_message,
} from "#paraglide/messages/community_messages_artifact_quoted_message"
import { community_messages_artifact_send_update } from "#paraglide/messages/community_messages_artifact_send_update"
import { community_messages_artifact_slides_desc } from "#paraglide/messages/community_messages_artifact_slides_desc"
import { community_messages_on_this_page } from "#paraglide/messages/community_messages_on_this_page"
import { community_shell_feedback_send } from "#paraglide/messages/community_shell_feedback_send"
import { memo, useCallback, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { useQuery } from "@tanstack/react-query"
import { useIsMobile } from "@/hooks/use-mobile"
import { useThemeScope } from "@/lib/theme/theme-scope"
import {
  trackEmptyStateCtaClick,
  useTrackEmptyStateShown,
} from "@/hooks/community/use-empty-state-telemetry"
import { ListFilter, Shield } from "@/components/icons/lucide"
import {
  ARTIFACT_TOOLBAR_ICON_BTN_CLASS,
  ArtifactCornerActions,
  ArtifactErrorState,
  PageLoadingOverlay,
} from "@/components/community/pages/page-loading-overlay"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { DocHeading } from "@alook/shared/doc-markdown-ast"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetResizeHandle,
  useSheetResize,
} from "@/components/community/shell/desktop-tabs/desktop-pane-sheet"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  useApplicationOwner,
} from "@/lib/application-owner"
import {
  classifyPageViewerError,
  describePageType,
  fetchPageViewerToken,
  type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact"
import { finishAnalyticsTimer, markAnalyticsTimerPhase } from "@/lib/analytics-foundation"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import { usePageFrameReveal } from "@/hooks/community/use-page-frame-reveal"
import { useConsumePrefetchedPageViewer, useTrackPagePreview } from "@/hooks/community/use-page-viewer-prefetch"
import { useFlipMorph } from "@/hooks/use-flip-morph"
import {
  normalizeAllowedOrigin,
  OPEN_ARTIFACT_FRAME_ALLOW,
  OPEN_ARTIFACT_SANDBOX,
  verifyOpenArtifactEmbedUrl,
  type OpenArtifactThemeScheme,
} from "@/lib/community/media/open-artifact-policy"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { LazyAlookDocSheetSurface } from "@/components/community/pages/alook-doc-sheet-lazy"
import { LazyAlookSlidesSheetSurface } from "@/components/community/pages/alook-slides-sheet-lazy"
import { LazyAlookDashboardSheetSurface } from "@/components/community/pages/alook-dashboard-sheet-lazy"
import { usePageInteractiveBridge } from "@/hooks/community/use-page-interactive-bridge"
import { PageSharePopover } from "./page-share-popover"

const DEFAULT_ARTIFACT_SHEET_WIDTH = 760
const MIN_ARTIFACT_SHEET_WIDTH = 420

function DocTocPopover({ headings }: { headings: DocHeading[] }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [tocOpen, setTocOpen] = useState(false)
  return (
    <Popover open={tocOpen} onOpenChange={setTocOpen}>
      <Tooltip>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  ref={trigger}
                  aria-label={community_messages_artifact_contents()}
                  data-testid={tid.docTocTrigger}
                  className={ARTIFACT_TOOLBAR_ICON_BTN_CLASS}
                />
              }
            />
          }
        >
          <ListFilter className="size-4" aria-hidden="true" />
        </PopoverTrigger>
        <TooltipContent>{community_messages_artifact_contents()}</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-60 overflow-hidden p-0">
        <p className="px-4 pt-2.5 pb-2 font-brand text-lg font-bold leading-tight text-primary">
          {community_messages_on_this_page()}
        </p>
        <ScrollArea
          className="max-h-[min(18rem,calc(100dvh-8rem))] rounded-t-none"
          contentClassName="px-2.5 pb-2.5"
        >
          <ul className="flex flex-col gap-0.5">
            {headings.map((heading) => (
              <li key={heading.id}>
                <button
                  type="button"
                  onClick={() => {
                    setTocOpen(false)
                    const viewer = trigger.current?.closest('[role="tabpanel"], [role="dialog"]')
                    const section = viewer ? viewer.querySelector<HTMLElement>("#" + CSS.escape(heading.id)) : document.getElementById(heading.id)
                    section?.scrollIntoView({ behavior: "smooth", block: "start" })
                  }}
                  className={cn(
                    "w-full truncate rounded-md px-2 py-1.5 text-left text-xs leading-snug",
                    "text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground",
                    "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    heading.level === 3 && "pl-4",
                  )}
                >
                  {heading.text}
                </button>
              </li>
            ))}
          </ul>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

function OpenArtifactSheetContainer({
  open,
  fullscreen,
  isGame,
  isMobile,
  children,
}: {
  open: boolean
  fullscreen: boolean
  isGame: boolean
  isMobile: boolean
  children: React.ReactNode
}) {
  const resize = useSheetResize({
    defaultWidth: DEFAULT_ARTIFACT_SHEET_WIDTH,
    minWidth: MIN_ARTIFACT_SHEET_WIDTH,
  })
  const sheetRef = useRef<HTMLDivElement>(null)
  useFlipMorph(sheetRef, fullscreen, open)
  const gameFullscreen = isGame && fullscreen

  return (
    <SheetContent
      ref={sheetRef}
      data-alook="artifact-sheet"
      data-testid={tid.openArtifactSheet}
      data-fullscreen={fullscreen ? "true" : "false"}
      data-game-surface={isGame ? "true" : undefined}
      side="right"
      showOverlay={!isMobile}
      overlayClassName={isGame ? "backdrop-blur-none!" : undefined}
      showOverlayEdgeFade={!isGame}
      initialFocus={isGame ? sheetRef : undefined}
      showCloseButton={false}
      style={{
        "--open-artifact-width": `${resize.width}px`,
        "--open-artifact-max-width": "85vw",
        "--open-artifact-sheet-w":
          "clamp(26.25rem,var(--open-artifact-width),"
          + "min(var(--open-artifact-max-width),calc(var(--app-safe-width)-1rem)))",
        maxWidth: "none",
      } as React.CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        (isMobile || gameFullscreen) && "shadow-none",
        gameFullscreen
          ? cn(
              "data-[side=right]:sm:inset-0 data-[side=right]:sm:h-full data-[side=right]:sm:w-full",
              "data-[side=right]:sm:rounded-none data-[side=right]:sm:border-0",
            )
          : fullscreen
            ? cn(
                "data-[side=right]:sm:inset-2 data-[side=right]:sm:left-2 data-[side=right]:sm:right-2",
                "data-[side=right]:sm:h-auto data-[side=right]:sm:w-auto",
                "data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
              )
            : cn(
                "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto",
                "data-[side=right]:sm:w-(--open-artifact-sheet-w)",
                "data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
              ),
      )}
    >
      {!fullscreen && <SheetResizeHandle {...resize} />}
      {children}
    </SheetContent>
  )
}

export const OpenArtifactSheet = memo(function OpenArtifactSheet({
  page,
  sourceMessageId,
  open,
  onOpenChange,
}: {
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const isMobile = useIsMobile()
  const [fullscreen, setFullscreen] = useState(false)
  const [openSession, setOpenSession] = useState<{ key: string | null; nonce: number }>({
    key: null,
    nonce: 0,
  })
  const [retainedTarget, setRetainedTarget] = useState<{
    page: AlookPageOpenTarget
    sourceMessageId?: string
    pageKey: string
    openNonce: number
  } | null>(null)
  const currentPageId = open ? page?.id ?? null : null
  const resolvedSourceMessageId = open ? (sourceMessageId ?? page?.sourceMessageId)?.trim() || undefined : undefined
  const activeKey = currentPageId ? `${currentPageId}:${resolvedSourceMessageId ?? ""}` : null
  if (activeKey !== openSession.key) {
    setOpenSession({ key: activeKey, nonce: openSession.nonce + 1 })
  }
  const activePageKey = activeKey ? `${activeKey}:${openSession.nonce}` : null
  useTrackPagePreview(
    open && activeKey === openSession.key ? activePageKey : null,
    page?.type,
    currentPageId,
  )
  if (open && page && activePageKey && (
    retainedTarget?.page !== page
    || retainedTarget?.sourceMessageId !== resolvedSourceMessageId
    || retainedTarget?.pageKey !== activePageKey
  )) {
    setRetainedTarget({
      page,
      sourceMessageId: resolvedSourceMessageId,
      pageKey: activePageKey,
      openNonce: openSession.nonce,
    })
  }

  const displayedPage = open ? page : (retainedTarget?.page ?? page)
  const displayedSourceMessageId = open ? resolvedSourceMessageId : retainedTarget?.sourceMessageId
  const displayedNonce = open ? openSession.nonce : (retainedTarget?.openNonce ?? openSession.nonce)
  const pageKey = activePageKey ?? retainedTarget?.pageKey ?? "none"

  if (!open && !retainedTarget) {
    return null
  }

  const isGame = displayedPage?.type === "game"

  return (
    <Sheet
      open={open}
      swipeEnabled={!isGame}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          setFullscreen(false)
          setRetainedTarget(null)
        }
      }}
      modal={isMobile || "trap-focus"}
    >
      <OpenArtifactSheetContainer key={pageKey} open={open} fullscreen={fullscreen} isGame={isGame} isMobile={isMobile}>
        {displayedPage?.type === "docs" || displayedPage?.type === "skill" ? (
          <LazyAlookDocSheetSurface
            loadControl={{ active: open, dismiss: () => onOpenChange(false) }}
            openNonce={displayedNonce}
            page={displayedPage}
            sourceMessageId={displayedSourceMessageId}
            open={open}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((current) => !current)}
            onClose={() => onOpenChange(false)}
            titleSlot={(title, srOnly) => (
              <>
                <SheetTitle className="sr-only">{title}</SheetTitle>
                {!srOnly && (
                  <span className="truncate text-sm font-medium leading-snug text-foreground">
                    {title}
                  </span>
                )}
                <SheetDescription className="sr-only">
                  {community_messages_artifact_doc_desc()}
                </SheetDescription>
              </>
            )}
            tocTrigger={(headings) => <DocTocPopover headings={headings} />}
            shareTrigger={(pageId, canManageShare) => (
              <PageSharePopover pageId={pageId} page={displayedPage} canManageShare={canManageShare} />
            )}
          />
        ) : displayedPage?.type === "slides" ? (
          <LazyAlookSlidesSheetSurface
            loadControl={{ active: open, dismiss: () => onOpenChange(false) }}
            openNonce={displayedNonce}
            page={displayedPage}
            sourceMessageId={displayedSourceMessageId}
            open={open}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((current) => !current)}
            onClose={() => onOpenChange(false)}
            titleSlot={(title, srOnly) => (
              <>
                <SheetTitle className="sr-only">{title}</SheetTitle>
                {!srOnly && (
                  <span data-slides-title className="truncate text-current">
                    {title}
                  </span>
                )}
                <SheetDescription className="sr-only">
                  {community_messages_artifact_slides_desc()}
                </SheetDescription>
              </>
            )}
            shareTrigger={(pageId, canManageShare) => (
              <PageSharePopover pageId={pageId} page={displayedPage} canManageShare={canManageShare} />
            )}
          />
        ) : displayedPage?.type === "dashboard" ? (
          <LazyAlookDashboardSheetSurface
            loadControl={{ active: open, dismiss: () => onOpenChange(false) }}
            page={displayedPage}
            sourceMessageId={displayedSourceMessageId}
            open={open}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((current) => !current)}
            onClose={() => onOpenChange(false)}
            titleSlot={(title) => (
              <>
                <SheetTitle className="sr-only">{title}</SheetTitle>
                <SheetDescription className="sr-only">
                  {community_messages_artifact_dashboard_desc()}
                </SheetDescription>
              </>
            )}
            shareTrigger={(pageId, canManageShare) => (
              <PageSharePopover pageId={pageId} page={displayedPage} canManageShare={canManageShare} />
            )}
          />
        ) : (
          <OpenArtifactSheetSurface
            openNonce={displayedNonce}
            page={displayedPage}
            sourceMessageId={displayedSourceMessageId}
            open={open}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((current) => !current)}
            onClose={() => onOpenChange(false)}
          />
        )}
      </OpenArtifactSheetContainer>
    </Sheet>
  )
})

function OpenArtifactSheetSurface({
  openNonce,
  page,
  sourceMessageId,
  open,
  fullscreen,
  onToggleFullscreen,
  onClose,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  onClose: () => void
}) {
  const owner = useApplicationOwner()
  const { mode: scopedMode } = useThemeScope()
  const [retryNonce, setRetryNonce] = useState(0)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  const themeScheme: OpenArtifactThemeScheme = scopedMode === "dark" ? "dark" : "light"
  const typeInfo = describePageType(page?.type)

  const { initialData: prefetchedInitial, clearPrefetch, consumeInFlightPrefetch } = useConsumePrefetchedPageViewer(
    page?.id ?? null,
    sourceMessageId,
    open,
  )

  const tokenQuery = useQuery({
    queryKey: applicationKey(
      owner,
      "open-artifact-viewer-token",
      page?.id ?? null,
      sourceMessageId ?? null,
      openNonce,
    ),
    enabled: open && page !== null,
    initialData: prefetchedInitial,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      const assert = () => assertApplicationOwner(token, signal)
      assert()
      if (!page) throw new Error("No page selected")
      try {
        const inFlight = await consumeInFlightPrefetch(signal)
        assert()
        if (inFlight) return inFlight
        const result = await fetchPageViewerToken(page.id, { signal, sourceMessageId })
        assert()
        return result
      } catch (error) {
        assert()
        throw error
      }
    },
  }, owner.queryClient)

  const verifiedEmbed = useMemo(() => {
    if (!tokenQuery.data || tokenQuery.isFetching) return null
    const candidate = tokenQuery.data.directUrl ?? tokenQuery.data.embedUrl
    return verifyOpenArtifactEmbedUrl(candidate, tokenQuery.data.allowedOrigins)
  }, [tokenQuery.data, tokenQuery.isFetching])

  const themedFrameUrl = useMemo(() => {
    if (!verifiedEmbed?.ok) return null
    const themed = new URL(verifiedEmbed.url)
    themed.searchParams.set("theme", themeScheme)
    return themed.href
  }, [verifiedEmbed, themeScheme])

  const contentPreconnectOrigin = tokenQuery.data?.contentOrigin
    ? normalizeAllowedOrigin(tokenQuery.data.contentOrigin)
    : (verifiedEmbed?.ok ? verifiedEmbed.origin : null)
  if (contentPreconnectOrigin) {
    preconnect(contentPreconnectOrigin)
  }

  const errorInfo = !tokenQuery.isFetching && tokenQuery.isError
    ? classifyPageViewerError(tokenQuery.error)
    : null
  const frameResetKey = verifiedEmbed?.ok ? `${verifiedEmbed.url}#${retryNonce}` : null
  const pageId = page?.id
  const { visible: contentVisible, markLoaded: handleFrameLoad, reset: resetFrameReveal } = usePageFrameReveal(
    open,
    frameResetKey,
    useCallback((outcome: "ok" | "timeout") => {
      if (outcome === "ok" && typeInfo.kind === "game") {
        const active = document.activeElement
        const sheet = iframeRef.current?.closest('[data-slot="sheet-content"]')
        if (!active || active === document.body || active === sheet) {
          iframeRef.current?.focus()
        }
      }
      if (outcome === "ok") markAnalyticsTimerPhase("page.open", "fetch_ready", pageId)
      finishAnalyticsTimer("page.open", {
        outcome,
        errorCode: outcome === "timeout" ? "frame_reveal_timeout" : undefined,
        matchId: pageId,
        afterPaint: outcome === "ok",
      })
    }, [pageId, typeInfo.kind]),
  )
  useFinishAnalyticsTimerOnPaint(
    "page.open",
    open && (Boolean(errorInfo) || Boolean(verifiedEmbed && !verifiedEmbed.ok)),
    `${pageId ?? ""}:${retryNonce}`,
    {
      outcome: "error",
      errorCode: "token_load_failed",
      matchId: pageId,
      waiting: open && !contentVisible && !errorInfo,
      chunkReady: open,
    },
  )

  const handleRetry = useCallback(() => {
    clearPrefetch()
    resetFrameReveal()
    setRetryNonce((current) => current + 1)
    void tokenQuery.refetch()
  }, [clearPrefetch, resetFrameReveal, tokenQuery])

  const botName = tokenQuery.data?.botName ?? null
  const artifactBlocked = Boolean(verifiedEmbed && !verifiedEmbed.ok)
  useTrackEmptyStateShown("pages", "artifact_blocked", artifactBlocked)
  const { pendingSend, sending, confirmSend, cancelSend } = usePageInteractiveBridge({
    iframeRef,
    allowedOrigin: verifiedEmbed?.ok ? verifiedEmbed.origin : null,
    pageId: page?.id ?? null,
    sourceMessageId,
    canWrite: tokenQuery.data?.canWrite ?? false,
    canSend: tokenQuery.data?.canSend ?? false,
    botName,
    enabled: open && Boolean(themedFrameUrl && page),
    isLive: tokenQuery.data?.isLive,
    liveTicket: tokenQuery.data?.liveTicket,
    viewer: tokenQuery.data?.viewer,
    onFrameReady: handleFrameLoad,
  })

  return (
    <>
      <SheetTitle className="sr-only">
        {page?.title ?? community_messages_artifact_close_label()}
      </SheetTitle>
      <SheetDescription className="sr-only">{typeInfo.label}</SheetDescription>

      <ArtifactCornerActions
        fullscreen={fullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={onClose}
        closeTooltip={
          typeInfo.kind === "game"
            ? community_bots_tasks_close_tooltip()
            : community_messages_media_close_page()
        }
        leading={page && tokenQuery.data ? (
          <PageSharePopover
            pageId={page.id}
            page={page}
            canManageShare={Boolean(tokenQuery.data.canManageShare)}
          />
        ) : undefined}
      />

      <div className="relative flex min-h-0 flex-1 flex-col bg-background">
        {(tokenQuery.isPending || tokenQuery.isFetching) && (
          <PageLoadingOverlay
            compact
            label={community_messages_artifact_opening_type({ label: typeInfo.label })}
            testId={tid.openArtifactStatus}
          />
        )}

        {errorInfo && (
          <ArtifactErrorState error={errorInfo} onRetry={handleRetry} onClose={onClose} />
        )}

        {verifiedEmbed && !verifiedEmbed.ok && (
          <div
            role="alert"
            data-testid={tid.openArtifactStatus}
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <div className="flex flex-col items-center gap-3">
              <div data-slot="empty-state-icon" className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
                <Shield className="size-7" aria-hidden="true" />
              </div>
              <p className="max-w-65 text-sm font-medium text-foreground">
                {community_messages_artifact_blocked_title()}
              </p>
              <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
                {community_messages_artifact_blocked_desc()}
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                trackEmptyStateCtaClick("pages", "artifact_blocked", "close")
                onClose()
              }}
            >
              {community_bots_tasks_close_tooltip()}
            </Button>
          </div>
        )}

        {themedFrameUrl && page && (
          <>
            {!contentVisible && (
              <PageLoadingOverlay
                compact
                label={community_messages_artifact_loading_type({ label: typeInfo.label })}
                testId={tid.publicPageLoading}
                className="pointer-events-none absolute inset-0 z-10"
              />
            )}
            <iframe
              ref={iframeRef}
              key={frameResetKey}
              title={page.title}
              data-testid={tid.openArtifactFrame}
              src={themedFrameUrl}
              onLoad={handleFrameLoad}
              sandbox={OPEN_ARTIFACT_SANDBOX}
              allow={OPEN_ARTIFACT_FRAME_ALLOW}
              referrerPolicy="strict-origin"
              aria-hidden={!contentVisible || undefined}
              className={cn(
                "block size-full flex-1 border-0 bg-background transition-opacity duration-200",
                contentVisible ? "opacity-100" : "opacity-0",
              )}
            />
            {pendingSend && (
              <div
                role="region"
                aria-label={community_messages_artifact_confirm_aria()}
                data-testid={tid.openArtifactSendBar}
                className="flex flex-col gap-2.5 bg-card/95 px-4 py-3 backdrop-blur-xs"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">
                    {botName
                      ? community_messages_artifact_notify_bot({ bot: botName })
                      : community_messages_artifact_send_update()}
                  </p>
                  <ScrollArea className="mt-0.5 max-h-32">
                    <p className="whitespace-pre-wrap wrap-break-word text-xs text-muted-foreground">
                      {community_messages_artifact_quoted_message({ text: pendingSend.text })}
                    </p>
                  </ScrollArea>
                </div>
                <div className="flex shrink-0 items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid={tid.openArtifactSendCancel}
                    disabled={sending}
                    onClick={cancelSend}
                  >
                    {common_action_cancel()}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={tid.openArtifactSendConfirm}
                    disabled={sending}
                    onClick={() => void confirmSend(pendingSend.reqId)}
                  >
                    {sending ? auth_state_sending() : community_shell_feedback_send()}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}
