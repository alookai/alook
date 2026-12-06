"use client"

import { useQuery } from "@tanstack/react-query"
import { useSelector } from "@tanstack/react-store"
import { useMemo, useRef, useState } from "react"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { LoaderCircle, Maximize2, Shield } from "@/components/icons/lucide";
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { collectHtmlPreviewFonts, loadHtmlPreviewFonts } from "@/lib/community/html-preview-fonts"
import { applicationKey, assertApplicationOwner, captureApplicationOwner, useApplicationOwner } from "@/lib/application-owner"
import { HTML_PREVIEW_SANDBOX } from "@/lib/community/html-preview-policy"
import { useHtmlPreviewHeight } from "@/hooks/community/use-html-preview-height"
import { useHtmlPreviewBridge, useHtmlPreviewViewport, useHtmlPreviewVisibility } from "@/hooks/community/use-html-preview-viewport"
import { usePersistedBlockExpanded } from "@/hooks/community/use-message-block-actions"
import { buildHtmlPreviewBlockQuote } from "@/lib/community/message-selection-quote"
import type { FileAttachment } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  useMessageBlockActions,
} from "./message-block-action-bar"
import { MessageBlockFullscreenModal } from "./message-block-fullscreen-modal"

const noopHeight = () => {}
const noopMetrics = () => {}

function HtmlPreviewFullscreenFrame({
  name,
  url,
  resolvedTheme,
  fontSheet,
}: {
  name: string
  url: string
  resolvedTheme: string | undefined
  fontSheet: string | undefined
}) {
  const frameRef = useRef<HTMLIFrameElement>(null)
  const { attempt, status, themeApplied, frameColorScheme, handleFrameLoad, error, retry } = useHtmlPreviewBridge({
    mounted: true,
    frameRef,
    resolvedTheme,
    fontSheet,
    recordHeight: noopHeight,
    reportScrollMetrics: noopMetrics,
  })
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
      ) : (
        <iframe
          key={attempt}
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
      )}
    </div>
  )
}

export function HtmlAttachmentPreview({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const lifecycle = useSelector(owner.lifecycle)
  return lifecycle.active ? <HtmlPreviewDocument key={`${owner.userId}:${lifecycle.generation}:${attachment.id}:${attachment.url}`} attachment={attachment} /> : null
}

function HtmlPreviewDocument({ attachment }: { attachment: FileAttachment & { id: string } }) {
  const owner = useApplicationOwner()
  const { onQuoteBlock } = useMessageBlockActions()
  const { resolvedTheme } = useTheme()
  const fonts = useMemo(() => typeof document === "undefined" ? [] : collectHtmlPreviewFonts(document,
    getComputedStyle(document.documentElement).getPropertyValue("--font-dm-sans") + "," + getComputedStyle(document.documentElement).getPropertyValue("--font-dm-mono")), [])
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
  const { attempt, status, themeApplied, frameColorScheme, handleFrameLoad, error, retry } = useHtmlPreviewBridge({
    mounted,
    frameRef: frame,
    resolvedTheme,
    fontSheet,
    recordHeight,
    reportScrollMetrics,
  })
  const url = `${attachment.url}?preview=html&v=${encodeURIComponent(process.env.NEXT_PUBLIC_APP_VERSION ?? "")}`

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
      style={!mounted ? { height: renderedHeight } : undefined}
    >
      {status === "ready" && (
        <MessageBlockActionBar
          ariaLabel="HTML preview actions"
          visible={hovering || fullscreenOpen}
          className={showOverlayScrollbar ? "pr-3.5 z-30" : "z-30"}
        >
          <span
            data-slot="sandbox-trust-badge"
            title="Rendered in an isolated sandboxed iframe"
            className="inline-flex select-none items-center gap-1 px-1.5 text-xs text-muted-foreground"
          >
            <Shield className="size-3 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">Sandboxed</span>
          </span>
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
            label="View fullscreen"
            onClick={() => setFullscreenOpen(true)}
          >
            <Maximize2 />
          </MessageBlockActionButton>
        </MessageBlockActionBar>
      )}
      {status === "loading" && <div role="status" aria-label="Loading preview" className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground">
        <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
      </div>}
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
      {mounted && !error && <iframe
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
        toolbarControls={(
          <span
            data-slot="sandbox-trust-badge"
            title="Rendered in an isolated sandboxed iframe"
            className="inline-flex select-none items-center gap-1 px-2 text-xs text-muted-foreground"
          >
            <Shield className="size-3 shrink-0" aria-hidden="true" />
            <span>Sandboxed</span>
          </span>
        )}
      >
        <HtmlPreviewFullscreenFrame
          name={attachment.name}
          url={url}
          resolvedTheme={resolvedTheme}
          fontSheet={fontSheet}
        />
      </MessageBlockFullscreenModal>
    </div>
  )
}
