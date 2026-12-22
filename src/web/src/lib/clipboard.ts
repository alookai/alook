function copyViaExecCommand(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  if (typeof document.execCommand !== "function") return false
  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.left = "-9999px"
  textarea.style.top = "0"
  textarea.style.opacity = "0"
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const selection = document.getSelection()
  const savedRanges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange())
    : []
  document.body.appendChild(textarea)
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    // Fallback for WebViews and non-secure contexts where navigator.clipboard.writeText is unavailable.
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    textarea.remove()
    if (selection) {
      selection.removeAllRanges()
      for (const range of savedRanges) selection.addRange(range)
    }
    activeElement?.focus({ preventScroll: true })
  }
}

export async function copyTextToClipboard(text: string): Promise<void> {
  let primaryError: unknown = null
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error
      primaryError = error
    }
  }
  if (copyViaExecCommand(text)) return
  throw primaryError ?? new Error("Clipboard copy failed")
}

export async function copyTextWithFeedback(
  text: string,
  options: {
    assertActive?: () => void
    onSuccess?: () => void
    onError?: (error: unknown) => void
  } = {},
): Promise<boolean> {
  try {
    options.assertActive?.()
    await copyTextToClipboard(text)
    options.assertActive?.()
    options.onSuccess?.()
    return true
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return false
    try {
      options.assertActive?.()
    } catch {
      return false
    }
    options.onError?.(error)
    return false
  }
}
