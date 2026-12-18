const postFrameQueue = new Set<() => void>()
let postFrameChannel: MessageChannel | null = null
let postFrameScheduled = false

function flushPostFrameQueue() {
  postFrameScheduled = false
  if (postFrameQueue.size === 0) return
  const callbacks = Array.from(postFrameQueue)
  postFrameQueue.clear()
  for (const callback of callbacks) callback()
}

/**
 * Runs a callback in a clean post-paint macrotask via a shared MessageChannel
 * (falling back to setTimeout when MessageChannel is unavailable).
 */
export function schedulePostFrame(callback: () => void): () => void {
  postFrameQueue.add(callback)
  if (!postFrameScheduled) {
    postFrameScheduled = true
    if (typeof MessageChannel !== "undefined") {
      if (!postFrameChannel) {
        postFrameChannel = new MessageChannel()
        postFrameChannel.port1.onmessage = flushPostFrameQueue
      }
      postFrameChannel.port2.postMessage(null)
    } else {
      setTimeout(flushPostFrameQueue, 0)
    }
  }
  return () => {
    postFrameQueue.delete(callback)
  }
}
