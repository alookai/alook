"use client"

import { overlayLoad } from "@/lib/overlay-load"
import type { ComponentProps } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { MessageContextSheet } from "./message-context-sheet"

const messageContextSheetLazy = createPreloadableLazy(
  () => import("../shell/shell-overlays-bundle").then((m) => m.MessageContextSheet),
)

export function preloadMessageContextSheet(): Promise<void> {
  return messageContextSheetLazy.preload().then(() => undefined, () => undefined)
}

export function LazyMessageContextSheet(props: ComponentProps<typeof MessageContextSheet>) {
  return <messageContextSheetLazy.Component {...props} loadControl={overlayLoad(() => props.onOpenChange(false), props.open)} />
}
