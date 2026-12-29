import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { collectMatchingFiles, isProductionSourcePath, lineOf } from "./ast-scan-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const WEB_SRC = resolve(ROOT, "src/web/src")
const IME_SSOT_PATH = "src/web/src/lib/ime.ts"
const TEXT_INPUT_TAGS = new Set([
  "Input",
  "input",
  "Textarea",
  "textarea",
  "AutoResizeTextarea",
])

function parseTsx(fileName: string, source: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
}

function isKeyComparison(node: ts.Node, keyLiteral: string): boolean {
  if (!ts.isBinaryExpression(node)) return false
  const op = node.operatorToken.kind
  if (
    op !== ts.SyntaxKind.EqualsEqualsEqualsToken
    && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken
  ) return false
  const checkSide = (a: ts.Expression, b: ts.Expression) =>
    ts.isPropertyAccessExpression(a)
    && a.name.text === "key"
    && ts.isStringLiteral(b)
    && b.text === keyLiteral
  return checkSide(node.left, node.right) || checkSide(node.right, node.left)
}

function isKeyCode229Comparison(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false
  if (node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return false
  const checkSide = (a: ts.Expression, b: ts.Expression) =>
    ts.isPropertyAccessExpression(a)
    && a.name.text === "keyCode"
    && ts.isNumericLiteral(b)
    && b.text === "229"
  return checkSide(node.left, node.right) || checkSide(node.right, node.left)
}

function verifyImeSsotAst(sf: ts.SourceFile, relPath: string): string[] {
  let fnNode: ts.FunctionDeclaration | null = null
  const findFn = (node: ts.Node) => {
    if (fnNode) return
    if (ts.isFunctionDeclaration(node) && node.name?.text === "isImeConfirming") {
      fnNode = node
      return
    }
    ts.forEachChild(node, findFn)
  }
  findFn(sf)
  if (!fnNode) return [`${relPath}: missing isImeConfirming function declaration`]

  let checksIsComposing = false
  let checksProcessKey = false
  let checksKeyCode229 = false
  const inspect = (node: ts.Node) => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "isComposing") {
      checksIsComposing = true
    }
    if (isKeyComparison(node, "Process")) checksProcessKey = true
    if (isKeyCode229Comparison(node)) checksKeyCode229 = true
    ts.forEachChild(node, inspect)
  }
  inspect(fnNode)
  if (!checksIsComposing || !checksProcessKey || !checksKeyCode229) {
    return [`${relPath}: isImeConfirming must guard isComposing, key === "Process", and keyCode === 229`]
  }
  return []
}

function hasImeHelperCall(root: ts.Node): boolean {
  let found = false
  const walk = (node: ts.Node) => {
    if (found) return
    if (ts.isCallExpression(node)) {
      const target = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : null
      if (target === "isImeConfirming" || target === "onEnterSubmit") {
        found = true
        return
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

function containsEnterOrEscapeCheck(root: ts.Node): boolean {
  let found = false
  const walk = (node: ts.Node) => {
    if (found) return
    if (isKeyComparison(node, "Enter") || isKeyComparison(node, "Escape")) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

function collectNamedHandlers(sf: ts.SourceFile): Map<string, ts.Node> {
  const map = new Map<string, ts.Node>()
  const walk = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      map.set(node.name.text, node.body)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      map.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return map
}

export function scanImeKeydownViolations(relPath: string, source: string): string[] {
  const sf = parseTsx(relPath, source)

  if (relPath === IME_SSOT_PATH) {
    return verifyImeSsotAst(sf, relPath)
  }

  const violations: string[] = []
  const namedHandlers = collectNamedHandlers(sf)

  const visit = (node: ts.Node) => {
    // 1. Flag hand-rolled `.nativeEvent.isComposing` instead of SSOT `isImeConfirming`
    if (
      ts.isPropertyAccessExpression(node)
      && node.name.text === "isComposing"
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "nativeEvent"
    ) {
      violations.push(
        `${relPath}:${lineOf(sf, node)} hand-rolled nativeEvent.isComposing misses keyCode===229; `
        + "use isImeConfirming()",
      )
    }

    // 2. Flag text-input JSX onKeyDown (inline or named ref) handling Enter/Escape without SSOT
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf)
      if (TEXT_INPUT_TAGS.has(tag)) {
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== "onKeyDown") continue
          const init = prop.initializer
          if (!init || !ts.isJsxExpression(init) || !init.expression) continue
          const expr = init.expression
          const targetNode = ts.isIdentifier(expr) ? (namedHandlers.get(expr.text) ?? expr) : expr
          if (hasImeHelperCall(targetNode)) continue
          if (containsEnterOrEscapeCheck(targetNode)) {
            violations.push(
              `${relPath}:${lineOf(sf, prop)} <${tag} onKeyDown> handles Enter/Escape without `
              + "isImeConfirming/onEnterSubmit",
            )
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

describe("IME keydown SSOT contract", () => {
  it("enforces isImeConfirming/onEnterSubmit across all web text-input handlers", () => {
    const files = collectMatchingFiles(ROOT, WEB_SRC, (rel) => isProductionSourcePath(rel))
    const violations = files.flatMap((rel) =>
      scanImeKeydownViolations(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("rejects inline, named, AutoResizeTextarea, comment-decoy, and incomplete SSOT violations", () => {
    const badEnter = `
      export function Bad() {
        return <Input onKeyDown={(e) => { if (e.key === "Enter") submit() }} />
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad.tsx", badEnter)).toHaveLength(1)

    const badNamedAndAutoResize = `
      export function BadNamed() {
        const handleKeyDown = (e: React.KeyboardEvent) => {
          // isImeConfirming comment must not bypass AST rule
          if (e.key === "Enter") submit()
        }
        return <AutoResizeTextarea onKeyDown={handleKeyDown} />
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad-named.tsx", badNamedAndAutoResize)).toHaveLength(1)

    const badHandRolled = `
      export function BadHandRolled() {
        const onKeyDown = (e: React.KeyboardEvent) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit()
        }
        return <Input onKeyDown={onKeyDown} />
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad-hand.tsx", badHandRolled).length).toBeGreaterThan(0)

    const badSsotCommentDecoy = `
      // "Process" 229
      export function isImeConfirming(e: { isComposing?: boolean }) {
        return Boolean(e.isComposing)
      }
    `
    expect(scanImeKeydownViolations(IME_SSOT_PATH, badSsotCommentDecoy)).toHaveLength(1)

    const good = `
      import { isImeConfirming, onEnterSubmit } from "@/lib/ime"
      export function Good() {
        const handleNamed = (e: React.KeyboardEvent) => {
          if (e.key === "Enter" && !isImeConfirming(e)) submit()
        }
        return (
          <>
            <Input onKeyDown={onEnterSubmit(submit)} />
            <AutoResizeTextarea onKeyDown={handleNamed} />
          </>
        )
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/good.tsx", good)).toEqual([])
  })
})
