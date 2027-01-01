"use client"

import {
  community_messages_media_web_preview_actions,
} from "#paraglide/messages/community_messages_media_web_preview_actions"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_messages_block_collapse_preview } from "#paraglide/messages/community_messages_block_collapse_preview"
import { community_messages_block_expand_preview } from "#paraglide/messages/community_messages_block_expand_preview"
import { community_messages_block_open_side_panel } from "#paraglide/messages/community_messages_block_open_side_panel"
import { community_messages_block_view_fullscreen } from "#paraglide/messages/community_messages_block_view_fullscreen"
import { community_messages_html_preview_copy_failed } from "#paraglide/messages/community_messages_html_preview_copy_failed"
import { community_messages_html_preview_failed } from "#paraglide/messages/community_messages_html_preview_failed"
import { community_messages_html_preview_source_failed } from "#paraglide/messages/community_messages_html_preview_source_failed"
import { community_messages_html_preview_source_truncated } from "#paraglide/messages/community_messages_html_preview_source_truncated"
import { community_messages_html_preview_view_source } from "#paraglide/messages/community_messages_html_preview_view_source"
import { community_messages_preview_loading } from "#paraglide/messages/community_messages_preview_loading"
import { community_messages_quote_block } from "#paraglide/messages/community_messages_quote_block"
import { nav_download } from "#paraglide/messages/nav_download"
import { errors_lazy_target_html_preview } from "#paraglide/messages/errors_lazy_target_html_preview"
import { useQuery } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { useCallback, useMemo, useRef, useState } from "react"
import { preconnect } from "react-dom"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { Check, Copy, Download, LoaderCircle, Maximize2 } from "@/components/icons/lucide"
import { useThemeScope } from "@/lib/theme/theme-scope"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { copyTextToClipboard } from "@/lib/clipboard"
import { fileDownloadStatusText, useFileDownload } from "@/lib/file-download"
import { fetchAttachmentResponse } from "@/lib/file-save"
import { collectHtmlPreviewFonts, loadHtmlPreviewFonts } from "@/lib/community/media/html-preview-fonts"
import {
  applicationKey,
  assertApplicationOwner,
  captureApplicationOwner,
  invalidateApplicationAuthentication,
  useApplicationOwner,
} from "@/lib/application-owner"
import {
  buildHtmlPreviewSandboxUrl,
  canFallbackToWorkerHtmlPreview,
  clearHtmlPreviewSandboxUnavailable,
  fetchHtmlPreviewSource,
  fetchHtmlPreviewToken,
  forgetKnownLoadedHtmlPreviewUrl,
  HTML_PREVIEW_SANDBOX,
  HTML_PREVIEW_SOURCE_GC_TIME_MS,
  HTML_PREVIEW_TOKEN_GC_TIME_MS,
  HTML_PREVIEW_TOKEN_STALE_TIME_MS,
  isHtmlPreviewSandboxUnavailable,
  isKnownLoadedHtmlPreviewUrl,
  isStaticFixtureHtmlPreviewUrl,
  markHtmlPreviewSandboxUnavailable,
  markKnownLoadedHtmlPreviewUrl,
  readHtmlSourcePreview,
  resolveHtmlPreviewPreconnectOrigin,
  resolveHtmlPreviewSandboxOrigin,
  staticFixtureHtmlPreviewUrl,
  truncateHtmlSourcePreview,
} from "@/lib/community/media/html-preview-policy"
import {
  loadHtmlPreviewSource,
  readHtmlPreviewMemorySource,
} from "@/lib/community/media/html-preview-source-cache"
import {
  useHtmlPreviewBridge,
  type HtmlPreviewAnnotateBindings,
} from "@/hooks/community/use-html-preview-bridge"
import { useHtmlPreviewHeight } from "@/hooks/community/use-html-preview-height"
import {
  useHtmlPreviewViewport,
  useHtmlPreviewVisibility,
  type HtmlPreviewScrollMetrics,
} from "@/hooks/community/use-html-preview-viewport"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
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
import { useCopyFeedback } from "@/hooks/community/use-copy-feedback"
import { useConversationPresentation } from "@/contexts/view-activity"

const MAX_FULLSCREEN_HTML_PREVIEW_HEIGHT = 20_000
const MIN_FULLSCREEN_HTML_PREVIEW_HEIGHT = 80
const FULLSCREEN_GROWTH_LOOP_WINDOW_MS = 250
const FULLSCREEN_MAX_CONSECUTIVE_GROWTHS = 4

function HtmlSourceView({
  attachment,
  initialSource,
  modal,
}: {
  attachment: FileAttachment & { id: string }
  initialSource?: string | null
  modal?: { open: boolean; onOpenChange: (open: boolean) => void }
}) {
  const owner = useApplicationOwner()
  const download = useFileDownload(attachment)
  const { copyState, runCopy } = useCopyFeedback(`html-source:${attachment.id}:${attachment.url}`)
  const initialPreview = useMemo(
    () => (initialSource ? truncateHtmlSourcePreview(initialSource) : undefined),
    [initialSource],
  )
  const sourceQuery = useQuery({
    queryKey: applicationKey(owner, "html-preview-raw-source", attachment.id, attachment.url),
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    initialData: initialPreview,
    queryFn: async ({ signal }) => {
      const token = captureApplicationOwner(owner)
      const assert = () => assertApplicationOwner(token, signal)
      assert()
      const res = await fetchAttachmentResponse(attachment.url, {
        signal,
        assertActive: assert,
        authenticationAccount: owner.userId,
        onUnauthorized: () => invalidateApplicationAuthentication(token, signal),
      })
      assert()
      if (!res.ok) throw new Error(`Failed to fetch HTML source (${res.status})`)
      const preview = await readHtmlSourcePreview(res, signal)
      assert()
      return preview
    },
  }, owner.queryClient)

  const preview = sourceQuery.data
  const downloading = download.state.status === "downloading"
  const downloadLabel = downloading
    ? common_action_cancel()
    : (fileDownloadStatusText(download.state) ?? nav_download())
  const copyLabel = copyState === "copied"
    ? common_state_copied()
    : copyState === "failed"
      ? community_messages_html_preview_copy_failed()
      : common_action_copy()
  const actions = (
    <>
      {preview && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void runCopy(() => copyTextToClipboard(preview.text))}
        >
          {copyState === "copied" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          <span>{copyLabel}</span>
        </Button>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => downloading ? download.cancel() : void download.start()}
      >
        {downloading
          ? <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          : <Download className="size-3.5" />}
        <span>{downloadLabel}</span>
      </Button>
    </>
  )
  const loading = preview === undefined && (sourceQuery.isPending || sourceQuery.isFetching)
  const content = (
    <div className={cn("flex size-full min-h-0 flex-1 flex-col overflow-hidden bg-background", modal && "pt-20")}>
      {!modal && (
        <div className="flex shrink-0 items-center justify-end gap-2 px-3 py-2">
          {actions}
        </div>
      )}
      {loading ? (
        <div role="status" className="flex flex-1 items-center justify-center p-4 text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        </div>
      ) : sourceQuery.isError ? (
        <HtmlPreviewErrorState
          message={community_messages_html_preview_source_failed()}
          onRetry={() => void sourceQuery.refetch()}
        />
      ) : (
        <>
          {preview?.truncated && (
            <p role="status" className="shrink-0 bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
              {community_messages_html_preview_source_truncated()}
            </p>
          )}
          <ScrollArea orientation="both" className="min-h-0 flex-1 bg-background font-mono text-xs leading-relaxed">
            <pre className="p-4 whitespace-pre select-text text-foreground">{preview?.text}</pre>
          </ScrollArea>
        </>
      )}
    </div>
  )

  if (modal) {
    return (
      <MessageBlockFullscreenModal
        open={modal.open}
        onOpenChange={modal.onOpenChange}
        title={attachment.name}
        blockKind="code"
        toolbarControls={actions}
      >
        {content}
      </MessageBlockFullscreenModal>
    )
  }
  return content
}

function openHtmlSourcePane(
  openPane: NonNullable<ReturnType<typeof useOpenDesktopPane>>,
  attachment: FileAttachment & { id: string },
  initialSource?: string | null,
) {
  openPane({
    key: `attachment:${attachment.id}:source`,
    title: attachment.name,
    icon: "code",
    body: <HtmlSourceView attachment={attachment} initialSource={initialSource} />,
  })
}

function HtmlPreviewErrorState({
  message,
  onRetry,
  onViewSource,
  inline,
}: {
  message?: string
  onRetry: () => void
  onViewSource?: () => void
  inline?: boolean
}) {
  return (
    <div
      role="alert"
      className={cn(
        inline
          ? "mx-1 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 "
            + "bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
          : "flex size-full flex-wrap items-center justify-center gap-3 p-4 text-sm text-muted-foreground",
      )}
    >
      <span>{message ?? community_messages_html_preview_failed()}</span>
      <div className="flex items-center gap-2">
        {onViewSource && (
          <Button type="button" variant="ghost" size="sm" onClick={onViewSource}>
            {community_messages_html_preview_view_source()}
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          {common_action_retry()}
        </Button>
      </div>
    </div>
  )
}

type PreviewSource = ReturnType<typeof usePreviewSource>

function HtmlPreviewFullscreenFrame({
  name,
  source,
  onRetry,
  onReadyChange,
  annotate,
  onViewSource,
}: {
  name: string
  source: PreviewSource
  onRetry: () => void
  onReadyChange?: (ready: boolean) => void
  annotate?: HtmlPreviewAnnotateBindings
  onViewSource?: () => void
}) {
  const {
    url,
    sandboxMode,
    renderHtml,
    warmSource,
    workerFallbackAllowed,
    fallbackToToken,
    tokenError,
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
  } = source
  const owner = useApplicationOwner()
  const selectionQuoteHost = useMessageSelectionQuoteHost()
  const frameRef = useRef<HTMLIFrameElement>(null)
  const [heightEpoch, setHeightEpoch] = useState(0)
  const [heightState, setHeightState] = useState<{ key: string; height: number | null }>({ key: "", height: null })
  const growthGuardRef = useRef({ key: "", width: 0, height: 0, lastGrowAt: 0, streak: 0 })
  const heightKey = `${heightEpoch}:${url ?? ""}`
  const knownLoadedUrl = sandboxMode ? null : url
  const warm = sandboxMode ? warmSource : isKnownLoadedHtmlPreviewUrl(owner.queryClient, url)
  const applyMeasuredHeight = (rawHeight: number, key: string) => {
    const next = Math.max(
      MIN_FULLSCREEN_HTML_PREVIEW_HEIGHT,
      Math.min(MAX_FULLSCREEN_HTML_PREVIEW_HEIGHT, Math.ceil(rawHeight)),
    )
    const width = frameRef.current?.clientWidth ?? 0
    const now = typeof performance !== "undefined" ? performance.now() : Date.now()
    const guard = growthGuardRef.current
    if (guard.key !== key || Math.abs(guard.width - width) > 1) {
      guard.key = key
      guard.width = width
      guard.height = next
      guard.lastGrowAt = 0
      guard.streak = 0
    } else if (next > guard.height) {
      if (guard.lastGrowAt > 0 && now - guard.lastGrowAt < FULLSCREEN_GROWTH_LOOP_WINDOW_MS) {
        guard.streak += 1
        if (guard.streak > FULLSCREEN_MAX_CONSECUTIVE_GROWTHS) return
      } else {
        guard.streak = 1
      }
      guard.height = next
      guard.lastGrowAt = now
    } else if (next < guard.height) {
      guard.height = next
      guard.lastGrowAt = 0
      guard.streak = 0
    }
    setHeightState((prev) => (prev.key === key && prev.height === next ? prev : { key, height: next }))
  }
  const recordFullscreenHeight = (height: number, naturalHeight?: number) => {
    applyMeasuredHeight(naturalHeight ?? height, heightKey)
  }
  const reportFullscreenScroll = (metrics: HtmlPreviewScrollMetrics) => {
    const currentHeight = growthGuardRef.current.key === heightKey ? growthGuardRef.current.height : 0
    if (metrics.scrollHeight > metrics.clientHeight + 2 && metrics.scrollHeight > currentHeight) {
      applyMeasuredHeight(metrics.scrollHeight, heightKey)
    }
  }
  const {
    attempt,
    status: bridgeStatus,
    showLoadingSpinner,
    themeApplied,
    frameColorScheme,
    handleFrameLoad,
    error: bridgeError,
    retry: retryBridge,
  } = useHtmlPreviewBridge({
    mounted: true,
    frameUrl: url,
    frameRef,
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    warm,
    sandboxMode,
    renderHtml,
    onSandboxUnavailable: workerFallbackAllowed ? fallbackToToken : undefined,
    recordHeight: recordFullscreenHeight,
    reportScrollMetrics: reportFullscreenScroll,
    onReady: () => {
      markKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl)
      onReadyChange?.(true)
    },
    onError: () => {
      forgetKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl)
      onReadyChange?.(false)
    },
    onSelectionChange: annotate?.annotating ? undefined : selectionQuoteHost?.reportIframeSelection,
    onSelectionClear: selectionQuoteHost?.clearIframeSelection,
    ...annotate,
  })
  const frameKey = `${attempt}:${url ?? ""}`
  const contentHeight = heightState.key === heightKey ? heightState.height : null
  const error = bridgeError || tokenError
  const status = error ? "error" : bridgeStatus
  const retry = () => {
    forgetKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl)
    onReadyChange?.(false)
    setHeightEpoch((prev) => prev + 1)
    onRetry()
    retryBridge()
  }
  const isDarkTheme = resolvedTheme !== undefined
    ? resolvedTheme === "dark"
    : typeof document !== "undefined" && document.documentElement.classList.contains("dark")
  const iframeColorScheme = frameColorScheme ?? (isDarkTheme ? "dark" : "light")
  const frameReadyToReveal = status === "ready" && themeApplied

  return (
    <div
      data-sidepane-quote-body="html"
      className="relative flex size-full min-h-0 flex-1 flex-col overflow-hidden bg-transparent"
    >
      {showLoadingSpinner && !error && (
        <div
          role="status"
          aria-label={community_messages_preview_loading()}
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center text-muted-foreground"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        </div>
      )}
      {error ? (
        <HtmlPreviewErrorState onRetry={retry} onViewSource={onViewSource} />
      ) : url ? (
        <ScrollArea
          className="size-full min-h-0 flex-1 bg-transparent"
          viewportClassName="overscroll-y-contain [-webkit-overflow-scrolling:touch]"
          contentClassName="flex min-h-full w-full flex-col bg-transparent"
        >
          <iframe
            key={frameKey}
            ref={frameRef}
            title={name}
            src={url}
            sandbox={HTML_PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'"
            onLoad={handleFrameLoad}
            className={cn(
              "block w-full shrink-0 grow border-0 bg-transparent",
              !frameReadyToReveal && "pointer-events-none opacity-0",
            )}
            style={{
              height: contentHeight !== null ? contentHeight : undefined,
              colorScheme: iframeColorScheme,
            }}
          />
        </ScrollArea>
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
  const workerFallbackAllowed = isStaticFixture || canFallbackToWorkerHtmlPreview(attachment.sizeBytes)
  const sandboxOrigin = isStaticFixture ? null : resolveHtmlPreviewSandboxOrigin()
  const sandboxUrl = isStaticFixture ? null : buildHtmlPreviewSandboxUrl(attachment.url)
  const [sandboxFallback, setSandboxFallback] = useState(
    () => workerFallbackAllowed && Boolean(sandboxOrigin && isHtmlPreviewSandboxUnavailable(sandboxOrigin)),
  )
  const useSandbox = Boolean(sandboxUrl)
    && (!workerFallbackAllowed || (!sandboxFallback && !isHtmlPreviewSandboxUnavailable(sandboxOrigin)))
  const [tokenAttempt, setTokenAttempt] = useState(initialAttempt)
  const preconnectOrigin = useMemo(
    () => (isStaticFixture ? null : resolveHtmlPreviewPreconnectOrigin()),
    [isStaticFixture],
  )
  if (mounted && preconnectOrigin) {
    preconnect(preconnectOrigin)
  }
  const memorySource = !isStaticFixture && useSandbox
    ? readHtmlPreviewMemorySource(owner.queryClient, id)
    : undefined
  const sourceQuery = useQuery({
    queryKey: applicationKey(owner, "html-preview-source", id, attachment.url),
    enabled: mounted && useSandbox,
    staleTime: Infinity,
    gcTime: workerFallbackAllowed ? HTML_PREVIEW_SOURCE_GC_TIME_MS : 0,
    retry: false,
    initialData: memorySource,
    queryFn: ({ signal }) => {
      const token = captureApplicationOwner(owner)
      return loadHtmlPreviewSource(
        owner.queryClient,
        owner.userId,
        id,
        attachment.url,
        () => fetchHtmlPreviewSource(attachment.url, signal),
        () => assertApplicationOwner(token, signal),
      )
    },
  }, owner.queryClient)
  const tokenQuery = useQuery({
    queryKey: applicationKey(owner, "html-preview-token", id, attachment.url, appVersion, tokenAttempt),
    enabled: mounted && !isStaticFixture && !useSandbox && workerFallbackAllowed,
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
  const url = staticUrl ?? (useSandbox ? sandboxUrl : tokenQuery.data?.previewUrl ?? null)
  const renderHtml = useSandbox ? (sourceQuery.data ?? null) : null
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
  const fallbackToToken = useCallback(() => {
    markHtmlPreviewSandboxUnavailable(sandboxOrigin)
    setSandboxFallback(true)
  }, [sandboxOrigin])
  const refresh = () => {
    if (isStaticFixture) return
    if (sandboxUrl && workerFallbackAllowed && (sandboxFallback || isHtmlPreviewSandboxUnavailable(sandboxOrigin))) {
      clearHtmlPreviewSandboxUnavailable(sandboxOrigin)
      setSandboxFallback(false)
      if (sourceQuery.isError) void sourceQuery.refetch()
      return
    }
    if (useSandbox) {
      void sourceQuery.refetch()
      return
    }
    if (!workerFallbackAllowed) return
    setTokenAttempt(prev => typeof prev === "number" ? prev + 1 : crypto.randomUUID())
  }
  const ensureFresh = (inPane: boolean) => {
    if (!isStaticFixture && !useSandbox && workerFallbackAllowed) {
      const expiresAtMs = tokenQuery.data?.expiresAt ? Date.parse(tokenQuery.data.expiresAt) : NaN
      if (!Number.isFinite(expiresAtMs) || expiresAtMs - Date.now() < 60_000) {
        const next = inPane || typeof tokenAttempt === "string" ? crypto.randomUUID() : tokenAttempt + 1
        setTokenAttempt(next)
        return next
      }
    }
    return tokenAttempt
  }
  const tokenError = !isStaticFixture && mounted
    && (useSandbox ? sourceQuery.isError : (!workerFallbackAllowed || tokenQuery.isError))
  return {
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    url,
    sandboxMode: useSandbox,
    renderHtml,
    warmSource: Boolean(memorySource),
    workerFallbackAllowed,
    fallbackToToken,
    refresh,
    ensureFresh,
    tokenError,
  }
}

const LazyAnnotateSidepanelShell = createPreloadableLazy(
  () => import("./annotate-sidepanel-shell").then((mod) => mod.AnnotateSidepanelShell),
  undefined,
  { stage: "HTML preview", displayLabel: errors_lazy_target_html_preview },
).Component

function HtmlPaneDocument({
  attachment,
  initialAttempt,
  openPane,
  sourceMessageId = null,
  sourceMessageSeq = null,
  sourceChannelId = null,
}: {
  attachment: FileAttachment & { id: string }
  initialAttempt: string | number
  openPane: NonNullable<ReturnType<typeof useOpenDesktopPane>>
  sourceMessageId?: string | null
  sourceMessageSeq?: number | null
  sourceChannelId?: string | null
}) {
  const src = usePreviewSource(attachment, true, initialAttempt)
  const [readyUrl, setReadyUrl] = useState<string | null>(null)
  return (
    <LazyAnnotateSidepanelShell
      targetRef={`attachment:${attachment.id}`} telemetrySurface="html_sidepanel" resetKey={src.url}
      canAnnotate={Boolean(src.url && readyUrl === src.url && !src.tokenError)}
      sourceMessageId={sourceMessageId} sourceMessageSeq={sourceMessageSeq} sourceChannelId={sourceChannelId}
    >
      {(bindings) => (
        <HtmlPreviewFullscreenFrame
          name={attachment.name} source={src} onRetry={src.refresh}
          onReadyChange={(ready) => setReadyUrl(ready ? src.url : null)} annotate={bindings}
          onViewSource={() => openHtmlSourcePane(openPane, attachment, src.renderHtml)}
        />
      )}
    </LazyAnnotateSidepanelShell>
  )
}

export function HtmlAttachmentPreview({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const lifecycle = useSelector(owner.lifecycle)
  return lifecycle.active ? <HtmlPreviewDocument key={`${owner.userId}:${lifecycle.generation}:${attachment.id}:${attachment.url}`} attachment={attachment} /> : null
}

function HtmlPreviewDocument({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const { onQuoteBlock, messageId, messageSeq, channelId, authorId, authorName } = useMessageBlockActions()
  const selectionQuoteHost = useMessageSelectionQuoteHost()
  const openPane = useOpenDesktopPane()
  const id = attachment.id
  const { height: naturalHeight, recordHeight } = useHtmlPreviewHeight(owner, id, attachment.url)
  const root = useRef<HTMLDivElement>(null)
  const frame = useRef<HTMLIFrameElement>(null)
  const [expanded, setExpanded] = usePersistedBlockExpanded(`html:${id}`, { defaultExpanded: true })
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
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
  const presented = useConversationPresentation()
  const mounted = useHtmlPreviewVisibility({ rootRef: root, container, presented })
  const source = usePreviewSource(attachment, mounted)
  const {
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    url,
    sandboxMode,
    renderHtml,
    warmSource,
    workerFallbackAllowed,
    fallbackToToken,
    refresh,
    tokenError,
    ensureFresh,
  } = source
  const knownLoadedUrl = sandboxMode ? null : url
  const warm = sandboxMode ? warmSource : isKnownLoadedHtmlPreviewUrl(owner.queryClient, url)
  const {
    attempt,
    status: bridgeStatus,
    showLoadingSpinner,
    themeApplied,
    frameColorScheme,
    handleFrameLoad,
    error: bridgeError,
    retry: retryBridge,
  } = useHtmlPreviewBridge({
    mounted,
    frameUrl: url,
    frameRef: frame,
    resolvedTheme,
    themeRevisionKey,
    fontSheet,
    warm,
    sandboxMode,
    renderHtml,
    onSandboxUnavailable: workerFallbackAllowed ? fallbackToToken : undefined,
    recordHeight,
    reportScrollMetrics,
    onReady: () => markKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl),
    onError: () => forgetKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl),
    onSelectionChange: selectionQuoteHost?.reportIframeSelection,
    onSelectionClear: selectionQuoteHost?.clearIframeSelection,
  })
  const error = bridgeError || tokenError
  const status = error ? "error" : bridgeStatus
  const retry = () => {
    forgetKnownLoadedHtmlPreviewUrl(owner.queryClient, knownLoadedUrl)
    refresh()
    retryBridge()
  }
  const openSource = attachment.url.trim()
    ? () => {
        setFullscreenOpen(false)
        if (openPane) {
          openHtmlSourcePane(openPane, attachment, renderHtml)
          return
        }
        setSourceOpen(true)
      }
    : undefined
  const openFullscreen = () => {
    const initialAttempt = ensureFresh(!!openPane)
    if (openPane) {
      const sourceChannelId = channelId
        ?? root.current?.closest<HTMLElement>("[data-channel-id]")?.getAttribute("data-channel-id") ?? null
      openPane({
        key: `attachment:${id}`,
        title: attachment.name,
        icon: "html",
        quoteSource: {
          messageId: messageId ?? null,
          messageSeq: messageSeq ?? null,
          channelId: sourceChannelId,
          authorId: authorId ?? null,
          authorName: authorName ?? null,
        },
        body: (
          <HtmlPaneDocument
            key={JSON.stringify([id, attachment.url, initialAttempt])}
            attachment={attachment} initialAttempt={initialAttempt} openPane={openPane}
            sourceMessageId={messageId ?? null} sourceMessageSeq={messageSeq ?? null}
            sourceChannelId={sourceChannelId}
          />
        ),
      })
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
      data-base-ui-swipe-ignore="x"
      data-expanded={expanded ? "true" : undefined}
      data-testid={tid.htmlPreview(id)}
      data-html-preview-status={status}
      onPointerEnter={handleRootPointerEnter}
      onPointerMove={handleRootPointerMove}
      onPointerLeave={handleRootPointerLeave}
      className={cn(
        "group/block relative -mx-1 my-2 block w-[calc(100%+0.5rem)] min-w-0 max-w-none",
        "overflow-clip rounded-none border-0 bg-transparent p-0 text-foreground",
      )}
      style={!mounted || (!url && !error) ? { height: renderedHeight } : undefined}
    >
      {status === "ready" && (
        <MessageBlockActionBar
          ariaLabel={community_messages_media_web_preview_actions()}
          visible={hovering || fullscreenOpen}
          className={showOverlayScrollbar ? "pr-3.5 z-30" : "z-30"}
        >
          {onQuoteBlock && (
            <MessageBlockActionButton
              label={community_messages_quote_block()}
              onClick={() => onQuoteBlock(buildHtmlPreviewBlockQuote(attachment.name))}
            >
              <Quote />
            </MessageBlockActionButton>
          )}
          {canExpand && (
            <MessageBlockActionButton
              label={
                expanded
                  ? community_messages_block_collapse_preview()
                  : community_messages_block_expand_preview()
              }
              pressed={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
            </MessageBlockActionButton>
          )}
          <MessageBlockActionButton
            label={
              openPane
                ? community_messages_block_open_side_panel()
                : community_messages_block_view_fullscreen()
            }
            onClick={openFullscreen}
          >
            <Maximize2 />
          </MessageBlockActionButton>
        </MessageBlockActionBar>
      )}
      {showLoadingSpinner && !error && (
        <Skeleton
          role="status"
          aria-label={community_messages_preview_loading()}
          className={cn(
            "pointer-events-none absolute inset-y-0 inset-x-1 flex animate-none items-center justify-center",
            "rounded-none text-muted-foreground",
          )}
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
        </Skeleton>
      )}
      {error && <HtmlPreviewErrorState inline onRetry={retry} onViewSource={openSource} />}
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
            source={source}
            onRetry={retry}
            onViewSource={openSource}
          />
        )}
      </MessageBlockFullscreenModal>
      {sourceOpen && (
        <HtmlSourceView
          attachment={attachment}
          initialSource={renderHtml}
          modal={{ open: sourceOpen, onOpenChange: setSourceOpen }}
        />
      )}
    </div>
  )
}
