"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import { schedulePostFrame } from "@/lib/post-frame"

const subscribe = () => () => {}

export function useHydratedClient() {
  return useSyncExternalStore(subscribe, () => true, () => false)
}

export function usePostFrameReady() {
  const [ready, setReady] = useState(false)
  useEffect(() => schedulePostFrame(() => setReady(true)), [])
  return ready
}
