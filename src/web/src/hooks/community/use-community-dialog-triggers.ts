"use client"

import { useEffect } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"

const createServerListeners = new Set<() => void>()
const createGroupDmListeners = new Set<() => void>()
const featureSpotlightListeners = new Set<() => void>()
let pendingCreateGroupDm = false

export function openCreateServerDialog(): boolean {
  if (createServerListeners.size === 0) return false
  for (const listener of createServerListeners) listener()
  return true
}

export function openCreateGroupDmDialog(navigatePath?: (href: string) => void): boolean {
  if (createGroupDmListeners.size > 0) {
    pendingCreateGroupDm = false
    for (const listener of createGroupDmListeners) listener()
    return true
  }
  if (!navigatePath) return false
  pendingCreateGroupDm = true
  navigatePath("/c/me")
  return true
}

export function openFeatureSpotlightModal(): boolean {
  if (featureSpotlightListeners.size === 0) return false
  for (const listener of featureSpotlightListeners) listener()
  return true
}

export function useRegisterCreateServerDialog(onOpen: () => void): void {
  const onOpenRef = useLatestRef(onOpen)
  useEffect(() => {
    const handler = () => onOpenRef.current()
    createServerListeners.add(handler)
    return () => {
      createServerListeners.delete(handler)
    }
  }, [onOpenRef])
}

export function useRegisterCreateGroupDmDialog(onOpen: () => void): void {
  const onOpenRef = useLatestRef(onOpen)
  useEffect(() => {
    const handler = () => onOpenRef.current()
    createGroupDmListeners.add(handler)
    if (pendingCreateGroupDm) {
      pendingCreateGroupDm = false
      handler()
    }
    return () => {
      createGroupDmListeners.delete(handler)
    }
  }, [onOpenRef])
}

export function useRegisterFeatureSpotlightOpener(onOpen: () => void): void {
  const onOpenRef = useLatestRef(onOpen)
  useEffect(() => {
    const handler = () => onOpenRef.current()
    featureSpotlightListeners.add(handler)
    return () => {
      featureSpotlightListeners.delete(handler)
    }
  }, [onOpenRef])
}

export function resetCommunityDialogTriggersForTests(): void {
  createServerListeners.clear()
  createGroupDmListeners.clear()
  featureSpotlightListeners.clear()
  pendingCreateGroupDm = false
}
