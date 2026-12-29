"use client"

import { forwardRef, useCallback, type RefObject } from "react"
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
  onReady?: () => void
  onEarlyInputPointerDown?: () => void
}

export const ActiveComposer = forwardRef<ComposerHandle, ActiveComposerProps>(
  ({ activeHandleRef, pendingActionsRef, editorReadyRef, onReady, onEarlyInputPointerDown, ...props }, ref) => {
    const viewProps = useComposerController(props as ComposerProps, ref)
    const handleReady = useCallback(() => {
      onReady?.()
      notifyAutoReloadBlockerChanged()
    }, [onReady])
    useDeferredHandleReplay(
      Boolean(viewProps.editor),
      activeHandleRef,
      pendingActionsRef,
      editorReadyRef,
      handleReady,
    )
    return <ComposerView {...viewProps} onEarlyInputPointerDown={onEarlyInputPointerDown} />
  },
)
ActiveComposer.displayName = "ActiveComposer"
