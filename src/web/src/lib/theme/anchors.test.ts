import { describe, expect, it } from "vitest"
import { ALOOK_PUBLIC_SLOTS, ALOOK_THEME_ANCHORS, type AlookPublicSlot, type AlookThemeAnchor } from "./anchors"

describe("theme anchors and public slots", () => {
  it("declares unique structural anchors and UI primitive slots", () => {
    const anchors = Object.keys(ALOOK_THEME_ANCHORS) as AlookThemeAnchor[]
    expect(anchors.length).toBeGreaterThanOrEqual(22)
    expect(anchors).toContain("community-shell")
    expect(anchors).toContain("app-shell")
    expect(anchors).toContain("app-surface")
    expect(anchors).toContain("shell-sidebar")
    expect(anchors).toContain("shell-main")
    expect(anchors).toContain("server-rail")
    expect(anchors).toContain("channel-sidebar")
    expect(anchors).toContain("message-stream")
    expect(anchors).toContain("composer")
    expect(anchors).toContain("settings-shell")
    expect(anchors).toContain("settings-nav")
    expect(anchors).toContain("settings-content")
    expect(anchors).toContain("stage-dialog")
    expect(anchors).toContain("bleed-dialog")
    expect(anchors).toContain("user-bar-extension")
    expect(anchors).toContain("profile-card")
    expect(anchors).toContain("onboarding-surface")
    expect(anchors).toContain("image-lightbox")

    const slots: readonly AlookPublicSlot[] = ALOOK_PUBLIC_SLOTS
    expect(new Set(slots).size).toBe(slots.length)
    expect(slots).toContain("button")
    expect(slots).toContain("dialog-surface")
    expect(slots).toContain("calendar")
    expect(slots).toContain("slider")
  })
})
