import { describe, expect, it } from "vitest"
import {
  COMMUNITY_COMPOSER_DESKTOP_INSET,
  COMMUNITY_RAIL_WIDTH,
  COMMUNITY_SIDEBAR_DEFAULT_WIDTH,
  COMMUNITY_SIDEBAR_MAX_WIDTH,
  COMMUNITY_SIDEBAR_MIN_WIDTH,
  COMMUNITY_SEPARATOR_WIDTH,
  COMMUNITY_SURFACE_BORDER_WIDTH,
  COMMUNITY_USER_BAR_BASE_HEIGHT,
  COMMUNITY_USER_BAR_DESKTOP_HEIGHT,
  COMMUNITY_USER_BAR_DESKTOP_HEIGHT_CSS,
  COMMUNITY_USER_BAR_DESKTOP_INSET,
  COMMUNITY_USER_BAR_HEIGHT_CSS,
  COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS,
  desktopSidebarRestoreTarget,
  desktopUserBarInitialOverlayCssWidth,
  desktopUserBarOverlayCssWidth,
  desktopUserBarOverlayWidth,
  mobileInboxAvailableHeight,
  resolveCommunityUserBarClearancePx,
} from "./shell-frame-geometry"

describe("desktop community shell geometry", () => {
  it("keeps the user bar at 8px while the Composer remains at 12px", () => {
    const sidebarWidth = 300
    const mainStart = COMMUNITY_RAIL_WIDTH
      + COMMUNITY_SURFACE_BORDER_WIDTH
      + sidebarWidth
      + COMMUNITY_SEPARATOR_WIDTH
    const overlayLeft = COMMUNITY_RAIL_WIDTH - COMMUNITY_RAIL_WIDTH
    const userBarRight =
      overlayLeft
      + desktopUserBarOverlayWidth(sidebarWidth)
      - COMMUNITY_USER_BAR_DESKTOP_INSET
    const composerLeft = mainStart + COMMUNITY_COMPOSER_DESKTOP_INSET

    expect(mainStart - userBarRight).toBe(COMMUNITY_USER_BAR_DESKTOP_INSET)
    expect(composerLeft - mainStart).toBe(COMMUNITY_COMPOSER_DESKTOP_INSET)
  })

  it("seeds the unsaved desktop geometry from fixed pixel contracts", () => {
    const overlayWidth = desktopUserBarOverlayWidth(COMMUNITY_SIDEBAR_DEFAULT_WIDTH)

    expect(COMMUNITY_SIDEBAR_DEFAULT_WIDTH).toBe(317)
    expect(COMMUNITY_SIDEBAR_MIN_WIDTH).toBe(152)
    expect(COMMUNITY_SIDEBAR_MAX_WIDTH).toBe(360)
    expect(overlayWidth).toBe(375)
    expect(overlayWidth - (2 * COMMUNITY_USER_BAR_DESKTOP_INSET)).toBe(359)
    expect(desktopUserBarInitialOverlayCssWidth()).toBe("375px")
  })

  it("keeps persisted percentages constrained to the panel bounds", () => {
    expect(desktopUserBarInitialOverlayCssWidth(24)).toBe(
      `calc(clamp(${COMMUNITY_SIDEBAR_MIN_WIDTH}px, calc(24% - 0.72px), ${COMMUNITY_SIDEBAR_MAX_WIDTH}px) + 58px)`,
    )
    expect(desktopUserBarOverlayCssWidth(24, false)).toBe(
      "calc(calc(24% - 0.24px) + 57px)",
    )
    expect(desktopUserBarOverlayCssWidth(-20, false)).toContain("0%")
    expect(desktopUserBarOverlayCssWidth(120, false)).toContain("100%")
  })

  it("restores desktop entry from cached pixels, persisted percentage, then the fixed default", () => {
    expect(desktopSidebarRestoreTarget(300.25, 25)).toBe(300.25)
    expect(desktopSidebarRestoreTarget(undefined, 25)).toBe("25%")
    expect(desktopSidebarRestoreTarget()).toBe(317)
  })
})

describe("mobile Inbox shell geometry", () => {
  it("uses 68px mobile web clearance, 60px native mobile clearance, and 60px desktop Composer-matched clearance", () => {
    expect(COMMUNITY_USER_BAR_BASE_HEIGHT).toBe(68)
    expect(COMMUNITY_USER_BAR_HEIGHT_CSS).toBe("68px")
    expect(COMMUNITY_USER_BAR_NATIVE_MOBILE_HEIGHT_CSS).toBe("60px")
    expect(COMMUNITY_USER_BAR_DESKTOP_HEIGHT).toBe(60)
    expect(COMMUNITY_USER_BAR_DESKTOP_HEIGHT_CSS).toBe("60px")
    expect(resolveCommunityUserBarClearancePx("desktop")).toBe(60)
    expect(resolveCommunityUserBarClearancePx("mobile")).toBe(68)
    expect(resolveCommunityUserBarClearancePx("unknown")).toBe(68)
  })

  it("defaults both safe areas to zero", () => {
    expect(mobileInboxAvailableHeight(568)).toBe(500)
  })

  it.each([
    [568, 0, 0, 500],
    [844, 0, 0, 776],
    [844, 20, 34, 722],
    [320, 30, 12, 210],
    [80, 30, 34, 0],
  ])(
    "caps a %ipx viewport below its %ipx top and %ipx bottom safe areas",
    (height, top, bottom, expected) => {
      expect(mobileInboxAvailableHeight(height, top, bottom)).toBe(expected)
    },
  )
})
