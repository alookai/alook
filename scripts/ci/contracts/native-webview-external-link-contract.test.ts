import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const repositoryRoot = resolve(import.meta.dirname, "../../..")
const webSourceRoot = resolve(repositoryRoot, "src/web/src")
const guardedRoots = [
  resolve(webSourceRoot, "app/c"),
  resolve(webSourceRoot, "app/(auth)"),
  resolve(webSourceRoot, "app/(public-community)"),
  resolve(webSourceRoot, "app/demo"),
  resolve(webSourceRoot, "components/community"),
  resolve(webSourceRoot, "hooks"),
  resolve(webSourceRoot, "lib/community"),
]

const sourceExtensionPattern = /\.(?:ts|tsx)$/
const testFilePattern = /\.(?:test|spec|stories)\.(?:ts|tsx)$/
const testDirectoryPattern = /(?:^|\/)(?:__tests__|test|tests)(?:\/|$)/
const globalWindowReceivers = new Set(["window", "globalThis", "self"])
const reflectedCallMethods = new Set(["call", "apply", "bind"])
const guardedAnchorTags = new Set(["a", "Link"])
const nativeExternalLinkInterceptors = new Set([
  "handleMessageExternalLinkClick",
  "openExternalLink",
  "openMessageExternalLink",
  "readTauriOpenUrl",
])

function toPosixPath(path: string) {
  return path.split(sep).join("/")
}

function isProductionSource(path: string) {
  const normalized = toPosixPath(path)
  return (
    sourceExtensionPattern.test(normalized) &&
    !testFilePattern.test(normalized) &&
    !testDirectoryPattern.test(normalized) &&
    !normalized.endsWith("/test-harness.ts")
  )
}

function listProductionSources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = resolve(root, entry.name)
      return entry.isDirectory()
        ? listProductionSources(fullPath)
        : isProductionSource(fullPath)
          ? [fullPath]
          : []
    })
    .sort()
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (true) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression
      continue
    }
    return current
  }
}

function stringLiteralText(node: ts.Node | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return null
}

function isGlobalWindowReceiver(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  return ts.isIdentifier(unwrapped) && globalWindowReceivers.has(unwrapped.text)
}

function isGlobalWindowOpenExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return unwrapped.name.text === "open" && isGlobalWindowReceiver(unwrapped.expression)
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    return (
      stringLiteralText(unwrapped.argumentExpression) === "open" &&
      isGlobalWindowReceiver(unwrapped.expression)
    )
  }
  return false
}

function isBlankLiteral(node: ts.Node): boolean {
  const text = stringLiteralText(node)
  return text !== null && text.toLowerCase() === "_blank"
}

function expressionContainsBlankLiteral(node: ts.Node): boolean {
  if (isBlankLiteral(node)) return true
  let found = false
  function visit(child: ts.Node) {
    if (found) return
    if (isBlankLiteral(child)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  ts.forEachChild(node, visit)
  return found
}

function targetMentionsBlank(
  initializer: ts.JsxAttributeValue | undefined,
  localDecls: ReadonlyMap<string, readonly ts.Node[]>,
  visited = new Set<string>(),
): boolean {
  if (!initializer) return false
  if (ts.isStringLiteral(initializer)) {
    return initializer.text.toLowerCase() === "_blank"
  }
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    const expr = unwrapExpression(initializer.expression)
    if (expressionContainsBlankLiteral(expr)) return true
    if (ts.isIdentifier(expr) && !visited.has(expr.text)) {
      visited.add(expr.text)
      const bodies = localDecls.get(expr.text)
      if (bodies) {
        for (const body of bodies) {
          if (expressionContainsBlankLiteral(body)) return true
        }
      }
    }
  }
  return false
}

function expressionContainsExternalScheme(
  node: ts.Node,
  localDecls: ReadonlyMap<string, readonly ts.Node[]>,
  visited = new Set<string>(),
): "mailto:" | "tel:" | null {
  const checkText = (text: string): "mailto:" | "tel:" | null => {
    const trimmed = text.trim().toLowerCase()
    if (trimmed.startsWith("mailto:")) return "mailto:"
    if (trimmed.startsWith("tel:")) return "tel:"
    return null
  }
  const direct = stringLiteralText(node)
  if (direct !== null) return checkText(direct)
  if (ts.isTemplateExpression(node)) {
    const headScheme = checkText(node.head.text)
    if (headScheme) return headScheme
  }
  if (ts.isIdentifier(node) && !visited.has(node.text)) {
    visited.add(node.text)
    const bodies = localDecls.get(node.text)
    if (bodies) {
      for (const body of bodies) {
        const found = expressionContainsExternalScheme(body, localDecls, visited)
        if (found) return found
      }
    }
  }
  let found: "mailto:" | "tel:" | null = null
  function visit(child: ts.Node) {
    if (found) return
    const text = stringLiteralText(child)
    if (text !== null) {
      found = checkText(text)
      if (found) return
    }
    if (ts.isTemplateExpression(child)) {
      found = checkText(child.head.text)
      if (found) return
    }
    ts.forEachChild(child, visit)
  }
  ts.forEachChild(node, visit)
  return found
}

function hrefMentionsExternalScheme(
  initializer: ts.JsxAttributeValue | undefined,
  localDecls: ReadonlyMap<string, readonly ts.Node[]>,
): "mailto:" | "tel:" | null {
  if (!initializer) return null
  if (ts.isStringLiteral(initializer)) {
    const trimmed = initializer.text.trim().toLowerCase()
    if (trimmed.startsWith("mailto:")) return "mailto:"
    if (trimmed.startsWith("tel:")) return "tel:"
    return null
  }
  if (ts.isJsxExpression(initializer) && initializer.expression) {
    return expressionContainsExternalScheme(unwrapExpression(initializer.expression), localDecls)
  }
  return null
}

function collectLocalDeclarations(sourceFile: ts.SourceFile): Map<string, ts.Node[]> {
  const declarations = new Map<string, ts.Node[]>()
  function add(name: string, node: ts.Node) {
    const existing = declarations.get(name)
    if (existing) existing.push(node)
    else declarations.set(name, [node])
  }
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      add(node.name.text, node.body)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      add(node.name.text, node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return declarations
}

function nodeInterceptsNativeNavigation(
  root: ts.Node,
  localDecls: ReadonlyMap<string, readonly ts.Node[]>,
  visited = new Set<string>(),
): boolean {
  let intercepted = false

  function inspectIdentifier(name: string) {
    if (nativeExternalLinkInterceptors.has(name)) {
      intercepted = true
      return
    }
    if (visited.has(name)) return
    const bodies = localDecls.get(name)
    if (!bodies) return
    visited.add(name)
    for (const body of bodies) {
      if (nodeInterceptsNativeNavigation(body, localDecls, visited)) {
        intercepted = true
        return
      }
    }
  }

  if (ts.isIdentifier(root)) {
    inspectIdentifier(root.text)
    return intercepted
  }

  function visit(node: ts.Node) {
    if (intercepted) return
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression)
      if (ts.isIdentifier(callee)) {
        inspectIdentifier(callee.text)
        if (intercepted) return
      } else if (ts.isPropertyAccessExpression(callee)) {
        if (nativeExternalLinkInterceptors.has(callee.name.text)) {
          intercepted = true
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(root)
  return intercepted
}

function formatLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function collectNativeWebviewExternalLinkViolations(source: string, fileLabel: string): string[] {
  const scriptKind = fileLabel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(fileLabel, source, ts.ScriptTarget.Latest, true, scriptKind)
  const localDecls = collectLocalDeclarations(sourceFile)
  const windowOpenAliases = new Set<string>()
  const violations: string[] = []

  function collectAliases(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
      && isGlobalWindowOpenExpression(node.initializer)
    ) {
      windowOpenAliases.add(node.name.text)
    }
    ts.forEachChild(node, collectAliases)
  }
  collectAliases(sourceFile)

  function inspectJsxElement(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    if (!ts.isIdentifier(node.tagName) || !guardedAnchorTags.has(node.tagName.text)) return

    let targetAttr: ts.JsxAttribute | undefined
    let hrefAttr: ts.JsxAttribute | undefined
    let downloadAttr: ts.JsxAttribute | undefined
    let onClickAttr: ts.JsxAttribute | undefined
    for (const prop of node.attributes.properties) {
      if (!ts.isJsxAttribute(prop) || !ts.isIdentifier(prop.name)) continue
      if (prop.name.text === "target") targetAttr = prop
      else if (prop.name.text === "href") hrefAttr = prop
      else if (prop.name.text === "download") downloadAttr = prop
      else if (prop.name.text === "onClick") onClickAttr = prop
    }

    const onClickExpr =
      onClickAttr?.initializer && ts.isJsxExpression(onClickAttr.initializer)
        ? onClickAttr.initializer.expression
        : undefined
    const hasVerifiedInterceptor = Boolean(
      onClickExpr && nodeInterceptsNativeNavigation(unwrapExpression(onClickExpr), localDecls),
    )

    if (downloadAttr && node.tagName.text === "a") {
      violations.push(
        `${fileLabel}:${formatLine(sourceFile, node)} raw <a download> anchor in native-reachable code; route file downloads through @/lib/file-save`,
      )
    }

    const externalScheme = hrefMentionsExternalScheme(hrefAttr?.initializer, localDecls)
    if (externalScheme && !hasVerifiedInterceptor) {
      violations.push(
        `${fileLabel}:${formatLine(sourceFile, node)} unintercepted <${node.tagName.text} href="${externalScheme}...">; use <MessageExternalLink> or intercept with handleMessageExternalLinkClick/openExternalLink`,
      )
    }

    if (!targetAttr || !targetMentionsBlank(targetAttr.initializer, localDecls)) return

    if (!onClickExpr) {
      violations.push(
        `${fileLabel}:${formatLine(sourceFile, node)} unintercepted <${node.tagName.text} target="_blank">; use <MessageExternalLink> or intercept with handleMessageExternalLinkClick/openExternalLink`,
      )
      return
    }

    if (!hasVerifiedInterceptor) {
      violations.push(
        `${fileLabel}:${formatLine(sourceFile, node)} <${node.tagName.text} target="_blank"> onClick does not intercept native WebView navigation`,
      )
    }
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression)
      const isDirectWindowOpen = isGlobalWindowOpenExpression(callee)
      const isReflectedWindowOpen =
        ts.isPropertyAccessExpression(callee) &&
        reflectedCallMethods.has(callee.name.text) &&
        isGlobalWindowOpenExpression(callee.expression)
      const isAliasedWindowOpen =
        ts.isIdentifier(callee) && windowOpenAliases.has(callee.text)
      if (isDirectWindowOpen || isReflectedWindowOpen || isAliasedWindowOpen) {
        violations.push(
          `${fileLabel}:${formatLine(sourceFile, node)} raw window.open call; route external links through openExternalLink/handleMessageExternalLinkClick`,
        )
      }
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isGlobalWindowReceiver(node.initializer)
    ) {
      const destructuresOpen = node.name.elements.some((element) => {
        if (element.propertyName) {
          return (
            (ts.isIdentifier(element.propertyName) && element.propertyName.text === "open") ||
            stringLiteralText(element.propertyName) === "open"
          )
        }
        return ts.isIdentifier(element.name) && element.name.text === "open"
      })
      if (destructuresOpen) {
        violations.push(
          `${fileLabel}:${formatLine(sourceFile, node)} raw window.open destructuring; route external links through openExternalLink/handleMessageExternalLinkClick`,
        )
      }
    } else if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      inspectJsxElement(node)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

describe("native WebView external-link static contract", () => {
  it("forbids raw window.open and unintercepted target=_blank anchors across /c, auth, community components, and hooks", () => {
    const violations = guardedRoots.flatMap((root) =>
      listProductionSources(root).flatMap((filePath) => {
        const repoRel = toPosixPath(relative(repositoryRoot, filePath))
        return collectNativeWebviewExternalLinkViolations(readFileSync(filePath, "utf8"), repoRel)
      }),
    )

    expect(violations).toEqual([])
  })

  it.each([
    ["direct window.open", `export function go() { window.open("https://example.com", "_blank") }`],
    ["optional window?.open", `export function go() { window?.open("https://example.com", "_blank") }`],
    ["globalThis bracket open", `export function go() { globalThis["open"]("https://example.com", "_blank") }`],
    ["reflected self.open.call", `export function go() { self.open.call(self, "https://example.com", "_blank") }`],
    ["destructured window.open", `export function go() { const { open } = window; open("https://example.com") }`],
    ["aliased window.open", `export function go() { const opener = window.open; opener("https://example.com", "_blank") }`],
    ["bare <a target=\"_blank\">", `export function LinkView() { return <a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a> }`],
    ["expression <a target={\"_blank\"}>", `export function LinkView() { return <a href="https://example.com" target={"_blank"}>Docs</a> }`],
    ["constant _blank target", `const BLANK = "_blank"; export function LinkView() { return <a href="https://example.com" target={BLANK}>Docs</a> }`],
    ["conditional _blank without interception", `export function LinkView({ ext }: { ext: boolean }) { return <a href="https://example.com" target={ext ? "_blank" : undefined}>Docs</a> }`],
    ["<a target=\"_blank\"> with analytics-only onClick", `export function LinkView() { const track = () => {}; return <a href="https://example.com" target="_blank" onClick={track}>Docs</a> }`],
    ["<a target=\"_blank\"> with preventDefault-only onClick", `export function LinkView() { return <a href="https://example.com" target="_blank" onClick={(event) => { event.preventDefault() }}>Docs</a> }`],
    ["unintercepted <Link target=\"_blank\">", `export function LinkView() { return <Link href="/terms" target="_blank">Terms</Link> }`],
    ["bare mailto anchor", `export function LinkView() { return <a href="mailto:support@example.com">Email</a> }`],
    ["bare tel anchor", `export function LinkView() { return <a href="tel:+15550100">Call</a> }`],
    ["raw <a download> anchor", `export function LinkView() { return <a href="/files/report.pdf" download>Save</a> }`],
  ])("rejects %s", (_label, fixture) => {
    expect(collectNativeWebviewExternalLinkViolations(fixture, "fixture.tsx")).not.toEqual([])
  })

  it("allows native-intercepted anchors, MessageExternalLink, and non-open window properties", () => {
    const validFixture = `
      export function SafeLinks({ nativeApp }: { nativeApp: boolean }) {
        const onExternal = (event: MouseEvent) => {
          void handleMessageExternalLinkClick(event, "https://example.com")
        }
        const openerId = window.openerMessageId
        return (
          <div>
            <span>{openerId}</span>
            <MessageExternalLink href="https://example.com" target="_blank" rel="noopener noreferrer">
              Embed
            </MessageExternalLink>
            <a
              href="https://example.com"
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => { void handleMessageExternalLinkClick(event, event.currentTarget.href) }}
            >
              Inline intercepted
            </a>
            <a href="https://example.com" target="_blank" rel="noopener noreferrer" onClick={onExternal}>
              Helper intercepted
            </a>
            <MessageExternalLink href="mailto:support@example.com">
              Contact
            </MessageExternalLink>
            <a href="mailto:support@example.com" onClick={onExternal}>
              Intercepted mailto
            </a>
            <a href="/c/me">Same-tab internal</a>
          </div>
        )
      }
    `

    expect(collectNativeWebviewExternalLinkViolations(validFixture, "safe.tsx")).toEqual([])
  })
})
