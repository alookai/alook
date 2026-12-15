"use client"

import { useEffect, type RefObject } from "react"
import type { SendAttachment } from "@/lib/community/models/message"
import { subscribeWorkThreadPromptRestore } from "@/stores/community/work-prompt-restore"

type PromptRestoreHandle = {
  isEmpty: () => boolean
  restoreDraft: (text: string, attachments?: SendAttachment[]) => void
}

export function useWorkThreadPromptRestore(
  channelId: string,
  composerRef: RefObject<PromptRestoreHandle | null>,
): void {
  useEffect(() => {
    return subscribeWorkThreadPromptRestore(channelId, (payload) => {
      const handle = composerRef.current
      if (!handle) return false
      if (handle.isEmpty()) {
        handle.restoreDraft(payload.text, payload.attachments)
      }
      return true
    })
  }, [channelId, composerRef])
}
