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

interface ParsedCssHoverRule {
  selector: string
  mediaContext: string[]
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

function parseCssHoverRules(css: string): ParsedCssHoverRule[] {
  const cleaned = stripCssComments(css)
  const rules: ParsedCssHoverRule[] = []

  const walkBlock = (source: string, start: number, end: number, mediaStack: string[], selectorPrefix: string) => {
    let i = start
    while (i < end) {
      while (i < end && /\s/.test(source[i]!)) i += 1
      if (i >= end) break

      const headerStart = i
      let inString: string | null = null
      let parenDepth = 0
      while (i < end) {
        const ch = source[i]!
        if (inString) {
          if (ch === "\\" && i + 1 < end) {
            i += 2
            continue
          }
          if (ch === inString) inString = null
          i += 1
          continue
        }
        if (ch === "\"" || ch === "'") {
          inString = ch
          i += 1
          continue
        }
        if (ch === "(") parenDepth += 1
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1
        else if ((ch === "{" || ch === ";") && parenDepth === 0) break
        i += 1
      }

      const header = source.slice(headerStart, i).trim()
      if (i >= end) break
      if (source[i] === ";") {
        i += 1
        continue
      }

      const bodyStart = i + 1
      let braceDepth = 1
      i += 1
      inString = null
      while (i < end && braceDepth > 0) {
        const ch = source[i]!
        if (inString) {
          if (ch === "\\" && i + 1 < end) {
            i += 2
            continue
          }
          if (ch === inString) inString = null
          i += 1
          continue
        }
        if (ch === "\"" || ch === "'") {
          inString = ch
          i += 1
          continue
        }
        if (ch === "{") braceDepth += 1
        else if (ch === "}") braceDepth -= 1
        i += 1
      }
      const bodyEnd = i - 1

      if (!header) continue

      if (header.startsWith("@media")) {
        walkBlock(source, bodyStart, bodyEnd, [...mediaStack, header], selectorPrefix)
        continue
      }
      if (header.startsWith("@")) {
        if (!header.startsWith("@keyframes")) {
          walkBlock(source, bodyStart, bodyEnd, mediaStack, selectorPrefix)
        }
        continue
      }

      const resolvedSelector = selectorPrefix
        ? header.replaceAll("&", selectorPrefix)
        : header
      if (header.includes(":hover")) {
        rules.push({ selector: resolvedSelector, mediaContext: [...mediaStack] })
      }
      // Recurse to catch nested CSS rules (`@media (...) { &:hover { ... } }` or `&:hover`).
      walkBlock(source, bodyStart, bodyEnd, mediaStack, resolvedSelector)
    }
  }

  walkBlock(cleaned, 0, cleaned.length, [], "")
  return rules
}

function isFineHoverMedia(mediaContext: string[]): boolean {
  return mediaContext.some(
    (header) => /hover\s*:\s*hover/.test(header) && /pointer\s*:\s*fine/.test(header),
  )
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
        // Ignore negation selectors like `:not(:hover)` that do not trigger on hover.
        const withoutNotHover = rule.selector.replaceAll(":not(:hover)", "")
        if (!withoutNotHover.includes(":hover")) continue
        if (!guardedSelectorPatterns.some((pattern) => pattern.test(withoutNotHover))) continue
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
