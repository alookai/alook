import ts from "typescript"
import {
  canonicalCallee,
  collectImportAliases,
  compareCodePoint,
  lineOf,
  scriptKindFor,
  TEST_FILE_RE,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export const SYSTEM_MESSAGE_TS_SSOT_FILE = "src/shared/src/community/message-types.ts"
export const SYSTEM_MESSAGE_SQL_SSOT_FILE = "src/shared/src/db/queries/community/system-message-sql.ts"

const SCANNED_ROOTS = ["src/shared/src", "src/api/src"] as const
const SCANNED_EXT_RE = /\.(?:ts|tsx|mts|cts)$/
const NON_MESSAGE_OWNER_RE = new RegExp(
  "(?:sender|theme|appearance|colorScheme|palette|channel|surface"
    + "|notification|provider|runtime|backend|machine)",
  "i",
)
const MESSAGE_TYPE_IDENT_RE = /^(?:type|msgType|messageType|rowType)$/
const SQL_SYSTEM_COMPARISON_RE = new RegExp(
  [
    "(?:!=|<>|=)\\s*'system'",
    "'system'\\s*(?:!=|<>|=)",
    "\\b(?:NOT\\s+)?IN\\s*\\(\\s*'system'(?:\\s*,\\s*'thread_created')?\\s*\\)",
    "\\b(?:NOT\\s+)?IN\\s*\\(\\s*'thread_created'\\s*,\\s*'system'\\s*\\)",
  ].join("|"),
  "gi",
)
const COMPARISON_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])
const DRIZZLE_COMPARISON_CALLEES = new Set(["eq", "ne", "inArray", "notInArray"])

export type SystemMessageContractRule = "sql-system-type" | "ts-system-type"

export interface SystemMessageContractViolation {
  file: string
  line: number
  rule: SystemMessageContractRule
  snippet: string
  message: string
}

export interface SyntheticSourceFile {
  file: string
  source: string
}

function stringLiteralValue(node: ts.Node | undefined): string | null {
  if (!node) return null
  const inner = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
  return null
}

function isMessageTypeExpression(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (ts.isPropertyAccessExpression(inner)) {
    return inner.name.text === "type" && !NON_MESSAGE_OWNER_RE.test(inner.expression.getText())
  }
  if (ts.isElementAccessExpression(inner)) {
    return (
      stringLiteralValue(inner.argumentExpression) === "type"
      && !NON_MESSAGE_OWNER_RE.test(inner.expression.getText())
    )
  }
  return ts.isIdentifier(inner) && MESSAGE_TYPE_IDENT_RE.test(inner.text)
}

function arrayContainsSystemLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return ts.isArrayLiteralExpression(inner) && inner.elements.some((el) => stringLiteralValue(el) === "system")
}

function isSqlTextLiteral(node: ts.Node): node is ts.LiteralLikeNode {
  return (
    ts.isStringLiteral(node)
    || ts.isNoSubstitutionTemplateLiteral(node)
    || ts.isTemplateHead(node)
    || ts.isTemplateMiddle(node)
    || ts.isTemplateTail(node)
  )
}

function scanSqlText(
  file: string,
  sf: ts.SourceFile,
  text: string,
  basePos: number,
  violations: SystemMessageContractViolation[],
) {
  SQL_SYSTEM_COMPARISON_RE.lastIndex = 0
  for (const match of text.matchAll(SQL_SYSTEM_COMPARISON_RE)) {
    const snippet = match[0].replace(/\s+/g, " ").trim()
    const line = sf.getLineAndCharacterOfPosition(basePos + (match.index ?? 0)).line + 1
    violations.push({
      file,
      line,
      rule: "sql-system-type",
      snippet,
      message:
        `${file}:${line} hardcodes SQL system message check "${snippet}"; `
        + `use isNotSystemMessageSql(...) from ${SYSTEM_MESSAGE_SQL_SSOT_FILE}.`,
    })
  }
}

export function scanSystemMessageTypeSource(file: string, source: string): SystemMessageContractViolation[] {
  const normalizedFile = file.replaceAll("\\", "/")
  const isTsSsot = normalizedFile === SYSTEM_MESSAGE_TS_SSOT_FILE
  const isSqlSsot = normalizedFile === SYSTEM_MESSAGE_SQL_SSOT_FILE
  const sf = ts.createSourceFile(normalizedFile, source, ts.ScriptTarget.Latest, true, scriptKindFor(normalizedFile))
  const aliases = collectImportAliases(sf)
  const violations: SystemMessageContractViolation[] = []

  const pushTsViolation = (node: ts.Node) => {
    const line = lineOf(sf, node)
    const snippet = node.getText(sf).replace(/\s+/g, " ").trim()
    violations.push({
      file: normalizedFile,
      line,
      rule: "ts-system-type",
      snippet,
      message:
        `${normalizedFile}:${line} compares message type directly against "system" (${snippet}); `
        + `use isSystemMessageType(...) from ${SYSTEM_MESSAGE_TS_SSOT_FILE}.`,
    })
  }

  const visit = (node: ts.Node) => {
    if (!isSqlSsot && isSqlTextLiteral(node)) {
      scanSqlText(normalizedFile, sf, node.text, node.getStart(sf) + 1, violations)
    }
    if (!isTsSsot) {
      if (ts.isBinaryExpression(node) && COMPARISON_OPS.has(node.operatorToken.kind)) {
        const leftIsSystem = stringLiteralValue(node.left) === "system"
        const rightIsSystem = stringLiteralValue(node.right) === "system"
        if ((leftIsSystem && isMessageTypeExpression(node.right)) || (rightIsSystem && isMessageTypeExpression(node.left))) {
          pushTsViolation(node)
        }
      } else if (ts.isCallExpression(node)) {
        const callee = canonicalCallee(node.expression, aliases)
        const [arg0, arg1] = node.arguments
        if (
          callee
          && DRIZZLE_COMPARISON_CALLEES.has(callee)
          && arg0
          && arg1
          && isMessageTypeExpression(arg0)
          && (stringLiteralValue(arg1) === "system" || arrayContainsSystemLiteral(arg1))
        ) {
          pushTsViolation(node)
        } else if (
          ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === "includes"
          && arrayContainsSystemLiteral(node.expression.expression)
          && arg0
          && isMessageTypeExpression(arg0)
        ) {
          pushTsViolation(node)
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations.sort((a, b) => compareCodePoint(a.file, b.file) || a.line - b.line)
}

export function scanSystemMessageTypeContracts(
  rootDir: string,
  syntheticFiles?: readonly SyntheticSourceFile[],
): SystemMessageContractViolation[] {
  const files = syntheticFiles
    ? [...syntheticFiles]
    : walkRepoFiles(
        rootDir,
        SCANNED_ROOTS,
        (relPath) => SCANNED_EXT_RE.test(relPath) && !relPath.endsWith(".d.ts") && !TEST_FILE_RE.test(relPath),
      )

  const violations: SystemMessageContractViolation[] = []
  for (const { file, source } of files) {
    violations.push(...scanSystemMessageTypeSource(file, source))
  }
  return violations.sort((a, b) => compareCodePoint(a.file, b.file) || a.line - b.line)
}
