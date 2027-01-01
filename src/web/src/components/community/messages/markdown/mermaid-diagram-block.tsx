"use client"

import { errors_lazy_target_diagram_viewer } from "#paraglide/messages/errors_lazy_target_diagram_viewer"
import * as m from "#paraglide/messages"
import { useMemo, useRef, useState, type ReactNode } from "react"
import type { DiagramPlugin } from "streamdown/core"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { Check, Copy, Maximize2 } from "@/components/icons/lucide"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import {
  useBlockVerticalOverflow,
  useCopyFeedback,
  useDiagramZoom,
  useMermaidDiagram,
  usePersistedBlockExpanded,
  type MermaidTelemetrySurface,
} from "@/hooks/community/use-message-block-actions"
import { createPreloadableLazy, createPreloadableResource } from "@/lib/preloadable-lazy"
import { cn } from "@/lib/utils"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  renderMermaidZoomButtons,
} from "./message-block-action-bar"
import styles from "./mermaid-diagram-block.module.css"

const MERMAID_COLLAPSED_MAX_HEIGHT_PX = 384

const mermaidFullscreenModalLazy = createPreloadableLazy(
  () => import("./message-block-fullscreen-modal").then((mod) => mod.MessageBlockFullscreenModal),
  undefined,
  { stage: "diagram viewer", displayLabel: errors_lazy_target_diagram_viewer },
)
const LazyMermaidFullscreenModal = mermaidFullscreenModalLazy.Component

const defaultMermaidPluginResource = createPreloadableResource(
  () => import("@/lib/streamdown-plugins").then((mod) => ({ plugin: mod.mermaid })),
  "mermaid",
)

function MermaidZoomCanvas({
  svg,
  zoom,
  onBackdropClick,
}: {
  svg: string
  zoom: ReturnType<typeof useDiagramZoom>
  onBackdropClick?: () => void
}) {
  const markup = useMemo(() => ({ __html: svg }), [svg])
  return (
    <div
      role="region"
      tabIndex={0}
      draggable={false}
      data-zoom-scale={zoom.view.scale}
      data-dragging={zoom.isDragging ? "true" : undefined}
      aria-label={m.community_messages_diagram_canvas_aria()}
      className="relative flex size-full min-h-0 flex-1 cursor-grab items-center justify-center overflow-hidden p-6 select-none active:cursor-grabbing"
      style={{ touchAction: "none" }}
      onDragStart={(event) => event.preventDefault()}
      onClick={onBackdropClick ? (event) => {
        if (zoom.consumeDragSuppression()) return
        if (event.target === event.currentTarget) {
          zoom.reset()
          onBackdropClick()
        }
      } : undefined}
      {...zoom.handlers}
    >
      <div
        role="img"
        aria-label={m.community_messages_diagram_label()}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        className={cn(
          styles.surface,
          "flex max-h-full max-w-full items-center justify-center motion-reduce:transition-none [&_svg]:pointer-events-none [&_svg]:max-h-full [&_svg]:max-w-full [&_svg]:select-none [-webkit-user-drag:none]",
          zoom.isDragging ? "transition-none" : "transition-transform duration-100 ease-out",
        )}
        style={{ transform: `translate3d(${zoom.view.x}px, ${zoom.view.y}px, 0) scale(${zoom.view.scale})` }}
        dangerouslySetInnerHTML={markup}
      />
    </div>
  )
}

function MermaidFullscreenCanvas({
  svg,
  open,
  onOpenChange,
}: {
  svg: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const zoom = useDiagramZoom()
  return (
    <LazyMermaidFullscreenModal
      loadControl={{ active: open }}
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) zoom.reset()
        onOpenChange(nextOpen)
      }}
      title={m.community_messages_diagram_label()}
      blockKind="mermaid"
      toolbarLabel={m.community_messages_diagram_controls_aria()}
      data-streamdown="mermaid-fullscreen"
      toolbarControls={renderMermaidZoomButtons({ zoom, size: "icon", className: "size-10 sm:size-8" })}
    >
      <MermaidZoomCanvas svg={svg} zoom={zoom} onBackdropClick={() => onOpenChange(false)} />
    </LazyMermaidFullscreenModal>
  )
}

function MermaidPaneView({ svg }: { svg: string }) {
  const zoom = useDiagramZoom()
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  return (
    <div data-streamdown="mermaid-side-panel" className="relative flex size-full min-h-0 flex-1 flex-col bg-background">
      <div
        role="toolbar"
        aria-label={m.community_messages_diagram_controls_aria()}
        className="absolute top-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-foreground shadow-sm"
      >
        {renderMermaidZoomButtons({ zoom, size: "icon-sm", className: "size-8", iconClassName: "size-4" })}
        <IconButton
          variant="ghost"
          size="icon-sm"
          className="size-8"
          tooltip={m.community_messages_block_expand_fullscreen()}
          onClick={() => setFullscreenOpen(true)}
        >
          <Maximize2 className="size-4" />
        </IconButton>
      </div>
      <MermaidZoomCanvas svg={svg} zoom={zoom} />
      {fullscreenOpen && <MermaidFullscreenCanvas svg={svg} open onOpenChange={setFullscreenOpen} />}
    </div>
  )
}

export interface MermaidDiagramBlockProps {
  chart: string
  restoredChart?: string
  plugin?: DiagramPlugin
  storageKey?: string | null
  surface?: MermaidTelemetrySurface
  showActions?: boolean
  compact?: boolean
  onQuoteBlock?: () => void
  canOpenSidePane?: boolean
  onOpenSidePane?: (paneBody: ReactNode, anchorEl: HTMLElement | null) => void
}

export function MermaidDiagramBlock({
  chart,
  restoredChart,
  plugin: pluginProp,
  storageKey = null,
  surface = "chat",
  showActions = false,
  compact = false,
  onQuoteBlock,
  canOpenSidePane = false,
  onOpenSidePane,
}: MermaidDiagramBlockProps) {
  const sourceChart = restoredChart ?? chart
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const shareMode = useIsShareImage()
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey, { defaultExpanded: true })
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()

  const needsDefaultPlugin = pluginProp === undefined
  const {
    value: defaultPluginBox,
    phase: defaultPluginPhase,
    retry: retryDefaultPlugin,
  } = defaultMermaidPluginResource.useResource(needsDefaultPlugin)
  const resolvedPlugin = pluginProp ?? defaultPluginBox?.plugin
  const pluginPending = needsDefaultPlugin && !resolvedPlugin && defaultPluginPhase !== "failed"

  const { svg, error, loading, retry } = useMermaidDiagram(resolvedPlugin, chart, shareMode, {
    telemetrySurface: surface,
    pluginPending,
  })
  const hasOverflow = useBlockVerticalOverflow(
    viewportRef,
    effectiveExpanded,
    undefined,
    svg ?? sourceChart,
    MERMAID_COLLAPSED_MAX_HEIGHT_PX,
  )
  const markup = useMemo(() => (svg ? { __html: svg } : null), [svg])

  const handleRetry = () => {
    if (needsDefaultPlugin && !resolvedPlugin) {
      retryDefaultPlugin()
    } else {
      retry()
    }
  }

  return (
    <div
      data-streamdown="mermaid-block"
      data-mermaid-surface={surface}
      data-expanded={effectiveExpanded ? "true" : undefined}
      className={cn(
        "group/block relative flex w-full flex-col overflow-clip border border-border bg-background",
        compact ? "my-3 rounded-lg bg-card/70" : surface === "doc" ? "my-5 rounded-xl bg-card" : "my-2 rounded-md",
      )}
    >
      <MessageBlockActionBar
        placement="header"
        forceEnabled={showActions}
        leading={<span className="font-mono">{m.community_messages_diagram_label()}</span>}
        ariaLabel={m.community_messages_markdown_diagram_actions_aria()}
        data-streamdown="mermaid-block-actions"
        visible={copied || showActions}
        className="border-b border-border/60 bg-muted/35 px-3 pb-0"
      >
        {onQuoteBlock && (
          <MessageBlockActionButton
            label={m.community_messages_quote_block()}
            onClick={onQuoteBlock}
          >
            <Quote />
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={copied ? m.common_state_copied() : m.community_messages_block_copy_diagram()}
          onClick={() => void copyText(sourceChart)}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {hasOverflow && (
          <MessageBlockActionButton
            label={
              expanded
                ? m.community_messages_block_collapse_diagram()
                : m.community_messages_block_expand_diagram()
            }
            pressed={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={
            canOpenSidePane
              ? m.community_messages_block_open_side_panel()
              : m.community_messages_block_view_fullscreen()
          }
          disabled={!svg}
          onClick={() => {
            if (canOpenSidePane && onOpenSidePane && svg) {
              onOpenSidePane(<MermaidPaneView svg={svg} />, viewportRef.current)
            } else {
              setFullscreenOpen(true)
            }
          }}
        >
          <Maximize2 />
        </MessageBlockActionButton>
      </MessageBlockActionBar>

      <ScrollArea
        orientation="both"
        viewportRef={viewportRef}
        viewportProps={{ "data-streamdown": "mermaid" }}
        viewportClassName={cn(
          "w-full",
          compact ? "p-3" : "p-4",
          expanded || shareMode ? "max-h-none" : "max-h-96",
        )}
        contentClassName="w-full"
      >
        {loading && !markup && (
          <div
            role="status"
            aria-label={m.community_messages_diagram_loading()}
            aria-busy="true"
            data-share-pending="true"
            className="flex flex-col items-center justify-center py-6"
          >
            <span className="sr-only">{m.community_messages_diagram_loading()}</span>
            <div aria-hidden="true" className="flex w-full max-w-sm flex-col items-center gap-3">
              <Skeleton className="h-9 w-36 rounded-lg" />
              <Skeleton className="h-4 w-0.5 rounded-full" />
              <div className="flex w-full items-center justify-center gap-4">
                <Skeleton className="h-10 w-28 rounded-lg" />
                <Skeleton className="h-10 w-28 rounded-lg" />
              </div>
              <Skeleton className="h-4 w-0.5 rounded-full" />
              <Skeleton className="h-9 w-40 rounded-lg" />
            </div>
          </div>
        )}
        {error && !markup && (
          <div className="flex flex-col gap-2">
            <Alert
              variant="error"
              compact
              action={(
                <Button type="button" variant="outline" size="sm" onClick={handleRetry}>
                  {m.common_action_retry()}
                </Button>
              )}
            >
              {m.community_messages_diagram_load_error()}
            </Alert>
            <ScrollArea
              orientation="horizontal"
              className="rounded-md border border-border/70 bg-muted/40"
              contentClassName="w-max min-w-full p-2.5"
            >
              <pre className={cn("font-mono text-xs leading-relaxed text-foreground", styles.sourcePre)}>
                {sourceChart}
              </pre>
            </ScrollArea>
          </div>
        )}
        {markup && (
          <div
            role="img"
            aria-label={m.community_messages_diagram_label()}
            className={cn(styles.surface, "flex justify-center [&_svg]:h-auto [&_svg]:max-w-full")}
            dangerouslySetInnerHTML={markup}
          />
        )}
      </ScrollArea>

      {svg && (
        <MermaidFullscreenCanvas
          svg={svg}
          open={fullscreenOpen}
          onOpenChange={setFullscreenOpen}
        />
      )}
    </div>
  )
}
