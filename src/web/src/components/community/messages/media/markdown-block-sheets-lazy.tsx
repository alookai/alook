"use client"

import { createElement, useCallback, useState, type ComponentProps } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { CodeBlockSheet } from "./code-block-sheet"
import type { TableBlockSheet } from "./table-block-sheet"

const loadMarkdownBlockSheetsBundle = () => import("./markdown-block-sheets-bundle")

const codeBlockSheetLazy = createPreloadableLazy(
  () => loadMarkdownBlockSheetsBundle().then((m) => m.CodeBlockSheet),
)
const tableBlockSheetLazy = createPreloadableLazy(
  () => loadMarkdownBlockSheetsBundle().then((m) => m.TableBlockSheet),
)

export function preloadMarkdownBlockSheets(): Promise<void> {
  return Promise.all([
    codeBlockSheetLazy.preload(),
    tableBlockSheetLazy.preload(),
  ]).then(() => undefined, () => undefined)
}

export function LazyCodeBlockSheet(props: ComponentProps<typeof CodeBlockSheet>) {
  const { open, onOpenChange } = props
  const [everOpened, setEverOpened] = useState(() => open && codeBlockSheetLazy.isLoaded())
  const shouldLoad = open || everOpened
  const handleLoadError = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])
  const Loaded = codeBlockSheetLazy.useLoad(shouldLoad, handleLoadError)
  if (open && Loaded && !everOpened) {
    setEverOpened(true)
  }
  if (!shouldLoad || !Loaded) {
    return null
  }
  return createElement(Loaded, props)
}

export function LazyTableBlockSheet(props: ComponentProps<typeof TableBlockSheet>) {
  const { open, onOpenChange } = props
  const [everOpened, setEverOpened] = useState(() => open && tableBlockSheetLazy.isLoaded())
  const shouldLoad = open || everOpened
  const handleLoadError = useCallback(() => {
    onOpenChange(false)
  }, [onOpenChange])
  const Loaded = tableBlockSheetLazy.useLoad(shouldLoad, handleLoadError)
  if (open && Loaded && !everOpened) {
    setEverOpened(true)
  }
  if (!shouldLoad || !Loaded) {
    return null
  }
  return createElement(Loaded, props)
}
