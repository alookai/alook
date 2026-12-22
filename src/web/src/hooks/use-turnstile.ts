"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useThemePack } from "@/lib/theme/theme-context"

const TURNSTILE_SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
const TURNSTILE_SCRIPT_LOAD_TIMEOUT_MS = 12_000

type TurnstileApi = {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string
      action?: string
      theme?: "light" | "dark" | "auto"
      size?: "normal" | "flexible" | "compact"
      appearance?: "always" | "execute" | "interaction-only"
      "refresh-expired"?: "auto" | "manual" | "never"
      callback?: (token: string) => void
      "before-interactive-callback"?: () => void
      "after-interactive-callback"?: () => void
      "expired-callback"?: () => void
      "timeout-callback"?: () => void
      "error-callback"?: () => void
    },
  ) => string | null | undefined
  reset: (widgetId: string) => void
  remove: (widgetId: string) => void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

let scriptLoadPromise: Promise<TurnstileApi> | null = null

function loadTurnstileApi(): Promise<TurnstileApi> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Turnstile requires a browser environment"))
  }
  if (window.turnstile) return Promise.resolve(window.turnstile)
  if (scriptLoadPromise) return scriptLoadPromise

  scriptLoadPromise = new Promise<TurnstileApi>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${TURNSTILE_SCRIPT_SRC}"]`,
    )
    const script = existing ?? document.createElement("script")
    let settled = false
    const cleanup = () => {
      window.clearTimeout(timeoutId)
      script.removeEventListener("load", onLoad)
      script.removeEventListener("error", onError)
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      cleanup()
      scriptLoadPromise = null
      script.remove()
      reject(new Error(message))
    }
    const onLoad = () => {
      if (settled) return
      if (window.turnstile) {
        settled = true
        cleanup()
        resolve(window.turnstile)
      } else {
        fail("Turnstile API unavailable after script load")
      }
    }
    const onError = () => {
      fail("Failed to load Turnstile script")
    }
    const timeoutId = window.setTimeout(() => {
      fail("Timed out loading Turnstile script")
    }, TURNSTILE_SCRIPT_LOAD_TIMEOUT_MS)
    script.addEventListener("load", onLoad, { once: true })
    script.addEventListener("error", onError, { once: true })
    if (!existing) {
      script.src = TURNSTILE_SCRIPT_SRC
      script.async = true
      script.defer = true
      document.head.appendChild(script)
    }
  })
  return scriptLoadPromise
}

export function useTurnstile({
  siteKey,
  enabled,
  action,
  onToken,
  onFailed,
}: {
  siteKey: string
  enabled: boolean
  action?: string
  onToken?: (token: string) => void
  onFailed?: () => void
}) {
  const { effectiveMode } = useThemePack()
  const containerRef = useRef<HTMLDivElement>(null)
  const widgetIdRef = useRef<string | null>(null)
  const onTokenRef = useRef(onToken)
  const onFailedRef = useRef(onFailed)
  const [attempt, setAttempt] = useState(0)
  const [prevEnabled, setPrevEnabled] = useState(enabled)
  let currentAttempt = attempt
  if (enabled !== prevEnabled) {
    setPrevEnabled(enabled)
    if (enabled) {
      currentAttempt = attempt + 1
      setAttempt(currentAttempt)
    }
  }
  const renderKey = enabled && siteKey ? `${siteKey}:${action ?? ""}:${effectiveMode}:${currentAttempt}` : ""
  const [widgetState, setWidgetState] = useState<{
    key: string
    token: string | null
    failed: boolean
    interactive: boolean
  }>({ key: "", token: null, failed: false, interactive: false })

  useEffect(() => {
    onTokenRef.current = onToken
  }, [onToken])

  useEffect(() => {
    onFailedRef.current = onFailed
  }, [onFailed])

  useEffect(() => {
    if (!renderKey) return
    const container = containerRef.current
    if (!container) return

    let cancelled = false
    const markFailed = () => {
      setWidgetState({ key: renderKey, token: null, failed: true, interactive: false })
      onFailedRef.current?.()
    }

    void loadTurnstileApi()
      .then((api) => {
        if (cancelled || !containerRef.current) return
        const widgetId = api.render(containerRef.current, {
          sitekey: siteKey,
          ...(action ? { action } : {}),
          theme: effectiveMode,
          size: "flexible",
          appearance: "interaction-only",
          "refresh-expired": "auto",
          callback: (nextToken) => {
            if (cancelled) return
            setWidgetState({ key: renderKey, token: nextToken, failed: false, interactive: false })
            onTokenRef.current?.(nextToken)
          },
          "before-interactive-callback": () => {
            if (cancelled) return
            setWidgetState((prev) => ({
              key: renderKey,
              token: prev.key === renderKey ? prev.token : null,
              failed: false,
              interactive: true,
            }))
          },
          "after-interactive-callback": () => {
            if (cancelled) return
            setWidgetState((prev) => ({
              key: renderKey,
              token: prev.key === renderKey ? prev.token : null,
              failed: prev.key === renderKey ? prev.failed : false,
              interactive: false,
            }))
          },
          "expired-callback": () => {
            if (cancelled) return
            setWidgetState({ key: renderKey, token: null, failed: false, interactive: false })
          },
          "timeout-callback": () => {
            if (cancelled) return
            markFailed()
          },
          "error-callback": () => {
            if (cancelled) return
            markFailed()
          },
        })
        if (!widgetId) {
          markFailed()
          return
        }
        widgetIdRef.current = widgetId
      })
      .catch(() => {
        if (cancelled) return
        markFailed()
      })

    return () => {
      cancelled = true
      const widgetId = widgetIdRef.current
      widgetIdRef.current = null
      if (widgetId && window.turnstile) {
        try {
          window.turnstile.remove(widgetId)
        } catch {
          // Ignore teardown errors if DOM node was already removed.
        }
      }
    }
  }, [action, effectiveMode, renderKey, siteKey])

  const reset = useCallback(() => {
    setWidgetState({ key: renderKey, token: null, failed: false, interactive: false })
    const widgetId = widgetIdRef.current
    if (widgetId && typeof window !== "undefined" && window.turnstile) {
      try {
        window.turnstile.reset(widgetId)
      } catch {
        setAttempt((prev) => prev + 1)
      }
      return
    }
    setAttempt((prev) => prev + 1)
  }, [renderKey])

  const retry = useCallback(() => {
    setAttempt((prev) => prev + 1)
  }, [])

  const isCurrent = renderKey !== "" && widgetState.key === renderKey
  return {
    containerRef,
    token: isCurrent ? widgetState.token : null,
    failed: isCurrent ? widgetState.failed : false,
    interactive: isCurrent ? widgetState.interactive : false,
    reset,
    retry,
  }
}
