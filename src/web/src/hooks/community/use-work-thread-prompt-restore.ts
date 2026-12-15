"use client"

import { useEffect, type RefObject } from "react"
import type { ComposerHandle } from "@/components/community/messages/composer/composer"
import { subscribeWorkThreadPromptRestore } from "@/components/community/work/work-draft-store"

export function useWorkThreadPromptRestore(
  channelId: string,
  composerRef: RefObject<ComposerHandle | null>,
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
