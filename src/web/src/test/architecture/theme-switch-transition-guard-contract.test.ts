import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  compareCodePoint,
  findClose,
  listCssFiles,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
} from "./css-scan-utils"

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const CSS_ROOTS = [path.join(WEB_ROOT, "src"), path.join(WEB_ROOT, "blog/src")] as const
const GLOBALS_CSS_PATH = path.join(WEB_ROOT, "src/app/globals.css")

const TRANSITION_PROPS = new Set([
  "transition",
  "transition-duration",
  "transition-delay",
  "transition-property",
])

const THEME_SWITCH_GUARD_SELECTOR_RE =
  /html(?::not\(\[data-theme-switching=["']true["']\]\)|\[data-theme-switching=["']true["']\])/

function isSuppressionValue(property: string, value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (normalized === "none") return true
  if (property === "transition-duration" || property === "transition-delay") {
    return splitTopLevel(normalized, ",").every((part) => /^0(?:m?s)?$/.test(part.trim()))
  }
  if (property === "transition") {
    return splitTopLevel(normalized, ",").every((part) => part.trim() === "none")
  }
  return false
}

function expandNestedSelectors(parents: string[], nestedList: string[]): string[] {
  const out: string[] = []
  for (const parent of parents) {
    for (const rawNested of nestedList) {
      const nested = rawNested.trim()
      if (!nested) continue
      if (!parent) out.push(nested)
      else if (nested.includes("&")) out.push(nested.replaceAll("&", parent))
      else out.push(`${parent} ${nested}`)
    }
  }
  return out
}

export function findUnguardedImportantTransitions(
  file: string,
  css: string,
  parentSelectors: string[] = [""],
  out: string[] = [],
): string[] {
  const clean = stripCssComments(css)
  let i = 0
  let ownDecls = ""

  const checkDecls = () => {
    if (!ownDecls.trim()) return
    for (const decl of parseCssDecls(ownDecls)) {
      if (!decl.important || !TRANSITION_PROPS.has(decl.property)) continue
      if (isSuppressionValue(decl.property, decl.value)) continue
      for (const selector of parentSelectors) {
        if (!selector || THEME_SWITCH_GUARD_SELECTOR_RE.test(selector)) continue
        out.push(`${file} :: ${selector} -> ${decl.property}: ${decl.rawValue}`)
      }
    }
    ownDecls = ""
  }

  while (i < clean.length) {
    const pos = scanTopLevel(clean, i, (_, ch) => ch === "{" || ch === ";")
    if (pos >= clean.length) {
      ownDecls += clean.slice(i)
      break
    }
    if (clean[pos] === ";") {
      ownDecls += clean.slice(i, pos + 1)
      i = pos + 1
      continue
    }
    const header = clean.slice(i, pos).trim()
    const end = findClose(clean, pos, "{", "}")
    const body = clean.slice(pos + 1, Math.max(pos + 1, end - 1))
    i = end
    if (!header) continue
    if (header.startsWith("@")) {
      const atName = header.slice(1).split(/[\s(]/, 1)[0]!.toLowerCase()
      if (atName === "keyframes" || atName === "-webkit-keyframes" || atName === "font-face" || atName === "property") {
        continue
      }
      findUnguardedImportantTransitions(file, body, parentSelectors, out)
      continue
    }
    const nextSelectors = expandNestedSelectors(parentSelectors, splitTopLevel(header, ","))
    findUnguardedImportantTransitions(file, body, nextSelectors, out)
  }

  checkDecls()
  return out
}

function listAllWebCssFiles(): string[] {
  return CSS_ROOTS
    .filter((root) => existsSync(root))
    .flatMap((root) => listCssFiles(root))
    .sort(compareCodePoint)
}

describe("Theme-switch transition suppression guard contract", () => {
  it("forbids unguarded !important CSS transition rules that bypass html[data-theme-switching=\"true\"]", () => {
    const cssFiles = listAllWebCssFiles()
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)

    const violations = cssFiles.flatMap((filePath) => {
      const rel = path.relative(WEB_ROOT, filePath).replaceAll("\\", "/")
      return findUnguardedImportantTransitions(rel, readFileSync(filePath, "utf8"))
    })
    expect(violations).toEqual([])
  })

  it("keeps root transition suppression (duration + delay) and separate ::view-transition rules in globals.css", () => {
    const globals = stripCssComments(readFileSync(GLOBALS_CSS_PATH, "utf8"))
    expect(globals).toMatch(
      /html\[data-theme-switching="true"\],\s*html\[data-theme-switching="true"\] \*,\s*html\[data-theme-switching="true"\] \*::before,\s*html\[data-theme-switching="true"\] \*::after\s*\{[^}]*transition-duration:\s*0s\s*!important;[^}]*transition-delay:\s*0s\s*!important;/,
    )
    expect(globals).toMatch(/::view-transition-group\(root\)\s*\{[^}]*animation:\s*none;/)
    expect(globals).toMatch(/::view-transition-old\(root\)\s*\{[^}]*animation:\s*none;/)
    expect(globals).toMatch(/::view-transition-new\(root\)\s*\{[^}]*animation:\s*none;/)
  })

  it("catches unguarded !important transitions while allowing guarded selectors and suppression rules", () => {
    const synthetic = `
      .bad-shorthand { transition: background-color 120ms ease !important; }
      .bad-duration { transition-duration: 150ms !important; }
      .parent { & .bad-nested { transition-delay: 20ms !important; } }
      @media (hover: hover) { .bad-media { transition: color 120ms !important; } }
      html:not([data-theme-switching="true"]) .good-guarded { transition: color 120ms ease !important; }
      html[data-theme-switching="true"] * { transition-duration: 0s !important; transition-delay: 0s !important; }
      .good-suppression { transition: none !important; transition-property: none !important; }
      .good-normal { transition: color 120ms ease; }
    `
    expect(findUnguardedImportantTransitions("synthetic.css", synthetic)).toEqual([
      "synthetic.css :: .bad-shorthand -> transition: background-color 120ms ease !important",
      "synthetic.css :: .bad-duration -> transition-duration: 150ms !important",
      "synthetic.css :: .parent .bad-nested -> transition-delay: 20ms !important",
      "synthetic.css :: .bad-media -> transition: color 120ms !important",
    ])
  })
})
