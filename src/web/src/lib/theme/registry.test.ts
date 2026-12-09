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
  themePackBootstrapScript,
  type ThemePackDefinition,
} from "./registry"

describe("theme registry", () => {
  it("resolves default and unknown pack ids safely to technostalgia", () => {
    expect(DEFAULT_THEME_PACK_ID).toBe("technostalgia")
    expect(isThemePackId("technostalgia")).toBe(true)
    expect(isThemePackId("nonexistent")).toBe(false)
    expect(resolveThemePackId(null)).toBe("technostalgia")
    expect(resolveThemePackId(undefined)).toBe("technostalgia")
    expect(resolveThemePackId("default")).toBe("technostalgia")
    expect(resolveThemePackId("unknown-pack")).toBe("technostalgia")
    expect(getThemePack("technostalgia").id).toBe("technostalgia")
  })

  it("scopes app theme packs strictly to /c, /demo, and /brand-visual", () => {
    expect(isAppThemeRoute("/c")).toBe(true)
    expect(isAppThemeRoute("/c/alook/general")).toBe(true)
    expect(isAppThemeRoute("/c/demo")).toBe(true)
    expect(isAppThemeRoute("/demo")).toBe(true)
    expect(isAppThemeRoute("/brand-visual")).toBe(true)
    expect(isAppThemeRoute("/")).toBe(false)
    expect(isAppThemeRoute("/blog")).toBe(false)
    expect(isAppThemeRoute("/blog/team-agent-memory-architecture")).toBe(false)
    expect(isAppThemeRoute("/pricing")).toBe(false)
    expect(isAppThemeRoute("/download")).toBe(false)
    expect(isAppThemeRoute(null)).toBe(false)
  })

  it("marks /c/demo and /demo as preview roots rather than community shells in bootstrap", () => {
    function runBootstrap(pathname: string) {
      const attrs = new Map<string, string>()
      const classSet = new Set<string>()
      const root = {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        classList: {
          add: (c: string) => classSet.add(c),
          remove: (c: string) => classSet.delete(c),
          contains: (c: string) => classSet.has(c),
        },
        style: { colorScheme: "", backgroundColor: "", setProperty: () => {} },
        appendChild: () => {},
      }
      const doc = {
        documentElement: root,
        head: { appendChild: () => {} },
        querySelectorAll: () => [],
        createElement: () => ({ name: "", content: "" }),
      }
      const fn = new Function("location", "document", "localStorage", "window", themePackBootstrapScript)
      fn(
        { pathname, search: "" },
        doc,
        { getItem: () => null },
        { matchMedia: () => ({ matches: false }) },
      )
      return attrs
    }

    for (const demoPath of ["/demo", "/c/demo", "/c/demo/"]) {
      const attrs = runBootstrap(demoPath)
      expect(attrs.get("data-preview-root"), demoPath).toBe("true")
      expect(attrs.has("data-community-shell-active"), demoPath).toBe(false)
    }
    const communityAttrs = runBootstrap("/c/me")
    expect(communityAttrs.get("data-community-shell-active")).toBe("true")
    expect(communityAttrs.has("data-preview-root")).toBe(false)
  })

  it("resolves effective color mode for multi-mode and single-mode packs", () => {
    const multi = THEME_PACKS[0]!
    expect(packSupportsMode(multi, "light")).toBe(true)
    expect(packSupportsMode(multi, "dark")).toBe(true)
    expect(resolveEffectiveMode(multi, "light", "dark")).toBe("light")
    expect(resolveEffectiveMode(multi, "dark", "light")).toBe("dark")
    expect(resolveEffectiveMode(multi, "system", "dark")).toBe("dark")
    expect(resolveEffectiveMode(multi, undefined, "light")).toBe("light")

    const darkOnly: ThemePackDefinition = {
      ...multi,
      supportedModes: ["dark"],
      defaultMode: "dark",
    }
    expect(packSupportsMode(darkOnly, "light")).toBe(false)
    expect(packSupportsMode(darkOnly, "dark")).toBe(true)
    expect(resolveEffectiveMode(darkOnly, "light", "light")).toBe("dark")
    expect(resolveEffectiveMode(darkOnly, "system", "light")).toBe("dark")
  })
})
