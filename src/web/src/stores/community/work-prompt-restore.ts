import type { SendAttachment } from "@/lib/community/models/message"

export type WorkThreadPromptRestorePayload = {
  text: string
  attachments?: SendAttachment[]
}

const pendingPromptRestores = new Map<string, WorkThreadPromptRestorePayload>()
const promptRestoreListeners = new Map<string, Set<(payload: WorkThreadPromptRestorePayload) => boolean>>()

export function hasPendingWorkThreadPromptRestores(): boolean {
  return pendingPromptRestores.size > 0
}

export function clearWorkThreadPromptRestores(): void {
  pendingPromptRestores.clear()
}

export function enqueueWorkThreadPromptRestore(
  channelId: string,
  payload: WorkThreadPromptRestorePayload,
): boolean {
  const listeners = promptRestoreListeners.get(channelId)
  if (listeners) {
    for (const listener of listeners) {
      if (listener(payload)) return true
    }
  }
  pendingPromptRestores.set(channelId, payload)
  return false
}

export function subscribeWorkThreadPromptRestore(
  channelId: string,
  listener: (payload: WorkThreadPromptRestorePayload) => boolean,
): () => void {
  let set = promptRestoreListeners.get(channelId)
  if (!set) {
    set = new Set()
    promptRestoreListeners.set(channelId, set)
  }
  set.add(listener)
  const queued = pendingPromptRestores.get(channelId)
  if (queued && listener(queued)) {
    pendingPromptRestores.delete(channelId)
  }
  return () => {
    set.delete(listener)
    if (set.size === 0) promptRestoreListeners.delete(channelId)
  }
}
