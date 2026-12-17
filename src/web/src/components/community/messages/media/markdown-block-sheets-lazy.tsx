"use client"

import { overlayLoad } from "@/lib/overlay-load"
import type { ComponentProps } from "react"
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
  return <codeBlockSheetLazy.Component {...props} loadControl={overlayLoad(() => props.onOpenChange(false), props.open)} />
}

export function LazyTableBlockSheet(props: ComponentProps<typeof TableBlockSheet>) {
  return <tableBlockSheetLazy.Component {...props} loadControl={overlayLoad(() => props.onOpenChange(false), props.open)} />
}
