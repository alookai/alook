"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_messages_diagram_canvas_aria } from "#paraglide/messages/community_messages_diagram_canvas_aria"
import { community_messages_diagram_controls_aria } from "#paraglide/messages/community_messages_diagram_controls_aria"
import { community_messages_diagram_label } from "#paraglide/messages/community_messages_diagram_label"
import { community_messages_diagram_load_error } from "#paraglide/messages/community_messages_diagram_load_error"
import { community_messages_diagram_loading } from "#paraglide/messages/community_messages_diagram_loading"
import { community_messages_diagram_loading_aria } from "#paraglide/messages/community_messages_diagram_loading_aria"
import { community_messages_quote_block } from "#paraglide/messages/community_messages_quote_block"
import { useFocusedMessageNavigation } from "@/contexts/community/desktop-tabs"
import { useOpenDesktopPane } from "@/contexts/community/desktop-pane-context"
import {
  Children, cloneElement, createContext, isValidElement, useContext, useMemo, useRef, useState,
  type ComponentProps, type ReactElement, type ReactNode,
} from "react"
import {
  CodeBlock, StreamdownContext, extractTableDataFromElement, tableDataToMarkdown,
  useIsCodeFenceIncomplete, type DiagramPlugin, type ExtraProps, type StreamdownProps,
} from "streamdown/core"
import { ChevronsDownUp, ChevronsUpDown, Quote } from "lucide-react"
import { Check, Copy, Maximize2, MinusIcon, PlusIcon, RotateCcwIcon } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  hashBlockContent, useBlockVerticalOverflow, useCopyFeedback,
  useDiagramZoom, useMermaidDiagram, usePersistedBlockExpanded,
} from "@/hooks/community/use-message-block-actions"
import { useIsShareImage } from "@/components/remote-image/share-image-context"
import { useChannelRefTarget } from "@/hooks/community/use-channel-ref-target"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { navigateToChannelRefTarget, parseChannelRefDestination } from "@/lib/community/messages/channel-ref"
import {
  buildCodeBlockQuote,
  buildMermaidBlockQuote,
  buildTableBlockQuote,
} from "@/lib/community/messages/message-selection-quote"
import { buildBlockPaneQuoteSource } from "@/lib/community/messages/sidepane-selection-quote"
import { cn } from "@/lib/utils"
import { useUiHandlers } from "@/stores/community"
import { ChannelRefPill } from "./channel-ref-pill"
import { LazyCodeBlockSheet as CodeBlockSheet, LazyTableBlockSheet as TableBlockSheet } from "../media/markdown-block-sheets-lazy"
import { classifyInlineTableOneLineColumns } from "../media/table-block-layout"
import { LazyMessageBlockFullscreenModal } from "./message-body-extras-lazy"
import {
  MessageBlockActionBar,
  MessageBlockActionButton,
  useMessageBlockActions,
} from "./message-block-action-bar"
import { useMessagePaneNavigation } from "../message-pane-navigation"

const START_LINE_RE = /startLine=(\d+)/
const NO_LINE_NUMBERS_RE = /\bnoLineNumbers\b/
const LANGUAGE_RE = /language-([^\s]+)/

type MessageMarkdownContextValue = {
  plugins: StreamdownProps["plugins"]
  messageId?: string
  streaming?: boolean
}
const MessageMarkdownContext = createContext<MessageMarkdownContextValue>({ plugins: undefined })

export function MessageMarkdownPluginsProvider({
  plugins,
  messageId,
  streaming = false,
  children,
}: MessageMarkdownContextValue & { children: ReactNode }) {
  const value = useMemo(() => ({ plugins, messageId, streaming }), [plugins, messageId, streaming])
  return (
    <MessageMarkdownContext.Provider value={value}>
      {children}
    </MessageMarkdownContext.Provider>
  )
}

function resolveBlockStorageKey(
  messageId: string | undefined,
  kind: "table" | "code" | "mermaid" | "blockquote",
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
  if (typeof children === "string" || typeof children === "number") return String(children)
  if (Array.isArray(children)) {
    return children.map((child) => extractCodeText(child)).join("")
  }
  if (isValidElement<{ children?: ReactNode }>(children)) {
    return extractCodeText(children.props.children)
  }
  return ""
}

const DM_LEADING_SEQ_RE = /^[ \t]*#([1-9]\d*)(?:[ \t]*\r?\n([\s\S]*)|[ \t]*)$/
const INTERACTIVE_QUOTE_DESCENDANT_SELECTOR =
  'a, button, input, textarea, select, [role="button"], [data-slot="message-block-action-bar"]'

type BlockquoteSourceHeader =
  | { kind: "channelRef"; refText: string }
  | { kind: "dmSeq"; seq: number }

type ElementWithHastNode = ReactElement<{
  children?: ReactNode
  node?: { tagName?: string }
}>

function isElementTag(node: ReactNode, tagName: string): node is ElementWithHastNode {
  if (!isValidElement<{ children?: ReactNode; node?: { tagName?: string } }>(node)) {
    return false
  }
  return node.type === tagName || node.props.node?.tagName === tagName
}

function isChannelRefElement(node: ReactNode): node is ElementWithHastNode {
  if (!isValidElement<{ children?: ReactNode; node?: { tagName?: string } }>(node)) {
    return false
  }
  return node.type === ChannelRefPill || node.props.node?.tagName === "channelref"
}

function hasMeaningfulNodes(nodes: readonly ReactNode[]): boolean {
  return nodes.some((node) => {
    if (typeof node === "string") return node.trim().length > 0
    if (typeof node === "number") return true
    return isValidElement(node)
  })
}

function stripLeadingLineBreak(nodes: readonly ReactNode[]): {
  matchedBreak: boolean
  rest: ReactNode[]
} {
  let index = 0
  while (index < nodes.length) {
    const current = nodes[index]
    if (typeof current === "string" && /^[ \t]*$/.test(current)) {
      index += 1
      continue
    }
    break
  }
  if (index >= nodes.length) return { matchedBreak: false, rest: [] }

  const head = nodes[index]
  const tail = nodes.slice(index + 1)

  if (typeof head === "string") {
    const lineBreakMatch = head.match(/^[ \t]*\r?\n([\s\S]*)$/)
    if (!lineBreakMatch) return { matchedBreak: false, rest: nodes.slice(index) }
    const remainder = lineBreakMatch[1]
    return {
      matchedBreak: true,
      rest: remainder ? [remainder, ...tail] : tail,
    }
  }

  if (isElementTag(head, "br")) {
    if (typeof tail[0] === "string") {
      const stripped = tail[0].replace(/^\r?\n/, "")
      return {
        matchedBreak: true,
        rest: stripped.length > 0 ? [stripped, ...tail.slice(1)] : tail.slice(1),
      }
    }
    return { matchedBreak: true, rest: [...tail] }
  }

  return { matchedBreak: false, rest: nodes.slice(index) }
}

function extractBlockquoteSourceHeader(children: ReactNode): {
  sourceHeader: BlockquoteSourceHeader | null
  bodyChildren: ReactNode
} {
  const blocks = Children.toArray(children)
  const firstIndex = blocks.findIndex((node) => !(typeof node === "string" && node.trim().length === 0))
  if (firstIndex === -1) return { sourceHeader: null, bodyChildren: children }

  const firstBlock = blocks[firstIndex]
  if (!isElementTag(firstBlock, "p")) return { sourceHeader: null, bodyChildren: children }

  const remainingBlocks = blocks.slice(firstIndex + 1)
  const pChildren = Children.toArray(firstBlock.props.children)
  const headIndex = pChildren.findIndex((node) => !(typeof node === "string" && node.length === 0))
  if (headIndex === -1) return { sourceHeader: null, bodyChildren: children }

  const head = pChildren[headIndex]
  const afterHead = pChildren.slice(headIndex + 1)

  if (isChannelRefElement(head)) {
    const refText = extractCodeText(head.props.children).trim()
    if (parseChannelRefDestination(refText)?.messageSeq === undefined) {
      return { sourceHeader: null, bodyChildren: children }
    }
    if (!hasMeaningfulNodes(afterHead)) {
      if (!hasMeaningfulNodes(remainingBlocks)) return { sourceHeader: null, bodyChildren: children }
      return {
        sourceHeader: { kind: "channelRef", refText },
        bodyChildren: remainingBlocks,
      }
    }
    const { matchedBreak, rest } = stripLeadingLineBreak(afterHead)
    if (!matchedBreak) return { sourceHeader: null, bodyChildren: children }
    if (hasMeaningfulNodes(rest)) {
      return {
        sourceHeader: { kind: "channelRef", refText },
        bodyChildren: [cloneElement(firstBlock, undefined, ...rest), ...remainingBlocks],
      }
    }
    if (hasMeaningfulNodes(remainingBlocks)) {
      return {
        sourceHeader: { kind: "channelRef", refText },
        bodyChildren: remainingBlocks,
      }
    }
    return { sourceHeader: null, bodyChildren: children }
  }

  if (typeof head === "string") {
    const match = head.match(DM_LEADING_SEQ_RE)
    if (!match) return { sourceHeader: null, bodyChildren: children }
    const seq = Number(match[1])
    if (!Number.isSafeInteger(seq) || seq < 1) return { sourceHeader: null, bodyChildren: children }

    if (match[2] !== undefined) {
      const rest = match[2] ? [match[2], ...afterHead] : afterHead
      if (hasMeaningfulNodes(rest)) {
        return {
          sourceHeader: { kind: "dmSeq", seq },
          bodyChildren: [cloneElement(firstBlock, undefined, ...rest), ...remainingBlocks],
        }
      }
      if (hasMeaningfulNodes(remainingBlocks)) {
        return {
          sourceHeader: { kind: "dmSeq", seq },
          bodyChildren: remainingBlocks,
        }
      }
      return { sourceHeader: null, bodyChildren: children }
    }

    if (!hasMeaningfulNodes(afterHead)) {
      if (!hasMeaningfulNodes(remainingBlocks)) return { sourceHeader: null, bodyChildren: children }
      return {
        sourceHeader: { kind: "dmSeq", seq },
        bodyChildren: remainingBlocks,
      }
    }
    const { matchedBreak, rest } = stripLeadingLineBreak(afterHead)
    if (!matchedBreak) return { sourceHeader: null, bodyChildren: children }
    if (hasMeaningfulNodes(rest)) {
      return {
        sourceHeader: { kind: "dmSeq", seq },
        bodyChildren: [cloneElement(firstBlock, undefined, ...rest), ...remainingBlocks],
      }
    }
    if (hasMeaningfulNodes(remainingBlocks)) {
      return {
        sourceHeader: { kind: "dmSeq", seq },
        bodyChildren: remainingBlocks,
      }
    }
  }

  return { sourceHeader: null, bodyChildren: children }
}

function MarkdownBlockquoteView({
  bodyChildren,
  className,
  contentText,
  storageKey,
  shareMode,
  hasSourceRef,
  onJump,
  jumpTitle,
  rest,
}: {
  bodyChildren: ReactNode
  className?: string
  contentText: string
  storageKey: string | null
  shareMode: boolean
  hasSourceRef: boolean
  onJump?: () => void
  jumpTitle?: string
  rest: Omit<ComponentProps<"blockquote"> & ExtraProps, "children" | "className" | "node">
}) {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const hasOverflow = useBlockVerticalOverflow(contentRef, effectiveExpanded, undefined, contentText)
  const { onClick: forwardedOnClick, title: forwardedTitle, ...blockquoteProps } = rest

  const canClickToExpand = !onJump && !effectiveExpanded && hasOverflow

  const handleClick = onJump || canClickToExpand
    ? (event: React.MouseEvent<HTMLQuoteElement>) => {
        forwardedOnClick?.(event)
        if (event.defaultPrevented) return
        const selection = typeof window !== "undefined" ? window.getSelection() : null
        if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
          return
        }
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest(INTERACTIVE_QUOTE_DESCENDANT_SELECTOR)) {
          return
        }
        if (onJump) {
          onJump()
        } else {
          setExpanded(true)
        }
      }
    : forwardedOnClick

  return (
    <blockquote
      data-slot="message-blockquote"
      data-expanded={effectiveExpanded ? "true" : undefined}
      data-collapsible={hasOverflow || expanded ? "true" : undefined}
      data-has-source-ref={hasSourceRef ? "true" : undefined}
      data-jumpable={onJump ? "true" : undefined}
      title={forwardedTitle ?? jumpTitle}
      onClick={handleClick}
      className={cn(
        "group/block relative my-1 flex w-fit max-w-full flex-col rounded-lg border border-border/80 bg-muted/55 px-3 py-2 text-muted-foreground not-italic",
        (onJump || canClickToExpand) && "cursor-pointer transition-colors duration-150 hover:border-border hover:bg-muted/75 motion-reduce:transition-none",
        className,
      )}
      {...blockquoteProps}
    >
      <div className="flex min-w-0 items-start gap-2">
        <Quote
          aria-hidden="true"
          data-slot="message-blockquote-icon"
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground/70"
        />
        <div
          ref={contentRef}
          data-slot="message-blockquote-content"
          className={cn(
            "min-w-0 flex-1 overflow-hidden",
            !effectiveExpanded && "line-clamp-2",
          )}
        >
          {bodyChildren}
        </div>
        {(hasOverflow || expanded) && !shareMode && (
          <MessageBlockActionBar placement="inline" visible ariaLabel="Quote actions" className="-mr-1 -mt-0.5">
            <MessageBlockActionButton
              label={expanded ? "Collapse quote" : "Expand quote"}
              pressed={expanded}
              onClick={(event) => {
                event.stopPropagation()
                setExpanded((prev) => !prev)
              }}
            >
              {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
            </MessageBlockActionButton>
          </MessageBlockActionBar>
        )}
      </div>
    </blockquote>
  )
}

function ChannelRefMarkdownBlockquote({
  sourceRef,
  bodyChildren,
  className,
  contentText,
  storageKey,
  rest,
}: {
  sourceRef: string
  bodyChildren: ReactNode
  className?: string
  contentText: string
  storageKey: string | null
  rest: Omit<ComponentProps<"blockquote"> & ExtraProps, "children" | "className" | "node">
}) {
  const paneNav = useMessagePaneNavigation()
  const ui = useUiHandlers()
  const openFocused = useFocusedMessageNavigation()
  const resolution = useChannelRefTarget(sourceRef)
  const { target, state, messageSeq } = resolution
  const canJump = state === "ready" && target !== null && messageSeq !== undefined

  const onJump = canJump
    ? () => {
        const current = resolution.currentTarget()
        if (!current) return
        if (paneNav && paneNav.channelId === current.channel.id) {
          paneNav.jumpToSeq(messageSeq)
          return
        }
        navigateToChannelRefTarget(current, messageSeq, ui, paneNav?.channelId, openFocused)
      }
    : undefined

  return (
    <MarkdownBlockquoteView
      bodyChildren={bodyChildren}
      className={className}
      contentText={contentText}
      storageKey={storageKey}
      shareMode={false}
      hasSourceRef
      onJump={onJump}
      jumpTitle={canJump ? `Jump to ${target.channel.name} #${messageSeq}` : undefined}
      rest={rest}
    />
  )
}

export function MarkdownBlockquote({
  children,
  className,
  node,
  ...rest
}: ComponentProps<"blockquote"> & ExtraProps) {
  const { messageId } = useContext(MessageMarkdownContext)
  const shareMode = useIsShareImage()
  const paneNav = useMessagePaneNavigation()
  const hasCommunityDb = useOptionalCommunityDbRegistry() !== null
  const { sourceHeader, bodyChildren } = useMemo(
    () => extractBlockquoteSourceHeader(children),
    [children],
  )
  const contentText = extractCodeText(children)
  const storageKey = resolveBlockStorageKey(messageId, "blockquote", node, contentText)

  if (sourceHeader?.kind === "channelRef" && !shareMode && hasCommunityDb) {
    return (
      <ChannelRefMarkdownBlockquote
        sourceRef={sourceHeader.refText}
        bodyChildren={bodyChildren}
        className={className}
        contentText={contentText}
        storageKey={storageKey}
        rest={rest}
      />
    )
  }

  const dmJump = !shareMode && sourceHeader?.kind === "dmSeq" && paneNav
    ? () => paneNav.jumpToSeq(sourceHeader.seq)
    : undefined

  return (
    <MarkdownBlockquoteView
      bodyChildren={bodyChildren}
      className={className}
      contentText={contentText}
      storageKey={storageKey}
      shareMode={shareMode}
      hasSourceRef={sourceHeader !== null}
      onJump={dmJump}
      jumpTitle={dmJump && sourceHeader?.kind === "dmSeq" ? `Jump to message #${sourceHeader.seq}` : undefined}
      rest={rest}
    />
  )
}

const TABLE_COLLAPSED_MAX_HEIGHT_PX = 300
const MERMAID_COLLAPSED_MAX_HEIGHT_PX = 384

export function MarkdownTableBlock({
  children,
  className,
  node,
  ...rest
}: ComponentProps<"table"> & ExtraProps) {
  const { messageId, streaming } = useContext(MessageMarkdownContext)
  const actions = useMessageBlockActions()
  const shareMode = useIsShareImage()
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const storageKey = resolveBlockStorageKey(messageId, "table", node, extractCodeText(children))
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey, { defaultExpanded: true })
  const effectiveExpanded = expanded || shareMode
  const openPane = useOpenDesktopPane()
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyTable } = useCopyFeedback()
  const hasOverflow = useBlockVerticalOverflow(
    scrollRef,
    effectiveExpanded,
    undefined,
    undefined,
    TABLE_COLLAPSED_MAX_HEIGHT_PX,
  )
  const hasActionHeader = actions.enabled && !shareMode
  const oneLineColumns = useMemo(
    () => (shareMode ? [] : classifyInlineTableOneLineColumns(node)),
    [node, shareMode],
  )

  const handleCopy = () => {
    const table = tableRef.current
    if (!table) return
    const data = extractTableDataFromElement(table)
    const markdown = tableDataToMarkdown(data)
    void copyTable(table.outerHTML, markdown)
  }

  const handleQuote = () => {
    if (!actions.onQuoteBlock) return
    const table = tableRef.current
    if (!table) return
    const data = extractTableDataFromElement(table)
    const payload = buildTableBlockQuote(data)
    if (payload) actions.onQuoteBlock(payload)
  }

  return (
    <div
      data-streamdown="table-wrapper"
      data-expanded={effectiveExpanded ? "true" : undefined}
      data-has-action-header={hasActionHeader ? "true" : undefined}
      className="group/block relative my-3 flex flex-col"
    >
      <MessageBlockActionBar
        placement="header"
        ariaLabel="Table actions"
        visible={copied}
      >
        {actions.onQuoteBlock && (
          <MessageBlockActionButton
            label={community_messages_quote_block()}
            onClick={handleQuote}
          >
            <Quote />
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy table"}
          onClick={handleCopy}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {hasOverflow && (
          <MessageBlockActionButton
            label={expanded ? "Collapse table" : "Expand table"}
            pressed={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={openPane && storageKey ? "Open in side panel" : "View fullscreen"}
          onClick={() => openPane && storageKey ? openPane({
            key: `block:${storageKey}`, title: "Table", icon: "table",
            quoteSource: buildBlockPaneQuoteSource(actions, scrollRef.current, messageId),
            body: (c) => <TableBlockSheet open onOpenChange={(n) => !n && c()}>{children}</TableBlockSheet>,
          }) : setFullscreenOpen(true)}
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
              : { maxHeight: `${TABLE_COLLAPSED_MAX_HEIGHT_PX}px` },
        }}
        contentClassName={shareMode || streaming ? "w-full min-w-0" : "min-w-fit"}
      >
        <table
          ref={tableRef}
          data-streamdown="table"
          data-one-line-columns={oneLineColumns.length > 0 ? oneLineColumns.join(" ") : undefined}
          className={cn(
            "w-full border-collapse",
            streaming && "table-fixed",
            shareMode && "max-w-full table-auto [&_td]:whitespace-normal [&_td]:wrap-anywhere [&_th]:whitespace-normal [&_th]:wrap-anywhere",
            className,
          )}
          {...rest}
        >
          {children}
        </table>
      </ScrollArea>

      <TableBlockSheet
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
      >
        {children}
      </TableBlockSheet>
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
  const actions = useMessageBlockActions()
  const shareMode = useIsShareImage()
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey)
  const effectiveExpanded = expanded || shareMode
  const openPane = useOpenDesktopPane()
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const hasActionHeader = actions.enabled && !shareMode
  const codeProps = { code, language, lineNumbers, startLine }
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
      data-has-action-header={hasActionHeader ? "true" : undefined}
      className={cn(
        "group/block relative my-2",
        hasActionHeader && "overflow-clip rounded-md border border-(--code-block-border,oklch(1_0_0/8%)) bg-(--code-block-bg,#24292e)",
      )}
    >
      <MessageBlockActionBar
        placement="header"
        tone="code"
        leading={language.trim() || "text"}
        ariaLabel="Code block actions"
        data-streamdown="code-block-actions"
        visible={copied}
      >
        {actions.onQuoteBlock && (
          <MessageBlockActionButton
            label={community_messages_quote_block()}
            onClick={() => {
              const payload = buildCodeBlockQuote(code, language)
              if (payload) actions.onQuoteBlock?.(payload)
            }}
          >
            <Quote />
          </MessageBlockActionButton>
        )}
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
          label={openPane && storageKey ? "Open in side panel" : "View fullscreen"}
          onClick={() => openPane && storageKey ? openPane({
            key: `block:${storageKey}`, title: "Code", icon: "code",
            quoteSource: buildBlockPaneQuoteSource(actions, wrapperRef.current),
            body: (c) => <CodeBlockSheet open onOpenChange={(n) => !n && c()} {...codeProps} />,
          }) : setFullscreenOpen(true)}
        >
          <Maximize2 />
        </MessageBlockActionButton>
      </MessageBlockActionBar>

      <CodeBlock
        className={cn(hasActionHeader ? "rounded-b-md" : "rounded-md", "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", className)}
        code={code}
        language={language}
        isIncomplete={isIncomplete}
        lineNumbers={lineNumbers}
        startLine={startLine}
        tabIndex={0}
        {...rest}
      />

      <CodeBlockSheet
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        code={code}
        language={language}
        lineNumbers={lineNumbers}
        startLine={startLine}
      />
    </div>
  )
}

function MermaidZoomCanvas({ svg, zoom, onBackdropClick }: { svg: string; zoom: ReturnType<typeof useDiagramZoom>; onBackdropClick?: () => void }) {
  const markup = useMemo(() => ({ __html: svg }), [svg])
  return (
    <div
      role="region" tabIndex={0} draggable={false} data-zoom-scale={zoom.view.scale} data-dragging={zoom.isDragging ? "true" : undefined}
      aria-label={community_messages_diagram_canvas_aria()}
      className="relative flex size-full min-h-0 flex-1 cursor-grab items-center justify-center overflow-hidden p-6 select-none active:cursor-grabbing"
      style={{ touchAction: "none" }}
      onDragStart={(event) => event.preventDefault()}
      onClick={onBackdropClick ? (event) => {
        if (zoom.consumeDragSuppression()) return
        if (event.target === event.currentTarget) { zoom.reset(); onBackdropClick() }
      } : undefined}
      {...zoom.handlers}
    >
      <div
        role="img"
        aria-label={community_messages_diagram_label()}
        draggable={false}
        onDragStart={(event) => event.preventDefault()}
        className={cn(
          "flex max-h-full max-w-full items-center justify-center motion-reduce:transition-none [&_svg]:pointer-events-none [&_svg]:max-h-full [&_svg]:max-w-full [&_svg]:select-none [-webkit-user-drag:none]",
          zoom.isDragging ? "transition-none" : "transition-transform duration-100 ease-out",
        )}
        style={{ transform: `translate3d(${zoom.view.x}px, ${zoom.view.y}px, 0) scale(${zoom.view.scale})` }}
        dangerouslySetInnerHTML={markup}
      />
    </div>
  )
}

function MermaidPaneView({ svg }: { svg: string }) {
  const zoom = useDiagramZoom()
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  return (
    <div data-streamdown="mermaid-side-panel" className="relative flex size-full min-h-0 flex-1 flex-col bg-background">
      <div
        role="toolbar"
        aria-label={community_messages_diagram_controls_aria()}
        className="absolute top-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-card p-1 text-foreground shadow-sm"
      >
        <IconButton variant="ghost" size="icon-sm" className="size-8" tooltip="Zoom out" disabled={!zoom.canZoomOut} onClick={zoom.zoomOut}><MinusIcon className="size-4" /></IconButton>
        <IconButton variant="ghost" size="icon-sm" className="size-8" tooltip="Reset zoom" disabled={zoom.isDefault} onClick={zoom.reset}><RotateCcwIcon className="size-4" /></IconButton>
        <IconButton variant="ghost" size="icon-sm" className="size-8" tooltip="Zoom in" disabled={!zoom.canZoomIn} onClick={zoom.zoomIn}><PlusIcon className="size-4" /></IconButton>
        <IconButton variant="ghost" size="icon-sm" className="size-8" tooltip="Expand to full screen" onClick={() => setFullscreenOpen(true)}><Maximize2 className="size-4" /></IconButton>
      </div>
      <MermaidZoomCanvas svg={svg} zoom={zoom} />
      {fullscreenOpen && <MermaidFullscreenCanvas svg={svg} open onOpenChange={setFullscreenOpen} />}
    </div>
  )
}

function MermaidFullscreenCanvas({ svg, onOpenChange, open }: { svg: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const zoom = useDiagramZoom()
  return (
    <LazyMessageBlockFullscreenModal
      loadControl={{ active: open }}
      open={open}
      onOpenChange={(nextOpen) => { if (!nextOpen) zoom.reset(); onOpenChange(nextOpen) }}
      title={community_messages_diagram_label()}
      blockKind="mermaid"
      toolbarLabel={community_messages_diagram_controls_aria()}
      data-streamdown="mermaid-fullscreen"
      toolbarControls={(
        <>
          <IconButton variant="ghost" size="icon" className="size-10 sm:size-8" tooltip="Zoom out" disabled={!zoom.canZoomOut} onClick={zoom.zoomOut}><MinusIcon /></IconButton>
          <IconButton variant="ghost" size="icon" className="size-10 sm:size-8" tooltip="Reset zoom" disabled={zoom.isDefault} onClick={zoom.reset}><RotateCcwIcon /></IconButton>
          <IconButton variant="ghost" size="icon" className="size-10 sm:size-8" tooltip="Zoom in" disabled={!zoom.canZoomIn} onClick={zoom.zoomIn}><PlusIcon /></IconButton>
        </>
      )}
    >
      <MermaidZoomCanvas svg={svg} zoom={zoom} onBackdropClick={() => onOpenChange(false)} />
    </LazyMessageBlockFullscreenModal>
  )
}

function MarkdownMermaidBlock({ chart, restoredChart, plugin, storageKey }: {
  chart: string
  restoredChart: string
  plugin: DiagramPlugin
  storageKey: string | null
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const actions = useMessageBlockActions()
  const openPane = useOpenDesktopPane()
  const shareMode = useIsShareImage()
  const [expanded, setExpanded] = usePersistedBlockExpanded(storageKey, { defaultExpanded: true })
  const effectiveExpanded = expanded || shareMode
  const [fullscreenOpen, setFullscreenOpen] = useState(false)
  const { copied, copyText } = useCopyFeedback()
  const { svg, error, loading, retry } = useMermaidDiagram(plugin, chart, shareMode)
  const hasOverflow = useBlockVerticalOverflow(viewportRef, effectiveExpanded, undefined, svg ?? restoredChart, MERMAID_COLLAPSED_MAX_HEIGHT_PX)
  const markup = useMemo(() => (svg ? { __html: svg } : null), [svg])

  return (
    <div
      data-streamdown="mermaid-block"
      data-expanded={effectiveExpanded ? "true" : undefined}
      className="group/block relative my-2 flex w-full flex-col overflow-clip rounded-md border border-border bg-background"
    >
      <MessageBlockActionBar
        placement="header"
        leading={<span className="font-mono">Diagram</span>}
        ariaLabel="Diagram actions"
        data-streamdown="mermaid-block-actions"
        visible={copied}
        className="border-b border-border/60 bg-muted/35 px-3 pb-0"
      >
        {actions.onQuoteBlock && (
          <MessageBlockActionButton
            label={community_messages_quote_block()}
            onClick={() => {
              const payload = buildMermaidBlockQuote(restoredChart)
              if (payload) actions.onQuoteBlock?.(payload)
            }}
          >
            <Quote />
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={copied ? "Copied" : "Copy diagram text"}
          onClick={() => void copyText(restoredChart)}
        >
          {copied ? <Check /> : <Copy />}
        </MessageBlockActionButton>
        {hasOverflow && (
          <MessageBlockActionButton
            label={expanded ? "Collapse diagram" : "Expand diagram"}
            pressed={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
          </MessageBlockActionButton>
        )}
        <MessageBlockActionButton
          label={openPane ? "Open in side panel" : "View fullscreen"}
          disabled={!svg}
          onClick={() => openPane && svg ? openPane({
            key: `block:mermaid:${storageKey ?? restoredChart.slice(0, 80)}`, title: "Diagram", icon: "diagram",
            quoteSource: buildBlockPaneQuoteSource(actions, viewportRef.current),
            body: <MermaidPaneView svg={svg} />,
          }) : setFullscreenOpen(true)}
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
            aria-label={community_messages_diagram_loading_aria()}
            aria-busy="true"
            data-share-pending="true"
            className="flex flex-col items-center justify-center py-6"
          >
            <span className="sr-only">{community_messages_diagram_loading()}</span>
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
          <div role="alert" className="flex flex-col gap-2 rounded-md bg-destructive/10 p-3 text-sm text-destructive">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs">{community_messages_diagram_load_error()}</span>
              <Button type="button" variant="outline" size="sm" onClick={retry}>
                {common_action_retry()}
              </Button>
            </div>
            <ScrollArea
              orientation="horizontal"
              className="rounded bg-muted"
              contentClassName="w-max min-w-full p-2"
            >
              <pre className="font-mono text-xs text-foreground">
                {restoredChart}
              </pre>
            </ScrollArea>
          </div>
        )}
        {markup && (
          <div
            role="img"
            aria-label={community_messages_diagram_label()}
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
    return <MarkdownMermaidBlock chart={code} restoredChart={code} plugin={plugins.mermaid} storageKey={storageKey} />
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
