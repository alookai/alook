import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { ALOOK_PUBLIC_SLOTS, ALOOK_THEME_ANCHORS } from "@/lib/theme/anchors"
import {
  findClose,
  listCssFiles,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
  type CssDeclaration,
} from "./css-scan-utils"
import {
  extractClassStrings,
  getJsxAttribute,
  jsxTagName,
  parseTs,
  SRC_ROOT,
  walkProductionTs,
} from "./ts-scan-utils"

interface CssRule {
  selectors: string[]
  decls: CssDeclaration[]
  supports: string | null
}

function collectCssRules(css: string, supports: string | null = null, out: CssRule[] = []): CssRule[] {
  const clean = stripCssComments(css)
  let cursor = 0
  while (cursor < clean.length) {
    while (cursor < clean.length && /\s/.test(clean[cursor]!)) cursor += 1
    if (cursor >= clean.length) break
    let sep = -1
    const end = scanTopLevel(clean, cursor, (i, ch) => {
      if (ch === "{" || ch === ";") {
        sep = i
        return true
      }
      return undefined
    })
    if (sep < 0) break
    const header = clean.slice(cursor, sep).trim()
    if (clean[sep] === ";") {
      cursor = end + 1
      continue
    }
    const blockEnd = findClose(clean, sep, "{", "}")
    const body = clean.slice(sep + 1, blockEnd - 1)
    if (header.startsWith("@supports")) {
      collectCssRules(body, header, out)
    } else if (header.startsWith("@media") || header.startsWith("@layer")) {
      collectCssRules(body, supports, out)
    } else if (!header.startsWith("@")) {
      out.push({
        selectors: splitTopLevel(header, ",").map((s) => s.trim()).filter(Boolean),
        decls: parseCssDecls(body),
        supports,
      })
    }
    cursor = blockEnd
  }
  return out
}

const STAGE_DIALOG_ALLOWLIST = new Set([
  "components/community/messages/message-share-dialog.tsx",
])

const NON_STICKER_OPT_OUT_ATTRS = new Set([
  "data-own-padding",
  "data-message-block-fullscreen",
])

const NON_STICKER_ALOOK_VALUES = new Set([
  "settings-dialog",
  "stage-dialog",
  "lightbox-dialog",
  "quick-switcher-dialog",
  "bleed-dialog",
])

function getStaticAttrText(attr: ts.JsxAttribute): string | null {
  if (!attr.initializer) return ""
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (
    ts.isJsxExpression(attr.initializer)
    && attr.initializer.expression
    && ts.isStringLiteral(attr.initializer.expression)
  ) {
    return attr.initializer.expression.text
  }
  return null
}

describe("dialog fullBleed surface & Technostalgia inner-mask contract", () => {
  it("registers bleed-dialog anchor and dialog-surface public slot", () => {
    expect(ALOOK_THEME_ANCHORS["bleed-dialog"]).toBeTruthy()
    expect(ALOOK_PUBLIC_SLOTS).toContain("dialog-surface")
  })

  it("masks [data-slot=dialog-surface] 1:1 to --tn-sticker-face-mask with 0 !important and 0 dark geometry", () => {
    const tnCss = readFileSync(
      path.join(SRC_ROOT, "components/brand/technostalgia-community.css"),
      "utf8",
    )
    const rules = collectCssRules(tnCss)

    const stickerExclusions = rules.filter((r) =>
      r.selectors.some((s) => s.includes(':not(') && s.includes('data-alook="stage-dialog"')),
    )
    expect(stickerExclusions.length).toBeGreaterThan(0)
    for (const rule of stickerExclusions) {
      for (const sel of rule.selectors) {
        expect(sel).not.toContain('data-alook="bleed-dialog"')
      }
    }

    const bleedContainerRules = rules.filter((r) =>
      r.selectors.some(
        (s) => s.includes('[data-alook="bleed-dialog"]') && !s.includes('[data-slot="dialog-surface"]'),
      ),
    )
    expect(bleedContainerRules.length).toBeGreaterThan(0)
    for (const rule of bleedContainerRules) {
      for (const sel of rule.selectors) {
        expect(sel).not.toContain("[class~=")
        expect(sel).not.toMatch(/data-tn-mode="dark"|\.dark\b/)
      }
      for (const decl of rule.decls) {
        expect(decl.important).toBe(false)
      }
    }
    const containerProps = new Map(
      bleedContainerRules.flatMap((r) => r.decls.map((d) => [d.property, d.value] as const)),
    )
    expect(containerProps.get("padding")).toBe("0")
    expect(containerProps.get("gap")).toBe("0")
    expect(containerProps.get("--dialog-bleed-inset")).toBe("8px")

    const surfaceFallbackRules = rules.filter(
      (r) =>
        !r.supports
        && r.selectors.some(
          (s) => s.includes('[data-alook="bleed-dialog"]') && s.includes('> [data-slot="dialog-surface"]'),
        ),
    )
    expect(surfaceFallbackRules.length).toBeGreaterThan(0)
    const fallbackProps = new Map(
      surfaceFallbackRules.flatMap((r) => r.decls.map((d) => [d.property, d.value] as const)),
    )
    expect(fallbackProps.get("margin")).toBe("5px")
    expect(fallbackProps.get("border-radius")).toBe("17px")

    const surfaceMaskRules = rules.filter(
      (r) =>
        Boolean(r.supports?.includes("mask-border-source"))
        && r.selectors.some(
          (s) => s.includes('[data-alook="bleed-dialog"]') && s.includes('> [data-slot="dialog-surface"]'),
        ),
    )
    expect(surfaceMaskRules.length).toBeGreaterThan(0)
    for (const rule of surfaceMaskRules) {
      for (const decl of rule.decls) {
        expect(decl.important).toBe(false)
      }
    }
    const maskProps = new Map(
      surfaceMaskRules.flatMap((r) => r.decls.map((d) => [d.property, d.value] as const)),
    )
    expect(maskProps.get("margin")).toBe("0")
    expect(maskProps.get("border-radius")).toBe("0")
    expect(maskProps.get("mask-border-source")).toBe("var(--tn-sticker-face-mask)")
    expect(maskProps.get("mask-border-slice")).toBe("36 fill")
    expect(maskProps.get("mask-border-width")).toBe("36px")
    expect(maskProps.get("mask-border-repeat")).toBe("stretch")
    expect(maskProps.get("-webkit-mask-box-image-source")).toBe("var(--tn-sticker-face-mask)")
  })

  it("renders [data-slot=dialog-surface] before {closeButton} in DialogContent", () => {
    const dialogSrc = readFileSync(path.join(SRC_ROOT, "components/ui/dialog.tsx"), "utf8")
    const surfaceIdx = dialogSrc.indexOf('data-slot="dialog-surface"')
    const closeIdx = dialogSrc.indexOf("{closeButton && (")
    expect(surfaceIdx).toBeGreaterThan(-1)
    expect(closeIdx).toBeGreaterThan(surfaceIdx)
    expect(dialogSrc).toContain("alook-rounded-inherit")
    expect(dialogSrc).toContain('fullBleed ? "bleed-dialog" : undefined')
  })

  it("forbids local --tn-sticker-face-mask or mask-border-source hacks outside technostalgia-community.css", () => {
    const violations: string[] = []
    for (const absPath of listCssFiles(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, absPath).replaceAll("\\", "/")
      if (rel === "components/brand/technostalgia-community.css") continue
      const css = stripCssComments(readFileSync(absPath, "utf8"))
      if (css.includes("--tn-sticker-face-mask") || css.includes("mask-border-source")) {
        violations.push(rel)
      }
    }
    expect(violations).toEqual([])
  })

  it("enforces DialogContent p-0 discipline and narrows stage-dialog opt-outs across production TSX", () => {
    const p0Violations: string[] = []
    const stageViolations: string[] = []
    let scannedDialogs = 0

    for (const rel of walkProductionTs(SRC_ROOT)) {
      if (!rel.endsWith(".tsx")) continue
      const sf = parseTs(rel)
      const visit = (node: ts.Node): void => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          if (jsxTagName(node.tagName) === "DialogContent") {
            scannedDialogs += 1
            const attrs = node.attributes
            const alookAttr = getJsxAttribute(attrs, "data-alook")
            const alookValue = alookAttr ? getStaticAttrText(alookAttr) : null
            if (alookValue === "stage-dialog" && !STAGE_DIALOG_ALLOWLIST.has(rel)) {
              stageViolations.push(rel)
            }

            const classAttr = getJsxAttribute(attrs, "className")
            const classStrings = classAttr?.initializer
              ? extractClassStrings(classAttr.initializer, rel)
              : []
            const hasP0 = classStrings.some((cls) => /\bp-0\b/.test(cls))
            if (hasP0) {
              const hasFullBleed = Boolean(getJsxAttribute(attrs, "fullBleed"))
              const hasOptOutAttr = [...NON_STICKER_OPT_OUT_ATTRS].some((name) =>
                Boolean(getJsxAttribute(attrs, name)),
              )
              const hasOptOutAlook = Boolean(alookValue && NON_STICKER_ALOOK_VALUES.has(alookValue))
              const hasVideoMask = classStrings.some((cls) => /\balook-video-mask\b/.test(cls))
              const allBottomSheet = classStrings.length > 0
                && classStrings.every((cls) => /\brounded-b-none\b/.test(cls))
              if (!hasFullBleed && !hasOptOutAttr && !hasOptOutAlook && !hasVideoMask && !allBottomSheet) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
                p0Violations.push(`${rel}:${line}`)
              }
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }

    expect(scannedDialogs).toBeGreaterThanOrEqual(35)
    expect(stageViolations).toEqual([])
    expect(p0Violations).toEqual([])
  })
})
