type ComposingEvent = {
  isComposing?: boolean
  key?: string
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

export function isImeConfirming(e: ComposingEvent): boolean {
  const native = e.nativeEvent
  return (
    Boolean(native?.isComposing ?? e.isComposing)
    || e.key === "Process"
    || native?.keyCode === 229
    || e.keyCode === 229
  )
}

type EnterKeyEvent = ComposingEvent & {
  key: string
  shiftKey?: boolean
  preventDefault: () => void
}

export function onEnterSubmit(
  fn: () => void,
  opts?: { onEscape?: () => void; allowShift?: boolean },
) {
  return (e: EnterKeyEvent) => {
    if (isImeConfirming(e)) return
    if (e.key === "Escape") {
      if (opts?.onEscape) {
        e.preventDefault()
        opts.onEscape()
      }
      return
    }
    if (e.key === "Enter") {
      if (!opts?.allowShift && e.shiftKey) return
      e.preventDefault()
      fn()
    }
  }
}
