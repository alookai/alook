"use client"

import { createElement, useCallback, useState, type ComponentProps } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { MessageContextSheet } from "./message-context-sheet"

const messageContextSheetLazy = createPreloadableLazy(
  () => import("../shell/shell-overlays-bundle").then((m) => m.MessageContextSheet),
)

export function preloadMessageContextSheet(): Promise<void> {
  return messageContextSheetLazy.preload().then(() => undefined, () => undefined)
}

export function LazyMessageContextSheet(props: ComponentProps<typeof MessageContextSheet>) {
  const { open, onOpenChange } = props
  const [everOpened, setEverOpened] = useState(() => open && messageContextSheetLazy.isLoaded())
  const shouldLoad = open || everOpened
  const handleLoadError = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])
  const Loaded = messageContextSheetLazy.useLoad(shouldLoad, handleLoadError)
  if (open && Loaded && !everOpened) {
    setEverOpened(true)
  }
  if (!shouldLoad || !Loaded) {
    return null
  }
  return createElement(Loaded, props)
}
