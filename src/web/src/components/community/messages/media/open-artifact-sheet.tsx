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
  File,
  FileText,
  Globe,
  Lock,
  Maximize,
  Minimize,
  Presentation,
  RefreshCw,
  Shield,
  XIcon,
} from "@/components/icons/lucide"
import { PageLoadingOverlay } from "@/components/community/pages/page-loading-overlay"
import { openMessageExternalLink } from "@/components/community/messages/markdown/message-external-link"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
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
  describePageSaveState,
  describePageType,
  fetchPageViewerToken,
  type AlookPageOpenTarget,
} from "@/lib/community/media/open-artifact"
import { useOpenArtifactShellBridge } from "@/hooks/community/use-open-artifact-shell-bridge"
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

const DEFAULT_ARTIFACT_SHEET_WIDTH = 760
const MIN_ARTIFACT_SHEET_WIDTH = 420

function PageHeaderIcon({ kind }: { kind: "doc" | "slides" | "other" }) {
  if (kind === "doc") return <FileText className="size-4 shrink-0" aria-hidden="true" />
  if (kind === "slides") return <Presentation className="size-4 shrink-0" aria-hidden="true" />
  return <File className="size-4 shrink-0" aria-hidden="true" />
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
  const [closeGuard, setCloseGuard] = useState<{
    sessionKey: string | null
    leaveLosesWork: boolean
    confirmClose: boolean
  }>({
    sessionKey: null,
    leaveLosesWork: false,
    confirmClose: false,
  })

  const leaveLosesWork = closeGuard.sessionKey === activeKey && closeGuard.leaveLosesWork
  const confirmClose = closeGuard.sessionKey === activeKey && closeGuard.confirmClose

  const setLeaveLosesWork = useCallback((value: boolean) => {
    setCloseGuard((current) => ({
      sessionKey: activeKey,
      leaveLosesWork: value,
      confirmClose: value && current.sessionKey === activeKey ? current.confirmClose : false,
    }))
  }, [activeKey])

  const handleCloseConfirmed = useCallback(() => {
    setCloseGuard({ sessionKey: null, leaveLosesWork: false, confirmClose: false })
    onOpenChange(false)
  }, [onOpenChange])

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (nextOpen) {
      onOpenChange(true)
      return
    }
    if (leaveLosesWork) {
      setCloseGuard({ sessionKey: activeKey, leaveLosesWork: true, confirmClose: true })
      return
    }
    handleCloseConfirmed()
  }, [activeKey, handleCloseConfirmed, leaveLosesWork, onOpenChange])

  const displayedPage = open ? page : (retainedTarget?.page ?? page)
  const displayedSourceMessageId = open ? resolvedSourceMessageId : retainedTarget?.sourceMessageId
  const displayedNonce = open ? openSession.nonce : (retainedTarget?.openNonce ?? openSession.nonce)
  const pageKey = activePageKey ?? retainedTarget?.pageKey ?? "none"

  return (
    <Sheet
      open={open}
      onOpenChange={handleOpenChange}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) {
          setFullscreen(false)
          setRetainedTarget(null)
        }
      }}
      modal
    >
      <OpenArtifactSheetSurface
        key={pageKey}
        openNonce={displayedNonce}
        page={displayedPage}
        sourceMessageId={displayedSourceMessageId}
        open={open}
        fullscreen={fullscreen}
        onToggleFullscreen={() => setFullscreen((current) => !current)}
        confirmClose={confirmClose}
        onCancelClose={() => setCloseGuard((current) => (
          current.sessionKey === activeKey ? { ...current, confirmClose: false } : current
        ))}
        onConfirmClose={handleCloseConfirmed}
        onRequestClose={() => handleOpenChange(false)}
        onLeaveLosesWorkChange={setLeaveLosesWork}
      />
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
  confirmClose,
  onCancelClose,
  onConfirmClose,
  onRequestClose,
  onLeaveLosesWorkChange,
}: {
  openNonce: number
  page: AlookPageOpenTarget | null
  sourceMessageId?: string
  open: boolean
  fullscreen: boolean
  onToggleFullscreen: () => void
  confirmClose: boolean
  onCancelClose: () => void
  onConfirmClose: () => void
  onRequestClose: () => void
  onLeaveLosesWorkChange: (value: boolean) => void
}) {
  const owner = useApplicationOwner()
  const { mode: scopedMode, revisionKey: themeRevisionKey } = useThemeScope()
  const resize = useSheetResize({
    defaultWidth: DEFAULT_ARTIFACT_SHEET_WIDTH,
    minWidth: MIN_ARTIFACT_SHEET_WIDTH,
  })
  const sheetRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLIFrameElement>(null)
  const submittedFormKeyRef = useRef<string | null>(null)
  const [retryNonce, setRetryNonce] = useState(0)
  const [directLoadedKey, setDirectLoadedKey] = useState<string | null>(null)

  useFlipMorph(sheetRef, fullscreen, open)

  const themeScheme: OpenArtifactThemeScheme = scopedMode === "dark" ? "dark" : "light"
  const typeInfo = describePageType(page?.type ?? "page")

  const { initialData: prefetchedInitial, clearPrefetch, consumeInFlightPrefetch } = useConsumePrefetchedPageViewer(
    page?.id ?? null,
    sourceMessageId,
    open,
  )

  // One-time viewer tickets must never auto-refetch on window focus or reconnect,
  // which would replace the iframe URL and discard in-progress edits. A fresh ticket
  // is fetched only on a new open session (openNonce) or explicit Retry.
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
    return verifyOpenArtifactEmbedUrl(tokenQuery.data.embedUrl, tokenQuery.data.allowedOrigins)
  }, [tokenQuery.data, tokenQuery.isFetching])

  const verifiedDirectContent = useMemo(() => {
    if (!tokenQuery.data || tokenQuery.isFetching || !tokenQuery.data.directUrl) return null
    const checked = verifyOpenArtifactEmbedUrl(tokenQuery.data.directUrl, tokenQuery.data.allowedOrigins)
    if (!checked.ok) return null
    const themed = new URL(checked.url)
    themed.searchParams.set("theme", themeScheme)
    return { url: themed.href, baseUrl: checked.url, origin: checked.origin }
  }, [tokenQuery.data, tokenQuery.isFetching, themeScheme])

  const verifiedDirectOpen = useMemo(() => {
    if (verifiedDirectContent) return null
    if (!tokenQuery.data || tokenQuery.isFetching) return null
    if (!tokenQuery.data.openAction || !tokenQuery.data.openAssertion) return null
    const checked = verifyOpenArtifactEmbedUrl(tokenQuery.data.openAction, tokenQuery.data.allowedOrigins)
    if (!checked.ok) return null
    return { action: checked.url, assertion: tokenQuery.data.openAssertion }
  }, [tokenQuery.data, tokenQuery.isFetching, verifiedDirectContent])

  const verifiedOrigin = verifiedDirectContent?.origin ?? (verifiedEmbed?.ok ? verifiedEmbed.origin : null)
  const verifiedUrl = verifiedDirectContent?.baseUrl ?? (verifiedEmbed?.ok ? verifiedEmbed.url : null)
  const contentPreconnectOrigin = tokenQuery.data?.contentOrigin
    ? normalizeAllowedOrigin(tokenQuery.data.contentOrigin)
    : null
  if (verifiedEmbed?.ok) {
    preconnect(verifiedEmbed.origin, { crossOrigin: "anonymous" })
  }
  if (contentPreconnectOrigin) {
    preconnect(contentPreconnectOrigin)
  }
  const errorInfo = !tokenQuery.isFetching && tokenQuery.isError
    ? classifyPageViewerError(tokenQuery.error)
    : null
  const bridgeResetKey = verifiedUrl ? `${verifiedUrl}#${retryNonce}` : null
  const directFrameName = `alook-page-frame-${openNonce}-${retryNonce}`
  const directSubmitKey = verifiedDirectOpen
    ? `${directFrameName}:${verifiedDirectOpen.action}:${verifiedDirectOpen.assertion}`
    : null
  const submitDirectOpenForm = useCallback((form: HTMLFormElement | null) => {
    if (!form || !directSubmitKey || submittedFormKeyRef.current === directSubmitKey) return
    submittedFormKeyRef.current = directSubmitKey
    form.submit()
  }, [directSubmitKey])

  const { shellReady, fallbackRevealed, savedState, bootstrapError } = useOpenArtifactShellBridge({
    frameRef,
    open,
    verifiedOrigin,
    resetKey: bridgeResetKey,
    themeScheme,
    themeRevisionKey,
    onConfirmClose,
    onLeaveLosesWorkChange,
  })

  const handleRetry = useCallback(() => {
    clearPrefetch()
    setDirectLoadedKey(null)
    setRetryNonce((current) => current + 1)
    void tokenQuery.refetch()
  }, [clearPrefetch, tokenQuery])

  const handleDirectFrameLoad = useCallback(() => {
    if (verifiedDirectContent && bridgeResetKey) {
      setDirectLoadedKey(bridgeResetKey)
    }
  }, [bridgeResetKey, verifiedDirectContent])

  const saveLabel = describePageSaveState(savedState)
  const directLoaded = Boolean(verifiedDirectContent && bridgeResetKey && directLoadedKey === bridgeResetKey)
  const contentVisible = Boolean(verifiedUrl) && (shellReady || fallbackRevealed || directLoaded)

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

      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted/70 text-foreground/80">
            <PageHeaderIcon kind={typeInfo.kind} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <SheetTitle className="truncate text-sm font-medium sm:text-base">
              {page?.title ?? "Page"}
            </SheetTitle>
            <SheetDescription className="flex items-center gap-2 truncate text-xs text-muted-foreground">
              <span>{typeInfo.label}</span>
              {saveLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    data-testid={tid.openArtifactStatus}
                    className={cn(
                      "inline-flex items-center gap-1",
                      savedState === "unsaved" && "text-warning",
                    )}
                  >
                    {savedState === "unsaved" && <AlertCircle className="size-3 shrink-0" aria-hidden="true" />}
                    {savedState === "readonly" && <Lock className="size-3 shrink-0" aria-hidden="true" />}
                    <span>{saveLabel}</span>
                  </span>
                </>
              )}
            </SheetDescription>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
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
            onClick={onRequestClose}
            className="size-11 sm:size-8"
          >
            <XIcon className="size-4" />
          </IconButton>
        </div>
      </header>

      {confirmClose && (
        <div
          role="alert"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-4 py-2 text-xs sm:px-5"
        >
          <span className="flex items-center gap-2 text-foreground">
            <AlertCircle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
            <span>Unsaved changes may be lost if you close now.</span>
          </span>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={onCancelClose}>
              Keep editing
            </Button>
            <Button type="button" variant="destructive" size="sm" onClick={onConfirmClose}>
              Close anyway
            </Button>
          </div>
        </div>
      )}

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
                onClick={onConfirmClose}
              >
                Close
              </Button>
            </div>
          </div>
        )}

        {!errorInfo && bootstrapError && (
          <div
            role="alert"
            data-testid={tid.openArtifactStatus}
            className="flex flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
          >
            <div className="flex flex-col items-center gap-3">
              <div className="grid size-14 place-items-center rounded-full bg-muted text-muted-foreground">
                <AlertCircle className="size-7" aria-hidden="true" />
              </div>
              <p className="max-w-65 text-sm font-medium text-foreground">Couldn&apos;t open {typeInfo.label}</p>
              <p className="-mt-1.5 max-w-xs text-xs leading-relaxed text-muted-foreground">
                This page couldn&apos;t finish loading. Try again in a moment.
              </p>
            </div>
            <div className="flex items-center gap-2">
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
              <Button
                type="button"
                variant="outline"
                onClick={onConfirmClose}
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
              onClick={onConfirmClose}
            >
              Close
            </Button>
          </div>
        )}

        {verifiedUrl && page && !bootstrapError && (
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
              ref={frameRef}
              name={verifiedDirectOpen ? directFrameName : undefined}
              title={page.title}
              data-testid={tid.openArtifactFrame}
              src={verifiedDirectContent ? verifiedDirectContent.url : (verifiedDirectOpen ? undefined : verifiedUrl)}
              onLoad={verifiedDirectContent ? handleDirectFrameLoad : undefined}
              sandbox={OPEN_ARTIFACT_SANDBOX}
              allow={OPEN_ARTIFACT_FRAME_ALLOW}
              referrerPolicy="strict-origin"
              aria-hidden={!contentVisible || undefined}
              className={cn(
                "block size-full flex-1 border-0 bg-background transition-opacity duration-200",
                contentVisible ? "opacity-100" : "opacity-0",
              )}
            />
            {verifiedDirectOpen && (
              <form
                ref={submitDirectOpenForm}
                method="POST"
                target={directFrameName}
                action={verifiedDirectOpen.action}
                hidden
              >
                <input type="hidden" name="assertion" value={verifiedDirectOpen.assertion} />
              </form>
            )}
          </>
        )}
      </div>
    </SheetContent>
  )
}
