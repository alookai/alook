"use client"

import { useEffect, useSyncExternalStore } from "react"
import type { ComposerQuoteInput } from "@/lib/community/messages/message-selection-quote"

export type ActiveSlotComposer = {
  channelId: string | null
  insertQuote: (quote: ComposerQuoteInput) => boolean
}

const slotComposers = new Map<string, ActiveSlotComposer[]>()
const slotListeners = new Set<() => void>()
let slotVersion = 0

function notifySlotComposers(): void {
  slotVersion += 1
  for (const listener of [...slotListeners]) listener()
}

export function channelIdFromDraftKey(draftKey: string | undefined): string | null {
  if (!draftKey || draftKey.startsWith("task/") || draftKey.startsWith("inbox/")) return null
  const slash = draftKey.lastIndexOf("/")
  return slash > 0 ? draftKey.slice(slash + 1) || null : null
}

export function registerSlotComposer(slotKey: string, target: ActiveSlotComposer): () => void {
  const stack = slotComposers.get(slotKey) ?? []
  stack.push(target)
  slotComposers.set(slotKey, stack)
  notifySlotComposers()
  return () => {
    const current = slotComposers.get(slotKey)
    const idx = current ? current.lastIndexOf(target) : -1
    if (!current || idx < 0) return
    current.splice(idx, 1)
    if (current.length === 0) slotComposers.delete(slotKey)
    notifySlotComposers()
  }
}

export const getActiveSlotComposer = (slotKey: string): ActiveSlotComposer | null =>
  slotComposers.get(slotKey)?.at(-1) ?? null

export function useRegisterSlotComposer(
  slotKey: string | null, enabled: boolean, channelId: string | null,
  insertQuote: (quote: ComposerQuoteInput) => boolean, onCleanup?: () => void,
): void {
  useEffect(() => {
    if (!enabled) return
    const unregister = registerSlotComposer(slotKey ?? "home", { channelId, insertQuote })
    return () => {
      unregister()
      onCleanup?.()
    }
  }, [channelId, enabled, insertQuote, onCleanup, slotKey])
}

export function useActiveSlotComposer(slotKey: string | null): ActiveSlotComposer | null {
  useSyncExternalStore((cb) => (slotListeners.add(cb), () => { slotListeners.delete(cb) }), () => slotVersion, () => 0)
  return getActiveSlotComposer(slotKey ?? "home")
}
