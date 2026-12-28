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

export async function copyRichTextToClipboard(payload: {
  html: string
  plainText: string
}): Promise<void> {
  if (
    typeof navigator !== "undefined"
    && typeof ClipboardItem !== "undefined"
    && typeof navigator.clipboard?.write === "function"
  ) {
    try {
      const item = new ClipboardItem({
        "text/html": new Blob([payload.html], { type: "text/html" }),
        "text/plain": new Blob([payload.plainText], { type: "text/plain" }),
      })
      await navigator.clipboard.write([item])
      return
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error
    }
  }
  await copyTextToClipboard(payload.plainText)
}

export function canWriteWebClipboardImage(): boolean {
  return (
    typeof navigator !== "undefined"
    && typeof navigator.clipboard?.write === "function"
    && typeof ClipboardItem !== "undefined"
  )
}

export async function writePngBlobToWebClipboard(
  blobOrPromise: Blob | Promise<Blob>,
  assertActive?: () => void,
): Promise<void> {
  assertActive?.()
  if (
    typeof blobOrPromise === "object"
    && blobOrPromise !== null
    && "then" in blobOrPromise
    && typeof blobOrPromise.then === "function"
  ) {
    let captureError: unknown = null
    const trackedPromise = blobOrPromise.then(
      (blob) => {
        assertActive?.()
        return blob
      },
      (error) => {
        captureError = error
        throw error
      },
    )
    let item: ClipboardItem
    try {
      item = new ClipboardItem({ "image/png": trackedPromise })
    } catch {
      const blob = await trackedPromise
      assertActive?.()
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
      return
    }
    try {
      await Promise.all([
        trackedPromise,
        navigator.clipboard.write([item]),
      ])
    } catch (error) {
      if (captureError !== null) throw captureError
      throw error
    }
    return
  }

  await navigator.clipboard.write([
    new ClipboardItem({ "image/png": blobOrPromise }),
  ])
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
