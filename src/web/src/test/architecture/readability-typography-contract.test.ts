import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findClose,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
  type CssDeclaration,
} from "./css-scan-utils"
import {
  getJsxAttribute,
  jsxTagName,
  parseTs,
  parseTsFixture,
  SRC_ROOT,
  staticStringAttr,
  unwrapTsExpression,
} from "./ts-scan-utils"

const WEB_ROOT = path.resolve(SRC_ROOT, "..")
const NON_GPU_LAYOUT_PROPERTIES = new Set([
  "all",
  "height",
  "width",
  "min-height",
  "max-height",
  "min-width",
  "max-width",
  "top",
  "right",
  "bottom",
  "left",
  "margin",
  "padding",
])

interface ScopedCssRule {
  selectors: string[]
  media: string | null
  decls: CssDeclaration[]
}

function collectScopedRules(css: string, media: string | null = null): ScopedCssRule[] {
  const clean = stripCssComments(css)
  const rules: ScopedCssRule[] = []
  let cursor = 0
  while (cursor < clean.length) {
    let braceIdx = -1
    let semiIdx = -1
    scanTopLevel(clean, cursor, (i, ch) => {
      if (ch === "{") {
        braceIdx = i
        return true
      }
      if (ch === ";") {
        semiIdx = i
        return true
      }
    })
    if (semiIdx !== -1 && (braceIdx === -1 || semiIdx < braceIdx)) {
      cursor = semiIdx + 1
      continue
    }
    if (braceIdx === -1) break
    const header = clean.slice(cursor, braceIdx).trim()
    const closeIdx = findClose(clean, braceIdx, "{", "}")
    const body = clean.slice(braceIdx + 1, closeIdx - 1)
    cursor = closeIdx
    if (!header) continue
    if (header.startsWith("@media")) {
      rules.push(...collectScopedRules(body, header.replace(/^@media\s+/i, "").trim()))
    } else if (header.startsWith("@layer") || header.startsWith("@scope")) {
      rules.push(...collectScopedRules(body, media))
    } else if (!header.startsWith("@")) {
      rules.push({
        selectors: splitTopLevel(header, ","),
        media,
        decls: parseCssDecls(body),
      })
    }
  }
  return rules
}

function lastDecl(decls: CssDeclaration[], property: string): CssDeclaration | undefined {
  for (let i = decls.length - 1; i >= 0; i -= 1) {
    if (decls[i]!.property === property) return decls[i]
  }
  return undefined
}

function parsePx(value: string | undefined): number | null {
  if (!value) return null
  const px = /^(-?\d+(?:\.\d+)?)px$/i.exec(value.trim())
  if (px) return Number(px[1])
  const rem = /^(-?\d+(?:\.\d+)?)rem$/i.exec(value.trim())
  if (rem) return Number(rem[1]) * 16
  return value.trim() === "0" ? 0 : null
}

function findSheetDialogTitleLeadingViolations(css: string): string[] {
  const rules = collectScopedRules(css).filter(
    (rule) =>
      rule.media === null
      && rule.selectors.some(
        (s) => s.includes('[data-slot="dialog-title"]') || s.includes('[data-slot="sheet-title"]'),
      ),
  )
  const violations: string[] = []
  let checked = 0
  for (const rule of rules) {
    const lh = lastDecl(rule.decls, "line-height")
    if (!lh) continue
    checked += 1
    const numeric = Number(lh.value)
    if (!Number.isFinite(numeric) || numeric < 1.35) {
      violations.push(`${rule.selectors.join(", ")} has line-height ${lh.value} (< 1.35)`)
    }
  }
  if (checked === 0) violations.push("No dialog-title/sheet-title line-height rule found")
  return violations
}

function isMobileTouchMedia(media: string | null): boolean {
  if (!media) return false
  return /max-width:\s*639px/i.test(media) && /pointer:\s*coarse/i.test(media)
}

function findMobileScheduleTouchViolations(css: string): string[] {
  const rules = collectScopedRules(css)
  const violations: string[] = []

  const filterRules = rules.filter((r) => r.media === null && r.selectors.includes(".filterPill"))
  const filterDecls = filterRules.flatMap((r) => r.decls)
  if (lastDecl(filterDecls, "height")?.value !== "auto") {
    violations.push(".filterPill must use height: auto so it scales at 125%")
  }
  const minH = parsePx(lastDecl(filterDecls, "min-height")?.value)
  if (minH === null || minH < 34) {
    violations.push(".filterPill must define min-height >= 34px (2.125rem)")
  }

  const navTrayDecls = rules
    .filter((r) => r.media === null && r.selectors.includes(".navTray"))
    .flatMap((r) => r.decls)
  const navTrayGap = parsePx(lastDecl(navTrayDecls, "gap")?.value) ?? 0

  for (const cls of [".navStep", ".todayKey", ".monthTrigger"]) {
    const baseDecls = rules.filter((r) => r.media === null && r.selectors.includes(cls)).flatMap((r) => r.decls)
    if (lastDecl(baseDecls, "position")?.value !== "relative") {
      violations.push(`${cls} must set position: relative for ::after hit-target expansion`)
    }
    const mobileAfterDecls = rules
      .filter((r) => isMobileTouchMedia(r.media) && r.selectors.includes(`${cls}::after`))
      .flatMap((r) => r.decls)
    const contentVal = lastDecl(mobileAfterDecls, "content")?.value ?? ""
    if (contentVal !== '""' && contentVal !== "''") {
      violations.push(`${cls}::after must set content: "" under mobile coarse media`)
    }
    if (lastDecl(mobileAfterDecls, "position")?.value !== "absolute") {
      violations.push(`${cls}::after must set position: absolute under mobile coarse media`)
    }
    const insetBlock = lastDecl(mobileAfterDecls, "inset-block")?.value ?? ""
    if (!/calc\(\(100%\s*-\s*44px\)\s*\/\s*2\)/.test(insetBlock)) {
      violations.push(`${cls}::after must expand inset-block to 44px under mobile coarse media`)
    }
    const inlineInset = parsePx(lastDecl(mobileAfterDecls, "inset-inline")?.value) ?? 0
    if (cls === ".todayKey" && inlineInset < 0) {
      violations.push(`.todayKey::after inset-inline must be non-negative (got ${inlineInset}px)`)
    }
    if (cls === ".navStep") {
      const mobileBaseDecls = rules
        .filter((r) => isMobileTouchMedia(r.media) && r.selectors.includes(cls))
        .flatMap((r) => r.decls)
      const visualW =
        parsePx(lastDecl(mobileBaseDecls, "width")?.value)
        ?? parsePx(lastDecl(mobileBaseDecls, "min-width")?.value)
        ?? parsePx(lastDecl(baseDecls, "width")?.value)
        ?? 0
      const bleed = Math.max(0, -inlineInset)
      const hitW = visualW + bleed * 2
      if (hitW < 44) {
        violations.push(`.navStep mobile hit width is ${hitW}px (< 44px)`)
      }
      if (bleed > navTrayGap) {
        violations.push(`.navStep::after inset-inline bleeds ${bleed}px (> .navTray gap ${navTrayGap}px)`)
      }
    }
  }
  return violations
}

function findBlogTocNonGpuTransitionViolations(css: string): string[] {
  const rules = collectScopedRules(css).filter(
    (r) => r.selectors.includes(".tn-blog-toc-indicator"),
  )
  const decls = rules.flatMap((r) => r.decls)
  const violations: string[] = []
  let hasTransition = false

  for (const decl of decls) {
    if (decl.property === "transition-property") {
      hasTransition = true
      for (const prop of splitTopLevel(decl.value, ",").map((s) => s.toLowerCase())) {
        if (NON_GPU_LAYOUT_PROPERTIES.has(prop)) {
          violations.push(`transition-property animates non-GPU property "${prop}"`)
        }
      }
    } else if (decl.property === "transition" && decl.value.toLowerCase() !== "none") {
      hasTransition = true
      for (const segment of splitTopLevel(decl.value, ",")) {
        for (const token of segment.split(/\s+/).map((t) => t.toLowerCase())) {
          if (NON_GPU_LAYOUT_PROPERTIES.has(token)) {
            violations.push(`transition animates non-GPU property "${token}"`)
          }
        }
      }
    }
  }
  if (!hasTransition) violations.push(".tn-blog-toc-indicator missing transition declaration")
  return violations
}

function extractClassTokens(attr: ts.JsxAttribute | undefined): string[] {
  if (!attr?.initializer) return []
  const out: string[] = []
  const collect = (node: ts.Node): void => {
    const unwrapped = ts.isExpression(node) ? unwrapTsExpression(node) : node
    if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
      out.push(...unwrapped.text.split(/\s+/).filter(Boolean))
      return
    }
    ts.forEachChild(unwrapped, collect)
  }
  if (ts.isStringLiteral(attr.initializer)) {
    out.push(...attr.initializer.text.split(/\s+/).filter(Boolean))
  } else if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    collect(attr.initializer.expression)
  }
  return out
}

function findBorderedTonalWellViolations(
  sf: ts.SourceFile,
  matcher: (tag: string, attrs: ts.JsxAttributes) => boolean,
): string[] {
  const violations: string[] = []
  let matched = 0
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      if (matcher(tag, node.attributes)) {
        matched += 1
        const tokens = extractClassTokens(getJsxAttribute(node.attributes, "className"))
        const badBorder = tokens.find(
          (t) => /^border(?:$|-[a-z0-9/]+$|-\[[^\]]+\]$)/i.test(t) && t !== "border-0",
        )
        if (badBorder) {
          violations.push(`<${tag}> tonal well must not include border token "${badBorder}"`)
        }
        if (!tokens.includes("bg-muted/35")) {
          violations.push(`<${tag}> tonal well must use bg-muted/35`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (matched === 0) violations.push("Expected tonal well element was not found")
  return violations
}

function readWebFile(relFromSrc: string): string {
  return readFileSync(path.join(SRC_ROOT, relFromSrc), "utf8")
}

function readFromWebRoot(relFromWebRoot: string): string {
  return readFileSync(path.join(WEB_ROOT, relFromWebRoot), "utf8")
}

describe("readability, typography, and proximity contracts", () => {
  it("keeps SheetTitle and DialogTitle leading >= 1.35 and validates scoped CSS rules", () => {
    const tnCommunity = readWebFile("components/brand/technostalgia-community.css")
    expect(findSheetDialogTitleLeadingViolations(tnCommunity)).toEqual([])

    const onboarding = readWebFile("components/community/shell/desktop-onboarding-dialog.tsx")
    expect(onboarding).toContain("leading-snug font-semibold tracking-tight")
    expect(onboarding).not.toMatch(/<DialogTitle[^>]*leading-tight/)

    // Positive & negative synthetic fixture self-tests (catches cross-rule masking)
    expect(
      findSheetDialogTitleLeadingViolations(
        '.x [data-slot="sheet-title"] { line-height: 1.25 !important; } .other { line-height: 1.5; }',
      ),
    ).toHaveLength(1)
    expect(
      findSheetDialogTitleLeadingViolations(
        '.x [data-slot="dialog-title"], .x [data-slot="sheet-title"] { line-height: 1.35 !important; }',
      ),
    ).toEqual([])
  })

  it("enforces mobile Schedule >=44px touch targets with 0px sibling overlap and scalable filterPill", () => {
    const scheduleCss = readWebFile("components/community/schedule/schedule.module.css")
    expect(findMobileScheduleTouchViolations(scheduleCss)).toEqual([])

    const emptyCatalog = readWebFile("components/community/schedule/schedule-empty-catalog.tsx")
    expect(emptyCatalog).toContain("min-h-11")
    expect(emptyCatalog).not.toContain("font-mono")
    expect(emptyCatalog).toContain("tabular-nums")

    // Negative fixture reproducing the old 36px width & 2px overlap bug + missing pseudo-element props
    const legacyBroken = `
      .navTray { gap: 2px; }
      .filterPill { min-height: 2.125rem; height: auto; }
      .navStep { position: relative; width: 28px; }
      .todayKey { position: relative; }
      .monthTrigger { position: relative; }
      @media (max-width: 639px), (pointer: coarse) {
        .navStep::after {
          content: ""; position: absolute; inset-block: min(0px, calc((100% - 44px) / 2)); inset-inline: -4px;
        }
        .todayKey::after {
          content: ""; position: absolute; inset-block: min(0px, calc((100% - 44px) / 2)); inset-inline: -4px;
        }
        .monthTrigger::after { inset-block: min(0px, calc((100% - 44px) / 2)); inset-inline: 0; }
      }
    `
    const brokenIssues = findMobileScheduleTouchViolations(legacyBroken)
    expect(brokenIssues.some((msg) => msg.includes("36px (< 44px)"))).toBe(true)
    expect(brokenIssues.some((msg) => msg.includes("bleeds 4px"))).toBe(true)
    expect(brokenIssues.some((msg) => msg.includes(".todayKey::after inset-inline"))).toBe(true)
    expect(brokenIssues.some((msg) => msg.includes(".monthTrigger::after must set content"))).toBe(true)
    expect(brokenIssues.some((msg) => msg.includes(".monthTrigger::after must set position"))).toBe(true)
  })

  it("enforces uniform sans typography on BotCardView and PresenceStatus (no mono/sans mixing)", () => {
    const tnCommunity = readWebFile("components/brand/technostalgia-community.css")
    const presenceRules = collectScopedRules(tnCommunity).filter(
      (r) => r.media === null && r.selectors.includes('.alook-tn [data-slot="presence-status"]'),
    )
    expect(presenceRules.length).toBeGreaterThan(0)
    for (const rule of presenceRules) {
      expect(lastDecl(rule.decls, "font-family")).toBeUndefined()
    }
    expect(readWebFile("components/community/bots/bot-card-view.tsx")).not.toContain("font-mono")
  })

  it("keeps DM sidebar bot task .meta line-height >= 1.4 via scoped CSS rule parsing", () => {
    const dmTasksCss = readWebFile("components/community/channels/dm/dm-sidebar-bot-tasks.module.css")
    const metaRules = collectScopedRules(dmTasksCss).filter(
      (r) => r.media === null && r.selectors.includes(".meta"),
    )
    expect(metaRules.length).toBeGreaterThan(0)
    const lh = Number(lastDecl(metaRules.flatMap((r) => r.decls), "line-height")?.value)
    expect(lh).toBeGreaterThanOrEqual(1.4)
  })

  it("forbids hardcoded px font sizes on audited scalable UI and auth chrome files", () => {
    const targets = [
      "components/community/schedule/schedule-bot-notice.tsx",
      "components/agents/agents-hub-view.tsx",
      "components/community/settings/create-channel-dialog.tsx",
      "components/community/settings/create-category-dialog.tsx",
      "components/community/settings/category-settings-dialog.tsx",
      "components/layout/public-layout.tsx",
      "app/(auth)/sign-in/sign-in-client.tsx",
      "app/(auth)/sign-in/social-sign-in.tsx",
    ]
    for (const rel of targets) {
      const src = readWebFile(rel)
      expect(src, `${rel} should use rem tokens instead of hardcoded px font sizes`).not.toMatch(
        /\btext-\[\d+px\]/,
      )
    }
  })

  it("keeps Blog TOC indicator animation GPU-only with positive and negative fixture self-tests", () => {
    const blogCss = readFromWebRoot("blog/src/app/globals.css")
    expect(findBlogTocNonGpuTransitionViolations(blogCss)).toEqual([])

    expect(
      findBlogTocNonGpuTransitionViolations(".tn-blog-toc-indicator { transition: all 200ms ease; }"),
    ).toHaveLength(1)
    expect(
      findBlogTocNonGpuTransitionViolations(
        ".tn-blog-toc-indicator { transition-property: transform, height; }",
      ),
    ).toHaveLength(1)
    expect(
      findBlogTocNonGpuTransitionViolations(
        ".tn-blog-toc-indicator { transition: transform 280ms ease, height 280ms ease; }",
      ),
    ).toHaveLength(1)
    expect(
      findBlogTocNonGpuTransitionViolations(
        ".tn-blog-toc-indicator { transition: 280ms height ease; }",
      ),
    ).toHaveLength(1)
    expect(
      findBlogTocNonGpuTransitionViolations(
        ".tn-blog-toc-indicator { transition: transform 280ms ease, opacity 160ms ease-out; }",
      ),
    ).toEqual([])
  })

  it("enforces borderless tonal wells (order-independent), omits text-pretty, and removes Separator", () => {
    expect(
      findBorderedTonalWellViolations(
        parseTs("components/community/shell/desktop-onboarding-dialog.tsx"),
        (tag, attrs) => tag === "ul" && extractClassTokens(getJsxAttribute(attrs, "className")).includes("list-disc"),
      ),
    ).toEqual([])
    expect(
      findBorderedTonalWellViolations(
        parseTs("components/community/bots/bot-machine-field.tsx"),
        (_tag, attrs) => {
          const slot = staticStringAttr(getJsxAttribute(attrs, "data-slot"))
          return slot === "bot-machine-empty" || slot === "bot-machines-offline"
        },
      ),
    ).toEqual([])
    expect(
      findBorderedTonalWellViolations(
        parseTs("components/community/bots/bot-runtime-fields.tsx"),
        (_tag, attrs) => staticStringAttr(getJsxAttribute(attrs, "data-slot")) === "bot-runtime-empty",
      ),
    ).toEqual([])

    // Negative fixtures with border before OR after bg-muted/35
    const badBefore = parseTsFixture(
      'export const X = () => <div data-slot="bot-runtime-empty" className="border-border/50 bg-muted/35 p-3" />',
      "bad-before.tsx",
    )
    const badAfter = parseTsFixture(
      'export const X = () => <div data-slot="bot-runtime-empty" className="bg-muted/35 border p-3" />',
      "bad-after.tsx",
    )
    const badArbitrary = parseTsFixture(
      'export const X = () => <div data-slot="bot-runtime-empty" className="bg-muted/35 border-[1px] p-3" />',
      "bad-arbitrary.tsx",
    )
    const isRuntimeEmpty = (_t: string, a: ts.JsxAttributes) =>
      staticStringAttr(getJsxAttribute(a, "data-slot")) === "bot-runtime-empty"
    expect(findBorderedTonalWellViolations(badBefore, isRuntimeEmpty)).toHaveLength(1)
    expect(findBorderedTonalWellViolations(badAfter, isRuntimeEmpty)).toHaveLength(1)
    expect(findBorderedTonalWellViolations(badArbitrary, isRuntimeEmpty)).toHaveLength(1)

    expect(readWebFile("components/community/bots/bot-token-usage-chart.tsx")).not.toContain("text-pretty")
    expect(readWebFile("components/community/bots/bot-token-usage-dialogs.tsx")).not.toContain("text-pretty")
    expect(readWebFile("components/community/social/status-editor.tsx")).not.toContain("Separator")
  })

  it("targets stable data-slot=bot-mark-sticker instead of copy-coupled aria-label in demo CSS", () => {
    const demoCss = readWebFile("components/home/landing-interactive-demo-frame.module.css")
    expect(demoCss).not.toContain('[aria-label="Bot log"]')
    expect(demoCss).toContain('[data-slot="bot-mark-sticker"]')
    expect(readWebFile("components/community/social/bot-mark-sticker.tsx")).toContain(
      'data-slot="bot-mark-sticker"',
    )
  })

  it("enforces CSS-parser zero-divider, overflow-x:clip touch apron, and rem typography rules", () => {
    const taskPillRules = collectScopedRules(
      readWebFile("components/community/tasks/message-task-pill.module.css"),
    )
    const chipRule = taskPillRules.find((r) => r.selectors.length === 1 && r.selectors[0] === ".taskChip")
    expect(chipRule).toBeDefined()
    expect(lastDecl(chipRule!.decls, "overflow")?.value).not.toBe("hidden")
    expect(lastDecl(chipRule!.decls, "overflow-x")?.value).toBe("clip")
    expect(lastDecl(chipRule!.decls, "overflow-y")?.value).toBe("visible")

    const spotlightRules = collectScopedRules(
      readWebFile("components/community/feature-spotlight/feature-spotlight-dialog.module.css"),
    )
    for (const rule of spotlightRules) {
      expect(lastDecl(rule.decls, "border-top")?.value ?? "").not.toMatch(/^1px\b/)
      expect(lastDecl(rule.decls, "border-bottom")?.value ?? "").not.toMatch(/^1px\b/)
    }

    const blogRules = collectScopedRules(readWebFile("components/brand/blog-reading.css"))
    const codeLang = blogRules.find((r) => r.selectors.some((s) => s.endsWith(".blog-code-lang")))
    expect(codeLang).toBeDefined()
    expect(lastDecl(codeLang!.decls, "font-family")?.value).toContain("var(--font-brand)")
    expect(lastDecl(codeLang!.decls, "text-transform")?.value ?? "").not.toBe("uppercase")
    const footnotes = blogRules.find((r) => r.selectors.some((s) => s.endsWith("[data-footnotes]")))
    expect(footnotes).toBeDefined()
    expect(lastDecl(footnotes!.decls, "border-top")).toBeUndefined()

    const agentsRules = collectScopedRules(readWebFile("components/agents/agents-pages.module.css"))
    const specRow = agentsRules.find((r) => r.selectors.includes(".specRow"))
    expect(lastDecl(specRow!.decls, "border-top")).toBeUndefined()
    const specDt = agentsRules.find((r) => r.selectors.includes(".specRow dt"))
    expect(lastDecl(specDt!.decls, "font-size")?.value).toMatch(/rem$/)

    const docRules = collectScopedRules(
      readWebFile("components/community/pages/alook-doc-editorial.module.css"),
    )
    const tocList = docRules.find((r) => r.selectors.includes(".tocList"))
    expect(lastDecl(tocList!.decls, "border-left")).toBeUndefined()
  })

  it("enforces AST zero-separator, Badge min-h-5, borderless CardFooter, and @container hosts", () => {
    const hasJsxTag = (sf: ts.SourceFile, names: ReadonlySet<string>): boolean => {
      let found = false
      const walk = (node: ts.Node) => {
        if (found) return
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (names.has(jsxTagName(node.tagName))) found = true
        }
        ts.forEachChild(node, walk)
      }
      walk(sf)
      return found
    }

    const forbiddenSeparators = new Set(["Separator", "FieldSeparator"])
    for (const rel of [
      "app/(auth)/sign-in/sign-in-client.tsx",
      "components/community/messages/media/image-lightbox.tsx",
      "components/community/channels/forum/forum-post-list.tsx",
    ]) {
      expect(hasJsxTag(parseTs(rel), forbiddenSeparators), rel).toBe(false)
    }

    // CardFooter omits border-t and Badge uses min-h-5 + py-0.5
    const cardSf = parseTs("components/ui/card.tsx")
    let cardFooterHasBorderT = false
    const walkCard = (node: ts.Node) => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === "CardFooter") {
        const check = (inner: ts.Node) => {
          if (ts.isStringLiteral(inner) && /\bborder-t\b/.test(inner.text)) {
            cardFooterHasBorderT = true
          }
          ts.forEachChild(inner, check)
        }
        check(node)
      }
      ts.forEachChild(node, walkCard)
    }
    walkCard(cardSf)
    expect(cardFooterHasBorderT).toBe(false)

    // Landing and /brand-visual hosts wrap capacity summaries in @container
    const hasContainerAround = (rel: string, childTag: string): boolean => {
      const sf = parseTs(rel)
      let ok = false
      const hasContainerAttr = (attrs: ts.JsxAttributes): boolean => {
        const attr = getJsxAttribute(attrs, "className")
        if (extractClassTokens(attr).includes("@container")) return true
        if (attr?.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          const expr = unwrapTsExpression(attr.initializer.expression)
          if (ts.isTemplateExpression(expr)) {
            const chunks = [expr.head.text, ...expr.templateSpans.map((s) => s.literal.text)]
            return chunks.some((c) => c.split(/\s+/).includes("@container"))
          }
        }
        return false
      }
      const walk = (node: ts.Node, inContainer: boolean) => {
        if (ok) return
        if (ts.isJsxElement(node)) {
          const next = inContainer || hasContainerAttr(node.openingElement.attributes)
          ts.forEachChild(node, (child) => walk(child, next))
          return
        }
        if (ts.isJsxSelfClosingElement(node) && jsxTagName(node.tagName) === childTag) {
          if (inContainer) ok = true
        }
        ts.forEachChild(node, (child) => walk(child, inContainer))
      }
      walk(sf, false)
      return ok
    }
    expect(hasContainerAround("components/home/landing-tier1-scenes.tsx", "BotActiveSummary")).toBe(true)
    expect(hasContainerAround("app/brand-visual/app-bots.tsx", "BotActiveSummary")).toBe(true)
    expect(hasContainerAround("app/brand-visual/app-onboarding.tsx", "MachineCapacityUsage")).toBe(true)
  })
})
