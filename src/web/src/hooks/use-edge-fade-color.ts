"use client"

import { useSyncExternalStore } from "react"

function subscribeEdgeFadeColor(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("alook:theme-color-change", listener)
  return () => window.removeEventListener("alook:theme-color-change", listener)
}

function getEdgeFadeColorSnapshot(): string | undefined {
  if (typeof document === "undefined") return undefined
  const value = document.body?.style.getPropertyValue("--app-edge-fade-color").trim()
  return value || undefined
}

function getServerEdgeFadeColorSnapshot(): string | undefined {
  return undefined
}

export function useEdgeFadeColor(): string | undefined {
  return useSyncExternalStore(
    subscribeEdgeFadeColor,
    getEdgeFadeColorSnapshot,
    getServerEdgeFadeColorSnapshot,
  )
}
