"use client"

import "../markdown/streamdown-message.css"
import {
  Children,
  isValidElement,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { extractTableDataFromElement, tableDataToMarkdown } from "streamdown"
import { Check, Copy, WrapText, XIcon } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet"
import { SheetResizeHandle, useSheetResize } from "@/components/ui/sheet-resize-handle"
import { useTableScrollHints } from "@/hooks/community/use-message-block-actions"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

const DEFAULT_TABLE_SHEET_WIDTH = 780
const MIN_TABLE_SHEET_WIDTH = 360

type TableElementLike = ReactElement<{
  children?: ReactNode
  node?: { tagName?: string }
  "data-streamdown"?: string
}>

function resolveTableTag(node: ReactNode): string | null {
  if (!isValidElement<TableElementLike["props"]>(node)) return null
  if (typeof node.type === "string") return node.type.toLowerCase()
  const hastTag = node.props.node?.tagName
  if (typeof hastTag === "string") return hastTag.toLowerCase()
  const streamdownSlot = node.props["data-streamdown"]
  if (streamdownSlot === "table-header") return "thead"
  if (streamdownSlot === "table-body") return "tbody"
  if (streamdownSlot === "table-row") return "tr"
  if (streamdownSlot === "table-header-cell") return "th"
  if (streamdownSlot === "table-cell") return "td"
  return null
}

function countRowCells(row: TableElementLike): number {
  let count = 0
  for (const child of Children.toArray(row.props.children)) {
    const tag = resolveTableTag(child)
    if (tag === "th" || tag === "td") {
      count += 1
    } else if (isValidElement<{ children?: ReactNode }>(child)) {
      count += countRowCells(child as TableElementLike)
    }
  }
  return count
}

function collectSectionRows(node: ReactNode): TableElementLike[] {
  const rows: TableElementLike[] = []
  for (const child of Children.toArray(node)) {
    if (!isValidElement<TableElementLike["props"]>(child)) continue
    const tag = resolveTableTag(child)
    if (tag === "tr") {
      rows.push(child)
    } else if (child.props.children !== undefined) {
      rows.push(...collectSectionRows(child.props.children))
    }
  }
  return rows
}

export function measureTableDimensions(children: ReactNode): { rows: number; cols: number } {
  let bodyRows = 0
  let fallbackRows = 0
  let hasBody = false
  let cols = 0

  for (const child of Children.toArray(children)) {
    if (!isValidElement<TableElementLike["props"]>(child)) continue
    const tag = resolveTableTag(child)
    if (tag === "tbody") {
      hasBody = true
      const rows = collectSectionRows(child.props.children)
      bodyRows += rows.length
      for (const row of rows) {
        cols = Math.max(cols, countRowCells(row))
      }
    } else if (tag === "thead" || tag === "tfoot") {
      const rows = collectSectionRows(child.props.children)
      for (const row of rows) {
        cols = Math.max(cols, countRowCells(row))
      }
    } else if (tag === "tr") {
      fallbackRows += 1
      cols = Math.max(cols, countRowCells(child))
    } else if (child.props.children !== undefined) {
      const nested = measureTableDimensions(child.props.children)
      if (nested.rows > 0) {
        fallbackRows += nested.rows
      }
      cols = Math.max(cols, nested.cols)
    }
  }

  return {
    rows: hasBody ? bodyRows : fallbackRows,
    cols,
  }
}

export function formatTableDimensions(rows: number, cols: number): string {
  const parts: string[] = []
  if (rows > 0) parts.push(rows === 1 ? "1 row" : `${rows} rows`)
  if (cols > 0) parts.push(cols === 1 ? "1 col" : `${cols} cols`)
  return parts.join(" · ")
}

const ONE_LINE_COLUMN_MAX_EM = 13

type HastLikeNode = {
  type?: string
  tagName?: string
  value?: string
  children?: HastLikeNode[]
}

function estimateTextEm(text: string): number {
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    width += code >= 0x1100 ? 1 : 0.55
  }
  return width
}

function extractHastText(node: HastLikeNode): string {
  if (node.type === "text" && typeof node.value === "string") return node.value
  if (node.tagName === "br") return "\n"
  if (!Array.isArray(node.children)) return ""
  return node.children.map(extractHastText).join("")
}

export function classifyInlineTableOneLineColumns(tableNode: HastLikeNode | undefined): number[] {
  if (!tableNode || !Array.isArray(tableNode.children)) return []
  const widestLine: number[] = []
  const sections = tableNode.children.filter(
    (child) => child.tagName === "thead" || child.tagName === "tbody" || child.tagName === "tfoot",
  )
  const rows: HastLikeNode[] = []
  for (const section of sections) {
    if (!Array.isArray(section.children)) continue
    for (const row of section.children) {
      if (row.tagName === "tr") rows.push(row)
    }
  }
  for (const row of rows) {
    if (!Array.isArray(row.children)) continue
    let colIndex = 0
    for (const cell of row.children) {
      if (cell.tagName !== "th" && cell.tagName !== "td") continue
      const text = extractHastText(cell).trim()
      const lineWidth = Math.max(0, ...text.split("\n").map((line) => estimateTextEm(line.trim())))
      widestLine[colIndex] = Math.max(widestLine[colIndex] ?? 0, lineWidth)
      colIndex += 1
    }
  }
  const oneLine: number[] = []
  for (let index = 0; index < widestLine.length; index++) {
    const width = widestLine[index] ?? 0
    if (width > 0 && width <= ONE_LINE_COLUMN_MAX_EM) {
      oneLine.push(index + 1)
    }
  }
  return oneLine
}

export function TableBlockSheetBody({
  children,
  wrap,
  pinFirstColumn,
  tableRef,
}: {
  children: ReactNode
  wrap: boolean
  pinFirstColumn: boolean
  tableRef?: RefObject<HTMLTableElement | null>
}) {
  const hostRef = useRef<HTMLElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  useTableScrollHints(hostRef, viewportRef, `${wrap}:${pinFirstColumn}`)

  return (
    <section
      ref={hostRef}
      data-testid={tid.tablePreview}
      data-table-block-sheet="true"
      data-table-wrap={wrap ? "true" : "false"}
      data-pin-first-col={pinFirstColumn ? "true" : "false"}
      className="group/table-sheet relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <ScrollArea
        orientation="both"
        viewportRef={viewportRef}
        className="min-h-0 flex-1 bg-background"
        contentClassName="min-h-full w-max min-w-full pb-6"
      >
        <table
          ref={tableRef}
          data-streamdown="table"
          className="w-max min-w-full"
        >
          {children}
        </table>
      </ScrollArea>
      <div
        aria-hidden="true"
        data-table-scroll-hint-right=""
        className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-linear-to-l from-background/90 to-transparent opacity-0 transition-opacity duration-150 group-data-[has-more-x=true]/table-sheet:opacity-100 motion-reduce:transition-none"
      />
    </section>
  )
}

function TableBlockSheetSurface({
  open,
  onOpenChange,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  const resize = useSheetResize({
    defaultWidth: DEFAULT_TABLE_SHEET_WIDTH,
    minWidth: MIN_TABLE_SHEET_WIDTH,
  })
  const [wrap, setWrap] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tableRef = useRef<HTMLTableElement | null>(null)
  const dimensions = useMemo(() => measureTableDimensions(children), [children])
  const description = formatTableDimensions(dimensions.rows, dimensions.cols)
  const pinFirstColumn = dimensions.cols >= 3
  const source = useCommunityViewSource(`table-sheet:${dimensions.rows}x${dimensions.cols}`)

  async function copyContent(): Promise<void> {
    const original = source.capture()
    original()
    const table = tableRef.current
    if (!table || typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyState("failed")
      return
    }
    const data = extractTableDataFromElement(table)
    const markdown = tableDataToMarkdown(data)
    try {
      if (typeof ClipboardItem !== "undefined" && typeof navigator.clipboard.write === "function") {
        const item = new ClipboardItem({
          "text/html": new Blob([table.outerHTML], { type: "text/html" }),
          "text/plain": new Blob([markdown], { type: "text/plain" }),
        })
        await navigator.clipboard.write([item])
      } else if (typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(markdown)
      } else {
        throw new Error("Clipboard API unavailable")
      }
      original()
      setCopyState("copied")
    } catch {
      try { original() } catch { return }
      setCopyState("failed")
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      try { original(); setCopyState("idle") } catch {}
    }, 2_000)
  }

  return (
    <SheetContent
      side="right"
      showOverlay
      showCloseButton={false}
      data-message-block-fullscreen="table"
      data-streamdown="table-fullscreen"
      style={{
        "--table-sheet-width": `${resize.width}px`,
        "--table-sheet-max-width": "85vw",
        maxWidth: "none",
      } as CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(22.5rem,var(--table-sheet-width),min(var(--table-sheet-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      <SheetResizeHandle {...resize} />

      <header
        data-slot="sheet-header"
        className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4 sm:px-5"
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <SheetTitle className="truncate text-sm font-semibold tracking-tight text-foreground">
            Table
          </SheetTitle>
          {description && (
            <>
              <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/50">·</span>
              <SheetDescription className="shrink-0 text-xs tabular-nums text-muted-foreground">
                {description}
              </SheetDescription>
            </>
          )}
        </div>

        <div
          role="toolbar"
          aria-label="Table preview actions"
          className="flex shrink-0 items-center gap-0.5"
        >
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={tid.tablePreviewWrap}
            tooltip={wrap ? "Disable cell wrap" : "Wrap cells"}
            aria-label={wrap ? "Disable cell wrap" : "Wrap cells"}
            aria-pressed={wrap}
            onClick={() => setWrap((value) => !value)}
            className={cn(
              "size-10 rounded-lg sm:size-8",
              wrap
                ? "bg-foreground/8 text-foreground dark:bg-white/10"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <WrapText className="size-4" />
          </IconButton>

          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={tid.tablePreviewCopy}
            tooltip={copyState === "copied" ? "Copied" : copyState === "failed" ? "Retry copy" : "Copy table"}
            aria-label={copyState === "failed" ? "Copy failed" : copyState === "copied" ? "Copied" : "Copy table"}
            onClick={() => void copyContent()}
            className={cn(
              "size-10 rounded-lg sm:size-8",
              copyState === "copied" ? "text-approval-pass" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {copyState === "copied" ? <Check className="size-4" /> : <Copy className="size-4" />}
          </IconButton>

          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            tooltip="Close table preview"
            aria-label="Close table preview"
            onClick={() => onOpenChange(false)}
            className="size-10 rounded-lg text-muted-foreground hover:text-foreground sm:size-8"
          >
            <XIcon className="size-4" />
          </IconButton>
        </div>
      </header>

      {open && (
        <TableBlockSheetBody
          wrap={wrap}
          pinFirstColumn={pinFirstColumn}
          tableRef={tableRef}
        >
          {children}
        </TableBlockSheetBody>
      )}
    </SheetContent>
  )
}

export function TableBlockSheet(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange} modal>
      <TableBlockSheetSurface {...props} />
    </Sheet>
  )
}
