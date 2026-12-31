"use client"

import * as m from "#paraglide/messages"
import { community_messages_table_title } from "#paraglide/messages/community_messages_table_title"
import "../markdown/streamdown-message.css"
import {
  Children,
  isValidElement,
  useMemo,
  useRef,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import { extractTableDataFromElement, tableDataToMarkdown } from "streamdown/core"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useTableScrollHints } from "@/hooks/community/use-message-block-actions"
import { copyRichTextToClipboard } from "@/lib/clipboard"
import { tid } from "@/lib/community/testids"
import { MessageBlockSheetShell } from "./message-block-sheet-shell"

const DEFAULT_TABLE_SHEET_WIDTH = 780
const MIN_TABLE_SHEET_WIDTH = 360

type TableElementLike = ReactElement<{
  children?: ReactNode
  node?: { tagName?: string }
  "data-streamdown"?: string
}>

const STREAMDOWN_TAG_MAP: Record<string, string> = {
  "table-header": "thead",
  "table-body": "tbody",
  "table-row": "tr",
  "table-header-cell": "th",
  "table-cell": "td",
}

function resolveTableTag(node: ReactNode): string | null {
  if (!isValidElement<TableElementLike["props"]>(node)) return null
  if (typeof node.type === "string") return node.type.toLowerCase()
  const hastTag = node.props.node?.tagName
  if (typeof hastTag === "string") return hastTag.toLowerCase()
  const streamdownSlot = node.props["data-streamdown"]
  return streamdownSlot ? (STREAMDOWN_TAG_MAP[streamdownSlot] ?? null) : null
}

function countRowCells(row: TableElementLike): number {
  let count = 0
  for (const child of Children.toArray(row.props.children)) {
    const tag = resolveTableTag(child)
    if (tag === "th" || tag === "td") count += 1
    else if (isValidElement<{ children?: ReactNode }>(child)) count += countRowCells(child as TableElementLike)
  }
  return count
}

function collectSectionRows(node: ReactNode): TableElementLike[] {
  const rows: TableElementLike[] = []
  for (const child of Children.toArray(node)) {
    if (!isValidElement<TableElementLike["props"]>(child)) continue
    if (resolveTableTag(child) === "tr") rows.push(child)
    else if (child.props.children !== undefined) rows.push(...collectSectionRows(child.props.children))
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
    if (tag === "tbody" || tag === "thead" || tag === "tfoot") {
      const rows = collectSectionRows(child.props.children)
      if (tag === "tbody") {
        hasBody = true
        bodyRows += rows.length
      }
      for (const row of rows) cols = Math.max(cols, countRowCells(row))
    } else if (tag === "tr") {
      fallbackRows += 1
      cols = Math.max(cols, countRowCells(child))
    } else if (child.props.children !== undefined) {
      const nested = measureTableDimensions(child.props.children)
      if (nested.rows > 0) fallbackRows += nested.rows
      cols = Math.max(cols, nested.cols)
    }
  }

  return { rows: hasBody ? bodyRows : fallbackRows, cols }
}

export function formatTableDimensions(rows: number, cols: number): string {
  const parts: string[] = []
  if (rows > 0) {
    parts.push(
      rows === 1
        ? m.community_messages_media_rows_one()
        : m.community_messages_media_rows_many({ count: String(rows) }),
    )
  }
  if (cols > 0) {
    parts.push(
      cols === 1
        ? m.community_messages_media_cols_one()
        : m.community_messages_media_cols_many({ count: String(cols) }),
    )
  }
  return parts.join(" · ")
}

export { classifyInlineTableOneLineColumns } from "./table-block-layout"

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
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  useTableScrollHints(hostRef, viewportRef, `${wrap}:${pinFirstColumn}`)

  return (
    <div
      ref={hostRef}
      data-testid={tid.tablePreview}
      data-table-block-sheet="true"
      data-sidepane-quote-body="table"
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
        <table ref={tableRef} data-streamdown="table" className="w-max min-w-full">
          {children}
        </table>
      </ScrollArea>
      <div
        aria-hidden="true"
        data-table-scroll-hint-right=""
        className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-linear-to-l from-background/90 to-transparent opacity-0 transition-opacity duration-150 group-data-[has-more-x=true]/table-sheet:opacity-100 motion-reduce:transition-none"
      />
    </div>
  )
}

export function TableBlockSheet({
  open,
  onOpenChange,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  const tableRef = useRef<HTMLTableElement | null>(null)
  const dimensions = useMemo(() => measureTableDimensions(children), [children])
  const description = formatTableDimensions(dimensions.rows, dimensions.cols)
  const pinFirstColumn = dimensions.cols >= 3

  async function copyTable(): Promise<boolean> {
    const table = tableRef.current
    if (!table) return false
    const markdown = tableDataToMarkdown(extractTableDataFromElement(table))
    await copyRichTextToClipboard({ html: table.outerHTML, plainText: markdown })
    return true
  }

  return (
    <MessageBlockSheetShell
      open={open}
      onOpenChange={onOpenChange}
      defaultWidth={DEFAULT_TABLE_SHEET_WIDTH}
      minWidth={MIN_TABLE_SHEET_WIDTH}
      fullscreenKind="table"
      streamdownAttr="table-fullscreen"
      title={community_messages_table_title()}
      description={description}
      toolbarLabel={m.community_messages_media_table_preview_actions()}
      wrapTestId={tid.tablePreviewWrap}
      wrapEnabledLabel={m.community_messages_media_disable_cell_wrap()}
      wrapDisabledLabel={m.community_messages_media_wrap_cells()}
      copyTestId={tid.tablePreviewCopy}
      copyIdleLabel={m.community_messages_block_copy_table()}
      closeLabel={m.community_messages_media_close_table_preview()}
      sourceKey={`table-sheet:${dimensions.rows}x${dimensions.cols}`}
      defaultWrap={false}
      onCopy={copyTable}
    >
      {(wrap) => open && (
        <TableBlockSheetBody wrap={wrap} pinFirstColumn={pinFirstColumn} tableRef={tableRef}>
          {children}
        </TableBlockSheetBody>
      )}
    </MessageBlockSheetShell>
  )
}
