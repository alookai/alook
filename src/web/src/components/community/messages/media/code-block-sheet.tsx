"use client"

import { useRef, useState, type CSSProperties, type ReactNode } from "react"
import { useQuery } from "@tanstack/react-query"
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
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import {
  formatCodeLanguageLabel,
  resolveCodeFenceLanguage,
  type ShikiLanguage,
} from "@/lib/community/media/attachment-presentation"
import {
  highlightCode,
  MAX_CODE_HIGHLIGHT_LINES,
  type CodeHighlightResult,
  type CodeToken,
} from "@/lib/community/messages/code-highlight"
import { tid } from "@/lib/community/testids"
import { copyTextToClipboard } from "@/lib/clipboard"
import { cn } from "@/lib/utils"

const DEFAULT_CODE_SHEET_WIDTH = 720
const MIN_CODE_SHEET_WIDTH = 360

type TokenStyle = CSSProperties & {
  "--code-token-light"?: string
  "--code-token-dark"?: string
}

function tokenStyle(token: CodeToken): TokenStyle {
  const fontStyle = token.light.fontStyle ?? token.dark.fontStyle ?? 0
  const decorations = [
    fontStyle & 4 ? "underline" : "",
    fontStyle & 8 ? "line-through" : "",
  ].filter(Boolean).join(" ")
  return {
    "--code-token-light": token.light.color,
    "--code-token-dark": token.dark.color,
    fontStyle: fontStyle & 1 ? "italic" : undefined,
    fontWeight: fontStyle & 2 ? 600 : undefined,
    textDecoration: decorations || undefined,
  }
}

function gutterWidthClass(maxLineNumber: number): string {
  if (maxLineNumber >= 1000) return "grid-cols-[3.5rem_minmax(0,1fr)]"
  if (maxLineNumber >= 100) return "grid-cols-[2.75rem_minmax(0,1fr)]"
  return "grid-cols-[2.25rem_minmax(0,1fr)]"
}

function lineNumberColumn(count: number, startLine: number): string {
  return Array.from({ length: count }, (_, index) => String(startLine + index)).join("\n")
}

function normalizeDisplayedCode(code: string): string {
  return code.endsWith("\n") ? code.slice(0, -1) : code
}

function formatCodeSheetDescription(lineCount: number, redacted: boolean): string {
  const linesLabel = lineCount === 1 ? "1 line" : `${lineCount} lines`
  return redacted ? `Redacted · ${linesLabel}` : linesLabel
}

export function CodeBlockSheetBody({
  content,
  language,
  wrap,
  startLine = 1,
  showLineNumbers = true,
  customLines,
}: {
  content: string
  language: ShikiLanguage | null
  wrap: boolean
  startLine?: number
  showLineNumbers?: boolean
  customLines?: ReactNode[]
}) {
  const query = useQuery({
    queryKey: ["community", "code-highlight", language, content],
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    enabled: customLines === undefined,
    queryFn: async ({ signal }) => {
      const result = await highlightCode(content, language)
      if (signal.aborted) throw new DOMException("Retired code preview", "AbortError")
      return result
    },
  })
  const highlight: CodeHighlightResult = customLines !== undefined
    ? { kind: "plain", lines: null, reason: null }
    : (query.data ?? { kind: "plain", lines: null, reason: null })
  const fallbackLines = content.split("\n")
  const lines = customLines ?? (highlight.kind === "highlighted" ? highlight.lines : fallbackLines)
  const useCompactPlainText = customLines === undefined && highlight.kind === "plain" && fallbackLines.length > MAX_CODE_HIGHLIGHT_LINES
  const maxLineNumber = startLine + lines.length - 1
  const gridCols = showLineNumbers ? gutterWidthClass(maxLineNumber) : "grid-cols-[minmax(0,1fr)]"

  return (
    <section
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
      <ScrollArea
        orientation="both"
        className="min-h-0 flex-1 bg-background font-mono text-sm leading-6"
        contentClassName={wrap ? "min-h-full w-full min-w-0" : "min-h-full w-max min-w-full"}
      >
        {useCompactPlainText ? (
          <div className={cn("grid min-h-full py-4 sm:py-5", gridCols, !wrap && "w-max min-w-full")}>
            {showLineNumbers && (
              <pre
                aria-hidden="true"
                data-code-preview-line-numbers
                className="select-none border-r border-border/50 pr-2.5 text-right text-xs leading-6 tabular-nums text-muted-foreground/45"
              >
                {lineNumberColumn(fallbackLines.length, startLine)}
              </pre>
            )}
            <pre
              className={cn(
                "min-w-0 select-text px-3.5 text-foreground sm:px-5",
                wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
              )}
            >
              {content}
            </pre>
          </div>
        ) : (
          <div className={cn("select-text py-4 sm:py-5", wrap ? "w-full min-w-0" : "min-w-max")}>
            {lines.map((line, index) => (
              <div key={index} className={cn("grid min-h-6 items-start", gridCols)}>
                {showLineNumbers && (
                  <span
                    aria-hidden="true"
                    data-code-preview-line-numbers
                    className="select-none border-r border-border/50 pr-2.5 text-right text-xs leading-6 tabular-nums text-muted-foreground/45"
                  >
                    {startLine + index}
                  </span>
                )}
                <code
                  className={cn(
                    "block min-w-0 select-text px-3.5 text-foreground sm:px-5",
                    wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
                  )}
                >
                  {customLines !== undefined
                    ? (line as ReactNode)
                    : highlight.kind === "highlighted"
                      ? (line as CodeToken[]).map((token, tokenIndex) => (
                          <span
                            key={tokenIndex}
                            style={tokenStyle(token)}
                            className="text-(--code-token-light) dark:text-(--code-token-dark)"
                          >
                            {token.content}
                          </span>
                        ))
                      : (line as string) || "\u200b"}
                </code>
              </div>
            ))}
          </div>
        )}
      </ScrollArea>
    </section>
  )
}

function CodeBlockSheetSurface({
  open,
  onOpenChange,
  code,
  language,
  lineNumbers = true,
  startLine = 1,
  customLines,
  redacted = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  code: string
  language?: string
  lineNumbers?: boolean
  startLine?: number
  customLines?: ReactNode[]
  redacted?: boolean
}) {
  const resize = useSheetResize({
    defaultWidth: DEFAULT_CODE_SHEET_WIDTH,
    minWidth: MIN_CODE_SHEET_WIDTH,
  })
  const [wrap, setWrap] = useState(true)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const source = useCommunityViewSource(`code-sheet:${language ?? "plain"}:${code}`)

  const shikiLanguage = resolveCodeFenceLanguage(language)
  const title = formatCodeLanguageLabel(shikiLanguage, language, "Code")
  const displayCode = normalizeDisplayedCode(code)
  const lineCount = customLines ? customLines.length : displayCode.split("\n").length
  const description = formatCodeSheetDescription(lineCount, redacted)

  async function copyContent(): Promise<void> {
    const original = source.capture()
    original()
    try {
      await copyTextToClipboard(code)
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
      data-message-block-fullscreen="code"
      style={{
        "--code-sheet-width": `${resize.width}px`,
        "--code-sheet-max-width": "85vw",
        maxWidth: "none",
      } as CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(22.5rem,var(--code-sheet-width),min(var(--code-sheet-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      <SheetResizeHandle {...resize} />

      <header
        data-slot="sheet-header"
        className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border/70 px-4 sm:px-5"
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <SheetTitle className="truncate text-sm font-semibold tracking-tight text-foreground">
            {title}
          </SheetTitle>
          <span aria-hidden="true" className="shrink-0 text-xs text-muted-foreground/50">·</span>
          <SheetDescription className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {description}
          </SheetDescription>
        </div>

        <div
          role="toolbar"
          aria-label="Code preview actions"
          className="flex shrink-0 items-center gap-0.5"
        >
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={tid.codePreviewWrap}
            tooltip={wrap ? "Disable line wrap" : "Wrap lines"}
            aria-label={wrap ? "Disable line wrap" : "Wrap lines"}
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
            data-testid={tid.codePreviewCopy}
            tooltip={copyState === "copied" ? "Copied" : copyState === "failed" ? "Retry copy" : "Copy code"}
            aria-label={copyState === "failed" ? "Copy failed" : copyState === "copied" ? "Copied" : "Copy code"}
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
            tooltip="Close code preview"
            aria-label="Close code preview"
            onClick={() => onOpenChange(false)}
            className="size-10 rounded-lg text-muted-foreground hover:text-foreground sm:size-8"
          >
            <XIcon className="size-4" />
          </IconButton>
        </div>
      </header>

      {open && (
        <CodeBlockSheetBody
          content={displayCode}
          language={shikiLanguage}
          wrap={wrap}
          startLine={startLine}
          showLineNumbers={lineNumbers}
          customLines={customLines}
        />
      )}
    </SheetContent>
  )
}

export function CodeBlockSheet(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  code: string
  language?: string
  lineNumbers?: boolean
  startLine?: number
  customLines?: ReactNode[]
  redacted?: boolean
}) {
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange} modal>
      <CodeBlockSheetSurface {...props} />
    </Sheet>
  )
}
