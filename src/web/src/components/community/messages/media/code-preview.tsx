"use client"

import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import { community_messages_code_wrap } from "#paraglide/messages/community_messages_code_wrap"
import { community_messages_copy_failed } from "#paraglide/messages/community_messages_copy_failed"
import {
  community_messages_html_preview_copy_failed,
} from "#paraglide/messages/community_messages_html_preview_copy_failed"
import { community_messages_media_formatting } from "#paraglide/messages/community_messages_media_formatting"
import { community_pages_doc_copy_code_aria } from "#paraglide/messages/community_pages_doc_copy_code_aria"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef } from "react"
import { Check, Copy, WrapText } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { copyTextToClipboard } from "@/lib/clipboard"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import type { CodeHighlightResult } from "@/lib/community/messages/code-highlight"
import { formatCodeLanguageLabel, type ShikiLanguage } from "@/lib/community/media/attachment-presentation"
import { tid } from "@/lib/community/testids"
import { HighlightedCodeScrollArea, useCodeHighlightQuery } from "./message-block-sheet-shell"

export function CodePreview({
  content,
  language,
}: {
  content: string
  language: ShikiLanguage | null
}) {
  const source = useCommunityViewSource(`code-preview:${language ?? "plain"}:${content}`)
  const query = useCodeHighlightQuery(content, language)
  const highlight: CodeHighlightResult = query.data ?? { kind: "plain", lines: null, reason: null }
  const [wrap, setWrap] = useAtom(useCreateAtom(false))
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "failed">("idle"))
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    setCopyState("idle")
    return () => { if (copyTimer.current) { clearTimeout(copyTimer.current); copyTimer.current = null } }
  }, [content, language, setCopyState])

  async function copyContent(): Promise<void> {
    const original = source.capture()
    original()
    try {
      await copyTextToClipboard(content)
      original()
      triggerMobileHaptic("success")
      setCopyState("copied")
    } catch {
      try { original() } catch { return }
      setCopyState("failed")
    }
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => { try { original(); setCopyState("idle") } catch {} }, 2_000)
  }

  const label = formatCodeLanguageLabel(language)
  const status = query.isFetching ? community_messages_media_formatting() : highlight.reason

  return (
    <section data-testid={tid.codePreview} className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="flex shrink-0 items-center gap-2 px-2 py-1">
        <span data-testid={tid.codePreviewLanguage} className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {label}
        </span>
        {status && (
          <span data-testid={tid.codePreviewStatus} role="status" className="truncate text-xs text-muted-foreground">
            {status}
          </span>
        )}
        <Button
          data-testid={tid.codePreviewWrap}
          type="button"
          variant={wrap ? "secondary" : "ghost"}
          size="sm"
          aria-pressed={wrap}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapText className="size-3.5" />
          {community_messages_code_wrap()}
        </Button>
        <Button
          data-testid={tid.codePreviewCopy}
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => void copyContent()}
          aria-label={
            copyState === "failed"
              ? community_messages_copy_failed()
              : copyState === "copied"
                ? common_state_copied()
                : community_pages_doc_copy_code_aria()
          }
        >
          {copyState === "copied" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          <span>
            {copyState === "copied"
              ? common_state_copied()
              : copyState === "failed"
                ? community_messages_html_preview_copy_failed()
                : common_action_copy()}
          </span>
        </Button>
      </div>
      <HighlightedCodeScrollArea
        content={content}
        highlight={highlight}
        language={language}
        wrap={wrap}
        gridCols="grid-cols-[3.5rem_minmax(0,1fr)]"
        compactGridCols="grid-cols-[auto_minmax(0,1fr)]"
        scrollClassName="min-h-0 flex-1 bg-background font-mono text-13 leading-relaxed"
        innerPaddingClass="py-3"
        gutterClassName="select-none border-r border-border/60 pr-3 text-right text-muted-foreground/60"
        compactGutterClassName="select-none border-r border-border/60 px-3 text-right text-muted-foreground/60"
        codeClassName="px-4"
      />
    </section>
  )
}
