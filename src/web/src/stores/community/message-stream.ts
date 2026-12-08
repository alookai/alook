"use client"

import { useSelector } from "@tanstack/react-store"
import { useCommunityRuntime } from "./runtime"
import type { MessageStreamScope } from "@/lib/community/messages/message-stream"
import { EMPTY_STORED, messageScopeKey } from "./message-stream-store"

export { createMessageStreamStore } from "./message-stream-store"

export function useMessageOverlayIds(scope: MessageStreamScope) {
  const key = messageScopeKey(scope)
  return useSelector(useCommunityRuntime().messageStream, (current) => current.entries.get(key)?.state ?? EMPTY_STORED)
}

export function useMessageOverlayLiveKey(scope: MessageStreamScope): string {
  const key = messageScopeKey(scope)
  return useSelector(useCommunityRuntime().messageStream, (current) => {
    const liveIds = current.entries.get(key)?.state.liveIds
    return liveIds && liveIds.length > 0 ? liveIds.join("\0") : ""
  })
}
