import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const UI_DIR = path.join(SRC_ROOT, "components/ui")
const COMPONENTS_DIR = path.join(SRC_ROOT, "components")
const CONTEXT_MENU_PATH = path.join(UI_DIR, "context-menu.tsx")
const INBOX_DISMISS_PATH = path.join(SRC_ROOT, "hooks/community/use-inbox-outside-dismiss.ts")
const TECHNOSTALGIA_COMMUNITY_CSS_PATH = path.join(SRC_ROOT, "components/brand/technostalgia-community.css")
const COMMUNITY_GLOBALS_CSS_PATH = path.join(SRC_ROOT, "app/community-globals.css")
const ALOOK_DOC_CSS_PATH = path.join(SRC_ROOT, "components/community/pages/alook-doc-editorial.module.css")
const INBOX_DOCK_TRIGGER_CSS_PATH = path.join(SRC_ROOT, "components/community/shell/inbox/inbox-dock-trigger.module.css")

const HOVER_HIGHLIGHT_BASE_UI_MODULES = new Set([
  "@base-ui/react/context-menu",
  "@base-ui/react/menu",
  "@base-ui/react/select",
  "@base-ui/react/combobox",
  "@base-ui/react/autocomplete",
  "@base-ui/react/menubar",
])

const HIGHLIGHT_ROOT_MEMBERS = new Set(["Root", "SubmenuRoot"])
const TOUCH_ITEM_MEMBERS = new Set(["Item", "SubmenuTrigger", "CheckboxItem", "RadioItem"])

const HOVER_HOVER_RE = /^\(\s*hover\s*:\s*hover\s*\)$/
const POINTER_FINE_RE = /^\(\s*pointer\s*:\s*fine\s*\)$/
// Monotonic per-file ratchet of pre-existing bare `:hover` selectors outside `@media (hover: hover)`.
// Unlisted files default to cap 0. Keep sorted by code point; only shrink or delete entries.
const LEGACY_BARE_HOVER_COUNTS: Record<string, number> = {
  "src/app/(auth)/sign-in/sign-in-mobile-typewriter.module.css": 1,
  "src/app/brand-visual/brand-visual.module.css": 1,
  "src/app/community-globals.css": 1,
  "src/app/contact/contact.module.css": 8,
  "src/app/globals.css": 1,
  "src/app/pricing/pricing.module.css": 8,
  "src/app/security/security.module.css": 1,
  "src/components/agents/agents-pages.module.css": 1,
  "src/components/brand/blog-reading.css": 5,
  "src/components/brand/paper-sticker.module.css": 1,
  "src/components/brand/shipmas.module.css": 11,
  "src/components/brand/technostalgia-community.css": 11,
  "src/components/brand/technostalgia.css": 6,
  "src/components/community/billing/billing-plan.module.css": 3,
  "src/components/community/channels/dm/dm-sidebar-bot-tasks.module.css": 1,
  "src/components/community/messages/markdown/inline-marks.module.css": 3,
  "src/components/community/messages/markdown/streamdown-message.css": 23,
  "src/components/community/messages/media/open-artifact-card.module.css": 3,
  "src/components/community/pages/alook-doc-editorial.module.css": 3,
  "src/components/community/schedule/schedule.module.css": 22,
  "src/components/community/shell/desktop-tabs/desktop-tab-bar.module.css": 4,
  "src/components/community/shell/quick-switcher-dialog.module.css": 1,
  "src/components/community/shell/user-bar/user-bar.module.css": 1,
  "src/components/community/social/bot-mark-sticker.module.css": 1,
  "src/components/compare/compare-pages.module.css": 2,
  "src/components/download/download-page.module.css": 2,
  "src/components/home/hero-scroll-cue.module.css": 1,
  "src/components/home/landing-feature-gallery.module.css": 3,
  "src/components/home/landing-page.module.css": 13,
  "src/components/home/landing-testimonials.module.css": 1,
  "src/components/home/landing-use-cases.module.css": 1,
  "src/components/marketing/directory-pages.module.css": 2,
}
const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function listCssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? listCssFiles(path.join(dir, e.name)) : e.name.endsWith(".css") ? [path.join(dir, e.name)] : []))
    .sort(compareCodePoint)
}

function listProductionFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listProductionFiles(fullPath))
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue
    if (/\.(test|spec|stories)\.(ts|tsx)$/.test(entry.name)) continue
    results.push(fullPath)
  }
  return results.sort()
}

function parseSource(filePath: string): ts.SourceFile {
  const content = readFileSync(filePath, "utf8")
  const kind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, kind)
}

function relFromSrc(filePath: string): string {
  return `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
}

function getJsxTagParts(tagName: ts.JsxTagNameExpression): { object: string | null; member: string } | null {
  if (ts.isIdentifier(tagName)) {
    return { object: null, member: tagName.text }
  }
  if (ts.isPropertyAccessExpression(tagName) && ts.isIdentifier(tagName.expression)) {
    return { object: tagName.expression.text, member: tagName.name.text }
  }
  return null
}

function getJsxAttribute(
  attributes: ts.JsxAttributes,
  name: string,
): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

function collectStringLiterals(node: ts.Node, out: string[] = []): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text)
    return out
  }
  if (ts.isTemplateExpression(node)) {
    out.push(node.head.text)
    for (const span of node.templateSpans) {
      collectStringLiterals(span.expression, out)
      out.push(span.literal.text)
    }
    return out
  }
  ts.forEachChild(node, (child) => {
    collectStringLiterals(child, out)
  })
  return out
}

function containsIdentifier(node: ts.Node, target: string): boolean {
  if (ts.isIdentifier(node) && node.text === target) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && containsIdentifier(child, target)) found = true
  })
  return found
}

function containsCallToMethod(node: ts.Node, methodName: string): boolean {
  if (
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === methodName
  ) {
    return true
  }
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && containsCallToMethod(child, methodName)) found = true
  })
  return found
}

function findEnclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (
      ts.isFunctionDeclaration(current)
      || ts.isFunctionExpression(current)
      || ts.isArrowFunction(current)
    ) {
      return current
    }
    current = current.parent
  }
  return null
}

function findHoverCapableVarNames(fn: ts.FunctionLikeDeclaration | null): Set<string> {
  const names = new Set<string>()
  if (!fn?.body) return names
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && ts.isCallExpression(node.initializer)
      && ts.isIdentifier(node.initializer.expression)
      && node.initializer.expression.text === "useHoverCapable"
    ) {
      names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(fn.body)
  return names
}

interface ParsedCssHoverRule { selector: string; mediaContext: string[] }
function skipQuoted(s: string, start: number): number {
  let i = start + 1
  while (i < s.length) if (s[i] === "\\" && i + 1 < s.length) i += 2; else if (s[i++] === s[start]) break
  return i
}
function findClose(s: string, start: number, open: string, close: string): number {
  let depth = 1
  for (let i = start + 1; i < s.length; i += 1) {
    if (s[i] === '"' || s[i] === "'") i = skipQuoted(s, i) - 1
    else if (s[i] === open) depth += 1
    else if (s[i] === close && --depth === 0) return i + 1
  }
  return s.length
}
function scanTop(s: string, start: number, onTop: (i: number, ch: string) => number | void): number {
  for (let i = start; i < s.length; ) {
    const ch = s[i]!
    if (ch === '"' || ch === "'") { i = skipQuoted(s, i); continue }
    if (ch === "(" || ch === "[") { i = findClose(s, i, ch, ch === "(" ? ")" : "]"); continue }
    const next = onTop(i, ch)
    if (next === -1) return i
    i = typeof next === "number" ? next : i + 1
  }
  return s.length
}
function stripCssComments(css: string): string {
  let out = ""
  for (let i = 0; i < css.length; ) {
    if (css[i] === '"' || css[i] === "'") { const n = skipQuoted(css, i); out += css.slice(i, n); i = n }
    else if (css[i] === "/" && css[i + 1] === "*") { const e = css.indexOf("*/", i + 2); out += " "; i = e === -1 ? css.length : e + 2 }
    else out += css[i++]
  }
  return out
}
function splitTop(input: string, sepLen: (i: number) => number): string[] {
  const out: string[] = []
  let start = 0
  scanTop(input, 0, (i) => {
    const len = sepLen(i)
    if (!len) return
    const part = input.slice(start, i).trim()
    if (part) out.push(part)
    return (start = i + len)
  })
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}
function hasActiveHoverPseudo(sel: string): boolean {
  for (let i = 0; i < sel.length; ) {
    const ch = sel[i]!
    if (ch === "\\" && i + 1 < sel.length) i += 2
    else if (ch === '"' || ch === "'") i = skipQuoted(sel, i)
    else if (ch === "[") i = findClose(sel, i, "[", "]")
    else if (ch === ":" && sel[i + 1] === ":") i += /^::[a-zA-Z0-9_-]+/.exec(sel.slice(i))?.[0].length ?? 2
    else if (ch === ":" && /^:not\(/i.test(sel.slice(i))) i = findClose(sel, i + 4, "(", ")")
    else if (ch === ":" && /^:hover(?![a-zA-Z0-9_-])/i.test(sel.slice(i))) return true
    else i += 1
  }
  return false
}
function mediaRequiresFeature(header: string, featureRe: RegExp): boolean {
  const body = header.replace(/^@media\b/i, "").trim()
  const clauses = splitTop(body, (i) => (body[i] === "," ? 1 : 0))
  return clauses.length > 0 && clauses.every((c) => {
    const norm = c.replace(/\s+/g, " ").trim().toLowerCase()
    const parts = splitTop(norm, (i) => (norm.slice(i, i + 3) === "and" && (i === 0 || /\s|\)/.test(norm[i - 1]!)) && /\s/.test(norm[i + 3] ?? "") ? 3 : 0))
    return !/^not\s+/.test(norm) && parts.some((part) => featureRe.test(part))
  })
}
const isHoverMedia = (media: string[]) => media.some((h) => mediaRequiresFeature(h, HOVER_HOVER_RE))
const isFineHoverMedia = (media: string[]) => isHoverMedia(media) && media.some((h) => mediaRequiresFeature(h, POINTER_FINE_RE))

function parseCssHoverRules(css: string): ParsedCssHoverRule[] {
  const rules: ParsedCssHoverRule[] = []
  const walk = (body: string, media: string[], parents: string[]) => {
    for (let i = 0; i < body.length; ) {
      while (i < body.length && /\s/.test(body[i]!)) i += 1
      if (i >= body.length) break
      const endIdx = scanTop(body, i, (_idx, ch) => (ch === "{" || ch === ";" ? -1 : undefined))
      const segment = body.slice(i, endIdx).trim()
      if (endIdx >= body.length || body[endIdx] === ";") { i = endIdx + 1; continue }
      const blockEnd = findClose(body, endIdx, "{", "}")
      const blockBody = body.slice(endIdx + 1, blockEnd - 1)
      i = blockEnd
      if (!segment) continue
      if (segment.startsWith("@")) {
        if (/^@media\b/i.test(segment)) walk(blockBody, [...media, segment], parents)
        else if (!/^@(?:(?:-webkit-)?keyframes|font-face|property)\b/i.test(segment)) walk(blockBody, media, parents)
        continue
      }
      const raw = splitTop(segment, (idx) => (segment[idx] === "," ? 1 : 0))
      const resolve = (cs: string) => parents.map((ps) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`))
      for (const sel of raw) if (hasActiveHoverPseudo(sel)) rules.push({ selector: parents.length ? resolve(sel).join(", ") : sel, mediaContext: media })
      walk(blockBody, media, parents.length ? raw.flatMap(resolve) : raw)
    }
  }
  walk(stripCssComments(css), [], [])
  return rules
}
const collectBareHoverSelectors = (css: string) =>
  parseCssHoverRules(css).filter((r) => !isHoverMedia(r.mediaContext)).map((r) => r.selector.replace(/\s+/g, " ").trim())

function validateBareHoverRatchet(bareByFile: ReadonlyMap<string, string[]>, ratchet: Record<string, number>): string[] {
  const violations: string[] = []
  const keys = Object.keys(ratchet)
  if (keys.join("\n") !== [...keys].sort(compareCodePoint).join("\n")) violations.push("LEGACY_BARE_HOVER_COUNTS keys must stay sorted by code point.")
  for (const [file, bare] of [...bareByFile.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const cap = ratchet[file] ?? 0
    if (bare.length > cap) violations.push(`${file}: ${bare.length} bare :hover outside @media (hover: hover) (cap ${cap}): ${bare.slice(0, 3).join(" | ")}`)
  }
  for (const [file, cap] of Object.entries(ratchet)) {
    const bare = bareByFile.get(file)
    if (!Number.isInteger(cap) || cap <= 0) violations.push(`${file}: invalid ratchet cap ${cap}.`)
    else if (!bare) violations.push(`${file}: stale ratchet entry (file deleted); remove from LEGACY_BARE_HOVER_COUNTS.`)
    else if (bare.length < cap) violations.push(`${file}: bare :hover dropped (${bare.length} < cap ${cap}); tighten LEGACY_BARE_HOVER_COUNTS.`)
  }
  return violations
}

describe("Mobile touch popup & hover-first architecture contracts", () => {
  it("guards every Base UI hover-highlighting UI primitive with useHoverCapable and touch-friendly item classes", () => {
    const inspectedFiles: string[] = []
    const violations: string[] = []

    for (const filePath of listProductionFiles(UI_DIR)) {
      if (!filePath.endsWith(".tsx")) continue
      const source = parseSource(filePath)
      const rel = relFromSrc(filePath)

      const importedNamespaces = new Set<string>()
      let importsHoverCapable = false

      for (const stmt of source.statements) {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
        const mod = stmt.moduleSpecifier.text
        if (mod === "@/hooks/use-hover-capable") {
          importsHoverCapable = true
        }
        if (HOVER_HIGHLIGHT_BASE_UI_MODULES.has(mod) && stmt.importClause?.namedBindings) {
          if (ts.isNamedImports(stmt.importClause.namedBindings)) {
            for (const spec of stmt.importClause.namedBindings.elements) {
              importedNamespaces.add(spec.name.text)
            }
          } else if (ts.isNamespaceImport(stmt.importClause.namedBindings)) {
            importedNamespaces.add(stmt.importClause.namedBindings.name.text)
          }
        }
      }

      if (importedNamespaces.size === 0) continue
      inspectedFiles.push(rel)

      if (!importsHoverCapable) {
        violations.push(`${rel}: imports hover-highlighting Base UI primitive without useHoverCapable`)
      }

      const visit = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const parts = getJsxTagParts(node.tagName)
          if (parts?.object && importedNamespaces.has(parts.object)) {
            if (HIGHLIGHT_ROOT_MEMBERS.has(parts.member)) {
              const attr = getJsxAttribute(node.attributes, "highlightItemOnHover")
              const hoverVars = findHoverCapableVarNames(findEnclosingFunction(node))
              const valid = Boolean(
                attr?.initializer
                && ts.isJsxExpression(attr.initializer)
                && attr.initializer.expression
                && [...hoverVars].some((v) => containsIdentifier(attr.initializer!, v)),
              )
              if (!valid) {
                violations.push(
                  `${rel}: <${parts.object}.${parts.member}> must pass highlightItemOnHover driven by useHoverCapable()`,
                )
              }
            }

            if (TOUCH_ITEM_MEMBERS.has(parts.member)) {
              const classAttr = getJsxAttribute(node.attributes, "className")
              const tokens = classAttr
                ? collectStringLiterals(classAttr).join(" ").split(/\s+/).filter(Boolean)
                : []
              const tokenSet = new Set(tokens)
              if (!tokenSet.has("touch-manipulation") || !tokenSet.has("pointer-coarse:cursor-pointer")) {
                violations.push(
                  `${rel}: <${parts.object}.${parts.member}> must include both "touch-manipulation" and "pointer-coarse:cursor-pointer" in className`,
                )
              }
            }
          }
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
    }

    expect(inspectedFiles).toContain("src/components/ui/context-menu.tsx")
    expect(inspectedFiles).toContain("src/components/ui/dropdown-menu.tsx")
    expect(inspectedFiles).toContain("src/components/ui/select.tsx")
    expect(violations).toEqual([])
  })

  it("mounts a root-only z-50 ContextMenu Backdrop and whitelists it in Inbox outside-dismiss", () => {
    const contextSource = parseSource(CONTEXT_MENU_PATH)
    let foundGatedBackdrop = false

    const visitContext = (node: ts.Node) => {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
        && ts.isPropertyAccessExpression(node.tagName)
        && ts.isIdentifier(node.tagName.expression)
        && node.tagName.expression.text === "ContextMenuPrimitive"
        && node.tagName.name.text === "Backdrop"
      ) {
        const slotAttr = getJsxAttribute(node.attributes, "data-slot")
        const classAttr = getJsxAttribute(node.attributes, "className")
        const slotText = slotAttr ? collectStringLiterals(slotAttr).join("") : ""
        const classTokens = new Set(
          classAttr ? collectStringLiterals(classAttr).join(" ").split(/\s+/) : [],
        )
        let gatedByNotSubmenu = false
        let cursor: ts.Node | undefined = node.parent
        while (cursor) {
          if (
            ts.isBinaryExpression(cursor)
            && cursor.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
            && ts.isPrefixUnaryExpression(cursor.left)
            && cursor.left.operator === ts.SyntaxKind.ExclamationToken
            && ts.isIdentifier(cursor.left.operand)
            && cursor.left.operand.text === "isSubmenu"
          ) {
            gatedByNotSubmenu = true
            break
          }
          cursor = cursor.parent
        }
        if (
          slotText === "context-menu-backdrop"
          && classTokens.has("fixed")
          && classTokens.has("inset-0")
          && classTokens.has("z-50")
          && gatedByNotSubmenu
        ) {
          foundGatedBackdrop = true
        }
      }
      ts.forEachChild(node, visitContext)
    }
    visitContext(contextSource)
    expect(foundGatedBackdrop).toBe(true)

    const dismissSource = parseSource(INBOX_DISMISS_PATH)
    let hasBackdropWhitelist = false
    const visitDismiss = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === "PORTALED_CHILD_OVERLAY_SELECTOR"
        && node.initializer
      ) {
        const literals = collectStringLiterals(node.initializer)
        hasBackdropWhitelist = literals.some(
          (literal) => /\[data-slot=['"]context-menu-backdrop['"]\]/.test(literal),
        )
      }
      ts.forEachChild(node, visitDismiss)
    }
    visitDismiss(dismissSource)
    expect(hasBackdropWhitelist).toBe(true)
  })

  it("scopes interactive popup, menu, picker, sidebar row, and toast :hover CSS inside @media (hover: hover) and (pointer: fine)", () => {
    const guardedSelectorPatterns: RegExp[] = [
      /\[data-slot(?:\$=|=)"(?:dropdown-menu-item|context-menu-item|menu-item|menu-checkbox-item|menu-radio-item|menu-sub-trigger|select-item|people-picker-row|forward-channel-row|forward-dm-row|field-label)"\]/,
      /\[data-channel-tree-row\]/,
      /\[data-testid\^="community-(?:dm-row|forum-sidebar-thread)-"\]/,
      /\[data-sonner-toast\]/,
      /\[class~="hover:bg-accent\/4[05]"\]/,
      /\.slashItem\b/,
      /\.bubbleButton\b/,
      /\[data-slot="community-inbox-action"\]/,
      /\.trigger\b/,
    ]

    const violations: string[] = []
    let checkedGuardedRules = 0

    for (const cssPath of [
      TECHNOSTALGIA_COMMUNITY_CSS_PATH,
      COMMUNITY_GLOBALS_CSS_PATH,
      ALOOK_DOC_CSS_PATH,
      INBOX_DOCK_TRIGGER_CSS_PATH,
    ]) {
      const rel = relFromSrc(cssPath)
      const hoverRules = parseCssHoverRules(readFileSync(cssPath, "utf8"))
      for (const rule of hoverRules) {
        if (!guardedSelectorPatterns.some((pattern) => pattern.test(rule.selector))) continue
        checkedGuardedRules += 1
        if (!isFineHoverMedia(rule.mediaContext)) {
          violations.push(
            `${rel}: unscoped interactive :hover selector "${rule.selector.replace(/\s+/g, " ").slice(0, 140)}" (media: ${rule.mediaContext.join(" > ") || "none"})`,
          )
        }
      }
    }

    expect(checkedGuardedRules).toBeGreaterThanOrEqual(10)
    expect(violations).toEqual([])
  })

  it("auto-discovers all src/web/src CSS files and enforces the monotonic bare :hover ratchet", () => {
    const cssFiles = listCssFiles(SRC_ROOT)
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)
    const bareByFile = new Map(cssFiles.map((f) => [relFromSrc(f), collectBareHoverSelectors(readFileSync(f, "utf8"))]))
    expect(validateBareHoverRatchet(bareByFile, LEGACY_BARE_HOVER_COUNTS)).toEqual([])
  })

  it("detects unguarded :hover across comments, strings, multiline selectors, nesting, @supports, @media negation, and ratchet drift", () => {
    expect(collectBareHoverSelectors(`
      .bare:hover { color: red; } .a,\n.multi:hover { color: red; }
      @media (hover: none) { .none-media:hover { color: red; } }
      @media not (hover: hover) { .not-media:hover { color: red; } }
      @media (any-hover: hover) { .any-hover:hover { color: red; } }
      @media (hover: hover), (min-width: 768px) { .or-comma:hover { color: red; } }
      @media (hover: hover) or (pointer: coarse) { .or-kw:hover { color: red; } }
      .str-comment::before { content: "/* not a comment */"; } .after-str:hover { color: red; }
    `)).toEqual([".bare:hover", ".multi:hover", ".none-media:hover", ".not-media:hover", ".any-hover:hover", ".or-comma:hover", ".or-kw:hover", ".after-str:hover"])
    expect(collectBareHoverSelectors(`
      /* .commented:hover { color: red; } */ .str::before { content: ":hover"; --hover-token: 1; }
      .attr[data-x=":hover"], .neg:not(:hover), .pseudo::hover, .ident:hover-card { color: red; }
      @media (hover: hover) { .guarded:hover { color: red; } } @media (  hover : hover  ) { .spaced:hover { color: red; } }
      @media (hover: hover) and (pointer: fine) { .nested { &:hover { color: red; } } }
      .inner { @media (hover: hover) { &:hover { color: red; } } }
      @media (hover: hover) { @supports (display: grid) { .sup:hover { color: red; } } }
    `)).toEqual([])
    expect(validateBareHoverRatchet(
      new Map([["src/components/new.module.css", [".btn:hover"]], ["src/components/grew.module.css", [".a:hover", ".b:hover"]], ["src/components/shrunk.module.css", []]]),
      { "src/components/shrunk.module.css": 1, "src/components/deleted.module.css": 2, "src/components/grew.module.css": 1, "src/components/zero.module.css": 0 },
    )).toEqual([
      "LEGACY_BARE_HOVER_COUNTS keys must stay sorted by code point.",
      "src/components/grew.module.css: 2 bare :hover outside @media (hover: hover) (cap 1): .a:hover | .b:hover",
      "src/components/new.module.css: 1 bare :hover outside @media (hover: hover) (cap 0): .btn:hover",
      "src/components/shrunk.module.css: bare :hover dropped (0 < cap 1); tighten LEGACY_BARE_HOVER_COUNTS.",
      "src/components/deleted.module.css: stale ratchet entry (file deleted); remove from LEGACY_BARE_HOVER_COUNTS.",
      "src/components/zero.module.css: invalid ratchet cap 0.",
    ])
  })

  it("requires onTouchStartCapture on every lazy or delegated ContextMenu activation site", () => {
    const violations: string[] = []
    let checkedDirectTriggers = 0
    let checkedDelegatedSites = 0

    for (const filePath of listProductionFiles(COMPONENTS_DIR)) {
      if (!filePath.endsWith(".tsx")) continue
      const source = parseSource(filePath)
      const rel = relFromSrc(filePath)
      if (rel === "src/components/ui/context-menu.tsx") continue

      let hasContextMenuImport = false
      for (const stmt of source.statements) {
        if (
          ts.isImportDeclaration(stmt)
          && ts.isStringLiteral(stmt.moduleSpecifier)
          && stmt.moduleSpecifier.text === "@/components/ui/context-menu"
        ) {
          hasContextMenuImport = true
          break
        }
      }
      if (!hasContextMenuImport) continue

      const visit = (node: ts.Node) => {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
          const parts = getJsxTagParts(node.tagName)
          const hasPointerDownCapture = Boolean(getJsxAttribute(node.attributes, "onPointerDownCapture"))
          const hasContextMenuCapture = Boolean(getJsxAttribute(node.attributes, "onContextMenuCapture"))
          const hasTouchStartCapture = Boolean(getJsxAttribute(node.attributes, "onTouchStartCapture"))
          const touchStartAttr = getJsxAttribute(node.attributes, "onTouchStart")
          const intentionallyBlocksTouch = Boolean(
            touchStartAttr && containsCallToMethod(touchStartAttr, "preventBaseUIHandler"),
          )

          if (parts && parts.object === null && parts.member === "ContextMenuTrigger") {
            if ((hasPointerDownCapture || hasContextMenuCapture) && !intentionallyBlocksTouch) {
              checkedDirectTriggers += 1
              if (!hasTouchStartCapture) {
                violations.push(
                  `${rel}: <ContextMenuTrigger> activates on pointer/contextmenu capture without onTouchStartCapture`,
                )
              }
            }
          } else if (hasPointerDownCapture && hasContextMenuCapture && !intentionallyBlocksTouch) {
            // Delegated ContextMenu row / target capture (e.g. FriendRow inside FriendsPage ContextMenuTrigger).
            checkedDelegatedSites += 1
            if (!hasTouchStartCapture) {
              violations.push(
                `${rel}: <${parts?.member ?? "element"}> captures pointerdown+contextmenu for ContextMenu without onTouchStartCapture`,
              )
            }
          }
        }

        // Also check props objects spread into <ContextMenuTrigger render={<div {...props} />} /> (e.g. SortableCategory, SortableChannel).
        if (ts.isObjectLiteralExpression(node)) {
          const propNames = new Set<string>()
          for (const prop of node.properties) {
            if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
              if (ts.isIdentifier(prop.name)) propNames.add(prop.name.text)
            }
          }
          if (propNames.has("onPointerDownCapture") && propNames.has("onContextMenuCapture")) {
            checkedDelegatedSites += 1
            if (!propNames.has("onTouchStartCapture")) {
              violations.push(
                `${rel}: props object with onPointerDownCapture + onContextMenuCapture is missing onTouchStartCapture`,
              )
            }
          }
        }

        ts.forEachChild(node, visit)
      }
      visit(source)
    }

    expect(checkedDirectTriggers).toBeGreaterThanOrEqual(3)
    expect(checkedDelegatedSites).toBeGreaterThanOrEqual(3)
    expect(violations).toEqual([])
  })
})
