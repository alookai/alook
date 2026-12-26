import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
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
  properties: Set<string>
  importantProperties: Set<string>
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
      if (!header.startsWith("@keyframes")) rules.push(...parseTopLevelCssRules(body))
      continue
    }

    const customProperties = new Set<string>()
    const properties = new Set<string>()
    const importantProperties = new Set<string>()
    for (const statement of body.split(";")) {
      const colonIdx = statement.indexOf(":")
      if (colonIdx === -1) continue
      const prop = statement.slice(0, colonIdx).trim()
      if (!prop) continue
      properties.add(prop)
      if (/!important\s*$/i.test(statement.slice(colonIdx + 1))) {
        importantProperties.add(prop)
      }
      if (prop.startsWith("--")) {
        customProperties.add(prop.slice(2))
      }
    }
    rules.push({ selector: header, customProperties, properties, importantProperties })
  }

  return rules
}

const repoRoot = resolve(import.meta.dirname, "../../..")

interface PackCssConfig {
  readonly paths: readonly string[]
  readonly themeSelector: string
  readonly strictServerPack: boolean
  readonly allowLegacyOverrides: boolean
}

const PACK_CSS_PATHS: Readonly<Record<string, PackCssConfig>> = Object.fromEntries(
  THEME_PACKS.map((pack): [string, PackCssConfig] => {
    if (pack.id === DEFAULT_THEME_PACK_ID) {
      return [
        pack.id,
        {
          paths: [
            resolve(repoRoot, "src/web/src/components/brand/technostalgia.css"),
            resolve(repoRoot, "src/web/src/components/brand/technostalgia-community.css"),
          ],
          themeSelector: ".alook-tn",
          strictServerPack: false,
          allowLegacyOverrides: true,
        },
      ]
    }
    return [
      pack.id,
      {
        paths: [resolve(repoRoot, `src/web/src/components/brand/${pack.id}.module.css`)],
        themeSelector: ".theme",
        strictServerPack: true,
        allowLegacyOverrides: pack.id === "shipmas",
      },
    ]
  }),
)

function splitCssSelectorList(selectorList: string): string[] {
  const selectors: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]!
    if (quote) {
      if (ch === "\\") { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(") parenDepth += 1
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1
    else if (ch === "[") bracketDepth += 1
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const part = selectorList.slice(start, i).replace(/\s+/g, " ").trim()
      if (part) selectors.push(part)
      start = i + 1
    }
  }
  const tail = selectorList.slice(start).replace(/\s+/g, " ").trim()
  if (tail) selectors.push(tail)
  return selectors
}

function extractPseudoSelectorArgs(selector: string): string[] {
  const inner: string[] = []
  const re = /:(?:is|where)\(/g
  let match: RegExpExecArray | null
  while ((match = re.exec(selector)) !== null) {
    let i = match.index + match[0].length
    let depth = 1
    let quote: string | null = null
    while (i < selector.length && depth > 0) {
      const ch = selector[i]!
      if (quote) {
        if (ch === "\\") { i += 2; continue }
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") quote = ch
      else if (ch === "(") depth += 1
      else if (ch === ")") depth -= 1
      i += 1
    }
    if (depth === 0) {
      inner.push(...splitCssSelectorList(selector.slice(match.index + match[0].length, i - 1)))
    }
  }
  return inner
}

function stripBalancedParens(selector: string): string {
  let out = ""
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]!
    if (quote) {
      if (ch === "\\") {
        if (depth === 0) out += ch + (selector[i + 1] ?? "")
        i += 1
        continue
      }
      if (depth === 0) out += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      if (depth === 0) out += ch
    } else if (ch === "(") {
      if (depth === 0) out += "("
      depth += 1
    } else if (ch === ")" && depth > 0) {
      depth -= 1
      if (depth === 0) out += ")"
    } else if (depth === 0) {
      out += ch
    }
  }
  return out
}

function readPackRules(entry: { paths: readonly string[] }): ParsedCssRule[] {
  return entry.paths.flatMap((filePath) => parseTopLevelCssRules(readFileSync(filePath, "utf8")))
}

const BROAD_DESCENDANT_RE = /(?<!>)\s+(?:svg|span|\*)(?=\s|$|[:.[,)])/
const BARE_PRESENCE_CHILD_RE = /\[data-slot="presence-status"\][^,{]*?(?:>\s*|\s+)(?:span|div)(?=\s|$|[:.[,)])/
const BARE_DIRECT_CHILD_SIZE_RE = />\s*(?:span|div|\*)\s*$/

function findBroadSelectorViolations(packId: string, rules: readonly ParsedCssRule[]): string[] {
  const violations: string[] = []

  for (const rule of rules) {
    const topSelectors = splitCssSelectorList(rule.selector)
    const hasImportantSize = rule.importantProperties.has("width") && rule.importantProperties.has("height")

    for (const sel of topSelectors) {
      const clausesToCheck = [stripBalancedParens(sel), ...extractPseudoSelectorArgs(sel)]
      if (clausesToCheck.some((clause) => BROAD_DESCENDANT_RE.test(clause))) {
        violations.push(`${packId} broad descendant svg/span/*: ${sel}`)
      }
      if (clausesToCheck.some((clause) => BARE_PRESENCE_CHILD_RE.test(clause))) {
        violations.push(`${packId} presence-status must target [data-slot="presence-status-dot"]: ${sel}`)
      }
      if (hasImportantSize && clausesToCheck.some((clause) => BARE_DIRECT_CHILD_SIZE_RE.test(clause))) {
        violations.push(`${packId} !important width+height on bare > span/div/*: ${sel}`)
      }
    }
  }

  return violations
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
      const rules = readPackRules(entry)
      const lightVars = new Set<string>()
      const darkVars = new Set<string>()

      for (const rule of rules) {
        const selectors = rule.selector.split(",").map((s) => s.trim())
        const hasDarkSelector = selectors.some(
          (sel) => sel.includes('data-theme-mode="dark"') || sel.includes('data-tn-mode="dark"') || sel.includes(".dark"),
        )
        const hasBaseThemeSelector = selectors.some((sel) => sel === entry.themeSelector)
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
      const rules = readPackRules(entry)
      const bodyThemeSelectors = rules
        .map((r) => r.selector)
        .filter((sel) => sel.includes(":global(body).theme") || sel.includes(`body${entry.themeSelector}`))
      expect(bodyThemeSelectors, `${packId} must not bind rules to body${entry.themeSelector}`).toEqual([])

      if (entry.strictServerPack) {
        const forbidden = rules
          .map((r) => r.selector)
          .filter(
            (sel) =>
              sel.includes(":global(body)")
              || sel.includes("html[")
              || sel.includes("data-testid")
              || sel.includes("data-server-theme"),
          )
        expect(forbidden, `${packId} must not target body, html[...], data-testid, or dead data-server-theme`).toEqual([])

        if (!entry.allowLegacyOverrides) {
          const importantRules = rules
            .filter((r) => r.importantProperties.size > 0)
            .map((r) => `${r.selector} (${Array.from(r.importantProperties).join(", ")})`)
          expect(importantRules, `${packId} must rely on DOM scope isolation instead of !important overrides`).toEqual([])
        }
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
      "src/web/src/hooks/use-theme-pack-assets.ts",
      "src/web/src/hooks/use-preload-server-theme-packs.ts",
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

  it("keeps technostalgia-community CSS isolated from global root layout and public-route runtime files", () => {
    const publicRootFiles = [
      "src/web/src/app/layout.tsx",
      "src/web/src/lib/theme/pack-registry-runtime.ts",
      "src/web/src/components/runtime/analytics-consent.tsx",
      "src/web/src/components/home/landing-footer.tsx",
      "src/web/src/components/layout/error-content.tsx",
      "src/web/src/components/layout/not-found-content.tsx",
    ]
    for (const relPath of publicRootFiles) {
      const source = readFileSync(resolve(repoRoot, relPath), "utf8")
      expect(source, `${relPath} must not import technostalgia-community`).not.toContain("technostalgia-community")
    }
  })

  it("pairs descendant scoped-host selectors with self-matched .alook-tn[...] selectors in technostalgia CSS and keeps bare shell-active .alook-tn free of background-color", () => {
    const rules = readPackRules(PACK_CSS_PATHS.technostalgia!)
    const scopedHostAttrs = [
      "[data-community-rail]",
      '[data-slot="community-app-surface"]',
      '[data-slot="community-shell-root"]',
    ] as const

    const missingSelfMatch: string[] = []
    const bareShellThemeBackgrounds: string[] = []

    for (const rule of rules) {
      const selectors = rule.selector.split(",").map((s) => s.replace(/\s+/g, " ").trim())

      for (const attr of scopedHostAttrs) {
        const escaped = attr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const descendantRe = new RegExp(`\\.alook-tn(?:\\[[^\\]]*\\]|:not\\([^)]*\\))*\\s+${escaped}(?![\\w-])`)
        const selfMatchRe = new RegExp(`\\.alook-tn(?:\\[[^\\]]*\\]|:not\\([^)]*\\))*${escaped}(?![\\w-])`)
        const hasDescendant = selectors.some((sel) => descendantRe.test(sel))
        if (hasDescendant && !selectors.some((sel) => selfMatchRe.test(sel))) {
          missingSelfMatch.push(`${attr} in: ${rule.selector}`)
        }
      }

      const isBareShellActiveTheme = selectors.some(
        (sel) =>
          /^html(?:\.dark)?\[data-community-(?:shell|startup)-active\]\s+\.alook-tn(?:\[[^\]]*\]|:not\([^)]*\))*$/.test(sel),
      )
      if (isBareShellActiveTheme && (rule.properties.has("background") || rule.properties.has("background-color"))) {
        bareShellThemeBackgrounds.push(rule.selector)
      }
    }

    expect(missingSelfMatch, "descendant scoped-host rules must also self-match .alook-tn[...]").toEqual([])
    expect(
      bareShellThemeBackgrounds,
      "bare html[data-community-shell-active] .alook-tn must not paint background-color onto scoped overlays/hosts",
    ).toEqual([])
  })

  it("blocks broad descendant svg/span/* overrides and bare span/div slot-child traps across all theme packs", () => {
    const violations = Object.entries(PACK_CSS_PATHS).flatMap(([packId, entry]) =>
      findBroadSelectorViolations(packId, readPackRules(entry)),
    )

    expect(violations).toEqual([])
  })

  it("rejects synthetic > span, > div, and :is(...) presence-status/size bypasses while allowing presence-status-dot", () => {
    const presenceViolations = findBroadSelectorViolations(
      "fixture",
      parseTopLevelCssRules(`
        .theme [data-slot="presence-status"] > span { background: red; }
        .theme [data-slot="presence-status"] > div { background: red; }
        .theme :is([data-slot="presence-status"] > span) { background: red; }
        .theme :is([data-slot="presence-status"] > div) { background: red; }
      `),
    )
    expect(presenceViolations).toEqual([
      'fixture presence-status must target [data-slot="presence-status-dot"]: .theme [data-slot="presence-status"] > span',
      'fixture presence-status must target [data-slot="presence-status-dot"]: .theme [data-slot="presence-status"] > div',
      'fixture presence-status must target [data-slot="presence-status-dot"]: .theme :is([data-slot="presence-status"] > span)',
      'fixture presence-status must target [data-slot="presence-status-dot"]: .theme :is([data-slot="presence-status"] > div)',
    ])

    const importantSizeViolations = findBroadSelectorViolations(
      "fixture",
      parseTopLevelCssRules(`
        .theme [data-slot="badge"] > span { width: 7px !important; height: 7px !important; }
        .theme [data-slot="badge"] > div { width: 7px !important; height: 7px !important; }
        .theme :is([data-slot="badge"] > span) { width: 7px !important; height: 7px !important; }
        .theme :is([data-slot="badge"] > div) { width: 7px !important; height: 7px !important; }
      `),
    )
    expect(importantSizeViolations).toEqual([
      'fixture !important width+height on bare > span/div/*: .theme [data-slot="badge"] > span',
      'fixture !important width+height on bare > span/div/*: .theme [data-slot="badge"] > div',
      'fixture !important width+height on bare > span/div/*: .theme :is([data-slot="badge"] > span)',
      'fixture !important width+height on bare > span/div/*: .theme :is([data-slot="badge"] > div)',
    ])

    const validRules = findBroadSelectorViolations(
      "fixture",
      parseTopLevelCssRules(`
        .theme [data-slot="presence-status"] > [data-slot="presence-status-dot"] {
          width: 7px !important;
          height: 7px !important;
        }
        .theme :is([data-slot="presence-status"] > [data-slot="presence-status-dot"]) {
          background: var(--status-online) !important;
        }
      `),
    )
    expect(validRules).toEqual([])
  })

  it("detects dead data-server-theme selectors and !important declarations in synthetic strict server packs", () => {
    const syntheticRules = parseTopLevelCssRules(`
      .theme[data-server-theme="new-pack"] [data-channel-tree-row] { color: #fff !important; }
      .theme [data-slot="button"] { border-radius: 6px; }
    `)
    expect(syntheticRules.filter((r) => r.selector.includes("data-server-theme"))).toHaveLength(1)
    expect(syntheticRules.filter((r) => r.importantProperties.size > 0)).toHaveLength(1)
  })

  it("enforces prefers-reduced-motion parity on every theme pack transition/animation rule and every web CSS file", () => {
    const missingThemeSelectors = Object.entries(PACK_CSS_PATHS).flatMap(([packId, entry]) =>
      entry.paths.flatMap((filePath) =>
        findUncoveredReducedMotionRules(
          `${packId}:${relative(repoRoot, filePath)}`,
          readFileSync(filePath, "utf8"),
        ),
      ),
    )
    expect(missingThemeSelectors).toEqual([])

    const webCssFiles = listCssFilesUnder(resolve(repoRoot, "src/web/src"))
    const filesMissingReducedMotion = webCssFiles
      .filter((filePath) => hasUnguardedCssMotionWithoutReduceBlock(readFileSync(filePath, "utf8")))
      .map((filePath) => relative(repoRoot, filePath))
    expect(filesMissingReducedMotion).toEqual([])
  })

  it("rejects synthetic missing, misordered, negated, or non-!important reduced-motion overrides while allowing opt-in motion", () => {
    expect(
      findUncoveredReducedMotionRules(
        "fixture",
        `
          @media (prefers-reduced-motion: reduce) {
            .alook-tn [data-slot="early"] { transition: none; }
          }
          .alook-tn [data-slot="early"] { transition: opacity 150ms ease; }
          .alook-tn [data-slot="switch"] { transition: background-color 160ms ease-out; }
          .alook-tn [data-slot="switch-thumb"] { transition: transform 150ms ease; }
          .alook-tn [data-embedded-rail-server] > div { transition: transform 90ms ease-out; }
          .alook-tn [data-slot="toast-btn"] { transition: transform 90ms ease-out !important; }
          .alook-tn [data-slot="pulse"] { animation: pulse 1s infinite; }
          @media (prefers-reduced-motion: no-preference) {
            .alook-tn [data-slot="opt-in"] { transition: transform 150ms ease; animation: sway 300ms ease; }
          }
          @media not (prefers-reduced-motion: reduce) {
            .alook-tn [data-slot="pulse"] { animation: none; }
          }
          @media (prefers-reduced-motion: reduce) {
            .alook-tn [data-slot="switch-thumb"],
            .alook-tn [data-slot="forward-rail-server"] > div,
            .alook-tn [data-slot="toast-btn"] { transition: none; }
          }
        `,
      ),
    ).toEqual([
      'fixture transition missing prefers-reduced-motion: reduce override: .alook-tn [data-slot="early"]',
      'fixture transition missing prefers-reduced-motion: reduce override: .alook-tn [data-slot="switch"]',
      'fixture transition missing prefers-reduced-motion: reduce override: .alook-tn [data-embedded-rail-server] > div',
      'fixture transition missing prefers-reduced-motion: reduce override: .alook-tn [data-slot="toast-btn"]',
      'fixture animation missing prefers-reduced-motion: reduce override: .alook-tn [data-slot="pulse"]',
    ])

    expect(
      hasUnguardedCssMotionWithoutReduceBlock(`.link { transition: opacity 150ms ease; }`),
    ).toBe(true)
    expect(
      hasUnguardedCssMotionWithoutReduceBlock(
        `@media (prefers-reduced-motion: no-preference) { .card:hover { animation: sway 300ms ease; } }`,
      ),
    ).toBe(false)
    expect(
      hasUnguardedCssMotionWithoutReduceBlock(
        `.link { transition: opacity 150ms ease; } @media (prefers-reduced-motion: reduce) { .link { transition: none; } }`,
      ),
    ).toBe(false)
  })
})

type MotionKind = "transition" | "animation"

interface MotionRuleEntry {
  selector: string
  kind: MotionKind
  important: boolean
  order: number
  isReducedOverride: boolean
}

function isNonZeroMotionValue(kind: MotionKind, rawValue: string): boolean {
  const value = rawValue.replace(/!important\s*$/i, "").trim().toLowerCase()
  if (!value || value === "none" || value === "inherit" || value === "initial" || value === "unset") {
    return false
  }
  if (kind === "transition" && /^0m?s(?:\s|$)/.test(value)) return false
  return true
}

function isReducedMotionDisableDecl(
  kind: MotionKind,
  prop: string,
  rawValue: string,
): boolean {
  const value = rawValue.replace(/!important\s*$/i, "").trim().toLowerCase()
  if (kind === "transition") {
    return (
      (prop === "transition" && (value === "none" || /^0m?s\b/.test(value) || /^opacity\s+[^,]+$/.test(value)))
      || (prop === "transition-duration" && /^0m?s$/.test(value))
      || (prop === "transition-property" && value === "none")
    )
  }
  return (
    (prop === "animation" && value === "none")
    || (prop === "animation-name" && value === "none")
    || (prop === "animation-duration" && /^(?:0|0\.0+1)m?s$/.test(value))
    || (prop === "display" && value === "none")
  )
}

function expandSelectorAlternatives(selector: string): string[] {
  const normalized = selector.replace(/\s+/g, " ").trim()
  const match = /:(?:is|where)\(/.exec(normalized)
  if (!match) return [normalized]
  const start = match.index + match[0].length
  let depth = 1
  let quote: string | null = null
  let i = start
  while (i < normalized.length && depth > 0) {
    const ch = normalized[i]!
    if (quote) {
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(") depth += 1
    else if (ch === ")") depth -= 1
    i += 1
  }
  if (depth !== 0) return [normalized]
  const prefix = normalized.slice(0, match.index)
  const inner = normalized.slice(start, i - 1)
  const suffix = normalized.slice(i)
  const parts = splitCssSelectorList(inner)
  // Keep pseudo-class-only argument lists (e.g. :is(:disabled, [data-disabled])) intact when attached to a compound.
  if (parts.length > 0 && parts.every((part) => /^[:[]/.test(part)) && /[^\s>~+]$/.test(prefix)) {
    return expandSelectorAlternatives(`${prefix}${parts[0]!}${suffix}`)
      .concat(parts.slice(1).flatMap((part) => expandSelectorAlternatives(`${prefix}${part}${suffix}`)))
  }
  return parts.flatMap((part) => expandSelectorAlternatives(`${prefix}${part}${suffix}`))
}

function canonicalizeMotionSelector(sel: string): string {
  return sel
    .replace(/\s+/g, " ")
    .replace(/\[data-tn-mode="dark"\]\s+\.alook-tn(?::not\(\[data-tn-mode="light"\]\))?/g, ".alook-tn")
    .replace(/\.alook-tn\[data-tn-mode="dark"\]/g, ".alook-tn")
    .replace(/\s*>\s*/g, " > ")
    .trim()
}

function stripOptionalStateQualifiers(sel: string): string {
  return sel
    .replace(/:not\([^)]*\)/g, "")
    .replace(/:(?:hover|focus|focus-visible|active|disabled|enabled)/g, "")
    .replace(/\[(?:aria-disabled|data-disabled|data-state|data-active)(?:="[^"]*")?\]/g, "")
    .replace(/(\[data-variant)="[^"]*"\]/g, "$1]")
    .replace(/(\[data-dot-phase)="[^"]*"\]/g, "$1]")
    .replace(/(\[data-variant\]){2,}/g, "[data-variant]")
    .replace(/\s+/g, " ")
    .trim()
}

function reducedSelectorCoversBase(overrideSel: string, baseSel: string): boolean {
  const ov = canonicalizeMotionSelector(overrideSel)
  const base = canonicalizeMotionSelector(baseSel)
  if (ov === base) return true
  const ovBare = ov.replace(/^\.alook-tn\s+/, "")
  const baseBare = base.replace(/^\.alook-tn\s+/, "")
  if (ovBare === baseBare) return true
  const ovRelaxed = stripOptionalStateQualifiers(ovBare)
  const baseRelaxed = stripOptionalStateQualifiers(baseBare)
  return ovRelaxed.length > 0 && ovRelaxed === baseRelaxed
}

function parseMotionRules(
  css: string,
  state = { inReduce: false, inNoPref: false, order: 0 },
): MotionRuleEntry[] {
  const cleaned = stripCssComments(css)
  const entries: MotionRuleEntry[] = []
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
      if (ch === '"' || ch === "'") {
        inString = ch
        index += 1
        continue
      }
      if (ch === "(") parenDepth += 1
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1
      else if ((ch === "{" || ch === ";") && parenDepth === 0) break
      index += 1
    }
    if (index >= length) break
    const header = cleaned.slice(headerStart, index).trim()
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
      if (ch === '"' || ch === "'") {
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
      if (header.startsWith("@keyframes")) continue
      const isNegatedMedia = /^@media\b[^,]*\bnot\b/i.test(header)
      const isReduceMedia = !isNegatedMedia && /prefers-reduced-motion\s*:\s*reduce/i.test(header)
      const isNoPrefMedia = !isNegatedMedia && /prefers-reduced-motion\s*:\s*no-preference/i.test(header)
      entries.push(
        ...parseMotionRules(body, {
          inReduce: state.inReduce || isReduceMedia,
          inNoPref: state.inNoPref || isNoPrefMedia,
          order: state.order,
        }),
      )
      state.order += 1000
      continue
    }

    if (state.inNoPref) continue

    state.order += 1
    const ruleOrder = state.order
    const expandedSelectors = splitCssSelectorList(header).flatMap(expandSelectorAlternatives)
    for (const statement of body.split(";")) {
      const colonIdx = statement.indexOf(":")
      if (colonIdx === -1) continue
      const prop = statement.slice(0, colonIdx).trim().toLowerCase()
      const value = statement.slice(colonIdx + 1).trim()
      const important = /!important\s*$/i.test(value)
      if (state.inReduce) {
        for (const kind of ["transition", "animation"] as const) {
          if (isReducedMotionDisableDecl(kind, prop, value)) {
            for (const selector of expandedSelectors) {
              entries.push({ selector, kind, important, order: ruleOrder, isReducedOverride: true })
            }
          }
        }
      } else if (prop === "transition" || prop === "transition-duration") {
        if (isNonZeroMotionValue("transition", value)) {
          for (const selector of expandedSelectors) {
            entries.push({ selector, kind: "transition", important, order: ruleOrder, isReducedOverride: false })
          }
        }
      } else if (prop === "animation" || prop === "animation-name") {
        if (isNonZeroMotionValue("animation", value)) {
          for (const selector of expandedSelectors) {
            entries.push({ selector, kind: "animation", important, order: ruleOrder, isReducedOverride: false })
          }
        }
      }
    }
  }

  return entries
}

function findUncoveredReducedMotionRules(label: string, css: string): string[] {
  const entries = parseMotionRules(css)
  const overrides = entries.filter((entry) => entry.isReducedOverride)
  const violations: string[] = []
  const seen = new Set<string>()
  for (const base of entries) {
    if (base.isReducedOverride) continue
    const covered = overrides.some(
      (ov) =>
        ov.kind === base.kind
        && ov.order > base.order
        && (!base.important || ov.important)
        && reducedSelectorCoversBase(ov.selector, base.selector),
    )
    if (!covered) {
      const msg = `${label} ${base.kind} missing prefers-reduced-motion: reduce override: ${base.selector}`
      if (!seen.has(msg)) {
        seen.add(msg)
        violations.push(msg)
      }
    }
  }
  return violations
}

function hasUnguardedCssMotionWithoutReduceBlock(css: string): boolean {
  const entries = parseMotionRules(css)
  const hasBaseMotion = entries.some((entry) => !entry.isReducedOverride)
  if (!hasBaseMotion) return false
  return !entries.some((entry) => entry.isReducedOverride)
}

function listCssFilesUnder(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) listCssFilesUnder(full, out)
    else if (entry.name.endsWith(".css")) out.push(full)
  }
  return out.sort()
}
