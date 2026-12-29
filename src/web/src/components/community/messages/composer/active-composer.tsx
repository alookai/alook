"use client"

import { forwardRef, type RefObject } from "react"
import { useDeferredHandleReplay } from "@/hooks/use-deferred-mount"
import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"
import { ComposerView } from "./composer-view"
import { useComposerController } from "./use-composer-controller"
import type { ComposerHandle, ComposerProps } from "./composer-types"

export type PendingComposerAction = (handle: ComposerHandle) => void

export type ActiveComposerProps = ComposerProps & {
  activeHandleRef: RefObject<ComposerHandle | null>
  pendingActionsRef: RefObject<PendingComposerAction[]>
  editorReadyRef: RefObject<boolean>
  onEarlyPointerDown?: () => void
}

export const ActiveComposer = forwardRef<ComposerHandle, ActiveComposerProps>(
  ({ activeHandleRef, pendingActionsRef, editorReadyRef, onEarlyPointerDown, ...props }, ref) => {
    const viewProps = useComposerController(props as ComposerProps, ref)
    useDeferredHandleReplay(
      Boolean(viewProps.editor),
      activeHandleRef,
      pendingActionsRef,
      editorReadyRef,
      notifyAutoReloadBlockerChanged,
    )
    return <ComposerView {...viewProps} onEarlyPointerDown={onEarlyPointerDown} />
  },
)
ActiveComposer.displayName = "ActiveComposer"
