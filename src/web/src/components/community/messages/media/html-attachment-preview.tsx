"use client"

import { useQuery } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { LoaderCircle, Maximize2 } from "@/components/icons/lucide";
import { useThemeScope } from "@/lib/theme/theme-scope"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { collectHtmlPreviewFonts, loadHtmlPreviewFonts } from "@/lib/community/media/html-preview-fonts"
import { applicationKey, assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"
import {
  fetchHtmlPreviewToken,
  HTML_PREVIEW_SANDBOX,
  HTML_PREVIEW_TOKEN_GC_TIME_MS,
  HTML_PREVIEW_TOKEN_STALE_TIME_MS,
  isStaticFixtureHtmlPreviewUrl,
  resolveHtmlPreviewPreconnectOrigin,
  staticFixtureHtmlPreviewUrl,
} from "@/lib/community/media/html-preview-policy"
import { useHtmlPreviewHeight } from "@/hooks/community/use-html-preview-height"
import { useHtmlPreviewBridge, useHtmlPreviewViewport, useHtmlPreviewVisibility } from "@/hooks/community/use-html-preview-viewport"
import { useMessageSelectionQuoteHost } from "@/hooks/community/use-message-selection-quote"
import { usePersistedBlockExpanded } from "@/hooks/community/use-message-block-actions"
import { buildHtmlPreviewBlockQuote } from "@/lib/community/messages/message-selection-quote"
import type { FileAttachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  useMessageBlockActions,
} from "../markdown/message-block-action-bar"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import { MessageBlockFullscreenModal } from "../markdown/message-block-fullscreen-modal"

const noopHeight = () => {}
const noopMetrics = () => {}

function HtmlPreviewFullscreenFrame({
  name,
  url,
  tokenError,
  onRetry,
  resolvedTheme,
  themeRevisionKey,
  fontSheet,
}: {
  name: string
  url: string | null
  tokenError: boolean
  onRetry: () => void
  resolvedTheme: string | undefined
  themeRevisionKey: string
  fontSheet: string | undefined
}) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const { attempt, status: bridgeStatus, themeApplied, frameColorScheme, handleFrameLoad, error: bridgeError, retry: retryBridge } = useHtmlPreviewBridge({
    mounted: true,
    frameUrl: url,
    frameRef,
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    recordHeight: noopHeight,
    reportScrollMetrics: noopMetrics,
  })
  const error = bridgeError || tokenError
  const status = error ? "error" : bridgeStatus
  const retry = () => {
    onRetry()
    retryBridge()
  }
  const isDarkTheme = resolvedTheme !== undefined
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark")
  const iframeColorScheme = frameColorScheme ?? (isDarkTheme ? "dark" : "light")
  const frameReadyToReveal = status === "ready" && themeApplied

  return (
    <div className="relative size-full min-h-0 flex-1 overflow-hidden bg-transparent">
      {status === "loading" && (
        <div role="status" aria-label="Loading preview" className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        </div>
      )}
      {error ? (
        <div role="alert" className="flex size-full items-center justify-center gap-3 p-4 text-sm text-muted-foreground">
          <span>Preview didn&apos;t finish loading.</span>
          <Button type="button" variant="outline" size="sm" onClick={retry}>
            Retry
          </Button>
        </div>
      ) : url ? (
        <iframe
          key={`${attempt}:${url}`}
          ref={frameRef}
          title={name}
          src={url}
          sandbox={HTML_PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
          onLoad={handleFrameLoad}
          className={cn(
            "block size-full border-0 bg-transparent",
            !frameReadyToReveal && "pointer-events-none opacity-0",
          )}
          style={{ colorScheme: iframeColorScheme }}
        />
      ) : null}
    </div>
  )
}

function usePreviewSource(attachment: FileAttachment & { id: string }, mounted: boolean, initialAttempt: string | number = 0) {
  const owner = useApplicationOwner()
  const id = attachment.id
  const { mode: resolvedTheme, revisionKey: themeRevisionKey } = useThemeScope()
  const fonts = useMemo(() => typeof document === "undefined" ? [] : collectHtmlPreviewFonts(document,
    getComputedStyle(document.documentElement).getPropertyValue("--font-dm-sans") + "," + getComputedStyle(document.documentElement).getPropertyValue("--font-dm-mono")), [])
  const appVersion = process.env.NEXT_PUBLIC_APP_VERSION ?? ""
  const isStaticFixture = isStaticFixtureHtmlPreviewUrl(attachment.url)
  const staticUrl = isStaticFixture ? staticFixtureHtmlPreviewUrl(attachment.url, appVersion) : null
  const [tokenAttempt, setTokenAttempt] = useState(initialAttempt)
  const preconnectOrigin = useMemo(
    () => (isStaticFixture ? null : resolveHtmlPreviewPreconnectOrigin()),
    [isStaticFixture],
  )
  if (mounted && preconnectOrigin) {
    preconnect(preconnectOrigin)
  }
  const tokenQuery = useQuery({
    queryKey: applicationKey(owner, "html-preview-token", id, attachment.url, appVersion, tokenAttempt),
    enabled: mounted && !isStaticFixture,
    staleTime: HTML_PREVIEW_TOKEN_STALE_TIME_MS,
    gcTime: HTML_PREVIEW_TOKEN_GC_TIME_MS,
    retry: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      assertApplicationOwner(token, signal)
      const result = await fetchHtmlPreviewToken(attachment.url, { appVersion, signal })
      assertApplicationOwner(token, signal)
      return result
    },
  }, owner.queryClient)
  const url = staticUrl ?? tokenQuery.data?.previewUrl ?? null
  const fontSheet = useQuery({
    queryKey: applicationKey(owner, "html-preview-fonts", fonts), enabled: mounted && fonts.length > 0,
    staleTime: Infinity, retry: false,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      assertApplicationOwner(token, signal)
      const css = await loadHtmlPreviewFonts(fonts, signal)
      assertApplicationOwner(token, signal)
      return css
    },
  }, owner.queryClient).data
  const refresh = () => {
    if (!isStaticFixture) setTokenAttempt(prev => typeof prev === "number" ? prev + 1 : crypto.randomUUID())
  }
  const ensureFresh = (inPane: boolean) => {
    if (!isStaticFixture) {
      const expiresAtMs = tokenQuery.data?.expiresAt ? Date.parse(tokenQuery.data.expiresAt) : NaN
      if (!Number.isFinite(expiresAtMs) || expiresAtMs - Date.now() < 60_000) {
        const next = inPane || typeof tokenAttempt === "string" ? crypto.randomUUID() : tokenAttempt + 1
        setTokenAttempt(next)
        return next
      }
    }
    return tokenAttempt
  }
  return { resolvedTheme, themeRevisionKey, fontSheet, url, refresh, ensureFresh, tokenError: !isStaticFixture && mounted && tokenQuery.isError }
}

function HtmlPaneDocument({ attachment, initialAttempt }: { attachment: FileAttachment & { id: string }; initialAttempt: string | number }) {
  const { resolvedTheme, themeRevisionKey, fontSheet, url, refresh, tokenError } = usePreviewSource(attachment, true, initialAttempt)
  return <HtmlPreviewFullscreenFrame name={attachment.name} url={url} tokenError={tokenError}
    onRetry={refresh} resolvedTheme={resolvedTheme} themeRevisionKey={themeRevisionKey} fontSheet={fontSheet} />
}

export function HtmlAttachmentPreview({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const lifecycle = useSelector(owner.lifecycle)
  return lifecycle.active ? <HtmlPreviewDocument key={`${owner.userId}:${lifecycle.generation}:${attachment.id}:${attachment.url}`} attachment={attachment} /> : null
}

function HtmlPreviewDocument({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const { onQuoteBlock } = useMessageBlockActions()
  const selectionQuoteHost = useMessageSelectionQuoteHost()
  const openPane = useOpenDesktopPane()
  const id = attachment.id
  const { height: naturalHeight, recordHeight } = useHtmlPreviewHeight(owner, id, attachment.url)
  const root = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [expanded, setExpanded] = usePersistedBlockExpanded(`html:${id}`, { defaultExpanded: true })
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const {
    attachRoot,
    container,
    renderedHeight,
    canScroll,
    canExpand,
    hovering,
    scrollFade,
    maskImage,
    dragging,
    scrollbarVisible,
    thumbHeight,
    thumbOffset,
    reportScrollMetrics,
    handleRootPointerEnter,
    handleRootPointerMove,
    handleRootPointerLeave,
    handleTrackPointerDown,
    handleThumbPointerDown,
  } = useHtmlPreviewViewport({ rootRef: root, frameRef: frame, naturalHeight, expanded })
  const mounted = useHtmlPreviewVisibility({ rootRef: root, container })
  const { resolvedTheme, themeRevisionKey, fontSheet, url, refresh, tokenError, ensureFresh } = usePreviewSource(attachment, mounted)
  const { attempt, status: bridgeStatus, themeApplied, frameColorScheme, handleFrameLoad, error: bridgeError, retry: retryBridge } = useHtmlPreviewBridge({
    mounted,
    frameUrl: url,
    frameRef: frame,
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    recordHeight,
    reportScrollMetrics,
    onSelectionChange: selectionQuoteHost?.reportIframeSelection,
    onSelectionClear: selectionQuoteHost?.clearIframeSelection,
  })
  const error = bridgeError || tokenError
  const status = error ? "error" : bridgeStatus
  const retry = () => {
    refresh()
    retryBridge()
  }
  const openFullscreen = () => {
    const initialAttempt = ensureFresh(!!openPane)
    if (openPane) {
      openPane({ key: `attachment:${id}`, title: attachment.name, icon: "html", body: <HtmlPaneDocument key={JSON.stringify([id, attachment.url, initialAttempt])} attachment={attachment} initialAttempt={initialAttempt} /> })
      return
    }
    setFullscreenOpen(true)
  }

  const isDarkTheme = resolvedTheme !== undefined
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark")
  const iframeColorScheme = frameColorScheme ?? (isDarkTheme ? "dark" : "light")
  const frameReadyToReveal = status === "ready" && themeApplied
  const showOverlayScrollbar = status === "ready" && canScroll
  const appliedScrollFade = status === "ready" ? scrollFade : "none"
  const appliedMaskImage = status === "ready" ? maskImage : undefined

  return (
    <div
      ref={attachRoot}
      role="group"
      aria-label={attachment.name}
      data-html-preview
      data-expanded={expanded ? "true" : undefined}
      data-testid={tid.htmlPreview(id)}
      data-html-preview-status={status}
      onPointerEnter={handleRootPointerEnter}
      onPointerMove={handleRootPointerMove}
      onPointerLeave={handleRootPointerLeave}
      className="group/block relative m-0 block w-full min-w-0 max-w-full overflow-clip rounded-none border-0 bg-transparent p-0 text-foreground"
      style={!mounted || (!url && !error) ? { height: renderedHeight } : undefined}
    >
      {status === "ready" && (
        <MessageBlockActionBar
          ariaLabel="HTML preview actions"
          visible={hovering || fullscreenOpen}
          className={showOverlayScrollbar ? "pr-3.5 z-30" : "z-30"}
        >
          {onQuoteBlock && (
            <MessageBlockActionButton
              label="Quote block"
              onClick={() => onQuoteBlock(buildHtmlPreviewBlockQuote(attachment.name))}
            >
              <Quote />
            </MessageBlockActionButton>
          )}
          {canExpand && (
            <MessageBlockActionButton
              label={expanded ? "Collapse preview" : "Expand preview"}
              pressed={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
            </MessageBlockActionButton>
          )}
          <MessageBlockActionButton
            label={openPane ? "Open in side panel" : "View fullscreen"}
            onClick={openFullscreen}
          >
            <Maximize2 />
          </MessageBlockActionButton>
        </MessageBlockActionBar>
      )}
      {status === "loading" && (
        <Skeleton
          role="status"
          aria-label="Loading preview"
          className="pointer-events-none absolute inset-0 flex animate-none items-center justify-center rounded-none text-muted-foreground"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        </Skeleton>
      )}
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
        >
          <span>Preview didn&apos;t finish loading.</span>
          <Button type="button" variant="outline" size="sm" onClick={retry}>
            Retry
          </Button>
        </div>
      )}
      {mounted && !error && url && <iframe
        key={attempt}
        ref={frame}
        title={attachment.name}
        data-testid={tid.htmlPreviewFrame(id)}
        data-scroll-fade={appliedScrollFade}
        src={url}
        sandbox={HTML_PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
        allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
        onLoad={handleFrameLoad}
        className={cn(
          "block w-full border-0 bg-transparent",
          !frameReadyToReveal && "pointer-events-none opacity-0",
        )}
        style={{
          height: renderedHeight,
          colorScheme: iframeColorScheme,
          maskImage: appliedMaskImage,
          WebkitMaskImage: appliedMaskImage,
          pointerEvents: dragging ? "none" : undefined,
        }}
      />}
      {showOverlayScrollbar && (
        <div
          aria-hidden="true"
          data-slot="html-preview-scrollbar"
          data-visible={scrollbarVisible ? "true" : "false"}
          onMouseDown={(event) => event.preventDefault()}
          onPointerDown={handleTrackPointerDown}
          className={cn(
            "absolute inset-y-0 right-0 z-20 flex w-2.5 touch-none select-none flex-col p-0.5 transition-opacity duration-150 ease-out motion-reduce:transition-none",
            scrollbarVisible ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
          )}
        >
          <div
            data-slot="html-preview-scrollbar-thumb"
            onPointerDown={handleThumbPointerDown}
            className="w-full shrink-0 rounded-full bg-foreground/20 transition-colors duration-150 ease-out hover:bg-foreground/35 active:bg-foreground/45 motion-reduce:transition-none"
            style={{
              height: thumbHeight,
              transform: `translate3d(0,${thumbOffset}px,0)`,
            }}
          />
        </div>
      )}
      <MessageBlockFullscreenModal
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        title={attachment.name}
        blockKind="html"
      >
        {fullscreenOpen && (
          <HtmlPreviewFullscreenFrame
            name={attachment.name}
            url={url}
            tokenError={tokenError}
            onRetry={retry}
            resolvedTheme={resolvedTheme}
            themeRevisionKey={themeRevisionKey}
            fontSheet={fontSheet}
          />
        )}
      </MessageBlockFullscreenModal>
    </div>
  )
}
