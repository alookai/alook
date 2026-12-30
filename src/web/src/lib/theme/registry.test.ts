import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { contrastRatioHex, hexToOklch } from "@alook/shared/server-theme"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  isAppThemeRoute,
  isThemePackId,
  packSupportsMode,
  resolveEffectiveMode,
  resolveThemePackId,
  type ThemePackDefinition,
} from "./registry"
import {
  CLEAN_WARM_STARTUP_BACKGROUND,
  buildCleanWarmBodyClassBootstrapScript,
  buildThemePackBootstrapScript,
  serializeInlineScriptValue,
} from "./registry-core"
import { ensureThemePackLoaded } from "./theme-styles"

const themePackBootstrapScript = buildThemePackBootstrapScript()
const cleanWarmBodyClassBootstrapScript = buildCleanWarmBodyClassBootstrapScript()

describe("theme registry", () => {
  it("resolves default and unknown pack ids safely to technostalgia", () => {
    expect(DEFAULT_THEME_PACK_ID).toBe("technostalgia")
    expect(isThemePackId("technostalgia")).toBe(true)
    expect(isThemePackId("festive-lights")).toBe(true)
    expect(isThemePackId("nonexistent")).toBe(false)
    expect(resolveThemePackId(null)).toBe("technostalgia")
    expect(resolveThemePackId(undefined)).toBe("technostalgia")
    expect(resolveThemePackId("default")).toBe("technostalgia")
    expect(resolveThemePackId("festive-lights")).toBe("festive-lights")
    expect(resolveThemePackId("unknown-pack")).toBe("technostalgia")
    expect(getThemePack("technostalgia").id).toBe("technostalgia")
    expect(getThemePack("festive-lights").id).toBe("festive-lights")
    expect(getThemePack("festive-lights").supportedModes).toEqual(["light", "dark"])
    expect(getThemePack("festive-lights").defaultMode).toBe("light")
    expect(getThemePack("festive-lights").swatch.bg).toBe("#fbf4e6")
    expect(getThemePack("festive-lights").darkSwatch.bg).toBe("#0f0d09")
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

  it("marks /c/demo as preview root rather than community shell in bootstrap script", () => {
    const runFor = (pathname: string) => {
      const attrs = new Map<string, string>()
      const root = {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        classList: { add: () => {}, remove: () => {}, contains: () => false },
        style: { setProperty: () => {}, colorScheme: "", backgroundColor: "" },
        appendChild: () => {},
      }
      const doc = {
        documentElement: root,
        head: root,
        querySelectorAll: () => [],
        createElement: () => ({ name: "", content: "" }),
      }
      const storage = { getItem: () => null }
      const fn = new Function("location", "document", "localStorage", "window", themePackBootstrapScript)
      fn({ pathname, search: "" }, doc, storage, {})
      return attrs
    }

    const cDemoAttrs = runFor("/c/demo")
    expect(cDemoAttrs.get("data-preview-root")).toBe("true")
    expect(cDemoAttrs.get("data-community-shell-active")).toBeUndefined()

    const demoAttrs = runFor("/demo")
    expect(demoAttrs.get("data-preview-root")).toBe("true")
    expect(demoAttrs.get("data-community-shell-active")).toBeUndefined()

    const communityAttrs = runFor("/c/me")
    expect(communityAttrs.get("data-community-shell-active")).toBe("true")
    expect(communityAttrs.get("data-preview-root")).toBeUndefined()
  })

  it("escapes inline script JSON safely and rejects prototype keys on ?theme= query params", () => {
    const escaped = serializeInlineScriptValue("</script><a/b>\u2028\u2029\\keep")
    expect(escaped).not.toContain("<")
    expect(escaped).not.toContain(">")
    expect(escaped).not.toContain("/")
    expect(escaped).not.toContain("\u2028")
    expect(escaped).not.toContain("\u2029")
    expect(JSON.parse(escaped)).toBe("</script><a/b>\u2028\u2029\\keep")
    expect(themePackBootstrapScript).not.toContain("</script")

    const runQuery = (pathname: string, search: string) => {
      const attrs = new Map<string, string>()
      const root = {
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        classList: { add: () => {}, remove: () => {}, contains: () => false },
        style: { setProperty: () => {}, colorScheme: "", backgroundColor: "" },
        appendChild: () => {},
      }
      const doc = {
        documentElement: root,
        head: root,
        querySelectorAll: () => [],
        createElement: () => ({ name: "", content: "" }),
      }
      const storage = { getItem: () => null }
      const fn = new Function("location", "document", "localStorage", "window", themePackBootstrapScript)
      fn({ pathname, search }, doc, storage, {})
      return attrs.get("data-alook-theme")
    }

    expect(runQuery("/demo", "?theme=constructor")).toBe("technostalgia")
    expect(runQuery("/demo", "?theme=__proto__")).toBe("technostalgia")
    expect(runQuery("/brand-visual", "?theme=toString")).toBe("technostalgia")
    expect(runQuery("/demo", "?theme=festive-lights")).toBe("festive-lights")
    expect(runQuery("/c/me", "?theme=festive-lights")).toBe("technostalgia")
    expect(CLEAN_WARM_STARTUP_BACKGROUND.dark).toBe("#100c0a")
    expect(themePackBootstrapScript).toContain("popover|secondary")
    expect(Buffer.byteLength(themePackBootstrapScript, "utf8")).toBeLessThanOrEqual(2560)
    expect(Buffer.byteLength(cleanWarmBodyClassBootstrapScript, "utf8")).toBeLessThanOrEqual(200)
    expect(themePackBootstrapScript).not.toMatch(/\b(?:const|let)\b|=>|`/)
    expect(cleanWarmBodyClassBootstrapScript).not.toMatch(/\b(?:const|let)\b|=>|`/)
  })

  it("keeps Festive Lights active channel rows and category headers immune to technostalgia dark !important overrides", () => {
    const css = readFileSync(
      resolve(__dirname, "../../components/brand/festive-lights.module.css"),
      "utf8",
    )
    const activeRowBlock = css.match(/\.theme \[data-channel-tree-row\]\[data-active="true"\]\s*\{[^}]*\}/)
    expect(activeRowBlock?.[0]).toContain("background-color: var(--festive-lights-cream) !important;")
    expect(activeRowBlock?.[0]).toContain("background-image: none !important;")
    expect(activeRowBlock?.[0]).toContain("color: var(--festive-lights-ink) !important;")
    expect(activeRowBlock?.[0]).toContain("box-shadow: 3px 3px 0 var(--festive-lights-vermilion) !important;")

    const categoryBlock = css.match(/\.theme \[data-slot="channel-category-header"\]\s*\{[^}]*\}/)
    expect(categoryBlock?.[0]).toContain("color: var(--festive-lights-teal) !important;")
    expect(categoryBlock?.[0]).toContain("font-size: 0.6875rem !important;")

    // Frameless inputs and forum thread body composers must remain borderless in Festive Lights.
    expect(css).toContain('.theme [data-slot="input"]:not([data-variant="frameless"], [class~="border-0"])')
    expect(css).toContain('.theme [data-slot="community-composer-base"]:not([class~="bg-transparent"])')
    // Switch tabs must leave room for the active tab's 2px vermilion offset shadow without clipping.
    const tabsListBlock = css.match(/\.theme \[data-slot="tabs-list"\]:not\(\[data-orientation="vertical"\]\)\s*\{[^}]*\}/)
    expect(tabsListBlock?.[0]).toContain("height: auto !important;")
    expect(tabsListBlock?.[0]).toContain("padding: 4px 6px 6px 4px !important;")

    const sidebarScrollBlock = css.match(/\.theme aside\[data-alook="channel-sidebar"\] \[data-slot="scroll-area-viewport"\]\s*\{[^}]*\}/)
    expect(sidebarScrollBlock?.[0]).toContain("padding-right: 1rem;")

    expect(css).toContain("--status-online: #22c55e;")
    expect(css).toContain("--status-offline: #6b6b6b;")

    // Active sidebar threads get distinct Festive Lights styling without clobbering pin/bot contrast.
    expect(css).toContain('[data-slot="forum-sidebar-thread-row"][data-active="true"]')
  })

  it("scopes technostalgia channel-row rules to data-channel-tree-row so row child badges are never clipped", () => {
    const css = readFileSync(
      resolve(__dirname, "../../components/brand/technostalgia-community.css"),
      "utf8",
    )
    expect(css).toContain("[data-channel-tree-row]")
    expect(css).not.toContain('[data-testid^="community-channel-row-"]')
  })

  it("registers ai-builders as a dual-mode pack with Light+Dark swatches and zero !important hacks", () => {
    expect(isThemePackId("ai-builders")).toBe(true)
    expect(resolveThemePackId("ai-builders")).toBe("ai-builders")

    const aiBuilders = getThemePack("ai-builders")
    expect(aiBuilders.label).toBe("AI Builders")
    expect(aiBuilders.supportedModes).toEqual(["light", "dark"])
    expect(aiBuilders.defaultMode).toBe("light")
    expect(resolveEffectiveMode(aiBuilders, "light", "light")).toBe("light")
    expect(resolveEffectiveMode(aiBuilders, "dark", "light")).toBe("dark")
    expect(aiBuilders.swatch.bg).toBe("#f7faff")
    expect(aiBuilders.swatch.cta).toBe("#132238")
    expect(aiBuilders.darkSwatch.bg).toBe("#07090e")
    expect(aiBuilders.darkSwatch.cta).toBe("#ffffff")
    expect(THEME_PACKS.every((pack) => pack.swatch.dots.length > 0 && pack.darkSwatch.dots.length > 0)).toBe(true)

    const css = readFileSync(
      resolve(__dirname, "../../components/brand/ai-builders.module.css"),
      "utf8",
    )
    expect(css).not.toContain("!important")
    expect(css).not.toContain("data-server-theme")
    expect(css).toContain("--ring: #2563eb;")
    expect(css).toContain("--ring: #4a9eff;")
  })

  it("keeps theme-scope.tsx pinned to the @alook/shared/server-theme subpath instead of the root barrel", () => {
    const source = readFileSync(resolve(__dirname, "./theme-scope.tsx"), "utf8")
    expect(source).toContain('"@alook/shared/server-theme"')
    expect(source).not.toMatch(/from\s+["']@alook\/shared["']/)
  })

  it("categorizes general, seasonal, and partner packs and lazily loads native Light+Dark themes", async () => {
    const defaultIds = THEME_PACKS.filter((p) => p.category === "default").map((p) => p.id)
    const seasonalIds = THEME_PACKS.filter((p) => p.category === "seasonal").map((p) => p.id)
    const partnerIds = THEME_PACKS.filter((p) => p.category === "partner").map((p) => p.id)
    expect(defaultIds).toEqual(["technostalgia", "studio", "forest", "terminal", "nordic", "terracotta"])
    expect(seasonalIds).toEqual(["festive-lights"])
    expect(partnerIds).toEqual(["ai-builders", "ai-agents-berlin", "sf-build-night"])

    const auditedPacks = [
      { id: "studio", category: "default" },
      { id: "forest", category: "default" },
      { id: "terminal", category: "default" },
      { id: "nordic", category: "default" },
      { id: "terracotta", category: "default" },
      { id: "ai-agents-berlin", category: "partner" },
      { id: "sf-build-night", category: "partner" },
    ] as const
    const parseTokens = (block: string) => {
      const vars: Record<string, string> = {}
      for (const m of block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) {
        vars[m[1]!] = m[2]!.trim()
      }
      return vars
    }

    for (const { id, category } of auditedPacks) {
      expect(isThemePackId(id)).toBe(true)
      expect(resolveThemePackId(id)).toBe(id)
      const pack = getThemePack(id)
      expect(pack.category).toBe(category)
      expect(pack.supportedModes).toEqual(["light", "dark"])
      expect(pack.defaultMode).toBe("light")
      expect(pack.lightFallbackAccent).toMatch(/^#[0-9a-f]{6}$/)
      expect(pack.swatch.dots.length).toBeGreaterThan(0)
      expect(pack.darkSwatch.dots.length).toBeGreaterThan(0)

      const loaded = await ensureThemePackLoaded(id)
      expect(loaded).not.toBeNull()
      expect(typeof loaded?.bodyClass).toBe("string")
      if (category === "partner") {
        expect(loaded?.decorations?.sidebarBackdrop).toBeDefined()
        expect(loaded?.decorations?.conversationBackdrop).toBeDefined()
        expect(loaded?.decorations?.inviteBackdrop).toBeDefined()
      }

      const css = readFileSync(resolve(__dirname, `../../components/brand/${id}.module.css`), "utf8")
      expect(css).not.toContain("!important")
      expect(css).not.toContain("data-server-theme")

      const lightMatch = /\.theme\s*\{([^}]*)\}/.exec(css)
      const darkMatch = /\.theme\[data-theme-mode="dark"\]\s*\{([^}]*)\}/.exec(css)
      expect(lightMatch).not.toBeNull()
      expect(darkMatch).not.toBeNull()
      for (const [mode, vars] of [
        ["light", parseTokens(lightMatch![1]!)],
        ["dark", parseTokens(darkMatch![1]!)],
      ] as const) {
        const bg = vars["--background"]!
        const sidebar = vars["--sidebar"]!
        const card = vars["--card"]!
        const fg = vars["--foreground"]!
        const mutedFg = vars["--muted-foreground"]!
        const primary = vars["--primary"]!
        const primaryFg = vars["--primary-foreground"]!
        const link = vars["--link"]!

        const bgO = hexToOklch(bg)
        const sbO = hexToOklch(sidebar)
        expect(bgO.c, `${id} ${mode} bgC`).toBeLessThanOrEqual(0.018)
        expect(sbO.c, `${id} ${mode} sbC`).toBeLessThanOrEqual(0.036)
        expect(Math.abs(bgO.l - sbO.l), `${id} ${mode} Lsep`).toBeGreaterThanOrEqual(mode === "light" ? 0.02 : 0.03)
        expect(contrastRatioHex(fg, bg), `${id} ${mode} fg/bg`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(fg, sidebar), `${id} ${mode} fg/sb`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(fg, card), `${id} ${mode} fg/card`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(mutedFg, bg), `${id} ${mode} muted/bg`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(mutedFg, sidebar), `${id} ${mode} muted/sb`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(primary, primaryFg), `${id} ${mode} primary/fg`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(link, bg), `${id} ${mode} link/bg`).toBeGreaterThanOrEqual(4.5)
        expect(contrastRatioHex(link, sidebar), `${id} ${mode} link/sb`).toBeGreaterThanOrEqual(4.5)
      }
    }
  })
})
