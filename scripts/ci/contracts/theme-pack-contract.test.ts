import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { DEFAULT_THEME_PACK_ID, THEME_PACKS } from "../../../src/web/src/lib/theme/registry"

const REQUIRED_THEME_PACK_TOKENS = [
  "background",
  "sidebar",
  "card",
  "popover",
  "muted",
  "surface-base",
  "surface-raised",
  "surface-recessed",
  "surface-hover",
  "surface-selected",
  "settings-frame",
  "foreground",
  "sidebar-foreground",
  "card-foreground",
  "popover-foreground",
  "muted-foreground",
  "border",
  "sidebar-border",
  "input",
  "ring",
  "shell-edge-color",
  "shell-edge-width",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "accent",
  "accent-foreground",
  "link",
  "destructive",
  "status-online",
  "status-offline",
  "radius",
  "shell-radius",
  "message-date-divider",
  "diagram-bg",
  "diagram-surface",
  "diagram-border",
  "diagram-text",
  "diagram-line",
] as const

interface ParsedCssRule {
  selector: string
  customProperties: Set<string>
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

function parseTopLevelCssRules(css: string): ParsedCssRule[] {
  const cleaned = stripCssComments(css)
  const rules: ParsedCssRule[] = []
  let index = 0
  const length = cleaned.length

  while (index < length) {
    while (index < length && /\s/.test(cleaned[index]!)) index += 1
    if (index >= length) break

    const headerStart = index
    let inString: string | null = null
    let parenDepth = 0
    while (index < length) {
      const ch = cleaned[index]!
      if (inString) {
        if (ch === "\\" && index + 1 < length) {
          index += 2
          continue
        }
        if (ch === inString) inString = null
        index += 1
        continue
      }
      if (ch === "\"" || ch === "'") {
        inString = ch
        index += 1
        continue
      }
      if (ch === "(") parenDepth += 1
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1
      else if (ch === "{" && parenDepth === 0) break
      else if (ch === ";" && parenDepth === 0) break
      index += 1
    }

    const header = cleaned.slice(headerStart, index).trim()
    if (index >= length) break
    if (cleaned[index] === ";") {
      index += 1
      continue
    }

    const bodyStart = index + 1
    let braceDepth = 1
    index += 1
    inString = null
    while (index < length && braceDepth > 0) {
      const ch = cleaned[index]!
      if (inString) {
        if (ch === "\\" && index + 1 < length) {
          index += 2
          continue
        }
        if (ch === inString) inString = null
        index += 1
        continue
      }
      if (ch === "\"" || ch === "'") {
        inString = ch
        index += 1
        continue
      }
      if (ch === "{") braceDepth += 1
      else if (ch === "}") braceDepth -= 1
      index += 1
    }

    const body = cleaned.slice(bodyStart, index - 1)
    if (header.startsWith("@")) {
      rules.push(...parseTopLevelCssRules(body))
      continue
    }

    const customProperties = new Set<string>()
    for (const statement of body.split(";")) {
      const colonIdx = statement.indexOf(":")
      if (colonIdx === -1) continue
      const prop = statement.slice(0, colonIdx).trim()
      if (prop.startsWith("--")) {
        customProperties.add(prop.slice(2))
      }
    }
    rules.push({ selector: header, customProperties })
  }

  return rules
}

const repoRoot = resolve(import.meta.dirname, "../../..")
const PACK_CSS_PATHS: Readonly<Record<string, { path: string; strictServerPack: boolean }>> = {
  technostalgia: {
    path: resolve(repoRoot, "src/web/src/components/brand/technostalgia.module.css"),
    strictServerPack: false,
  },
  shipmas: {
    path: resolve(repoRoot, "src/web/src/components/brand/shipmas.module.css"),
    strictServerPack: true,
  },
}

describe("theme pack architecture contract", () => {
  it("registers a stylesheet for every declared theme pack", () => {
    for (const pack of THEME_PACKS) {
      expect(PACK_CSS_PATHS[pack.id]).toBeDefined()
    }
  })

  it("enforces complete light and dark required semantic tokens on every pack", () => {
    for (const pack of THEME_PACKS) {
      const entry = PACK_CSS_PATHS[pack.id]!
      const rules = parseTopLevelCssRules(readFileSync(entry.path, "utf8"))
      const lightVars = new Set<string>()
      const darkVars = new Set<string>()

      for (const rule of rules) {
        const selectors = rule.selector.split(",").map((s) => s.trim())
        const hasDarkSelector = selectors.some(
          (sel) => sel.includes('data-theme-mode="dark"') || sel.includes('data-tn-mode="dark"') || sel.includes(".dark"),
        )
        const hasBaseThemeSelector = selectors.some((sel) => sel === ".theme")
        if (hasBaseThemeSelector) {
          for (const key of rule.customProperties) lightVars.add(key)
        }
        if (hasDarkSelector) {
          for (const key of rule.customProperties) darkVars.add(key)
        }
      }

      const supportsLight = pack.supportedModes.includes("light")
      const supportsDark = pack.supportedModes.includes("dark")

      if (supportsLight) {
        const missingLight = REQUIRED_THEME_PACK_TOKENS.filter((token) => !lightVars.has(token))
        expect(missingLight, `${pack.id} missing light tokens`).toEqual([])
      }
      if (supportsDark) {
        const effectiveDark = new Set([...lightVars, ...darkVars])
        const missingDark = REQUIRED_THEME_PACK_TOKENS.filter((token) => !effectiveDark.has(token))
        expect(missingDark, `${pack.id} missing dark tokens`).toEqual([])
        // Dual-mode packs must override core colors in their dark selector;
        // single-mode dark packs author their dark palette directly on `.theme`.
        if (supportsLight) {
          const coreDarkColors = ["background", "foreground", "sidebar", "card", "popover", "primary", "border"]
          const missingDarkOverrides = coreDarkColors.filter((token) => !darkVars.has(token))
          expect(missingDarkOverrides, `${pack.id} missing dark color overrides`).toEqual([])
        }
      }
    }
  })

  it("prevents body.theme lock-in and enforces strict selector isolation on server packs", () => {
    for (const [packId, entry] of Object.entries(PACK_CSS_PATHS)) {
      const rules = parseTopLevelCssRules(readFileSync(entry.path, "utf8"))
      const bodyThemeSelectors = rules
        .map((r) => r.selector)
        .filter((sel) => sel.includes(":global(body).theme"))
      expect(bodyThemeSelectors, `${packId} must not bind rules to :global(body).theme`).toEqual([])

      if (entry.strictServerPack) {
        const forbidden = rules
          .map((r) => r.selector)
          .filter(
            (sel) =>
              sel.includes(":global(body)")
              || sel.includes("html[")
              || sel.includes("data-testid"),
          )
        expect(forbidden, `${packId} must not target body, html[...], or data-testid`).toEqual([])
      }
    }
  })

  it("code-splits all non-default theme packs behind dynamic imports so default routes download 0 extra CSS/JS", () => {
    const themeStylesSource = readFileSync(
      resolve(repoRoot, "src/web/src/lib/theme/theme-styles.ts"),
      "utf8",
    )
    const guardedStaticFiles = [
      "src/web/src/app/layout.tsx",
      "src/web/src/lib/theme/pack-registry-runtime.ts",
      "src/web/src/lib/theme/theme-styles.ts",
      "src/web/src/lib/theme/theme-context.tsx",
      "src/web/src/lib/theme/theme-scope.tsx",
      "src/web/src/lib/theme/pack-contract.ts",
      "src/web/src/lib/theme/pack-decorations.tsx",
      "src/web/src/lib/theme/use-theme-pack-assets.ts",
    ]
    expect(
      themeStylesSource.trimStart().startsWith('"use client"'),
      'theme-styles.ts must stay "use client" so SSR routes never hoist lazy pack CSS into route manifests',
    ).toBe(true)
    const nonDefaultPacks = THEME_PACKS.filter((pack) => pack.id !== DEFAULT_THEME_PACK_ID)
    expect(nonDefaultPacks.length).toBeGreaterThan(0)

    for (const pack of nonDefaultPacks) {
      expect(
        themeStylesSource,
        `theme-styles.ts must lazily import ./packs/${pack.id}`,
      ).toContain(`import("./packs/${pack.id}")`)

      const staticImportRe = new RegExp(
        `^\\s*import\\b[^\\n]*(?:${pack.id}\\.module\\.css|packs/${pack.id})`,
        "m",
      )
      for (const relPath of guardedStaticFiles) {
        const source = readFileSync(resolve(repoRoot, relPath), "utf8")
        expect(
          staticImportRe.test(source),
          `${relPath} must not statically import non-default theme pack "${pack.id}"`,
        ).toBe(false)
      }
    }
  })
})
