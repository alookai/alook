"use client"

import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { MousePointerClick } from "lucide-react"
import { toast } from "sonner"
import * as m from "#paraglide/messages"
import { Copy, X } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import {
  cleanAnnotateField,
  type HtmlPreviewAnnotateBindings,
  type HtmlPreviewAnnotatePick,
} from "@/hooks/community/use-html-preview-bridge"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextWithFeedback } from "@/lib/clipboard"
import { splitHttpOriginPath } from "@/lib/community/media/local-preview-url"
import { resolveSafeBacktickFence } from "@/lib/community/messages/message-selection-quote"
import { maxQuoteCharsForKind } from "@/lib/community/messages/quote-chip-extension"
import { useActiveSlotComposer } from "@/lib/community/messages/slot-composer"
import { cn } from "@/lib/utils"

const MAX_NOTES = 20
const BADGE_CLS = "inline-flex shrink-0 items-center justify-center rounded-full text-xs font-medium"
const DOCK_CARD_CLS =
  "flex flex-col gap-2 rounded-xl bg-card p-2.5 text-card-foreground shadow-sm ring-1 ring-border/60"

export type AnnotateNote = HtmlPreviewAnnotatePick & { noteKey?: number; path?: string; comment: string }
type QueuedNote = AnnotateNote & { noteKey: number }
type PendingPick = HtmlPreviewAnnotatePick & { path?: string }
export type AnnotateTelemetrySurface = "html_sidepanel" | "local_preview"

const pluralNotes = (n: number) => `${n} ${n === 1 ? "note" : "notes"}`
const isImeKey = (e: ReactKeyboardEvent) =>
  e.nativeEvent.isComposing
  || e.key === "Process"
  || (e.nativeEvent as unknown as { keyCode?: number }).keyCode === 229

function stopEvent(e: ReactKeyboardEvent) {
  e.preventDefault()
  e.stopPropagation()
}

function trimField(raw: string, maxLen: number, ellipsis = false): string {
  const clean = cleanAnnotateField(raw, ellipsis ? maxLen + 1 : maxLen)
  return !ellipsis || clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

function inlineCode(raw: string, maxLen = 400, ellipsis = false): string {
  const clean = trimField(raw, maxLen, ellipsis)
  const fence = resolveSafeBacktickFence(clean, 0)
  return clean.startsWith("`") || clean.endsWith("`") ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`
}

export function formatAnnotateMarkdown(targetRef: string, items: readonly AnnotateNote[]): string {
  const budget = maxQuoteCharsForKind("html")
  const ref = cleanAnnotateField(targetRef, 400) || "html"
  const parsed = splitHttpOriginPath(ref)
  const paths = new Set(items.map((item) => item.path).filter(Boolean))
  const perNotePath = Boolean(parsed && (paths.size > 1 || (paths.size === 1 && !paths.has(parsed.path))))
  const rawHeaderRef = perNotePath && parsed ? parsed.origin : ref
  const maxHeaderRef = Math.max(32, budget - items.length * 40 - 16)
  const header = `Notes on ${inlineCode(rawHeaderRef, Math.min(400, maxHeaderRef), rawHeaderRef.length > maxHeaderRef)}`

  const full = `${header}\n${items.map((item, i) => [
    `${i + 1}.`,
    perNotePath && item.path ? inlineCode(item.path, 200) : "",
    inlineCode(`<${item.tag}>`, 34),
    inlineCode(item.selector, 200),
    item.components ? `in ${inlineCode(item.components, 200)}` : "",
    item.source ? `at ${inlineCode(item.source, 200)}` : "",
    item.text ? `(${inlineCode(item.text, 80)})` : "",
    `— ${cleanAnnotateField(item.comment, 1000)}`,
  ].filter(Boolean).join(" ")).join("\n")}`
  if (full.length <= budget || items.length === 0) return full.slice(0, budget)

  const perLine = Math.max(24, Math.floor((budget - header.length - items.length) / items.length))
  const selMax = Math.min(40, Math.max(12, Math.floor(perLine / 3)))
  const compact = items.map((item, i) => {
    let base = `${i + 1}. ${perNotePath && item.path ? `${inlineCode(item.path, 28, true)} ` : ""}`
      + `${inlineCode(`<${item.tag}>`, 20)} ${inlineCode(item.selector, selMax, true)}`
    for (const [kw, val, lim] of [["at", item.source, 44], ["in", item.components, 40]] as const) {
      if (!val) continue
      const part = ` ${kw} ${inlineCode(val, lim, true)}`
      if (base.length + part.length + 20 <= perLine) base += part
    }
    const room = perLine - base.length - 3
    const line = room >= 4 ? `${base} — ${trimField(item.comment, room, true)}` : base
    return line.length <= perLine ? line : `${line.slice(0, perLine - 1)}…`
  })
  return `${header}\n${compact.join("\n")}`.slice(0, budget)
}

export function AnnotateSidepanelShell({
  targetRef, pillLabel, telemetrySurface, resetKey, canAnnotate, currentPath,
  sourceMessageId = null, sourceChannelId = null, toolbarLeading, toolbarActions, children,
}: {
  targetRef: string
  pillLabel: string
  telemetrySurface: AnnotateTelemetrySurface
  resetKey: string | null
  canAnnotate: boolean
  currentPath?: string
  sourceMessageId?: string | null
  sourceChannelId?: string | null
  toolbarLeading?: ReactNode
  toolbarActions?: ReactNode
  children: (bindings: HtmlPreviewAnnotateBindings) => ReactNode
}) {
  const activeComposer = useActiveSlotComposer(useDesktopSlotId())
  const nextNoteKeyRef = useRef(1)
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  const [annotating, setAnnotating] = useState(false)
  const [copying, setCopying] = useState(false)
  const [notes, setNotes] = useState<QueuedNote[]>([])
  const [pendingPick, setPendingPick] = useState<PendingPick | null>(null)
  const [draft, setDraft] = useState("")
  const [prevResetKey, setPrevResetKey] = useState<string | null>(resetKey)

  const focusRoot = () => rootEl?.focus({ preventScroll: true })
  const clearPending = (refocus = false) => {
    setPendingPick(null)
    setDraft("")
    if (refocus) focusRoot()
  }
  const clearQueue = (refocus = false) => {
    setNotes([])
    clearPending(refocus)
  }
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    if (prevResetKey !== null) clearQueue()
  }
  if (!canAnnotate && annotating) setAnnotating(false)

  const annotatePins = useMemo(
    () => ({ ids: notes.map((n) => n.id), activeId: pendingPick?.id ?? null }),
    [notes, pendingPick],
  )
  const checkNoteCap = () => notes.length < MAX_NOTES || (toast("Up to 20 notes at a time"), false)
  const canAppend = (list: readonly QueuedNote[], pick: PendingPick | null, comment: string) =>
    Boolean(pick && comment && list.length < MAX_NOTES && !list.some((n) => n.id === pick.id))
  const toggleAnnotating = () => {
    const next = !annotating
    if (!next) clearPending()
    setAnnotating(next)
    trackAnalyticsEvent({
      kind: "feature", name: "html_annotate.toggle", surface: telemetrySurface, target: next ? "on" : "off",
    })
  }
  const handlePick = (pick: HtmlPreviewAnnotatePick) => {
    if (!checkNoteCap() || notes.some((n) => n.id === pick.id)) return
    setPendingPick({ ...pick, path: currentPath })
    trackAnalyticsEvent({ kind: "interaction", name: "html_annotate.pick", surface: telemetrySurface })
  }
  const commitPendingPick = () => {
    const comment = draft.trim()
    if (!pendingPick || !comment || !checkNoteCap()) return
    const noteKey = nextNoteKeyRef.current++
    setNotes((prev) => (
      canAppend(prev, pendingPick, comment)
        ? [...prev, { ...pendingPick, noteKey, path: pendingPick.path ?? currentPath, comment }]
        : prev
    ))
    clearPending(true)
  }
  const submitNotes = () => {
    if (copying) return
    const trimmed = draft.trim()
    const finalNotes: AnnotateNote[] = canAppend(notes, pendingPick, trimmed)
      ? [...notes, { ...pendingPick!, path: pendingPick!.path ?? currentPath, comment: trimmed }]
      : notes
    if (finalNotes.length === 0) return
    const quotedText = formatAnnotateMarkdown(targetRef, finalNotes)
    const done = (target: "composer" | "clipboard") => {
      trackAnalyticsEvent({
        kind: "feature", name: "html_annotate.insert",
        surface: telemetrySurface, target, value: finalNotes.length,
      })
      clearQueue()
      setAnnotating(false)
    }
    const label = cleanAnnotateField(pillLabel, 120) || "HTML preview"
    const sameChannel = Boolean(sourceChannelId && sourceMessageId && activeComposer?.channelId === sourceChannelId)
    if (activeComposer?.insertQuote({
      messageId: sameChannel ? sourceMessageId : null,
      kind: "html",
      preview: `${pluralNotes(finalNotes.length)} · ${label}`,
      quotedText,
    })) {
      done("composer")
      return
    }
    setCopying(true)
    void copyTextWithFeedback(quotedText, {
      onSuccess: () => {
        toast.success("Copied notes to clipboard")
        done("clipboard")
      },
      onError: () => toast.error("Couldn't copy notes"),
    }).finally(() => setCopying(false))
  }
  const dismissOneLevel = (): boolean => {
    if (pendingPick) {
      clearPending(true)
      return true
    }
    if (annotating) {
      setAnnotating(false)
      focusRoot()
      return true
    }
    return false
  }
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeKey(e)) {
      if (e.key === "Escape") e.stopPropagation()
      return
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && (notes.length > 0 || (pendingPick && draft.trim()))) {
      stopEvent(e)
      submitNotes()
    } else if (e.key === "Escape" && !e.repeat && dismissOneLevel()) {
      stopEvent(e)
    }
  }
  const removeNote = (noteKey: number) => {
    setNotes((prev) => prev.filter((item) => item.noteKey !== noteKey))
    focusRoot()
  }

  const canInsert = activeComposer !== null
  const totalCount = notes.length + (pendingPick && draft.trim() ? 1 : 0)

  return (
    <div
      ref={setRootEl} tabIndex={-1} data-slot="html-sidepanel-pane" onKeyDown={handleKeyDown}
      className="flex size-full min-h-0 flex-1 flex-col overflow-hidden outline-none"
    >
      <div data-slot="html-sidepanel-toolbar" className="flex shrink-0 items-center justify-between gap-2 px-3 py-1.5">
        {(annotating || notes.length > 0) ? (
          <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
            <span className="truncate">
              {annotating ? "Click any element to add a note" : `${pluralNotes(notes.length)} ready`}
            </span>
          </span>
        ) : (toolbarLeading ?? <span />)}
        <div className="flex shrink-0 items-center gap-1">
          {toolbarActions}
          <Button
            type="button" variant="ghost" size="xs" aria-pressed={annotating}
            disabled={!canAnnotate} data-annotate-toggle="" onClick={toggleAnnotating}
            className={cn(
              "shrink-0 gap-1.5 rounded-md",
              annotating
                ? "bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <MousePointerClick className="size-3.5" aria-hidden="true" />
            {annotating ? "Done" : "Annotate"}
          </Button>
        </div>
      </div>
      {children({
        annotating, annotatePins,
        onAnnotatePick: handlePick, onAnnotateEscape: dismissOneLevel, onAnnotateReset: () => clearQueue(),
      })}
      {(pendingPick !== null || notes.length > 0) && (
        <div data-slot="html-annotate-dock" className="shrink-0 px-2.5 pt-1 pb-2.5">
          <div className={DOCK_CARD_CLS}>
            {pendingPick && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className={cn(BADGE_CLS, "size-5 bg-primary text-primary-foreground")}>{notes.length + 1}</span>
                  <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">
                    {`<${pendingPick.tag}>`}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {pendingPick.text || pendingPick.selector}
                  </span>
                  <IconButton
                    type="button" variant="ghost" size="icon-xs" tooltip="Cancel selection"
                    onClick={() => clearPending(true)}
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </IconButton>
                </div>
                <div className="flex items-center gap-1.5">
                  <Input
                    key={pendingPick.id} autoFocus value={draft} onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (!isImeKey(e) && e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
                        stopEvent(e)
                        commitPendingPick()
                      }
                    }}
                    placeholder={m.community_messages_annotate_note_placeholder()}
                    aria-label={m.community_messages_annotate_note_aria()}
                    className="h-8 flex-1 text-xs"
                  />
                  <Button
                    type="button" variant="secondary" size="sm" disabled={!draft.trim()} onClick={commitPendingPick}
                  >
                    {m.community_messages_annotate_action_add()}
                  </Button>
                </div>
              </div>
            )}
            {notes.length > 0 && (
              <ScrollArea className="max-h-28" contentClassName="flex flex-col gap-1">
                {notes.map((note, idx) => (
                  <div
                    key={note.noteKey}
                    className="flex items-center gap-1.5 rounded-lg bg-muted/50 px-2 py-1 text-xs"
                  >
                    <span className={cn(BADGE_CLS, "size-4 bg-primary/15 text-primary")}>{idx + 1}</span>
                    <span className="shrink-0 font-mono text-foreground">{`<${note.tag}>`}</span>
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{note.comment}</span>
                    <IconButton
                      type="button" variant="ghost" size="icon-xs" tooltip={`Remove note ${idx + 1}`}
                      onClick={() => removeNote(note.noteKey)}
                    >
                      <X className="size-3" aria-hidden="true" />
                    </IconButton>
                  </div>
                ))}
              </ScrollArea>
            )}
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-muted-foreground">{pluralNotes(totalCount)}</span>
                {notes.length > 0 && (
                  <Button
                    type="button" variant="ghost" size="xs"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => clearQueue(true)}
                  >
                    {m.community_messages_annotate_action_clear()}
                  </Button>
                )}
              </div>
              <Button
                type="button" size="sm" disabled={totalCount === 0 || copying} onClick={submitNotes}
                className="gap-1.5"
              >
                {!canInsert && <Copy className="size-3.5" aria-hidden="true" />}
                <span>{canInsert ? "Insert into chat" : "Copy notes"}</span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
