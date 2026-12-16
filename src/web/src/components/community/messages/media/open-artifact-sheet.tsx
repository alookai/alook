"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { useQuery } from "@tanstack/react-query"
import { useThemeScope } from "@/lib/theme/theme-scope"
import {
  AlertCircle,
  Check,
  Copy,
  ExternalLink,
  Globe,
  ListFilter,
  Lock,
  Maximize,
  Minimize,
  RefreshCw,
  Shield,
  XIcon,
} from "@/components/icons/lucide"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { openMessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import type { DocHeading } from "@alook/shared/doc-markdown-ast"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet"
import { SheetResizeHandle, useSheetResize } from "@/components/ui/sheet-resize-handle"
import { Switch } from "@/components/ui/switch"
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
import { usePageFrameReveal } from "@/hooks/community/use-page-frame-reveal"
import { usePageSharePopover } from "@/hooks/community/use-page-share-popover"
import { useConsumePrefetchedPageViewer } from "@/hooks/community/use-page-viewer-prefetch"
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

const DEFAULT_ARTIFACT_SHEET_WIDTH = 760
const MIN_ARTIFACT_SHEET_WIDTH = 420

function DocTocPopover({ headings }: { headings: DocHeading[] }) {
  const [tocOpen, setTocOpen] = useState(false)
  return (
    <Popover open={tocOpen} onOpenChange={setTocOpen}>
      <PopoverTrigger
        render={
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={tid.docTocTrigger}
            tooltip="Contents"
            className="size-11 sm:size-8"
          />
        }
      >
        <ListFilter className="size-4" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-2.5">
        <p className="mb-2 px-1.5 font-brand text-lg font-bold leading-tight text-primary">
          On this page
        </p>
        <ScrollArea className="max-h-72">
          <ul className="flex flex-col gap-0.5">
            {headings.map((heading) => (
              <li key={heading.id}>
                <button
                  type="button"
                  onClick={() => {
                    setTocOpen(false)
                    document.getElementById(heading.id)?.scrollIntoView({ behavior: "smooth", block: "start" })
                  }}
                  className={cn(
                    "w-full truncate rounded-md px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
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
  children,
}: {
  open: boolean
  fullscreen: boolean
  children: React.ReactNode
}) {
  const resize = useSheetResize({
    defaultWidth: DEFAULT_ARTIFACT_SHEET_WIDTH,
    minWidth: MIN_ARTIFACT_SHEET_WIDTH,
  })
  const sheetRef = useRef<HTMLDivElement>(null)
  useFlipMorph(sheetRef, fullscreen, open)

  return (
    <SheetContent
      ref={sheetRef}
      data-alook="artifact-sheet"
      data-testid={tid.openArtifactSheet}
      data-fullscreen={fullscreen ? "true" : "false"}
      side="right"
      showOverlay
      showCloseButton={false}
      style={{
        "--open-artifact-width": `${resize.width}px`,
        "--open-artifact-max-width": "85vw",
        maxWidth: "none",
      } as React.CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        fullscreen
          ? "data-[side=right]:sm:inset-2 data-[side=right]:sm:left-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-auto data-[side=right]:sm:rounded-xl data-[side=right]:sm:border"
          : "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(26.25rem,var(--open-artifact-width),min(var(--open-artifact-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      {!fullscreen && <SheetResizeHandle {...resize} />}
      {children}
    </SheetContent>
  )
}

function PageSharePopover({ pageId }: { pageId: string }) {
  const {
    open,
    share,
    loading,
    pending,
    copied,
    error,
    publicAccess,
    shareUrl,
    handleOpenChange,
    handleToggle,
    handleCopy,
  } = usePageSharePopover(pageId)

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={tid.openArtifactShareTrigger}
            className="h-11 gap-1.5 px-2.5 text-xs font-medium sm:h-8"
          />
        }
      >
        <Globe className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="hidden sm:inline">Share</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium text-foreground">Public link</p>
              <p className="text-xs text-muted-foreground">Anyone with the link can view</p>
            </div>
            <Switch
              data-testid={tid.openArtifactShareSwitch}
              aria-label="Public link"
              checked={publicAccess}
              disabled={loading || pending}
              onCheckedChange={(checked) => void handleToggle(checked)}
            />
          </div>

          {loading && !share && (
            <div role="status" aria-label="Loading share settings" aria-busy="true" className="flex flex-col gap-2">
              <span className="sr-only">Loading…</span>
              <Skeleton aria-hidden="true" className="h-8 w-full rounded-md" />
              <Skeleton aria-hidden="true" className="h-8 w-full rounded-md" />
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}

          {publicAccess && shareUrl && (
            <div className="flex flex-col gap-2">
              <div
                data-testid={tid.openArtifactShareUrl}
                className="truncate rounded-md border border-border bg-muted/50 px-2.5 py-1.5 font-mono text-xs text-foreground select-all"
                title={shareUrl}
              >
                {shareUrl}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid={tid.openArtifactShareCopy}
                  className="flex-1 gap-1.5"
                  onClick={() => void handleCopy()}
                >
                  {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                  <span>{copied ? "Copied" : "Copy link"}</span>
                </Button>
                <IconButton
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  data-testid={tid.openArtifactShareOpen}
                  tooltip="Open public link"
                  onClick={() => { void openMessageExternalLink({ href: shareUrl }) }}
                >
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </IconButton>
              </div>
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function OpenArtifactSheet({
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

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          setFullscreen(false)
          setRetainedTarget(null)
        }
      }}
      modal
    >
      {displayedPage?.type === "docs" ? (
        <OpenArtifactSheetContainer key={pageKey} open={open} fullscreen={fullscreen}>
          <LazyAlookDocSheetSurface
            openNonce={displayedNonce}
            page={displayedPage}
            sourceMessageId={displayedSourceMessageId}
            open={open}
            fullscreen={fullscreen}
            onToggleFullscreen={() => setFullscreen((current) => !current)}
            onClose={() => onOpenChange(false)}
            titleSlot={(title) => (
              <>
                <SheetTitle className="truncate text-sm font-medium">{title}</SheetTitle>
                <SheetDescription className="sr-only">Markdown document</SheetDescription>
              </>
            )}
            tocTrigger={(headings) => <DocTocPopover headings={headings} />}
            shareTrigger={(pageId) => <PageSharePopover pageId={pageId} />}
          />
        </OpenArtifactSheetContainer>
      ) : displayedPage?.type === "slides" ? (
        <OpenArtifactSheetContainer key={pageKey} open={open} fullscreen={fullscreen}>
          <LazyAlookSlidesSheetSurface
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
                <SheetDescription className="sr-only">Slide deck</SheetDescription>
              </>
            )}
            shareTrigger={(pageId) => <PageSharePopover pageId={pageId} />}
          />
        </OpenArtifactSheetContainer>
      ) : (
        <OpenArtifactSheetSurface
          key={pageKey}
          openNonce={displayedNonce}
          page={displayedPage}
          sourceMessageId={displayedSourceMessageId}
          open={open}
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((current) => !current)}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Sheet>
  )
}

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
  const resize = useSheetResize({
    defaultWidth: DEFAULT_ARTIFACT_SHEET_WIDTH,
    minWidth: MIN_ARTIFACT_SHEET_WIDTH,
  })
  const sheetRef = useRef<HTMLDivElement>(null)
  const [retryNonce, setRetryNonce] = useState(0)

  useFlipMorph(sheetRef, fullscreen, open)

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
  const { visible: contentVisible, markLoaded: handleFrameLoad, reset: resetFrameReveal } = usePageFrameReveal(
    open,
    frameResetKey,
  )

  const handleRetry = useCallback(() => {
    clearPrefetch()
    resetFrameReveal()
    setRetryNonce((current) => current + 1)
    void tokenQuery.refetch()
  }, [clearPrefetch, resetFrameReveal, tokenQuery])

  return (
    <SheetContent
      ref={sheetRef}
      data-alook="artifact-sheet"
      data-testid={tid.openArtifactSheet}
      data-fullscreen={fullscreen ? "true" : "false"}
      side="right"
      showOverlay
      showCloseButton={false}
      style={{
        "--open-artifact-width": `${resize.width}px`,
        "--open-artifact-max-width": "85vw",
        maxWidth: "none",
      } as React.CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        fullscreen
          ? "data-[side=right]:sm:inset-2 data-[side=right]:sm:left-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-auto data-[side=right]:sm:rounded-xl data-[side=right]:sm:border"
          : "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(26.25rem,var(--open-artifact-width),min(var(--open-artifact-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      {!fullscreen && <SheetResizeHandle {...resize} />}

      <SheetTitle className="sr-only">{page?.title ?? "Page"}</SheetTitle>
      <SheetDescription className="sr-only">{typeInfo.label}</SheetDescription>

      <div
        data-testid={tid.sheetCornerActions}
        className="absolute top-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-foreground shadow-sm"
      >
        {page && tokenQuery.data?.canManageShare && (
          <PageSharePopover pageId={page.id} />
        )}

        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={tid.openArtifactFullscreen}
          tooltip={fullscreen ? "Exit full screen" : "Expand to full screen"}
          aria-pressed={fullscreen}
          onClick={onToggleFullscreen}
          className="hidden size-8 sm:inline-flex"
        >
          {fullscreen ? <Minimize className="size-4" /> : <Maximize className="size-4" />}
        </IconButton>

        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Close page"
          onClick={onClose}
          className="size-11 sm:size-8"
        >
          <XIcon className="size-4" />
        </IconButton>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col bg-background">
        {(tokenQuery.isPending || tokenQuery.isFetching) && (
          <PageLoadingOverlay
            compact
            label={`Opening ${typeInfo.label}…`}
            testId={tid.openArtifactStatus}
          />
        )}

        {errorInfo && (
          <div
            role="alert"
            data-testid={errorInfo.kind === "revoked" ? tid.openArtifactRevoked : tid.openArtifactStatus}
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <div className="flex flex-col items-center gap-3">
              <div className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
                {errorInfo.kind === "revoked" || errorInfo.kind === "unauthenticated"
                  ? <Lock className="size-7" aria-hidden="true" />
                  : <AlertCircle className="size-7" aria-hidden="true" />}
              </div>
              <p className="max-w-65 text-sm font-medium text-foreground">{errorInfo.title}</p>
              <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">{errorInfo.description}</p>
            </div>
            <div className="flex items-center gap-2">
              {errorInfo.retryable && (
                <Button
                  type="button"
                  variant="outline"
                  data-testid={tid.openArtifactRetry}
                  onClick={handleRetry}
                  className="gap-1.5"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                  <span>Retry</span>
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                onClick={onClose}
              >
                Close
              </Button>
            </div>
          </div>
        )}

        {verifiedEmbed && !verifiedEmbed.ok && (
          <div
            role="alert"
            data-testid={tid.openArtifactStatus}
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <div className="flex flex-col items-center gap-3">
              <div className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
                <Shield className="size-7" aria-hidden="true" />
              </div>
              <p className="max-w-65 text-sm font-medium text-foreground">Blocked untrusted page</p>
              <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
                For your safety, Alook can&apos;t open this link because it isn&apos;t hosted on Alook.
              </p>
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
            >
              Close
            </Button>
          </div>
        )}

        {themedFrameUrl && page && (
          <>
            {!contentVisible && (
              <PageLoadingOverlay
                compact
                label={`Loading ${typeInfo.label}…`}
                testId={tid.publicPageLoading}
                className="pointer-events-none absolute inset-0 z-10"
              />
            )}
            <iframe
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
          </>
        )}
      </div>
    </SheetContent>
  )
}
