import { useEffect, useRef } from "react"

export function useEscapeDismiss(
  enabled: boolean,
  onDismiss: () => void,
  shouldIgnore?: () => boolean,
) {
  const onDismissRef = useRef(onDismiss)
  const shouldIgnoreRef = useRef(shouldIgnore)

  useEffect(() => {
    onDismissRef.current = onDismiss
    shouldIgnoreRef.current = shouldIgnore
  }, [onDismiss, shouldIgnore])

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (shouldIgnoreRef.current?.()) return
      event.preventDefault()
      event.stopPropagation()
      onDismissRef.current()
    }
    document.addEventListener("keydown", handleKeyDown, true)
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true)
    }
  }, [enabled])
}
