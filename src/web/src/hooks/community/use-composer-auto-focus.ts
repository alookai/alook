"use client"

import { useEffect } from "react"
import type { Editor } from "@tiptap/react"
import { TextSelection } from "@tiptap/pm/state"
import { schedulePostFrame } from "@/lib/post-frame"
import { tid } from "@/lib/community/testids"

function hasExternalNonCollapsedSelection(editorDom: HTMLElement): boolean {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  return (
    !selection.anchorNode
    || !editorDom.contains(selection.anchorNode)
    || (selection.focusNode !== null && !editorDom.contains(selection.focusNode))
  )
}

function focusEditorAtEndSync(editor: Editor): void {
  const endSelection = TextSelection.atEnd(editor.state.doc)
  if (!editor.state.selection.eq(endSelection)) {
    editor.view.dispatch(editor.state.tr.setSelection(endSelection))
  }
  editor.view.focus()
}

export function useComposerAutoFocus({
  active,
  autoFocus,
  editor,
  channel,
  isForumThreadBody,
  protocol,
  shouldAutoFocus,
  suppressSuggestions,
}: {
  active: boolean
  autoFocus: boolean
  editor: Editor | null
  channel: string
  isForumThreadBody: boolean
  protocol: { get: () => { active: boolean } }
  shouldAutoFocus?: () => boolean
  suppressSuggestions: (fn: () => void) => void
}): void {
  useEffect(() => {
    if (!active || !autoFocus || !editor || isForumThreadBody || editor.isFocused) return
    let cancelled = false
    let cancelPostFrame: (() => void) | null = null
    const frameId = requestAnimationFrame(() => {
      cancelPostFrame = schedulePostFrame(() => {
        if (cancelled || editor.isDestroyed || !protocol.get().active || editor.isFocused) return
        if (shouldAutoFocus && !shouldAutoFocus()) return
        const editorDom = editor.view.dom
        if (hasExternalNonCollapsedSelection(editorDom)) return
        const activeEl = document.activeElement
        if (
          activeEl?.closest(
            `[data-testid="${tid.serverRailScroll}"], [data-testid="${tid.serverRailQuickSwitcher}"]`,
          )
        ) {
          return
        }
        const blockingSurface = document.querySelector(
          `[role="dialog"], [role="alertdialog"], [data-testid="${tid.messageSelectionQuotePill}"]`,
        )
        if (blockingSurface && !blockingSurface.contains(editorDom)) return
        const activeOverlay = activeEl?.closest('[role="menu"], [role="listbox"]')
        if (activeOverlay && !activeOverlay.contains(editorDom)) return
        suppressSuggestions(() => focusEditorAtEndSync(editor))
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frameId)
      cancelPostFrame?.()
    }
  }, [active, autoFocus, editor, channel, isForumThreadBody, protocol, shouldAutoFocus, suppressSuggestions])
}
