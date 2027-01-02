"use client"

import { errors_lazy_target_message_composer } from "#paraglide/messages/errors_lazy_target_message_composer"
import * as m from "#paraglide/messages"
import { createElement, forwardRef, memo, useCallback, useImperativeHandle, useRef } from "react"
import { isMobile } from "@alook/shared/mode"
import { toast } from "sonner"
import { useDesktopPaneItem } from "@/contexts/community/desktop-pane-context"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import { useConversationActivity } from "@/contexts/view-activity"
import { useConversationFooterSlot } from "./conversation-footer-shell"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useDeferredKeyCapture, useDeferredMount } from "@/hooks/use-deferred-mount"
import { copyTextWithFeedback } from "@/lib/clipboard"
import {
  channelIdFromDraftKey,
  useRegisterSlotComposer,
} from "@/lib/community/messages/slot-composer"
import type { ComposerQuoteInput } from "@/lib/community/messages/message-selection-quote"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"
import { tid } from "@/lib/community/testids"
import type { SendAttachment } from "@/lib/community/models/message"
import { ComposerSkeleton, ComposerStaticShell } from "./composer-static-shell"
import type { PendingComposerAction } from "./active-composer"
import type { ComposerHandle, ComposerProps } from "./composer-types"

export type { SendAttachment }
export type { ComposerHandle, ComposerMention, ComposerProps, ComposerSendMeta } from "./composer-types"
export {
  clipboardFiles,
  pendingFilesToSendAttachments,
} from "./composer-file-utils"
export { ComposerSkeleton }

const activeComposerLazy = createPreloadableLazy(
  () => import("./active-composer").then((mod) => mod.ActiveComposer),
  undefined,
  { stage: "message composer", displayLabel: errors_lazy_target_message_composer },
)

const LazyActiveComposer = activeComposerLazy.Component

export function preloadComposer(): Promise<void> {
  return activeComposerLazy.preload().then(() => undefined, () => undefined)
}

const deferredComposerShell = forwardRef<
  HTMLDivElement,
  ComposerProps & { onActivate: (requestFocus?: boolean) => void }
>((
  {
    channel,
    context,
    mode = "chat",
    placeholder,
    enableMemes = false,
    hideAttach = false,
    inputTestId,
    outerClassName,
    onActivate,
  },
  ref,
) => {
  const nativeMobile = useHydratedClient() && isMobile()
  const isForumThreadBody = mode === "forumThreadBody"
  const resolvedPlaceholder = placeholder ?? (
    context === "channel"
      ? m.agents_preview_composer_placeholder({ channel })
      : m.community_channels_thread_composer_placeholder({ name: channel })
  )

  return (
    <div
      ref={ref}
      style={nativeMobile && !isForumThreadBody && !outerClassName ? { paddingBottom: "0.25rem" } : undefined}
      className={
        outerClassName
          ?? (isForumThreadBody
            ? "relative"
            : "relative pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pb-3 pt-0")
      }
      onPointerDown={() => onActivate(true)}
      onFocusCapture={() => onActivate(true)}
    >
      <ComposerStaticShell
        variant={isForumThreadBody ? "forumThreadBody" : "chat"}
        placeholder={resolvedPlaceholder}
        showAttach={!hideAttach}
        showMemes={enableMemes}
        showSend={!isForumThreadBody}
        inert={false}
        inputTestId={inputTestId ?? tid.composerInput}
      />
    </div>
  )
})
deferredComposerShell.displayName = "DeferredComposerShell"

function fallbackCopyQuote(quote: ComposerQuoteInput): void {
  const isHtml = quote.kind === "html"
  const text = quote.trailingText ? `${quote.quotedText} — ${quote.trailingText}` : quote.quotedText
  void copyTextWithFeedback(text, {
    onSuccess: () => toast.success(
      isHtml ? m.community_messages_composer_copied_notes() : m.community_messages_composer_copied_quote(),
    ),
    onError: () => toast.error(
      isHtml ? m.community_messages_composer_copy_notes_error() : m.community_messages_composer_copy_quote_error(),
    ),
  })
}

export const Composer = memo(forwardRef<ComposerHandle, ComposerProps>(
  function Composer(props, ref) {
    const active = useConversationActivity()
    const inSidePane = Boolean(useDesktopPaneItem())
    const shouldDefer = Boolean(props.deferEditorMount) && !props.replyingTo
    const deferDelayMs = activeComposerLazy.isLoaded() ? 0 : (props.deferEditorDelayMs ?? 0)
    const { mounted, focusRequested, activateNow } = useDeferredMount(
      shouldDefer,
      deferDelayMs,
      !props.deferEditorPaused && (!inSidePane || active),
    )
    const shellContainerRef = useRef<HTMLDivElement | null>(null)
    const activeHandleRef = useRef<ComposerHandle | null>(null)
    const pendingActionsRef = useRef<PendingComposerAction[]>([])
    const pendingQuotesRef = useRef<ComposerQuoteInput[]>([])
    const editorReadyRef = useRef(false)
    const hasReplyTarget = Boolean(props.replyingTo)
    useAutoReloadBlocker(() => (mounted && !editorReadyRef.current) || pendingActionsRef.current.length > 0 || hasReplyTarget)

    const drainPendingQuotes = useCallback(() => {
      for (const quote of pendingQuotesRef.current.splice(0)) fallbackCopyQuote(quote)
    }, [])

    const insertQuote = useCallback((quote: ComposerQuoteInput): boolean => {
      if (activeHandleRef.current && editorReadyRef.current) return activeHandleRef.current.insertQuote(quote)
      pendingQuotesRef.current.push(quote)
      pendingActionsRef.current.push((handle) => {
        const idx = pendingQuotesRef.current.indexOf(quote)
        if (idx < 0) return
        pendingQuotesRef.current.splice(idx, 1)
        if (!handle.insertQuote(quote)) fallbackCopyQuote(quote)
      })
      notifyAutoReloadBlockerChanged()
      activateNow(true)
      return true
    }, [activateNow])

    const footerSlot = useConversationFooterSlot()
    const slotId = useDesktopSlotId()
    const canAcceptSlotQuotes =
      active
      && !inSidePane
      && !footerSlot?.selectionActive
      && !props.disableSlotQuoteTarget
      && props.mode !== "forumThreadBody"
    useRegisterSlotComposer(
      slotId, canAcceptSlotQuotes, channelIdFromDraftKey(props.draftKey), insertQuote, drainPendingQuotes,
    )

    const { arm: armEarlyKeyCapture, detach: detachEarlyKeyCapture } = useDeferredKeyCapture(
      editorReadyRef,
      shellContainerRef,
      pendingActionsRef,
      notifyAutoReloadBlockerChanged,
    )
    const handleDeferredActivate = useCallback((requestFocus = false) => {
      if (requestFocus) armEarlyKeyCapture()
      activateNow(requestFocus)
    }, [activateNow, armEarlyKeyCapture])

    useImperativeHandle(
      ref,
      () => {
        const invokeOrQueue = (action: PendingComposerAction, requestFocus = false) => {
          if (activeHandleRef.current && editorReadyRef.current) {
            action(activeHandleRef.current)
            return
          }
          pendingActionsRef.current.push(action)
          notifyAutoReloadBlockerChanged()
          activateNow(requestFocus)
        }
        return {
          focusEditor: () => invokeOrQueue((handle) => handle.focusEditor(), true),
          insertTextAtCaret: (text) => invokeOrQueue((handle) => handle.insertTextAtCaret(text), true),
          insertMentionAtCaret: (mention) => invokeOrQueue((handle) => handle.insertMentionAtCaret(mention), true),
          insertQuote,
          submitNow: () => invokeOrQueue((handle) => handle.submitNow(), false),
          resetAfterSubmit: (options) => invokeOrQueue((handle) => handle.resetAfterSubmit(options), false),
          restoreDraft: (text, attachments) => {
            if (activeHandleRef.current && editorReadyRef.current) {
              return activeHandleRef.current.restoreDraft(text, attachments)
            }
            return false
          },
          isEmpty: () => activeHandleRef.current ? activeHandleRef.current.isEmpty() : true,
          openFilePicker: () => {
            if (activeHandleRef.current) {
              activeHandleRef.current.openFilePicker()
              return
            }
            pendingActionsRef.current.push((handle) => handle.openFilePicker())
            notifyAutoReloadBlockerChanged()
            activateNow(false)
          },
        }
      },
      [activateNow, insertQuote],
    )

    const shellFallback = createElement(deferredComposerShell, {
      ...props,
      ref: shellContainerRef,
      onActivate: handleDeferredActivate,
    })
    if (!mounted) {
      return shellFallback
    }
    return createElement(LazyActiveComposer, {
      ...props,
      autoFocus: props.autoFocus || focusRequested,
      ref: activeHandleRef,
      activeHandleRef,
      pendingActionsRef,
      editorReadyRef,
      onReady: detachEarlyKeyCapture,
      onEarlyInputPointerDown: () => handleDeferredActivate(true),
      loadControl: { active: true, fallback: shellFallback },
    })
  },
))
