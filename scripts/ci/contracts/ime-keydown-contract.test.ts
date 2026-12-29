import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  collectMatchingFiles,
  isProductionSourcePath,
  lineOf,
  memberAccess,
  strLit,
  unwrap,
} from "./ast-scan-helpers"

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
    && op !== ts.SyntaxKind.EqualsEqualsToken
    && op !== ts.SyntaxKind.ExclamationEqualsToken
  ) return false
  const checkSide = (a: ts.Expression, b: ts.Expression) => {
    const member = memberAccess(a)
    return Boolean(member && member.prop === "key" && strLit(b) === keyLiteral)
  }
  return checkSide(node.left, node.right) || checkSide(node.right, node.left)
}

function isKeyCode229Comparison(node: ts.Node, allowNamedVar = false): boolean {
  if (!ts.isBinaryExpression(node)) return false
  const op = node.operatorToken.kind
  if (
    op !== ts.SyntaxKind.EqualsEqualsEqualsToken
    && op !== ts.SyntaxKind.ExclamationEqualsEqualsToken
    && op !== ts.SyntaxKind.EqualsEqualsToken
    && op !== ts.SyntaxKind.ExclamationEqualsToken
  ) return false
  const isKeyCodeSide = (expr: ts.Expression) => {
    const u = unwrap(expr)
    const member = memberAccess(u)
    if (member && member.prop === "keyCode") return true
    return allowNamedVar && ts.isIdentifier(u) && /keycode/i.test(u.text)
  }
  const checkSide = (a: ts.Expression, b: ts.Expression) => {
    const rhs = unwrap(b)
    return isKeyCodeSide(a) && ts.isNumericLiteral(rhs) && rhs.text === "229"
  }
  return checkSide(node.left, node.right) || checkSide(node.right, node.left)
}

function isInsideInputEventGuard(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (!ts.isFunctionLike(cur)) continue
    for (const param of cur.parameters) {
      if (param.type && param.type.getText().includes("InputEvent")) return true
    }
    let hasInputEventInstanceof = false
    const scanFn = (n: ts.Node) => {
      if (hasInputEventInstanceof) return
      if (
        ts.isBinaryExpression(n)
        && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
        && ts.isIdentifier(unwrap(n.right))
        && (unwrap(n.right) as ts.Identifier).text === "InputEvent"
      ) {
        hasInputEventInstanceof = true
        return
      }
      if (n !== cur && ts.isFunctionLike(n)) return
      ts.forEachChild(n, scanFn)
    }
    scanFn(cur)
    if (hasInputEventInstanceof) return true
    break
  }
  return false
}

function isCommunityGlobalEscapePath(relPath: string): boolean {
  return (
    relPath.startsWith("src/web/src/hooks/community/")
    || relPath.startsWith("src/web/src/components/community/")
    || relPath === "src/web/src/hooks/use-outside-dismiss.ts"
  )
}

function resolveIdentifierExpr(
  expr: ts.Expression,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): ts.Expression {
  const u = unwrap(expr)
  if (ts.isIdentifier(u) && !seen.has(u.text)) {
    const init = varInits.get(u.text)
    if (init) {
      seen.add(u.text)
      return resolveIdentifierExpr(init, varInits, seen)
    }
  }
  return u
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

function containsKeyCheck(root: ts.Node, keys: readonly string[]): boolean {
  let found = false
  const walk = (node: ts.Node) => {
    if (found) return
    if (keys.some((key) => isKeyComparison(node, key))) {
      found = true
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(root)
  return found
}

function collectNamedHandlers(sf: ts.SourceFile): {
  handlers: Map<string, ts.Node>
  varInits: Map<string, ts.Expression>
} {
  const handlers = new Map<string, ts.Node>()
  const varInits = new Map<string, ts.Expression>()
  const walk = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      handlers.set(node.name.text, node.body)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      handlers.set(node.name.text, node.initializer)
      varInits.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return { handlers, varInits }
}

export function scanImeKeydownViolations(relPath: string, source: string): string[] {
  const sf = parseTsx(relPath, source)

  if (relPath === IME_SSOT_PATH) {
    return verifyImeSsotAst(sf, relPath)
  }

  const violations: string[] = []
  const { handlers: namedHandlers, varInits } = collectNamedHandlers(sf)
  const checkGlobalEscape = isCommunityGlobalEscapePath(relPath)

  const visit = (node: ts.Node) => {
    // 1. Ban hand-rolled keyCode === 229, key === "Process", and bare .isComposing outside InputEvent guards
    if (isKeyCode229Comparison(node, true)) {
      violations.push(
        `${relPath}:${lineOf(sf, node)} hand-rolled keyCode === 229 check; use isImeConfirming() from @/lib/ime`,
      )
    }
    if (isKeyComparison(node, "Process")) {
      violations.push(
        `${relPath}:${lineOf(sf, node)} hand-rolled key === "Process" check; use isImeConfirming() from @/lib/ime`,
      )
    }
    if (ts.isExpression(node)) {
      const member = memberAccess(node)
      if (member && member.prop === "isComposing" && !isInsideInputEventGuard(node)) {
        violations.push(
          `${relPath}:${lineOf(sf, node)} bare .isComposing check in keyboard handler misses keyCode===229; `
          + "use isImeConfirming() from @/lib/ime",
        )
      }
    }

    // 2. Flag text-input JSX onKeyDown (inline or named ref) handling Enter/Escape without SSOT
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf)
      if (TEXT_INPUT_TAGS.has(tag)) {
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== "onKeyDown") continue
          const init = prop.initializer
          if (!init || !ts.isJsxExpression(init) || !init.expression) continue
          const expr = unwrap(init.expression)
          const targetNode = ts.isIdentifier(expr) ? (namedHandlers.get(expr.text) ?? expr) : expr
          if (hasImeHelperCall(targetNode)) continue
          if (containsKeyCheck(targetNode, ["Enter", "Escape"])) {
            violations.push(
              `${relPath}:${lineOf(sf, prop)} <${tag} onKeyDown> handles Enter/Escape without `
              + "isImeConfirming/onEnterSubmit",
            )
          }
        }
      }
    }

    // 3. Flag community global document/window keydown Escape listeners without isImeConfirming
    if (checkGlobalEscape && ts.isCallExpression(node) && node.arguments.length >= 2) {
      const member = memberAccess(node.expression)
      if (member && member.prop === "addEventListener" && strLit(node.arguments[0]) === "keydown") {
        const target = resolveIdentifierExpr(member.obj, varInits)
        if (ts.isIdentifier(target) && (target.text === "document" || target.text === "window")) {
          const handlerArg = unwrap(node.arguments[1]!)
          const handlerNode = ts.isIdentifier(handlerArg)
            ? (namedHandlers.get(handlerArg.text) ?? handlerArg)
            : handlerArg
          if (containsKeyCheck(handlerNode, ["Escape"]) && !hasImeHelperCall(handlerNode)) {
            violations.push(
              `${relPath}:${lineOf(sf, node)} ${target.text}.addEventListener("keydown") handles Escape `
              + "without isImeConfirming()",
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

    const badBareIsComposing = `
      export function onKey(event: KeyboardEvent) {
        if (event.key !== "Enter" || event.isComposing) return false
        return true
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad-bare.ts", badBareIsComposing)).toHaveLength(1)

    const badHandRolled229AndProcess = `
      export function helper(event: KeyboardEvent) {
        const legacyKeyCode = event.keyCode
        return event.key === "Process" || legacyKeyCode === 229
      }
    `
    expect(scanImeKeydownViolations("src/web/src/hooks/bad-helper.ts", badHandRolled229AndProcess)).toHaveLength(2)

    const badGlobalEscape = `
      export function useBadEscape() {
        const handleKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape") return
          event.preventDefault()
        }
        document.addEventListener("keydown", handleKeyDown, true)
      }
    `
    expect(
      scanImeKeydownViolations("src/web/src/hooks/community/use-bad-escape.ts", badGlobalEscape),
    ).toHaveLength(1)

    const goodInputEvent = `
      export function isCompositionInputEvent(event: Event): boolean {
        return event instanceof InputEvent && event.isComposing
      }
    `
    expect(scanImeKeydownViolations("src/web/src/hooks/community/good-input.ts", goodInputEvent)).toEqual([])

    const goodGlobalEscape = `
      import { isImeConfirming } from "@/lib/ime"
      export function useGoodEscape() {
        const handleKeyDown = (event: KeyboardEvent) => {
          if (event.key !== "Escape" || isImeConfirming(event)) return
          event.preventDefault()
        }
        document.addEventListener("keydown", handleKeyDown, true)
      }
    `
    expect(
      scanImeKeydownViolations("src/web/src/hooks/community/use-good-escape.ts", goodGlobalEscape),
    ).toEqual([])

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
