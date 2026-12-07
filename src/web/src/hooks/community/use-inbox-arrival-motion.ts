"use client"

import { useLayoutEffect, useRef, type RefObject } from "react"
import { playMessageArrivalMotion } from "@/components/community/messages/message-update-motion"

type InboxArrivalSnapshot = {
  channelId: string
  seenKeys: Set<string>
}

export function useInboxArrivalMotion(
  channelId: string,
  messageKeys: readonly string[],
  containerRef: RefObject<HTMLDivElement | null>,
) {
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
      }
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
  }, [channelId, containerRef, messageKeys])
}
