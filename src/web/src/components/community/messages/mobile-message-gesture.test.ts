import { describe, expect, it } from "vitest"
import {
  MOBILE_REPLY_MAX_OFFSET_PX,
  advanceMobileReplyGesture,
  beginMobileReplyGesture,
  movedBeyondLongPressTolerance,
  shouldCommitMobileReply,
  shouldSuppressClickAfterMobileReplyGesture,
} from "./mobile-message-gesture"

describe("mobile message gesture", () => {
  it("guards the platform back edge", () => {
    expect(beginMobileReplyGesture(24, 20)).toBeNull()
    expect(beginMobileReplyGesture(25, 20)).not.toBeNull()
  })

  it("accepts only leftward horizontal intent above 1.25x ratio and rejects diagonal, vertical, or rightward starts", () => {
    const start = beginMobileReplyGesture(80, 100)!
    expect(advanceMobileReplyGesture(start, 84, 104).gesture.intent).toBe("pending")
    expect(advanceMobileReplyGesture(start, 86, 120).gesture.intent).toBe("rejected")
    expect(advanceMobileReplyGesture(start, 100, 102).gesture.intent).toBe("rejected")
    // 45-degree diagonal (absX=12, absY=11 -> ratio 1.09 < 1.25) is rejected so vertical scroll stays steady
    expect(advanceMobileReplyGesture(start, 68, 111).gesture.intent).toBe("rejected")
    expect(advanceMobileReplyGesture(start, 60, 104).gesture.intent).toBe("horizontal")
  })

  it("crosses once, applies smooth rubber-band resistance past threshold, and commits the exact release", () => {
    const start = beginMobileReplyGesture(80, 100)!
    const crossed = advanceMobileReplyGesture(start, 14, 103)
    expect(crossed.gesture.thresholdCrossed).toBe(true)
    expect(crossed.fireHaptic).toBe(true)
    expect(shouldCommitMobileReply(crossed.gesture)).toBe(true)

    const midOverpull = advanceMobileReplyGesture(crossed.gesture, -20, 103)
    expect(midOverpull.gesture.offset).toBeLessThan(-64)
    expect(midOverpull.gesture.offset).toBeGreaterThan(-MOBILE_REPLY_MAX_OFFSET_PX)

    const farther = advanceMobileReplyGesture(crossed.gesture, -240, 103)
    expect(farther.gesture.offset).toBe(-MOBILE_REPLY_MAX_OFFSET_PX)
    expect(farther.fireHaptic).toBe(false)
  })

  it("reversal below threshold cancels reply without a second haptic", () => {
    const start = beginMobileReplyGesture(80, 100)!
    const crossed = advanceMobileReplyGesture(start, 14, 101).gesture
    const reversed = advanceMobileReplyGesture(crossed, 50, 101)
    expect(reversed.gesture.thresholdCrossed).toBe(false)
    expect(reversed.gesture.hapticFired).toBe(true)
    expect(reversed.fireHaptic).toBe(false)
    expect(shouldCommitMobileReply(reversed.gesture)).toBe(false)
  })

  it("suppresses the synthesized click after a horizontal session even when reversal returns to zero", () => {
    const start = beginMobileReplyGesture(80, 100)!
    const crossed = advanceMobileReplyGesture(start, 4, 101).gesture
    const returnedToZero = advanceMobileReplyGesture(crossed, 80, 101).gesture
    expect(returnedToZero.offset).toBe(0)
    expect(shouldCommitMobileReply(returnedToZero)).toBe(false)
    expect(shouldSuppressClickAfterMobileReplyGesture(returnedToZero)).toBe(true)
  })

  it("suppresses the synthesized click after a below-threshold horizontal release, but not a tap", () => {
    const start = beginMobileReplyGesture(80, 100)!
    const belowThreshold = advanceMobileReplyGesture(start, 48, 101).gesture
    expect(shouldCommitMobileReply(belowThreshold)).toBe(false)
    expect(shouldSuppressClickAfterMobileReplyGesture(belowThreshold)).toBe(true)
    expect(shouldSuppressClickAfterMobileReplyGesture(start)).toBe(false)
  })

  it("uses normal touch tolerance for avatar long press cancellation", () => {
    expect(movedBeyondLongPressTolerance(10, 10, 16, 17)).toBe(false)
    expect(movedBeyondLongPressTolerance(10, 10, 21, 10)).toBe(true)
  })
})
