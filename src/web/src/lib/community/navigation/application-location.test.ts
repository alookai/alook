import { describe, expect, it, vi } from "vitest"
import {
  notifyCommunityApplicationLocation,
  readCommunityApplicationHref,
  readCommunityApplicationPathname,
  subscribeCommunityApplicationLocation,
} from "./application-location"

describe("application-location (Node SSR safety)", () => {
  it("returns null without touching window when rendered on the server", () => {
    expect(typeof window).toBe("undefined")
    expect(readCommunityApplicationPathname()).toBeNull()
    expect(readCommunityApplicationHref()).toBeNull()
  })

  it("supports subscribe, notify, and unsubscribe without window", () => {
    const listener = vi.fn()
    const unsubscribe = subscribeCommunityApplicationLocation(listener)
    notifyCommunityApplicationLocation()
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    notifyCommunityApplicationLocation()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
