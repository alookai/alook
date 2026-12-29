"use client"

import { useLayoutEffect, useRef, type RefObject } from "react"
import { playMessageArrivalMotion } from "@/lib/community/messages/message-arrival-motion"

type InboxArrivalSnapshot = {
  channelId: string
  seenKeys: Set<string>
  wasDeferred: boolean
}

export function useInboxArrivalMotion(
  channelId: string,
  messageKeys: readonly string[],
  containerRef: RefObject<HTMLDivElement | null>,
  options?: { deferredBatch?: boolean },
) {
  const deferredBatch = options?.deferredBatch === true
  const snapshotRef = useRef<InboxArrivalSnapshot | null>(null)
  const runningRef = useRef(new Set<Animation>())

  useLayoutEffect(() => {
    const animations = runningRef.current
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [])

  useLayoutEffect(() => {
    const container = containerRef.current
    const previous = snapshotRef.current
    if (!container || messageKeys.length === 0) {
      if (previous && previous.channelId !== channelId) {
        for (const animation of runningRef.current) animation.cancel()
        snapshotRef.current = null
      }
      return
    }
    if (!previous || previous.channelId !== channelId) {
      for (const animation of runningRef.current) animation.cancel()
      snapshotRef.current = {
        channelId,
        seenKeys: new Set(messageKeys),
        wasDeferred: deferredBatch,
      }
      return
    }

    if (deferredBatch || previous.wasDeferred) {
      for (const key of messageKeys) previous.seenKeys.add(key)
      previous.wasDeferred = deferredBatch
      return
    }

    const arrivals = new Set<string>()
    for (const key of messageKeys) {
      if (!previous.seenKeys.has(key)) {
        previous.seenKeys.add(key)
        arrivals.add(key)
      }
    }
    if (arrivals.size === 0) return

    for (const row of container.querySelectorAll<HTMLElement>("[data-inbox-message-key]")) {
      const key = row.dataset.inboxMessageKey ?? ""
      if (!arrivals.has(key)) continue
      const visual = row.querySelector<HTMLElement>("[data-message-renderer]") ?? row
      playMessageArrivalMotion(visual, runningRef.current)
    }
  }, [channelId, containerRef, deferredBatch, messageKeys])
}
