"use client"

import {
  createContext,
  isValidElement,
  useContext,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import {
  CodeBlock,
  StreamdownContext,
  extractTableDataFromElement,
  tableDataToMarkdown,
  useIsCodeFenceIncomplete,
  type DiagramPlugin,
  type ExtraProps,
  type StreamdownProps,
} from "streamdown"
import { ChevronsDownUp, ChevronsUpDown } from "lucide-react"
import {
  Check,
  Copy,
  Maximize2,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
} from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  hashBlockContent,
  useBlockVerticalOverflow,
  useCopyFeedback,
  useDiagramZoom,
  useMermaidDiagram,
  usePersistedBlockExpanded,
} from "@/hooks/community/use-message-block-actions"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { cn } from "@/lib/utils"
import { MessageBlockActionBar, MessageBlockActionButton } from "./message-block-action-bar"
import { MessageBlockFullscreenModal } from "./message-block-fullscreen-modal"

const START_LINE_RE = /startLine=(\d+)/
const NO_LINE_NUMBERS_RE = /\bnoLineNumbers\b/
const LANGUAGE_RE = /language-([^\s]+)/

const MessageMarkdownContext = createContext<{
  plugins: StreamdownProps["plugins"]
  messageId?: string
}>({ plugins: undefined })

export function MessageMarkdownPluginsProvider({
  plugins,
  messageId,
  children,
}: {
  plugins: StreamdownProps["plugins"]
  messageId?: string
  children: ReactNode
}) {
  const value = useMemo(() => ({ plugins, messageId }), [plugins, messageId])
  return (
    <MessageMarkdownContext.Provider value={value}>
      {children}
    </MessageMarkdownContext.Provider>
  )
}

export function useMessageMarkdownId(): string | undefined {
  return useContext(MessageMarkdownContext).messageId
}

function resolveBlockStorageKey(
  messageId: string | undefined,
  kind: "table" | "code" | "mermaid",
  node: ExtraProps["node"],
  fallbackContent: string,
): string | null {
  if (!messageId) return null
  const offset = node?.position?.start?.offset
  const suffix = typeof offset === "number" && Number.isFinite(offset) && offset >= 0
    ? `o${offset}`
    : `h${hashBlockContent(fallbackContent)}`
  return `${messageId}:${kind}:${suffix}`
}

function extractCodeText(children: ReactNode): string {
  if (typeof children === "string") return children
  if (isValidElement<{ children?: unknown }>(children) && typeof children.props.children === "string") {
    return children.props.children
  }
  if (Array.isArray(children)) {
    return children.map((child) => extractCodeText(child)).join("")
  }
  return ""
}

export function MarkdownTableBlock({
  children,
  className,
  node,
  ...rest
}: ComponentProps<"table"> & ExtraProps) {
  const { messageId } = useContext(MessageMarkdownContext)
  const shareMode = useIsShareImage()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const storageKey = resolveBlockStorageKey(messageId, "table", node, extractCodeText(children))
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyTable } = useCopyFeedback()
  const hasOverflow = useBlockVerticalOverflow(scrollRef, effectiveExpanded)

  const handleCopy = () => {
    const table = tableRef.current
    if (!table) return
    const data = extractTableDataFromElement(table)
    const markdown = tableDataToMarkdown(data)
    void copyTable(table.outerHTML, markdown)
  }

  return (
    <div
      data-streamdown="table-wrapper"
      data-expanded={effectiveExpanded ? "true" : undefined}
      className="group/block relative my-3 flex flex-col"
    >
      <MessageBlockActionBar ariaLabel="Table actions" visible={copied}>
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy table"}
          onClick={handleCopy}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {(hasOverflow || expanded) && (
          <MessageBlockActionButton
            label={expanded ? "Collapse table" : "Expand table"}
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

      <ScrollArea
        orientation="both"
        viewportRef={scrollRef}
        viewportProps={{
          style: shareMode
            ? { maxHeight: "none", overflow: "visible" }
            : effectiveExpanded
              ? undefined
              : { maxHeight: "300px" },
        }}
        contentClassName={shareMode ? "w-full min-w-0" : "min-w-fit"}
      >
        <table
          ref={tableRef}
          data-streamdown="table"
          className={cn(
            "w-full border-collapse",
            shareMode && "max-w-full table-auto [&_td]:whitespace-normal [&_td]:wrap-anywhere [&_th]:whitespace-normal [&_th]:wrap-anywhere",
            className,
          )}
          {...rest}
        >
          {children}
        </table>
      </ScrollArea>

      <MessageBlockFullscreenModal
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        title="Table"
        blockKind="table"
        data-streamdown="table-fullscreen"
      >
        <ScrollArea
          orientation="both"
          className="size-full min-h-0 flex-1"
          viewportProps={{
            onClick: (event) => {
              if (!(event.target instanceof Element && event.target.closest('[data-streamdown="table"]'))) {
                setFullscreenOpen(false)
              }
            },
          }}
          contentClassName="p-6 pt-14"
        >
          <table
            data-streamdown="table"
            className="w-max min-w-full border-collapse"
          >
            {children}
          </table>
        </ScrollArea>
      </MessageBlockFullscreenModal>
    </div>
  )
}

function MarkdownCodeBlock({
  code,
  language,
  className,
  isIncomplete,
  lineNumbers,
  startLine,
  storageKey,
  rest,
}: {
  code: string
  language: string
  className?: string
  isIncomplete: boolean
  lineNumbers: boolean
  startLine?: number
  storageKey: string | null
  rest: Record<string, unknown>
}) {
  const shareMode = useIsShareImage()
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const hasOverflow = useBlockVerticalOverflow(
    wrapperRef,
    effectiveExpanded,
    '[data-streamdown="code-block-body"]',
    `${language}\0${code}`,
  )

  return (
    <div
      ref={wrapperRef}
      data-message-block-wrapper="code"
      data-expanded={effectiveExpanded ? "true" : undefined}
      className="group/block relative my-2"
    >
      <MessageBlockActionBar
        ariaLabel="Code block actions"
        data-streamdown="code-block-actions"
        visible={copied}
      >
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy code"}
          data-streamdown="code-block-copy-button"
          onClick={() => void copyText(code)}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {(hasOverflow || expanded) && (
          <MessageBlockActionButton
            label={expanded ? "Collapse code" : "Expand code"}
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

      <CodeBlock
        className={cn("focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
        code={code}
        language={language}
        isIncomplete={isIncomplete}
        lineNumbers={lineNumbers}
        startLine={startLine}
        tabIndex={0}
        {...rest}
      />

      <MessageBlockFullscreenModal
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        title={language ? `${language} code` : "Code block"}
        blockKind="code"
      >
        <ScrollArea
          orientation="both"
          className="size-full min-h-0 flex-1"
          viewportProps={{
            onClick: (event) => {
              if (!(event.target instanceof Element && event.target.closest('[data-streamdown="code-block"]'))) {
                setFullscreenOpen(false)
              }
            },
          }}
          contentClassName="p-6 pt-14"
        >
          <div className="overflow-hidden rounded-lg bg-(--code-block-bg,#24292e) text-(--code-block-fg,#e1e4e8) shadow-sm">
            <CodeBlock
              className={cn("focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}
              code={code}
              language={language}
              isIncomplete={false}
              lineNumbers={lineNumbers}
              startLine={startLine}
              tabIndex={0}
            />
          </div>
        </ScrollArea>
      </MessageBlockFullscreenModal>
    </div>
  )
}

function MermaidFullscreenCanvas({
  svg,
  onOpenChange,
  open,
}: {
  svg: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { view, isDefault, canZoomIn, canZoomOut, zoomIn, zoomOut, reset, consumeDragSuppression, handlers } = useDiagramZoom()
  const markup = useMemo(() => ({ __html: svg }), [svg])

  return (
    <MessageBlockFullscreenModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) reset()
        onOpenChange(nextOpen)
      }}
      title="Mermaid diagram"
      blockKind="mermaid"
      toolbarLabel="Diagram controls"
      data-streamdown="mermaid-fullscreen"
      toolbarControls={
        <>
          <IconButton
            variant="ghost"
            size="icon"
            className="size-10 sm:size-8"
            tooltip="Zoom out"
            disabled={!canZoomOut}
            onClick={zoomOut}
          >
            <MinusIcon />
          </IconButton>
          <IconButton
            variant="ghost"
            size="icon"
            className="size-10 sm:size-8"
            tooltip="Reset zoom"
            disabled={isDefault}
            onClick={reset}
          >
            <RotateCcwIcon />
          </IconButton>
          <IconButton
            variant="ghost"
            size="icon"
            className="size-10 sm:size-8"
            tooltip="Zoom in"
            disabled={!canZoomIn}
            onClick={zoomIn}
          >
            <PlusIcon />
          </IconButton>
        </>
      }
    >
      <div
        role="region"
        aria-label="Mermaid diagram canvas. Use plus and minus to zoom, zero to reset, or drag to pan."
        tabIndex={0}
        data-zoom-scale={view.scale}
        className="relative flex size-full min-h-0 flex-1 cursor-grab items-center justify-center overflow-hidden p-6 select-none active:cursor-grabbing"
        style={{ touchAction: "none" }}
        onClick={(event) => {
          if (consumeDragSuppression()) return
          if (event.target === event.currentTarget) {
            reset()
            onOpenChange(false)
          }
        }}
        {...handlers}
      >
        <div
          role="img"
          aria-label="Mermaid diagram"
          className="flex max-h-full max-w-full items-center justify-center transition-transform duration-100 ease-out motion-reduce:transition-none [&_svg]:max-h-full [&_svg]:max-w-full"
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})` }}
          dangerouslySetInnerHTML={markup}
        />
      </div>
    </MessageBlockFullscreenModal>
  )
}

function MarkdownMermaidBlock({
  chart,
  plugin,
  storageKey,
}: {
  chart: string
  plugin: DiagramPlugin
  storageKey: string | null
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const shareMode = useIsShareImage()
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const { svg, error, loading, retry } = useMermaidDiagram(plugin, chart, shareMode)
  const hasOverflow = useBlockVerticalOverflow(viewportRef, effectiveExpanded, undefined, svg ?? chart)
  const markup = useMemo(() => (svg ? { __html: svg } : null), [svg])

  return (
    <div
      data-streamdown="mermaid-block"
      data-expanded={effectiveExpanded ? "true" : undefined}
      className="group/block relative my-2 flex w-full flex-col overflow-clip rounded-md border border-border bg-background"
    >
      <div className="pointer-events-none absolute top-1.5 left-2.5 z-5 font-mono text-xs text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/block:opacity-50 motion-reduce:transition-none">
        mermaid
      </div>

      <MessageBlockActionBar
        ariaLabel="Diagram actions"
        data-streamdown="mermaid-block-actions"
        visible={copied}
      >
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy diagram source"}
          onClick={() => void copyText(chart)}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {(hasOverflow || expanded) && (
          <MessageBlockActionButton
            label={expanded ? "Collapse diagram" : "Expand diagram"}
            pressed={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label="View fullscreen"
          disabled={!svg}
          onClick={() => setFullscreenOpen(true)}
        >
          <Maximize2 />
        </MessageBlockActionButton>
      </MessageBlockActionBar>

      <ScrollArea
        orientation="both"
        viewportRef={viewportRef}
        viewportProps={{ "data-streamdown": "mermaid" }}
        viewportClassName={cn("w-full p-4", expanded || shareMode ? "max-h-none" : "max-h-96")}
        contentClassName="w-full"
      >
        {loading && !markup && (
          <div
            role="status"
            data-share-pending="true"
            className="flex items-center justify-center py-8 text-sm text-muted-foreground"
          >
            Loading diagram…
          </div>
        )}
        {error && !markup && (
          <div role="alert" className="flex flex-col gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs">{error}</span>
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                Retry
              </Button>
            </div>
            <ScrollArea
              orientation="horizontal"
              className="rounded bg-muted"
              contentClassName="w-max min-w-full p-2"
            >
              <pre className="font-mono text-xs text-foreground">
                {chart}
              </pre>
            </ScrollArea>
          </div>
        )}
        {markup && (
          <div
            role="img"
            aria-label="Mermaid diagram"
            className="flex justify-center [&_svg]:h-auto [&_svg]:max-w-full"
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

export function MarkdownCodeOrMermaidBlock({
  node,
  className,
  children,
  ...props
}: ComponentProps<"code"> & ExtraProps & { "data-block"?: string }) {
  const { plugins, messageId } = useContext(MessageMarkdownContext)
  const { lineNumbers: defaultLineNumbers } = useContext(StreamdownContext)
  const isIncomplete = useIsCodeFenceIncomplete()

  if (!("data-block" in props)) {
    return (
      <code
        data-streamdown="inline-code"
        className={cn("rounded bg-muted px-1.5 py-0.5 font-mono text-sm", className)}
        {...props}
      >
        {children}
      </code>
    )
  }

  const languageMatch = className?.match(LANGUAGE_RE)
  const language = languageMatch?.[1] ?? ""
  const code = extractCodeText(children)

  if (language === "mermaid" && plugins?.mermaid) {
    const storageKey = resolveBlockStorageKey(messageId, "mermaid", node, code)
    return <MarkdownMermaidBlock chart={code} plugin={plugins.mermaid} storageKey={storageKey} />
  }

  const metastring = typeof node?.properties?.metastring === "string"
    ? node.properties.metastring
    : undefined
  const startLineMatch = metastring?.match(START_LINE_RE)
  const parsedStartLine = startLineMatch?.[1] ? Number.parseInt(startLineMatch[1], 10) : undefined
  const startLine = parsedStartLine !== undefined && parsedStartLine >= 1 ? parsedStartLine : undefined
  const lineNumbers = !(metastring ? NO_LINE_NUMBERS_RE.test(metastring) : false) && defaultLineNumbers !== false
  const { "data-block": _dataBlock, ...rest } = props
  const storageKey = resolveBlockStorageKey(messageId, "code", node, `${language}\0${code}`)

  return (
    <MarkdownCodeBlock
      code={code}
      language={language}
      className={className}
      isIncomplete={isIncomplete}
      lineNumbers={lineNumbers}
      startLine={startLine}
      storageKey={storageKey}
      rest={rest}
    />
  )
}
