import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { collectMatchingFiles, isProductionSourcePath, lineOf } from "./ast-scan-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const WEB_SRC = resolve(ROOT, "src/web/src")
const IME_SSOT_PATH = "src/web/src/lib/ime.ts"
const TEXT_INPUT_TAGS = new Set(["Input", "input", "Textarea", "textarea"])
const ALLOWED_LOW_LEVEL_IME_FILES = new Set([
  IME_SSOT_PATH,
  "src/web/src/components/community/messages/composer/composer-keydown.ts",
  "src/web/src/lib/community/messages/suggestion-bridge.ts",
  "src/web/src/hooks/use-desktop-tab-shortcuts.ts",
  "src/web/src/hooks/community/use-alook-doc-editor.ts",
  "src/web/src/hooks/community/use-inbox-shortcut.ts",
  "src/web/src/hooks/community/use-quick-switcher-shortcut.ts",
  "src/web/src/components/community/shell/quick-switcher-dialog-content.tsx",
])

function parseTsx(fileName: string, source: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
}

function hasTextMatching(node: ts.Node, sf: ts.SourceFile, re: RegExp): boolean {
  return re.test(node.getText(sf))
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

export function scanImeKeydownViolations(relPath: string, source: string): string[] {
  const sf = parseTsx(relPath, source)
  const violations: string[] = []

  if (relPath === IME_SSOT_PATH) {
    const text = sf.getFullText()
    if (!text.includes("isComposing") || !text.includes('"Process"') || !text.includes("229")) {
      violations.push(`${relPath}: isImeConfirming must guard isComposing, "Process", and keyCode === 229`)
    }
    return violations
  }

  if (ALLOWED_LOW_LEVEL_IME_FILES.has(relPath)) return violations

  const visit = (node: ts.Node) => {
    // 1. Flag hand-rolled `.nativeEvent.isComposing` instead of SSOT `isImeConfirming`
    if (
      ts.isPropertyAccessExpression(node)
      && node.name.text === "isComposing"
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "nativeEvent"
    ) {
      violations.push(
        `${relPath}:${lineOf(sf, node)} hand-rolled nativeEvent.isComposing misses keyCode===229; use isImeConfirming()`,
      )
    }

    // 2. Flag <Input>/<input>/<Textarea>/<textarea> onKeyDown checking Enter/Escape without IME guard
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf)
      if (TEXT_INPUT_TAGS.has(tag)) {
        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || prop.name.getText(sf) !== "onKeyDown") continue
          const init = prop.initializer
          if (!init || !ts.isJsxExpression(init) || !init.expression) continue
          const expr = init.expression
          if (hasTextMatching(expr, sf, /\b(?:isImeConfirming|onEnterSubmit)\b/)) continue
          let handlesEnterOrEscape = false
          const checkKeys = (child: ts.Node) => {
            if (isKeyComparison(child, "Enter") || isKeyComparison(child, "Escape")) {
              handlesEnterOrEscape = true
              return
            }
            ts.forEachChild(child, checkKeys)
          }
          checkKeys(expr)
          if (handlesEnterOrEscape) {
            violations.push(
              `${relPath}:${lineOf(sf, prop)} <${tag} onKeyDown> handles Enter/Escape without isImeConfirming/onEnterSubmit`,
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
  it("enforces isImeConfirming/onEnterSubmit across all web text-input keydown handlers and forbids hand-rolled nativeEvent.isComposing", () => {
    const files = collectMatchingFiles(ROOT, WEB_SRC, (rel) => isProductionSourcePath(rel))
    const violations = files.flatMap((rel) =>
      scanImeKeydownViolations(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("rejects unguarded Enter/Escape on <Input> and hand-rolled nativeEvent.isComposing, while accepting SSOT usage", () => {
    const badEnter = `
      export function Bad() {
        return <Input onKeyDown={(e) => { if (e.key === "Enter") submit() }} />
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad.tsx", badEnter)).toHaveLength(1)

    const badHandRolled = `
      export function BadHandRolled() {
        const onKeyDown = (e: React.KeyboardEvent) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) submit()
        }
        return <Input onKeyDown={onKeyDown} />
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/bad-hand.tsx", badHandRolled)).toHaveLength(1)

    const good = `
      import { isImeConfirming, onEnterSubmit } from "@/lib/ime"
      export function Good() {
        return (
          <>
            <Input onKeyDown={onEnterSubmit(submit)} />
            <Input onKeyDown={(e) => { if (e.key === "Escape" && !isImeConfirming(e)) close() }} />
          </>
        )
      }
    `
    expect(scanImeKeydownViolations("src/web/src/components/good.tsx", good)).toEqual([])
  })
})
