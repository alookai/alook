"use client"

import { useCallback, useEffect, useState } from "react"
import { fetchPublicPageViewerToken } from "@/lib/community/open-artifact"

export type PublicPageViewerTokenState =
  | { status: "loading" }
  | { status: "ready"; embedUrl: string; allowedOrigins: string[] }
  | { status: "error"; error: unknown }

export function usePublicPageViewerToken(token: string) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<PublicPageViewerTokenState>({ status: "loading" })

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    fetchPublicPageViewerToken(token, { signal: controller.signal })
      .then((data) => {
        if (!active) return
        setState({ status: "ready", embedUrl: data.embedUrl, allowedOrigins: data.allowedOrigins })
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return
        setState({ status: "error", error })
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [token, attempt])

  const retry = useCallback(() => {
    setState({ status: "loading" })
    setAttempt((count) => count + 1)
  }, [])

  return { state, retry }
}
