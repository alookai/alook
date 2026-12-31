"use client"

import * as m from "#paraglide/messages"
import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react"
import { formatInlineQuote } from "@alook/shared/chat-syntax"
import { MousePointerClick } from "lucide-react"
import { toast } from "sonner"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { community_messages_annotate_action_add } from "#paraglide/messages/community_messages_annotate_action_add"
import { community_messages_annotate_action_copy } from "#paraglide/messages/community_messages_annotate_action_copy"
import { community_messages_annotate_hint_pick } from "#paraglide/messages/community_messages_annotate_hint_pick"
import { community_messages_annotate_note_aria } from "#paraglide/messages/community_messages_annotate_note_aria"
import {
  community_messages_annotate_note_placeholder,
} from "#paraglide/messages/community_messages_annotate_note_placeholder"
import { community_messages_annotate_toggle } from "#paraglide/messages/community_messages_annotate_toggle"
import { Button } from "@/components/ui/button"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import {
  cleanAnnotateField, type HtmlPreviewAnnotateBindings,
  type HtmlPreviewAnnotatePick, type HtmlPreviewAnnotateRect,
} from "@/hooks/community/use-html-preview-bridge"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyTextWithFeedback } from "@/lib/clipboard"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { resolvePaneQuoteSourceRef } from "@/lib/community/messages/sidepane-selection-quote"
import { useActiveSlotComposer } from "@/lib/community/messages/slot-composer"
import { isImeConfirming } from "@/lib/ime"
import { cn } from "@/lib/utils"
import { ComposerSendButton } from "../composer/composer-send-button"

const [POPOVER_W, POPOVER_H, PAD, GAP, MAX_TARGET_CHARS] = [280, 44, 8, 8, 800]
const POPOVER_FORM_CLS = "alook-fade-in absolute z-30 rounded-(--community-composer-top-radius) shadow-xl"
const POPOVER_BASE_CLS = "pointer-events-auto relative rounded-(--community-composer-top-radius) bg-popover "
  + "ring-1 ring-border/70 transition-shadow focus-within:ring-2 focus-within:ring-ring/60 "
  + "motion-reduce:transition-none"
const POPOVER_INPUT_CLS = "alook-touch-input block h-6 w-full bg-transparent text-base leading-6 "
  + "text-foreground placeholder:text-muted-foreground outline-none sm:text-sm sm:leading-6"

type PendingPick = HtmlPreviewAnnotatePick & { targetRef: string }
export type AnnotateTelemetrySurface = "html_sidepanel" | "local_preview"
export type AnnotatePopoverPosition = {
  top: number; left: number; width: number; placement: "bottom" | "top" | "fallback"
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function computeAnnotatePopoverPosition(
  stage: { left: number; top: number; width: number; height: number },
  frame: { left: number; top: number } | null,
  rect?: HtmlPreviewAnnotateRect,
): AnnotatePopoverPosition {
  const width = stage.width > 0 ? Math.min(POPOVER_W, Math.max(200, stage.width - PAD * 2)) : POPOVER_W
  const maxTop = Math.max(PAD, stage.height - POPOVER_H - PAD)
  if (!rect || (rect.width === 0 && rect.height === 0) || stage.width <= 0 || stage.height <= 0) {
    return {
      left: stage.width > 0 ? Math.max(PAD, Math.round((stage.width - width) / 2)) : PAD,
      top: stage.height > 0 ? Math.max(PAD, Math.min(24, stage.height - POPOVER_H - PAD)) : PAD,
      width, placement: "fallback",
    }
  }
  const elLeft = (frame ? frame.left - stage.left : 0) + rect.left
  const elTop = (frame ? frame.top - stage.top : 0) + rect.top
  const elBottom = elTop + rect.height
  const left = Math.round(clamp(elLeft + rect.width / 2 - width / 2, PAD, Math.max(PAD, stage.width - width - PAD)))
  const [below, above] = [elBottom + GAP, elTop - POPOVER_H - GAP]
  const useBottom = below + POPOVER_H <= stage.height - PAD || (above < PAD && elTop <= stage.height - elBottom)
  return {
    top: Math.round(clamp(useBottom ? below : above, PAD, maxTop)),
    left, width, placement: useBottom ? "bottom" : "top",
  }
}

export function formatAnnotateTarget(targetRef: string, pick: Omit<HtmlPreviewAnnotatePick, "id">): string {
  const ref = cleanAnnotateField(targetRef, 240) || "html"
  const tag = `<${cleanAnnotateField(pick.tag, 32).toLowerCase() || "el"}>`
  const selector = cleanAnnotateField(pick.selector, 180)
  const text = cleanAnnotateField(pick.text, 64)
  const head = text ? `${tag} ${text}` : selector ? `${tag} ${selector}` : tag
  const meta = [
    text ? selector : "",
    pick.components ? cleanAnnotateField(pick.components, 160) : "",
    pick.source ? cleanAnnotateField(pick.source, 160) : "",
    ref,
  ].filter(Boolean)
  const full = `${head} (${meta.join(" · ")})`
  if (full.length <= MAX_TARGET_CHARS) return full
  const tail = ` · ${ref})`
  return `${full.slice(0, MAX_TARGET_CHARS - tail.length - 1).trimEnd()}…${tail}`
}

export function AnnotateSidepanelShell({
  targetRef, telemetrySurface, resetKey, canAnnotate,
  sourceMessageId = null, sourceMessageSeq = null, sourceChannelId = null, sourceRef = null,
  toolbarLeading, toolbarActions, children,
}: {
  targetRef: string; telemetrySurface: AnnotateTelemetrySurface; resetKey: string | null; canAnnotate: boolean
  sourceMessageId?: string | null; sourceMessageSeq?: number | null
  sourceChannelId?: string | null; sourceRef?: string | null
  toolbarLeading?: ReactNode; toolbarActions?: ReactNode
  children: (bindings: HtmlPreviewAnnotateBindings) => ReactNode
}) {
  const activeComposer = useActiveSlotComposer(useDesktopSlotId())
  const registry = useOptionalCommunityDbRegistry()
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null)
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null)
  const [annotating, setAnnotating] = useState(false)
  const [copying, setCopying] = useState(false)
  const [pendingPick, setPendingPick] = useState<PendingPick | null>(null)
  const [anchor, setAnchor] = useState<AnnotatePopoverPosition | null>(null)
  const [draft, setDraft] = useState("")
  const [prevResetKey, setPrevResetKey] = useState<string | null>(resetKey)

  const clearPending = (refocus = false) => {
    setPendingPick(null)
    setAnchor(null)
    setDraft("")
    if (refocus) rootEl?.focus({ preventScroll: true })
  }
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey)
    if (prevResetKey !== null) clearPending()
  }
  if (!canAnnotate && (annotating || pendingPick)) {
    setAnnotating(false)
    clearPending()
  }

  const toggleAnnotating = () => {
    const next = !annotating
    if (!next) clearPending()
    setAnnotating(next)
    trackAnalyticsEvent({
      kind: "feature", name: "html_annotate.toggle", surface: telemetrySurface, target: next ? "on" : "off",
    })
  }
  const handlePick = (pick: HtmlPreviewAnnotatePick) => {
    const stageRect = stageEl?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 }
    const frameRect = stageEl?.querySelector("iframe")?.getBoundingClientRect() ?? null
    setPendingPick({ ...pick, targetRef })
    setAnchor(computeAnnotatePopoverPosition(stageRect, frameRect, pick.rect))
    trackAnalyticsEvent({ kind: "interaction", name: "html_annotate.pick", surface: telemetrySurface })
  }
  const submitNote = () => {
    const comment = draft.trim()
    if (copying || !pendingPick || !comment) return
    const target = formatAnnotateTarget(pendingPick.targetRef, pendingPick)
    const sameChannel = Boolean(sourceChannelId && activeComposer?.channelId === sourceChannelId)
    const resolvedRef = sourceRef ?? resolvePaneQuoteSourceRef(registry, {
      channelId: sourceChannelId,
      seq: sourceMessageSeq,
      sameChannel,
    })
    const summary = cleanAnnotateField(pendingPick.text || pendingPick.selector, 40)
    const done = (targetName: "composer" | "clipboard") => {
      trackAnalyticsEvent({
        kind: "feature", name: "html_annotate.insert", surface: telemetrySurface, target: targetName, value: 1,
      })
      clearPending()
    }
    if (activeComposer?.insertQuote({
      messageId: sameChannel && sourceMessageId ? sourceMessageId : null,
      sourceRef: resolvedRef, sourceSeq: sameChannel ? sourceMessageSeq : null,
      sourceChannelId: sameChannel ? sourceChannelId : null, kind: "html",
      preview: summary ? `<${pendingPick.tag}> ${summary}` : `<${pendingPick.tag}>`,
      quotedText: target, trailingText: comment,
    })) {
      done("composer")
      return
    }
    setCopying(true)
    void copyTextWithFeedback(`${formatInlineQuote(target, resolvedRef) || target} ${comment}`, {
      onSuccess: () => {
        toast.success(m.community_messages_media_copied_note())
        done("clipboard")
      },
      onError: () => toast.error(m.community_messages_media_copy_note_error()),
    }).finally(() => setCopying(false))
  }
  const dismissOneLevel = (): boolean => {
    if (pendingPick) {
      clearPending(true)
      return true
    }
    if (!annotating) return false
    setAnnotating(false)
    rootEl?.focus({ preventScroll: true })
    return true
  }
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeConfirming(e)) {
      if (e.key === "Escape") e.stopPropagation()
      return
    }
    if (e.key === "Escape" && !e.repeat && dismissOneLevel()) {
      e.preventDefault()
      e.stopPropagation()
    }
  }

  const canInsert = activeComposer !== null
  const popoverPos = anchor ?? computeAnnotatePopoverPosition({ left: 0, top: 0, width: 0, height: 0 }, null)

  return (
    <div
      ref={setRootEl} tabIndex={-1} data-slot="html-sidepanel-pane" onKeyDown={handleKeyDown}
      className="flex size-full min-h-0 flex-1 flex-col overflow-hidden outline-none"
    >
      <div data-slot="html-sidepanel-toolbar" className="flex shrink-0 items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button
            type="button" variant="ghost" size="xs" aria-pressed={annotating}
            disabled={!canAnnotate} data-annotate-toggle="" onClick={toggleAnnotating}
            className={cn(
              "shrink-0 gap-1.5 rounded-md",
              annotating
                ? "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            <MousePointerClick className="size-3.5" aria-hidden="true" />
            <span>{annotating ? common_action_done() : community_messages_annotate_toggle()}</span>
          </Button>
          {annotating ? (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-primary" />
              <span className="truncate">{community_messages_annotate_hint_pick()}</span>
            </span>
          ) : toolbarLeading}
        </div>
        {toolbarActions && <div className="flex shrink-0 items-center gap-1">{toolbarActions}</div>}
      </div>
      <div
        ref={setStageEl} data-slot="html-annotate-stage"
        className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {children({
          annotating, activePinId: pendingPick?.id ?? null,
          onAnnotatePick: handlePick, onAnnotateEscape: dismissOneLevel, onAnnotateReset: () => clearPending(),
        })}
        {pendingPick && (
          <>
            <div
              data-slot="html-annotate-backdrop" aria-hidden="true" className="absolute inset-0 z-20"
              onPointerDown={(e) => {
                e.preventDefault()
                clearPending(true)
              }}
            />
            <form
              onSubmit={(e) => {
                e.preventDefault()
                submitNote()
              }}
              data-slot="html-annotate-popover" data-placement={popoverPos.placement}
              role="dialog" aria-label={community_messages_annotate_note_aria()}
              style={{ top: popoverPos.top, left: popoverPos.left, width: popoverPos.width }}
              className={POPOVER_FORM_CLS}
            >
              <div data-slot="community-composer-base" className={POPOVER_BASE_CLS}>
                <div className="py-2 pl-3.5 pr-10">
                  <input
                    key={pendingPick.id} type="text" autoFocus enterKeyHint="send"
                    value={draft} onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.shiftKey) return
                      e.preventDefault()
                      e.stopPropagation()
                      if (!isImeConfirming(e)) submitNote()
                    }}
                    placeholder={community_messages_annotate_note_placeholder()}
                    aria-label={community_messages_annotate_note_aria()}
                    className={POPOVER_INPUT_CLS}
                  />
                </div>
                <ComposerSendButton
                  type="submit" size="sm" disabled={!draft.trim() || copying}
                  ariaLabel={canInsert
                    ? community_messages_annotate_action_add()
                    : community_messages_annotate_action_copy()}
                />
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  )
}
