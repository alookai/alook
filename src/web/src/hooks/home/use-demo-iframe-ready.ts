"use client"

import { useEffect, useState, type RefObject } from "react"

/** Listens for the same-origin `alook-demo-ready` message posted by `/demo`. */
export function useDemoIframeReady(frameRef: RefObject<HTMLIFrameElement | null>) {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === window.location.origin
        && event.source === frameRef.current?.contentWindow
        && event.data?.type === "alook-demo-ready"
      ) {
        setReady(true)
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [frameRef])

  return ready
}
