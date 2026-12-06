"use client"

import { createElement, forwardRef, useImperativeHandle } from "react"
import { isMobile } from "@alook/shared"
import { PlusCircle, Smile } from "@/components/icons/lucide"
import { useHydratedClient } from "@/components/community/shell/use-hydrated-client"
import { useDeferredMount } from "@/hooks/use-deferred-mount"
import { tid } from "@/lib/community/testids"
import type { SendAttachment } from "@/lib/community/models/message"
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

const activeComposer = forwardRef<ComposerHandle, ComposerProps>((props, ref) => {
  const viewProps = useComposerController(props, ref)
  return <ComposerView {...viewProps} />
})
activeComposer.displayName = "ActiveComposer"

const deferredComposerShell = forwardRef<
  ComposerHandle,
  ComposerProps & { onActivate: (requestFocus?: boolean) => void }
>((
  {
    channel,
    context,
    mode = "chat",
    placeholder,
    hideEmoji = false,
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

  useImperativeHandle(
    ref,
    () => ({
      focusEditor: () => onActivate(true),
      insertTextAtCaret: () => onActivate(true),
      insertMentionAtCaret: () => onActivate(true),
      insertQuote: () => onActivate(true),
      submitNow: () => {},
      resetAfterSubmit: () => {},
      isEmpty: () => true,
      openFilePicker: () => onActivate(false),
    }),
    [onActivate],
  )

  return (
    <div
      style={nativeMobile && !isForumThreadBody && !outerClassName ? { paddingBottom: "0.25rem" } : undefined}
      className={
        outerClassName
          ?? (isForumThreadBody
            ? "relative"
            : "relative pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pb-3 pt-0")
      }
      onPointerDown={() => onActivate(true)}
    >
      <div
        data-slot="community-composer-base"
        className={`pointer-events-auto relative ${
          isForumThreadBody
            ? "bg-transparent ring-0"
            : "bg-muted shadow-(--e1) ring-1 ring-border/40"
        } rounded-(--community-composer-top-radius)`}
      >
        <div
          data-alook="composer"
          className={`chat-composer relative py-3 ${isForumThreadBody ? "px-2" : "px-12"}`}
          data-testid={inputTestId ?? tid.composerInput}
        >
          <div className="relative">
            <div className={`${isForumThreadBody ? "max-h-60" : "max-h-48"} min-h-6 text-base chat-input-line-height outline-none`} />
            {resolvedPlaceholder && (
              <div
                aria-hidden="true"
                data-slot="composer-placeholder"
                data-placeholder={resolvedPlaceholder}
                data-visible="true"
                className="chat-placeholder-overlay text-base select-none"
              />
            )}
          </div>
        </div>
        {!hideAttach && (
          <span
            aria-hidden="true"
            className="absolute left-2 bottom-2 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground"
          >
            <PlusCircle className="size-5" />
          </span>
        )}
        {!hideEmoji && (
          <span
            aria-hidden="true"
            className="absolute right-2 bottom-2 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground"
          >
            <Smile className="size-5" />
          </span>
        )}
      </div>
    </div>
  )
})
deferredComposerShell.displayName = "DeferredComposerShell"

export const Composer = forwardRef<ComposerHandle, ComposerProps>(
  function Composer(props, ref) {
    const shouldDefer = Boolean(props.deferEditorMount) && !props.autoFocus
    const { mounted, focusRequested, activateNow } = useDeferredMount(shouldDefer)
    if (!mounted) {
      return createElement(deferredComposerShell, { ...props, ref, onActivate: activateNow })
    }
    return createElement(activeComposer, { ...props, autoFocus: props.autoFocus || focusRequested, ref })
  },
)
