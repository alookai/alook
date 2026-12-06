const MOBILE_REPLY_EDGE_PX = 24
const MOBILE_REPLY_INTENT_PX = 8
const MOBILE_REPLY_AXIS_RATIO = 1.25
const MOBILE_REPLY_THRESHOLD_PX = 64
const MOBILE_REPLY_DAMP_START_PX = 72
export const MOBILE_REPLY_MAX_OFFSET_PX = 88
const MOBILE_REPLY_RUBBER_BAND_DECAY_PX = 32
const MOBILE_LONG_PRESS_TOLERANCE_PX = 10

function applyMobileReplyOffset(dx: number): number {
  const pull = Math.max(0, -dx)
  if (pull <= 0) return 0
  if (pull <= MOBILE_REPLY_DAMP_START_PX) return -pull
  const headroom = MOBILE_REPLY_MAX_OFFSET_PX - MOBILE_REPLY_DAMP_START_PX
  const damped = MOBILE_REPLY_DAMP_START_PX + headroom * (1 - Math.exp(-(pull - MOBILE_REPLY_DAMP_START_PX) / MOBILE_REPLY_RUBBER_BAND_DECAY_PX))
  return MOBILE_REPLY_MAX_OFFSET_PX - damped <= 0.25 ? -MOBILE_REPLY_MAX_OFFSET_PX : -damped
}

export type MobileReplyGesture = {
  startX: number
  startY: number
  offset: number
  intent: "pending" | "horizontal" | "rejected"
  thresholdCrossed: boolean
  hapticFired: boolean
}

export function beginMobileReplyGesture(
  clientX: number,
  clientY: number,
): MobileReplyGesture | null {
  if (clientX <= MOBILE_REPLY_EDGE_PX) return null
  return {
    startX: clientX,
    startY: clientY,
    offset: 0,
    intent: "pending",
    thresholdCrossed: false,
    hapticFired: false,
  }
}

export function advanceMobileReplyGesture(
  gesture: MobileReplyGesture,
  clientX: number,
  clientY: number,
): { gesture: MobileReplyGesture; fireHaptic: boolean } {
  if (gesture.intent === "rejected") return { gesture, fireHaptic: false }

  const dx = clientX - gesture.startX
  const dy = clientY - gesture.startY
  const absX = Math.abs(dx)
  const absY = Math.abs(dy)
  let intent: MobileReplyGesture["intent"] = gesture.intent

  if (intent === "pending" && Math.max(absX, absY) >= MOBILE_REPLY_INTENT_PX) {
    intent = dx < 0 && absX > absY * MOBILE_REPLY_AXIS_RATIO ? "horizontal" : "rejected"
  }
  if (intent !== "horizontal") {
    return {
      gesture: { ...gesture, intent, offset: 0, thresholdCrossed: false },
      fireHaptic: false,
    }
  }

  const offset = applyMobileReplyOffset(dx)
  const thresholdCrossed = -offset >= MOBILE_REPLY_THRESHOLD_PX
  const fireHaptic = thresholdCrossed && !gesture.hapticFired
  return {
    gesture: {
      ...gesture,
      intent,
      offset,
      thresholdCrossed,
      hapticFired: gesture.hapticFired || fireHaptic,
    },
    fireHaptic,
  }
}

export function shouldCommitMobileReply(gesture: MobileReplyGesture | null): boolean {
  return gesture?.intent === "horizontal" && gesture.thresholdCrossed
}

export function shouldSuppressClickAfterMobileReplyGesture(
  gesture: MobileReplyGesture | null,
): boolean {
  return gesture?.intent === "horizontal"
}

export function movedBeyondLongPressTolerance(
  startX: number,
  startY: number,
  clientX: number,
  clientY: number,
): boolean {
  return Math.hypot(clientX - startX, clientY - startY) > MOBILE_LONG_PRESS_TOLERANCE_PX
}
