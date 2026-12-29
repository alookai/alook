"use client"

import { useEffect, useState, type ComponentPropsWithRef } from "react"
import * as m from "#paraglide/messages"
import { LoaderCircle } from "lucide-react";

export function DocumentNavigationLink({ children, className, onClick, ...props }: ComponentPropsWithRef<"a">) {
  const [pending, setPending] = useState(false)

  useEffect(() => {
    if (!pending) return
    const reset = () => setPending(false)
    const cancel = (event: KeyboardEvent) => { if (event.key === "Escape") reset() }
    window.addEventListener("pageshow", reset)
    window.addEventListener("keydown", cancel)
    return () => {
      window.removeEventListener("pageshow", reset)
      window.removeEventListener("keydown", cancel)
    }
  }, [pending])

  return (
    <a {...props} className={`${className ?? ""} relative aria-busy:cursor-progress`} aria-busy={pending || undefined}
      onClick={event => {
        onClick?.(event)
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        if (!props.href || props.href.startsWith("#") || (props.target && props.target !== "_self") || (props.download !== undefined && props.download !== false)) return
        setPending(true)
      }}>
      <span className="contents" style={{ visibility: pending ? "hidden" : undefined }}>{children}</span>
      {pending && (
        <span
          className="absolute inset-0 flex items-center justify-center gap-2 tracking-normal whitespace-nowrap"
          role="status"
        >
          <LoaderCircle
            aria-hidden="true"
            className="size-[1em] shrink-0 animate-spin motion-reduce:animate-none"
          />
          <span>{m.common_state_opening()}</span>
        </span>
      )}
    </a>
  )
}
