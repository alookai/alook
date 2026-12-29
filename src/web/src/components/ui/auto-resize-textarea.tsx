import * as React from "react"
import { cn } from "@/lib/utils"

const resize = (el: HTMLTextAreaElement | null) => {
  if (!el) return
  el.style.height = "auto"
  el.style.height = `${el.scrollHeight}px`
}

const AutoResizeTextarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<"textarea">
>(({ className, onBlur, onChange, onCompositionStart, onCompositionEnd, ...props }, forwardedRef) => {
  const innerRef = React.useRef<HTMLTextAreaElement | null>(null)
  const composingRef = React.useRef(false)
  const isControlled = props.value !== undefined

  const setRef = React.useCallback(
    (el: HTMLTextAreaElement | null) => {
      innerRef.current = el
      if (typeof forwardedRef === "function") forwardedRef(el)
      else if (forwardedRef) forwardedRef.current = el
      resize(el)
    },
    [forwardedRef]
  )

  React.useEffect(() => {
    if (!composingRef.current) resize(innerRef.current)
  }, [props.value])

  return (
    <textarea
      ref={setRef}
      className={cn(
        "resize-none overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:text-[max(16px,1rem)]",
        className,
      )}
      onCompositionStart={(e) => {
        composingRef.current = true
        onCompositionStart?.(e)
      }}
      onCompositionEnd={(e) => {
        composingRef.current = false
        resize(e.currentTarget)
        onCompositionEnd?.(e)
      }}
      onBlur={(e) => {
        if (composingRef.current) {
          composingRef.current = false
          resize(e.currentTarget)
        }
        onBlur?.(e)
      }}
      onChange={(e) => {
        if (!isControlled && !composingRef.current) resize(e.target)
        onChange?.(e)
      }}
      {...props}
    />
  )
})
AutoResizeTextarea.displayName = "AutoResizeTextarea"

export { AutoResizeTextarea }
