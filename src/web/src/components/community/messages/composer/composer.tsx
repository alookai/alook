"use client"

import { createElement, forwardRef, memo, useImperativeHandle, useRef, type RefObject } from "react"
import { isMobile } from "@alook/shared"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useDeferredHandleReplay, useDeferredMount } from "@/hooks/use-deferred-mount"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"
import { tid } from "@/lib/community/testids"
import type { SendAttachment } from "@/lib/community/models/message"
import { ComposerStaticShell } from "./composer-static-shell"
import { ComposerView, ComposerSkeleton } from "./composer-view"
import { useComposerController } from "./use-composer-controller"
import type { ComposerHandle, ComposerProps } from "./composer-types"

export type { SendAttachment }
export type { ComposerHandle, ComposerMention, ComposerProps, ComposerSendMeta } from "./composer-types"
export {
  clipboardFiles,
  pendingFilesToSendAttachments,
} from "./composer-file-utils"
export { ComposerSkeleton }

type PendingComposerAction = (handle: ComposerHandle) => void

type ActiveComposerInternalProps = ComposerProps & {
  activeHandleRef: RefObject<ComposerHandle | null>
  pendingActionsRef: RefObject<PendingComposerAction[]>
  editorReadyRef: RefObject<boolean>
}

const activeComposer = forwardRef<ComposerHandle, ActiveComposerInternalProps>(
  ({ activeHandleRef, pendingActionsRef, editorReadyRef, ...props }, ref) => {
    const viewProps = useComposerController(props as ComposerProps, ref)
    useDeferredHandleReplay(Boolean(viewProps.editor), activeHandleRef, pendingActionsRef, editorReadyRef, notifyAutoReloadBlockerChanged)
    return <ComposerView {...viewProps} />
  },
)
activeComposer.displayName = "ActiveComposer"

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
  const resolvedPlaceholder = placeholder ?? (context === "channel" ? `Message /${channel}` : `Message ${channel}`)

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

export const Composer = memo(forwardRef<ComposerHandle, ComposerProps>(
  function Composer(props, ref) {
    const shouldDefer = Boolean(props.deferEditorMount) && !props.replyingTo
    const { mounted, focusRequested, activateNow } = useDeferredMount(shouldDefer, props.deferEditorDelayMs ?? 0)
    const activeHandleRef = useRef<ComposerHandle | null>(null)
    const pendingActionsRef = useRef<PendingComposerAction[]>([])
    const editorReadyRef = useRef(false)
    const hasReplyTarget = Boolean(props.replyingTo)
    useAutoReloadBlocker(() => (mounted && !editorReadyRef.current) || pendingActionsRef.current.length > 0 || hasReplyTarget)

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
          insertQuote: (quote) => invokeOrQueue((handle) => handle.insertQuote(quote), true),
          submitNow: () => invokeOrQueue((handle) => handle.submitNow(), false),
          resetAfterSubmit: (options) => invokeOrQueue((handle) => handle.resetAfterSubmit(options), false),
          restoreDraft: (text, attachments) => invokeOrQueue((handle) => handle.restoreDraft(text, attachments), false),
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
      [activateNow],
    )

    if (!mounted) {
      return createElement(deferredComposerShell, { ...props, onActivate: activateNow })
    }
    return createElement(activeComposer, {
      ...props,
      autoFocus: props.autoFocus || focusRequested,
      ref: activeHandleRef,
      activeHandleRef,
      pendingActionsRef,
      editorReadyRef,
    })
  },
))
