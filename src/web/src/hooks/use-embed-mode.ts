"use client"

import { useSyncExternalStore } from "react"

function subscribe(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("popstate", onStoreChange)
  return () => window.removeEventListener("popstate", onStoreChange)
}

function getSnapshot() {
  if (typeof window === "undefined") return false
  return new URLSearchParams(window.location.search).get("embed") === "1"
}

export function useEmbedMode() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}
