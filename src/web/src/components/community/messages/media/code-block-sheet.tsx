"use client"

import * as m from "#paraglide/messages"
import {
  formatCodeLanguageLabel,
  resolveCodeFenceLanguage,
  type ShikiLanguage,
} from "@/lib/community/media/attachment-presentation"
import type { CodeHighlightResult } from "@/lib/community/messages/code-highlight"
import { tid } from "@/lib/community/testids"
import { copyTextToClipboard } from "@/lib/clipboard"
import {
  HighlightedCodeScrollArea,
  MessageBlockSheetShell,
  useCodeHighlightQuery,
} from "./message-block-sheet-shell"

const DEFAULT_CODE_SHEET_WIDTH = 720
const MIN_CODE_SHEET_WIDTH = 360

function gutterWidthClass(maxLineNumber: number): string {
  if (maxLineNumber >= 1000) return "grid-cols-[3.5rem_minmax(0,1fr)]"
  if (maxLineNumber >= 100) return "grid-cols-[2.75rem_minmax(0,1fr)]"
  return "grid-cols-[2.25rem_minmax(0,1fr)]"
}

function normalizeDisplayedCode(code: string): string {
  return code.endsWith("\n") ? code.slice(0, -1) : code
}

function formatCodeSheetDescription(lineCount: number): string {
  return lineCount === 1
    ? m.community_messages_media_lines_one()
    : m.community_messages_media_lines_many({ count: String(lineCount) })
}

export function CodeBlockSheetBody({
  content,
  language,
  wrap,
  startLine = 1,
  showLineNumbers = true,
}: {
  content: string
  language: ShikiLanguage | null
  wrap: boolean
  startLine?: number
  showLineNumbers?: boolean
}) {
  const query = useCodeHighlightQuery(content, language)
  const highlight: CodeHighlightResult = query.data ?? { kind: "plain", lines: null, reason: null }
  const lineCount = highlight.kind === "highlighted" ? highlight.lines.length : content.split("\n").length
  const gridCols = showLineNumbers ? gutterWidthClass(startLine + lineCount - 1) : "grid-cols-[minmax(0,1fr)]"

  return (
    <div
      data-testid={tid.codePreview}
      className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {highlight.reason && (
        <div
          data-testid={tid.codePreviewStatus}
          role="status"
          className="shrink-0 border-b border-border/50 px-4 py-1.5 text-xs text-muted-foreground sm:px-5"
        >
          {highlight.reason}
        </div>
      )}
      <HighlightedCodeScrollArea
        content={content}
        highlight={highlight}
        language={language}
        wrap={wrap}
        startLine={startLine}
        showLineNumbers={showLineNumbers}
        gridCols={gridCols}
        compactGridCols={gridCols}
        scrollClassName="min-h-0 flex-1 bg-background font-mono text-sm leading-6"
        innerPaddingClass="py-4 sm:py-5"
        gutterClassName="select-none border-r border-border/50 pr-2.5 text-right text-xs leading-6 tabular-nums text-muted-foreground/45"
        codeClassName="px-3.5 text-foreground sm:px-5"
      />
    </div>
  )
}

export function CodeBlockSheet({
  open,
  onOpenChange,
  code,
  language,
  lineNumbers = true,
  startLine = 1,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  code: string
  language?: string
  lineNumbers?: boolean
  startLine?: number
}) {
  const shikiLanguage = resolveCodeFenceLanguage(language)
  const title = formatCodeLanguageLabel(shikiLanguage, language, m.community_messages_block_code_title())
  const displayCode = normalizeDisplayedCode(code)
  const description = formatCodeSheetDescription(displayCode.split("\n").length)

  return (
    <MessageBlockSheetShell
      open={open}
      onOpenChange={onOpenChange}
      defaultWidth={DEFAULT_CODE_SHEET_WIDTH}
      minWidth={MIN_CODE_SHEET_WIDTH}
      fullscreenKind="code"
      title={title}
      description={description}
      toolbarLabel={m.community_messages_media_code_preview_actions()}
      wrapTestId={tid.codePreviewWrap}
      wrapEnabledLabel={m.community_messages_media_disable_line_wrap()}
      wrapDisabledLabel={m.community_messages_media_wrap_lines()}
      copyTestId={tid.codePreviewCopy}
      copyIdleLabel={m.community_pages_doc_copy_code_aria()}
      closeLabel={m.community_messages_media_close_code_preview()}
      sourceKey={`code-sheet:${language ?? "plain"}:${code}`}
      defaultWrap
      onCopy={() => copyTextToClipboard(code)}
    >
      {(wrap) => open && (
        <CodeBlockSheetBody
          content={displayCode}
          language={shikiLanguage}
          wrap={wrap}
          startLine={startLine}
          showLineNumbers={lineNumbers}
        />
      )}
    </MessageBlockSheetShell>
  )
}
