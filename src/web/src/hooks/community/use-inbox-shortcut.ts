"use client"

import { useEffect } from "react"
import { isImeConfirming } from "@/lib/ime"

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement
    ? target
    : target instanceof Node
      ? target.parentElement
      : null
  if (!element) return false
  if (element.closest("input, textarea, select, [role='textbox']")) return true
  if (element.isContentEditable) return true
  const contentEditable = element.closest("[contenteditable]")
  if (!contentEditable) return false
  const value = contentEditable.getAttribute("contenteditable")?.trim().toLowerCase()
  return value !== "false"
}

export function useInboxShortcut(enabled: boolean, onToggle: () => void): void {
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isImeConfirming(event) || event.altKey || event.shiftKey) return
      if (!(event.metaKey || event.ctrlKey)) return
      if (event.key.toLowerCase() !== "i") return
      if (isEditableKeyboardTarget(event.target)) return
      event.preventDefault()
      onToggle()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [enabled, onToggle])
}
