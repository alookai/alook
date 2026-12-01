import { describe, expect, it } from "vitest"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  isAppThemeRoute,
  isThemePackId,
  packSupportsMode,
  resolveEffectiveMode,
  resolveThemePackId,
} from "./registry"

describe("theme registry", () => {
  it("resolves technostalgia, vercel, default, and unknown pack ids safely", () => {
    expect(DEFAULT_THEME_PACK_ID).toBe("technostalgia")
    expect(isThemePackId("technostalgia")).toBe(true)
    expect(isThemePackId("vercel")).toBe(true)
    expect(isThemePackId("nonexistent")).toBe(false)
    expect(resolveThemePackId(null)).toBe("technostalgia")
    expect(resolveThemePackId(undefined)).toBe("technostalgia")
    expect(resolveThemePackId("default")).toBe("technostalgia")
    expect(resolveThemePackId("vercel")).toBe("vercel")
    expect(resolveThemePackId("unknown-pack")).toBe("technostalgia")
    expect(getThemePack("technostalgia").id).toBe("technostalgia")
    expect(getThemePack("vercel").id).toBe("vercel")
    expect(THEME_PACKS.map((pack) => pack.id)).toEqual(["technostalgia", "vercel"])
  })

  it("scopes app theme packs strictly to /c, /demo, and /brand-visual", () => {
    expect(isAppThemeRoute("/c")).toBe(true)
    expect(isAppThemeRoute("/c/alook/general")).toBe(true)
    expect(isAppThemeRoute("/demo")).toBe(true)
    expect(isAppThemeRoute("/brand-visual")).toBe(true)
    expect(isAppThemeRoute("/")).toBe(false)
    expect(isAppThemeRoute("/blog")).toBe(false)
    expect(isAppThemeRoute("/blog/team-agent-memory-architecture")).toBe(false)
    expect(isAppThemeRoute("/pricing")).toBe(false)
    expect(isAppThemeRoute("/download")).toBe(false)
    expect(isAppThemeRoute(null)).toBe(false)
  })

  it("resolves effective color mode for multi-mode technostalgia and dark-only vercel", () => {
    const technostalgia = getThemePack("technostalgia")
    expect(packSupportsMode(technostalgia, "light")).toBe(true)
    expect(packSupportsMode(technostalgia, "dark")).toBe(true)
    expect(resolveEffectiveMode(technostalgia, "light", "dark")).toBe("light")
    expect(resolveEffectiveMode(technostalgia, "dark", "light")).toBe("dark")
    expect(resolveEffectiveMode(technostalgia, "system", "dark")).toBe("dark")
    expect(resolveEffectiveMode(technostalgia, undefined, "light")).toBe("light")

    const vercel = getThemePack("vercel")
    expect(vercel.supportedModes).toEqual(["dark"])
    expect(packSupportsMode(vercel, "light")).toBe(false)
    expect(packSupportsMode(vercel, "dark")).toBe(true)
    expect(resolveEffectiveMode(vercel, "light", "light")).toBe("dark")
    expect(resolveEffectiveMode(vercel, "system", "light")).toBe("dark")
    expect(vercel.startupBackground.dark).toBe("#000000")
  })
})
