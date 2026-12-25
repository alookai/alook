import ts from "typescript"
import {
  canonicalCallee, collectImportAliases, compareCodePoint, lineOf,
  scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles,
} from "./ast-scan-helpers"

export const SYSTEM_MESSAGE_TS_SSOT_FILE = "src/shared/src/community/message-types.ts"
export const SYSTEM_MESSAGE_SQL_SSOT_FILE = "src/shared/src/db/queries/community/system-message-sql.ts"

const SCANNED_ROOTS = ["src/shared/src", "src/api/src"] as const
const SCANNED_EXT_RE = /\.(?:ts|tsx|mts|cts)$/
const MESSAGE_OWNER_SUFFIX_RE = /(?:message|msg)(?:row|record|item|dto|entry|data)?$/i
const NON_MESSAGE_OWNER_RE = new RegExp(
  "(?:sender|theme|appearance|colorScheme|palette|channel|surface|event"
    + "|notification|provider|runtime|backend|machine)",
  "i",
)
const MESSAGE_TYPE_IDENT_RE = /^(?:type|msgType|messageType|rowType)$/
const SQL_SYSTEM_COMPARISON_RE = new RegExp(
  [
    "(?:!=|<>|=|\\bIS(?:\\s+NOT)?)\\s*'system'",
    "'system'\\s*(?:!=|<>|=|\\bIS(?:\\s+NOT)?)",
    "\\b(?:NOT\\s+)?IN\\s*\\([^)]*'system'[^)]*\\)",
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
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ? inner.text : null
}

function isNonMessageOwner(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  const owner = ts.isIdentifier(inner)
    ? inner.text
    : ts.isPropertyAccessExpression(inner)
      ? inner.name.text
      : ts.isElementAccessExpression(inner)
        ? stringLiteralValue(inner.argumentExpression)
        : null
  return Boolean(owner && !MESSAGE_OWNER_SUFFIX_RE.test(owner) && NON_MESSAGE_OWNER_RE.test(owner))
}

function isMessageTypeExpression(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text === "type" && !isNonMessageOwner(inner.expression)
  if (ts.isElementAccessExpression(inner)) {
    return stringLiteralValue(inner.argumentExpression) === "type" && !isNonMessageOwner(inner.expression)
  }
  return ts.isIdentifier(inner) && MESSAGE_TYPE_IDENT_RE.test(inner.text)
}

function arrayContainsSystemLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return ts.isArrayLiteralExpression(inner) && inner.elements.some((el) => stringLiteralValue(el) === "system")
}

function isInsideSqlTemplate(node: ts.Node, aliases: ReadonlyMap<string, string>): boolean {
  for (let cur = node.parent, depth = 0; cur && depth < 3; cur = cur.parent, depth++) {
    if (ts.isTaggedTemplateExpression(cur) && canonicalCallee(cur.tag, aliases) === "sql") return true
  }
  return false
}

function scanSqlSegments(
  file: string,
  sf: ts.SourceFile,
  segments: Array<{ text: string; pos: number }>,
  violations: SystemMessageContractViolation[],
) {
  let joined = ""
  const ranges: Array<{ start: number; end: number; pos: number }> = []
  for (const seg of segments) {
    const start = joined.length
    joined += seg.text
    ranges.push({ start, end: joined.length, pos: seg.pos })
  }
  SQL_SYSTEM_COMPARISON_RE.lastIndex = 0
  for (const match of joined.matchAll(SQL_SYSTEM_COMPARISON_RE)) {
    const idx = match.index ?? 0
    const seg = ranges.find((r) => idx >= r.start && idx < r.end) ?? ranges[0]
    const pos = seg ? seg.pos + Math.max(0, idx - seg.start) : 0
    const line = sf.getLineAndCharacterOfPosition(Math.min(pos, sf.end)).line + 1
    const snippet = match[0].replace(/\s+/g, " ").trim()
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

function collectSqlTemplateSegments(sf: ts.SourceFile, tmpl: ts.TemplateLiteral): Array<{ text: string; pos: number }> {
  if (ts.isNoSubstitutionTemplateLiteral(tmpl)) return [{ text: tmpl.text, pos: tmpl.getStart(sf) + 1 }]
  const segments: Array<{ text: string; pos: number }> = [{ text: tmpl.head.text, pos: tmpl.head.getStart(sf) + 1 }]
  for (const span of tmpl.templateSpans) {
    const lit = stringLiteralValue(span.expression)
    segments.push({ text: lit !== null ? `'${lit}'` : "${_}", pos: span.expression.getStart(sf) })
    segments.push({ text: span.literal.text, pos: span.literal.getStart(sf) + 1 })
  }
  return segments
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
    if (!isSqlSsot) {
      if (ts.isTaggedTemplateExpression(node) && canonicalCallee(node.tag, aliases) === "sql") {
        scanSqlSegments(normalizedFile, sf, collectSqlTemplateSegments(sf, node.template), violations)
      } else if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
          || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
        && !isInsideSqlTemplate(node, aliases)
      ) {
        scanSqlSegments(normalizedFile, sf, [{ text: node.text, pos: node.getStart(sf) + 1 }], violations)
      }
    }
    if (!isTsSsot) {
      if (ts.isBinaryExpression(node) && COMPARISON_OPS.has(node.operatorToken.kind)) {
        const leftIsSystem = stringLiteralValue(node.left) === "system"
        const rightIsSystem = stringLiteralValue(node.right) === "system"
        if ((leftIsSystem && isMessageTypeExpression(node.right)) || (rightIsSystem && isMessageTypeExpression(node.left))) {
          pushTsViolation(node)
        }
      } else if (ts.isSwitchStatement(node) && isMessageTypeExpression(node.expression)) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause) && stringLiteralValue(clause.expression) === "system") pushTsViolation(clause)
        }
      } else if (ts.isCallExpression(node)) {
        const callee = canonicalCallee(node.expression, aliases)
        const [arg0, arg1] = node.arguments
        if (callee && DRIZZLE_COMPARISON_CALLEES.has(callee) && arg0 && arg1) {
          const forward = isMessageTypeExpression(arg0)
            && (stringLiteralValue(arg1) === "system" || arrayContainsSystemLiteral(arg1))
          const reversed = (callee === "eq" || callee === "ne")
            && stringLiteralValue(arg0) === "system" && isMessageTypeExpression(arg1)
          if (forward || reversed) pushTsViolation(node)
        } else if (
          ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === "includes"
          && arrayContainsSystemLiteral(node.expression.expression)
          && arg0 && isMessageTypeExpression(arg0)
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
  for (const { file, source } of files) violations.push(...scanSystemMessageTypeSource(file, source))
  return violations.sort((a, b) => compareCodePoint(a.file, b.file) || a.line - b.line)
}
