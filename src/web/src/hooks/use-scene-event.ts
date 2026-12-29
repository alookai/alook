"use client"

import { useLayoutEffect, useRef, useState } from "react"

export function useSceneEvent<T extends object>(eventName: string, initial: T) {
  const ref = useRef<HTMLDivElement>(null)
  const [state, setState] = useState(initial)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const onEvent = (e: Event) => setState((prev) => ({ ...prev, ...(e as CustomEvent).detail }))
    el.addEventListener(eventName, onEvent)
    return () => el.removeEventListener(eventName, onEvent)
  }, [eventName])
  return { ref, state }
}
