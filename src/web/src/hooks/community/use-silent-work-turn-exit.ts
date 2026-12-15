"use client"

import { useEffect, useState, useSyncExternalStore } from "react"
import type { WorkTurnBlock } from "@alook/shared"

const SILENT_EXIT_MOTION_MS = 230

export type SilentWorkTurnExitSnapshot = {
  channelId: string
  turnId: string
  blocks: readonly WorkTurnBlock[]
  startedAtMs: number | null
}

type SilentWorkTurnExitInput = {
  channelId: string
  showActive: boolean
  turnId: string | null
  blocks: readonly WorkTurnBlock[]
  startedAtMs: number | null
  skipSnapshot: boolean
  persistedTurnIds?: ReadonlySet<string>
}

function createSilentWorkTurnExitTracker() {
  let lastShown: SilentWorkTurnExitSnapshot | null = null
  let exiting: SilentWorkTurnExitSnapshot | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const setExiting = (next: SilentWorkTurnExitSnapshot | null) => {
    if (exiting === next) return
    exiting = next
    notify()
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => exiting,
    getPendingExit: () => lastShown,
    sync(input: SilentWorkTurnExitInput) {
      if (input.showActive) {
        clearTimer()
        lastShown = !input.skipSnapshot && input.turnId
          ? {
              channelId: input.channelId,
              turnId: input.turnId,
              blocks: input.blocks,
              startedAtMs: input.startedAtMs,
            }
          : null
        setExiting(null)
        return
      }

      const prev = lastShown
      lastShown = null
      if (!prev) {
        if (
          exiting
          && (exiting.channelId !== input.channelId || input.persistedTurnIds?.has(exiting.turnId))
        ) {
          clearTimer()
          setExiting(null)
        }
        return
      }

      clearTimer()
      if (prev.channelId !== input.channelId || input.persistedTurnIds?.has(prev.turnId)) {
        setExiting(null)
        return
      }

      setExiting(prev)
      timer = setTimeout(() => {
        timer = null
        if (exiting === prev) setExiting(null)
      }, SILENT_EXIT_MOTION_MS)
    },
    dispose() {
      clearTimer()
    },
  }
}

/**
 * Preserves the last visible live turn snapshot for 230ms when a turn finishes
 * silently (disappears without a persisted message) so the avatar and thinking
 * row collapse smoothly without double-rendering during streaming or duplicating
 * a persisted turn that arrives mid-exit.
 */
export function useSilentWorkTurnExit(
  input: SilentWorkTurnExitInput,
): SilentWorkTurnExitSnapshot | null {
  const [tracker] = useState(createSilentWorkTurnExitTracker)
  const exiting = useSyncExternalStore(tracker.subscribe, tracker.getSnapshot, tracker.getSnapshot)

  const { channelId, showActive, turnId, blocks, startedAtMs, skipSnapshot, persistedTurnIds } = input
  useEffect(() => {
    tracker.sync({ channelId, showActive, turnId, blocks, startedAtMs, skipSnapshot, persistedTurnIds })
  }, [tracker, channelId, showActive, turnId, blocks, startedAtMs, skipSnapshot, persistedTurnIds])

  useEffect(() => () => tracker.dispose(), [tracker])

  const activeExiting = input.showActive ? null : (exiting ?? tracker.getPendingExit())
  if (
    !activeExiting
    || activeExiting.channelId !== input.channelId
    || input.persistedTurnIds?.has(activeExiting.turnId)
  ) {
    return null
  }
  return activeExiting
}
