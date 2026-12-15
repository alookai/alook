"use client"

import { useSyncExternalStore } from "react"

function subscribePopstate(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("popstate", onStoreChange)
  return () => window.removeEventListener("popstate", onStoreChange)
}

function getEmbedSnapshot() {
  if (typeof window === "undefined") return false
  return new URLSearchParams(window.location.search).get("embed") === "1"
}

export function useEmbedMode() {
  return useSyncExternalStore(subscribePopstate, getEmbedSnapshot, () => false)
}

function subscribeHash(onStoreChange: () => void) {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("hashchange", onStoreChange)
  return () => window.removeEventListener("hashchange", onStoreChange)
}

function getHashSnapshot() {
  return typeof window === "undefined" ? "" : window.location.hash
}

export function useUrlConfigHash() {
  return useSyncExternalStore(subscribeHash, getHashSnapshot, () => "")
}
