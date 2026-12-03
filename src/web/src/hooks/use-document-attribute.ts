"use client"

import { useLayoutEffect } from "react"

/**
 * Synchronizes a DOM data attribute on <html> (and optionally <body>) with React
 * mount/prop lifecycle so CSS can match explicit attributes instead of expensive
 * document-root `:has(...)` selectors.
 */
export function useDocumentAttribute(
  attribute: string,
  value: string | null,
  options?: {
    includeBody?: boolean
    notifyThemeSurface?: boolean
  },
) {
  const includeBody = options?.includeBody ?? false
  const notifyThemeSurface = options?.notifyThemeSurface ?? false

  useLayoutEffect(() => {
    if (value === null) return
    const root = document.documentElement
    const body = includeBody ? document.body : null
    root.setAttribute(attribute, value)
    body?.setAttribute(attribute, value)
    if (notifyThemeSurface) {
      window.dispatchEvent(new Event("alook:theme-surface-change"))
    }
    return () => {
      root.removeAttribute(attribute)
      body?.removeAttribute(attribute)
      if (notifyThemeSurface) {
        window.dispatchEvent(new Event("alook:theme-surface-change"))
      }
    }
  }, [attribute, includeBody, notifyThemeSurface, value])
}
