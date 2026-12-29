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
  SheetResizeHandle,
  SheetTitle,
  useDesktopPaneSheetEmbedded,
  useSheetResize,
} from "@/components/community/shell/desktop-tabs/desktop-pane-sheet"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { ShikiLanguage } from "@/lib/community/media/attachment-presentation"
import {
  highlightCode,
  MAX_CODE_HIGHLIGHT_LINES,
  type CodeHighlightResult,
  type CodeToken,
} from "@/lib/community/messages/code-highlight"
import { cn } from "@/lib/utils"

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

export function useCodeHighlightQuery(content: string, language: ShikiLanguage | null) {
  return useQuery({
    queryKey: ["community", "code-highlight", language, content],
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await highlightCode(content, language)
      if (signal.aborted) throw new DOMException("Retired code preview", "AbortError")
      return result
    },
  })
}

export function HighlightedCodeScrollArea({
  content,
  highlight,
  language,
  wrap,
  startLine = 1,
  showLineNumbers = true,
  gridCols,
  compactGridCols,
  scrollClassName,
  innerPaddingClass,
  gutterClassName,
  compactGutterClassName,
  codeClassName,
}: {
  content: string
  highlight: CodeHighlightResult
  language?: string | null
  wrap: boolean
  startLine?: number
  showLineNumbers?: boolean
  gridCols: string
  compactGridCols: string
  scrollClassName: string
  innerPaddingClass: string
  gutterClassName: string
  compactGutterClassName?: string
  codeClassName: string
}) {
  const fallbackLines = content.split("\n")
  const lines = highlight.kind === "highlighted" ? highlight.lines : fallbackLines
  const useCompactPlainText = highlight.kind === "plain" && fallbackLines.length > MAX_CODE_HIGHLIGHT_LINES

  return (
    <ScrollArea
      orientation="both"
      className={scrollClassName}
      contentClassName={wrap ? "min-h-full w-full min-w-0" : "min-h-full w-max min-w-full"}
    >
      {useCompactPlainText ? (
        <div className={cn("grid min-h-full", innerPaddingClass, compactGridCols, !wrap && "w-max min-w-full")}>
          {showLineNumbers && (
            <pre
              aria-hidden="true"
              data-code-preview-line-numbers
              data-selection-quote-ignore=""
              className={compactGutterClassName ?? gutterClassName}
            >
              {Array.from({ length: fallbackLines.length }, (_, index) => String(startLine + index)).join("\n")}
            </pre>
          )}
          <pre
            data-sidepane-quote-body="code"
            data-code-language={language ?? ""}
            className={cn(
              "min-w-0 select-text text-foreground",
              codeClassName,
              wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
            )}
          >
            {content}
          </pre>
        </div>
      ) : (
        <div
          data-sidepane-quote-body="code"
          data-code-language={language ?? ""}
          className={cn("select-text", innerPaddingClass, wrap ? "w-full min-w-0" : "min-w-max")}
        >
          {lines.map((line, index) => (
            <div key={index} data-code-preview-line="" className={cn("grid min-h-6 items-start", gridCols)}>
              {showLineNumbers && (
                <span
                  aria-hidden="true"
                  data-code-preview-line-numbers
                  data-selection-quote-ignore=""
                  className={gutterClassName}
                >
                  {startLine + index}
                </span>
              )}
              <code
                className={cn(
                  "block min-w-0 select-text",
                  codeClassName,
                  wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre",
                )}
              >
                {highlight.kind === "highlighted"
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
  )
}

function useCopyFeedback(sourceKey: string) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const source = useCommunityViewSource(sourceKey)

  async function runCopy(performCopy: () => Promise<boolean | void>): Promise<void> {
    const original = source.capture()
    original()
    try {
      const ok = await performCopy()
      original()
      setCopyState(ok === false ? "failed" : "copied")
      if (ok === false) return
    } catch {
      try { original() } catch { return }
      setCopyState("failed")
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => {
      try { original(); setCopyState("idle") } catch {}
    }, 2_000)
  }

  return { copyState, runCopy }
}

function MessageBlockSheetContent({
  onOpenChange,
  defaultWidth,
  minWidth,
  fullscreenKind,
  streamdownAttr,
  title,
  description,
  toolbarLabel,
  wrapTestId,
  wrapEnabledLabel,
  wrapDisabledLabel,
  copyTestId,
  copyIdleLabel,
  closeLabel,
  sourceKey,
  defaultWrap,
  onCopy,
  children,
}: {
  onOpenChange: (open: boolean) => void
  defaultWidth: number
  minWidth: number
  fullscreenKind: "code" | "table"
  streamdownAttr?: string
  title: string
  description: string
  toolbarLabel: string
  wrapTestId: string
  wrapEnabledLabel: string
  wrapDisabledLabel: string
  copyTestId: string
  copyIdleLabel: string
  closeLabel: string
  sourceKey: string
  defaultWrap: boolean
  onCopy: () => Promise<boolean | void>
  children: (wrap: boolean) => ReactNode
}) {
  const hosted = useDesktopPaneSheetEmbedded()
  const resize = useSheetResize({ defaultWidth, minWidth })
  const [wrap, setWrap] = useState(defaultWrap)
  const { copyState, runCopy } = useCopyFeedback(sourceKey)
  const wrapLabel = wrap ? wrapEnabledLabel : wrapDisabledLabel

  return (
    <SheetContent
      side="right"
      showOverlay
      showCloseButton={false}
      data-message-block-fullscreen={fullscreenKind}
      data-streamdown={streamdownAttr}
      style={{
        "--block-sheet-width": `${resize.width}px`,
        "--block-sheet-max-width": "85vw",
        maxWidth: "none",
      } as CSSProperties}
      className={cn(
        "data-[side=right]:h-full data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:overflow-hidden",
        "data-[side=right]:sm:inset-y-2 data-[side=right]:sm:right-2 data-[side=right]:sm:h-auto data-[side=right]:sm:w-[clamp(22.5rem,var(--block-sheet-width),min(var(--block-sheet-max-width),calc(var(--app-safe-width)-1rem)))] data-[side=right]:sm:rounded-xl data-[side=right]:sm:border",
      )}
    >
      <SheetResizeHandle {...resize} />

      <header
        data-slot="sheet-header"
        className="flex h-13 shrink-0 items-center justify-between gap-2 px-4 sm:px-5"
      >
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <SheetTitle className="truncate text-sm font-semibold tracking-tight text-foreground">
            {title}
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

        <div role="toolbar" aria-label={toolbarLabel} className="flex shrink-0 items-center gap-0.5">
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid={wrapTestId}
            tooltip={wrapLabel}
            aria-label={wrapLabel}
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
            data-testid={copyTestId}
            tooltip={copyState === "copied" ? "Copied" : copyState === "failed" ? "Retry copy" : copyIdleLabel}
            aria-label={copyState === "failed" ? "Copy failed" : copyState === "copied" ? "Copied" : copyIdleLabel}
            onClick={() => void runCopy(onCopy)}
            className={cn(
              "size-10 rounded-lg sm:size-8",
              copyState === "copied" ? "text-approval-pass" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {copyState === "copied" ? <Check className="size-4" /> : <Copy className="size-4" />}
          </IconButton>

          {hosted ? null : (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-sm"
              tooltip={closeLabel}
              aria-label={closeLabel}
              onClick={() => onOpenChange(false)}
              className="size-10 rounded-lg text-muted-foreground hover:text-foreground sm:size-8"
            >
              <XIcon className="size-4" />
            </IconButton>
          )}
        </div>
      </header>

      {children(wrap)}
    </SheetContent>
  )
}

export function MessageBlockSheetShell(
  props: { open: boolean } & Parameters<typeof MessageBlockSheetContent>[0],
) {
  const { open, onOpenChange, ...rest } = props
  return (
    <Sheet open={open} onOpenChange={onOpenChange} modal>
      <MessageBlockSheetContent onOpenChange={onOpenChange} {...rest} />
    </Sheet>
  )
}
