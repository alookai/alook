import ts from "typescript"
import {
  TEST_FILE_RE,
  isMemberExpr,
  lineOf,
  memberAccess,
  scriptKindFor,
  strLit,
  unwrap,
  walkAst,
  walkRepoFiles,
} from "./ast-scan-helpers"

export interface TestTamperPatternReport {
  scannedFileCount: number
  violations: string[]
}

const SCAN_ROOTS = ["src", "tests", "scripts"] as const

function isZeroNumericLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return ts.isNumericLiteral(inner) && Number(inner.text) === 0
}

function isNegativeNumericLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (!ts.isPrefixUnaryExpression(inner) || inner.operator !== ts.SyntaxKind.MinusToken) {
    return false
  }
  const operand = unwrap(inner.operand)
  return ts.isNumericLiteral(operand) && Number(operand.text) > 0
}

function isStaticFixtureReceiver(expr: ts.Expression): boolean {
  let cur = unwrap(expr)
  while (true) {
    if (strLit(cur) !== null) return true
    if (ts.isCallExpression(cur)) {
      if (isMemberExpr(cur.expression, "Buffer", "from")) return true
      const member = memberAccess(cur.expression)
      if (!member) return false
      cur = unwrap(member.obj)
      continue
    }
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      cur = unwrap(cur.expression)
      continue
    }
    return false
  }
}

function isTrailingNegativeSliceCall(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (!ts.isCallExpression(inner) || inner.arguments.length !== 2) return false
  const member = memberAccess(inner.expression)
  if (!member || member.prop !== "slice") return false
  if (!isZeroNumericLiteral(inner.arguments[0]!) || !isNegativeNumericLiteral(inner.arguments[1]!)) {
    return false
  }
  return !isStaticFixtureReceiver(member.obj)
}

export function scanTestTamperPatternsInSource(file: string, source: string): string[] {
  if (!source.includes(".slice(")) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const violations: string[] = []

  walkAst(sf, (node) => {
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) {
        if (isTrailingNegativeSliceCall(span.expression) && span.literal.text.length > 0) {
          violations.push(
            `${file}:${lineOf(sf, span)} appends static suffix ${JSON.stringify(span.literal.text)} `
            + "to .slice(0, -N); flip a character conditionally so random tokens cannot collide.",
          )
        }
      }
      return
    }
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      && isTrailingNegativeSliceCall(node.left)
    ) {
      const suffix = strLit(node.right)
      if (suffix !== null && suffix.length > 0) {
        violations.push(
          `${file}:${lineOf(sf, node)} appends static suffix ${JSON.stringify(suffix)} `
          + "to .slice(0, -N); flip a character conditionally so random tokens cannot collide.",
        )
      }
    }
  })

  return violations
}

export function validateTestTamperPatterns(
  rootDir: string,
  options?: { filesOverride?: ReadonlyArray<{ file: string; source: string }> },
): TestTamperPatternReport {
  const files = options?.filesOverride ?? walkRepoFiles(
    rootDir,
    SCAN_ROOTS,
    (_rel, fileName) => TEST_FILE_RE.test(fileName),
  )
  const violations: string[] = []
  for (const { file, source } of files) {
    violations.push(...scanTestTamperPatternsInSource(file, source))
  }
  return { scannedFileCount: files.length, violations }
}
