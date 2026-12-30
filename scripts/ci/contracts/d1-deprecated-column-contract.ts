import { existsSync, readFileSync, readdirSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"
import {
  escapeRegExp,
  resolveLexicalDecl,
  toPosix as toPosixPath,
  unwrap as unwrapExpression,
} from "./ast-scan-helpers"

export type DeprecatedColumnMode = "write-mirror-only" | "zero-refs"

export interface DeprecatedColumnEntry {
  table: string
  drizzleTable: string
  column: string
  drizzleProperty: string
  replacement: string
  mode: DeprecatedColumnMode
  allowedWriteFiles: string[]
}

export type DeprecatedColumnRule = "A1" | "A2" | "B"

export interface DeprecatedColumnViolation {
  key: string
  file: string
  line: number
  column: number
  rule: DeprecatedColumnRule
  table: string
  deprecatedColumn: string
  replacement: string
  mode: DeprecatedColumnMode
  reason: string
}

export interface ScanSourceOverride {
  file: string
  source: string
}

export const DEPRECATED_COLUMN_SCAN_ROOTS = [
  "src/shared/src",
  "src/web/src",
  "src/api/src",
  "src/daemon/src",
  "src/ws-do/src",
  "src/queue-worker/src",
  "src/email-worker/src",
] as const

const TEST_OR_DECLARATION_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/
const SCHEMA_FILE_RE = /^src\/shared\/src\/db\/[^/]+-schema\.ts$/
export const SQL_STATEMENT_HINT_RE =
  /\b(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH|FROM|JOIN|SET|WHERE|INTO|RETURNING|TABLE)\b/i
const SQL_KEYWORDS = new Set([
  "AS",
  "ON",
  "SET",
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "OUTER",
  "GROUP",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "UNION",
  "EXCEPT",
  "INTERSECT",
  "VALUES",
  "RETURNING",
  "HAVING",
  "USING",
  "AND",
  "OR",
])

function collectSourceFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue
      collectSourceFiles(root, fullPath, out)
      continue
    }
    if (!entry.isFile()) continue
    if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue
    if (TEST_OR_DECLARATION_RE.test(entry.name)) continue
    const relPath = toPosixPath(relative(root, fullPath))
    if (SCHEMA_FILE_RE.test(relPath)) continue
    out.push(fullPath)
  }
  return out
}

export function validateDeprecatedColumnManifest(entries: readonly DeprecatedColumnEntry[]): void {
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry.table || !entry.drizzleTable || !entry.column || !entry.drizzleProperty || !entry.replacement) {
      throw new Error(`Invalid deprecated column manifest entry: ${JSON.stringify(entry)}`)
    }
    if (entry.mode !== "write-mirror-only" && entry.mode !== "zero-refs") {
      throw new Error(`Unsupported deprecated column mode "${String(entry.mode)}" for ${entry.table}.${entry.column}`)
    }
    if (!Array.isArray(entry.allowedWriteFiles)) {
      throw new Error(`allowedWriteFiles must be an array for ${entry.table}.${entry.column}`)
    }
    const key = `${entry.table}.${entry.column}`
    if (seen.has(key)) {
      throw new Error(`Duplicate deprecated column manifest entry for ${key}`)
    }
    seen.add(key)
  }
}

function getStaticString(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined
  const unwrapped = unwrapExpression(node)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return undefined
}

function getPropertyKey(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  if (ts.isComputedPropertyName(name)) {
    return getStaticString(name.expression)
  }
  return undefined
}

function getEnclosingScope(node: ts.Node, sourceFile: ts.SourceFile): ts.Node {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionLike(current) || ts.isSourceFile(current)) {
      return current
    }
  }
  return sourceFile
}

interface ScopedLocalState {
  varInits: Map<ts.Node, Map<string, ts.Expression[]>>
  propAssigns: Map<ts.Node, Map<string, Array<{ prop: string; node: ts.Node }>>>
}

function collectScopedLocalState(sourceFile: ts.SourceFile): ScopedLocalState {
  const varInits = new Map<ts.Node, Map<string, ts.Expression[]>>()
  const propAssigns = new Map<ts.Node, Map<string, Array<{ prop: string; node: ts.Node }>>>()

  const addVarInit = (scope: ts.Node, name: string, expr: ts.Expression) => {
    let scopeMap = varInits.get(scope)
    if (!scopeMap) {
      scopeMap = new Map()
      varInits.set(scope, scopeMap)
    }
    const list = scopeMap.get(name) ?? []
    list.push(expr)
    scopeMap.set(name, list)
  }

  const addPropAssign = (scope: ts.Node, name: string, prop: string, node: ts.Node) => {
    let scopeMap = propAssigns.get(scope)
    if (!scopeMap) {
      scopeMap = new Map()
      propAssigns.set(scope, scopeMap)
    }
    const list = scopeMap.get(name) ?? []
    list.push({ prop, node })
    scopeMap.set(name, list)
  }

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      addVarInit(getEnclosingScope(node, sourceFile), node.name.text, node.initializer)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrapExpression(node.left)
      const scope = getEnclosingScope(node, sourceFile)
      if (ts.isIdentifier(left)) {
        addVarInit(scope, left.text, node.right)
      } else if (ts.isPropertyAccessExpression(left) && ts.isIdentifier(unwrapExpression(left.expression))) {
        const target = unwrapExpression(left.expression) as ts.Identifier
        addPropAssign(scope, target.text, left.name.text, left.name)
      } else if (ts.isElementAccessExpression(left) && ts.isIdentifier(unwrapExpression(left.expression))) {
        const prop = getStaticString(left.argumentExpression)
        if (prop) {
          const target = unwrapExpression(left.expression) as ts.Identifier
          addPropAssign(scope, target.text, prop, left.argumentExpression)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return { varInits, propAssigns }
}

function lookupScopedVarInits(
  name: string,
  fromNode: ts.Node,
  sourceFile: ts.SourceFile,
  localState: ScopedLocalState,
): ts.Expression[] {
  for (let scope: ts.Node | undefined = getEnclosingScope(fromNode, sourceFile); scope; scope = scope === sourceFile ? undefined : getEnclosingScope(scope, sourceFile)) {
    const found = localState.varInits.get(scope)?.get(name)
    if (found && found.length > 0) return found
  }
  return []
}

function lookupScopedPropAssigns(
  name: string,
  fromNode: ts.Node,
  sourceFile: ts.SourceFile,
  localState: ScopedLocalState,
): Array<{ prop: string; node: ts.Node }> {
  for (let scope: ts.Node | undefined = getEnclosingScope(fromNode, sourceFile); scope; scope = scope === sourceFile ? undefined : getEnclosingScope(scope, sourceFile)) {
    const found = localState.propAssigns.get(scope)?.get(name)
    if (found && found.length > 0) return found
  }
  return []
}

interface AliasTracker {
  tableAliases: Set<string>
  namespaceAliases: Set<string>
  insertBuilderVars: Set<string>
  updateBuilderVars: Set<string>
  isTableRef(expr: ts.Expression): boolean
}

function isAliasedTableCall(expr: ts.CallExpression): boolean {
  const callee = unwrapExpression(expr.expression)
  if (ts.isIdentifier(callee)) {
    return callee.text === "aliasedTable" || callee.text === "alias"
  }
  if (ts.isPropertyAccessExpression(callee)) {
    return callee.name.text === "aliasedTable" || callee.name.text === "alias"
  }
  return false
}

function buildAliasTracker(sourceFile: ts.SourceFile, entry: DeprecatedColumnEntry): AliasTracker {
  const tableAliases = new Set<string>([entry.drizzleTable])
  const namespaceAliases = new Set<string>()
  const insertBuilderVars = new Set<string>()
  const updateBuilderVars = new Set<string>()
  let canonicalExplicitlyImported = false

  // Pass 1: track named imports (including aliases and shadowing) and namespace imports.
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const clause = statement.importClause
    if (!clause || clause.isTypeOnly) continue
    const bindings = clause.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text
        const localName = spec.name.text
        if (importedName === entry.drizzleTable) {
          tableAliases.add(localName)
          if (localName === entry.drizzleTable) {
            canonicalExplicitlyImported = true
          }
        } else if (localName === entry.drizzleTable && !canonicalExplicitlyImported) {
          tableAliases.delete(entry.drizzleTable)
        }
      }
    }
  }

  const isTableRef = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpression(expr)
    if (ts.isIdentifier(unwrapped)) {
      return tableAliases.has(unwrapped.text)
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const base = unwrapExpression(unwrapped.expression)
      return ts.isIdentifier(base) && namespaceAliases.has(base.text) && unwrapped.name.text === entry.drizzleTable
    }
    if (ts.isCallExpression(unwrapped) && isAliasedTableCall(unwrapped) && unwrapped.arguments[0]) {
      return isTableRef(unwrapped.arguments[0])
    }
    return false
  }

  // Pass 2: fixpoint resolution for local table re-bindings and split query builders.
  const variableDeclarations: ts.VariableDeclaration[] = []
  const collectDecls = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      variableDeclarations.push(node)
    }
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sourceFile)

  let changed = true
  while (changed) {
    changed = false
    for (const decl of variableDeclarations) {
      const init = decl.initializer!
      if (ts.isIdentifier(decl.name)) {
        const localName = decl.name.text
        if (isTableRef(init)) {
          if (!tableAliases.has(localName)) {
            tableAliases.add(localName)
            changed = true
          }
          continue
        }
        const unwrappedInit = unwrapExpression(init)
        if (ts.isCallExpression(unwrappedInit) && ts.isPropertyAccessExpression(unwrappedInit.expression)) {
          const method = unwrappedInit.expression.name.text
          const arg0 = unwrappedInit.arguments[0]
          if (method === "insert" && arg0 && isTableRef(arg0) && !insertBuilderVars.has(localName)) {
            insertBuilderVars.add(localName)
            changed = true
          } else if (method === "update" && arg0 && isTableRef(arg0) && !updateBuilderVars.has(localName)) {
            updateBuilderVars.add(localName)
            changed = true
          }
        }
      } else if (ts.isObjectBindingPattern(decl.name)) {
        const unwrappedInit = unwrapExpression(init)
        if (ts.isIdentifier(unwrappedInit) && namespaceAliases.has(unwrappedInit.text)) {
          for (const el of decl.name.elements) {
            const propKey = el.propertyName
              ? getPropertyKey(el.propertyName)
              : (ts.isIdentifier(el.name) ? el.name.text : undefined)
            if (propKey === entry.drizzleTable && ts.isIdentifier(el.name) && !tableAliases.has(el.name.text)) {
              tableAliases.add(el.name.text)
              changed = true
            }
          }
        }
      }
    }
  }

  return {
    tableAliases,
    namespaceAliases,
    insertBuilderVars,
    updateBuilderVars,
    isTableRef,
  }
}

function receiverTargetsMutation(
  expr: ts.Expression,
  kind: "insert" | "update",
  tracker: AliasTracker,
): boolean {
  let current: ts.Expression | undefined = unwrapExpression(expr)
  while (current) {
    if (ts.isIdentifier(current)) {
      return kind === "insert"
        ? tracker.insertBuilderVars.has(current.text)
        : tracker.updateBuilderVars.has(current.text)
    }
    if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      const method = current.expression.name.text
      if (method === kind && current.arguments[0] && tracker.isTableRef(current.arguments[0])) {
        return true
      }
      current = unwrapExpression(current.expression.expression)
      continue
    }
    break
  }
  return false
}

function findDeprecatedWriteNodes(
  expr: ts.Expression,
  propName: string,
  fromNode: ts.Node,
  sourceFile: ts.SourceFile,
  localState: ScopedLocalState,
  visitedVars: Set<string>,
): ts.Node[] {
  const unwrapped = unwrapExpression(expr)
  const hits: ts.Node[] = []

  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) {
        if (getPropertyKey(prop.name) === propName) {
          hits.push(prop.name)
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === propName) {
          hits.push(prop.name)
        }
      } else if (ts.isSpreadAssignment(prop)) {
        hits.push(...findDeprecatedWriteNodes(prop.expression, propName, fromNode, sourceFile, localState, visitedVars))
      }
    }
    return hits
  }

  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const el of unwrapped.elements) {
      const target = ts.isSpreadElement(el) ? el.expression : el
      hits.push(...findDeprecatedWriteNodes(target, propName, fromNode, sourceFile, localState, visitedVars))
    }
    return hits
  }

  if (ts.isConditionalExpression(unwrapped)) {
    hits.push(...findDeprecatedWriteNodes(unwrapped.whenTrue, propName, fromNode, sourceFile, localState, visitedVars))
    hits.push(...findDeprecatedWriteNodes(unwrapped.whenFalse, propName, fromNode, sourceFile, localState, visitedVars))
    return hits
  }

  if (ts.isIdentifier(unwrapped)) {
    if (visitedVars.has(unwrapped.text)) return hits
    visitedVars.add(unwrapped.text)
    for (const init of lookupScopedVarInits(unwrapped.text, fromNode, sourceFile, localState)) {
      hits.push(...findDeprecatedWriteNodes(init, propName, fromNode, sourceFile, localState, visitedVars))
    }
    for (const assign of lookupScopedPropAssigns(unwrapped.text, fromNode, sourceFile, localState)) {
      if (assign.prop === propName) {
        hits.push(assign.node)
      }
    }
  }

  return hits
}

export function extractTemplateText(template: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(template)) {
    return template.text
  }
  const parts = [template.head.text]
  for (const span of template.templateSpans) {
    parts.push(" ? ")
    parts.push(span.literal.text)
  }
  return parts.join("")
}

export function resolveStaticSqlExpr(
  expr: ts.Expression,
  visited = new Set<string>(),
): string | null {
  const u = unwrapExpression(expr)
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text
  if (ts.isTemplateExpression(u)) {
    const parts = [u.head.text]
    for (const span of u.templateSpans) {
      parts.push(resolveStaticSqlExpr(span.expression, visited) ?? " ? ", span.literal.text)
    }
    return parts.join("")
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticSqlExpr(u.left, visited)
    const right = resolveStaticSqlExpr(u.right, visited)
    if (left !== null && right !== null) return `${left}${right}`
    if (left !== null || right !== null) return `${left ?? " ? "}${right ?? " ? "}`
    return null
  }
  if (ts.isIdentifier(u)) {
    if (visited.has(u.text)) return null
    const decl = resolveLexicalDecl(u, u.text)
    if (decl?.kind === "var" && ts.isIdentifier(decl.decl.name) && decl.decl.initializer) {
      visited.add(u.text)
      try {
        return resolveStaticSqlExpr(decl.decl.initializer, visited)
      } finally {
        visited.delete(u.text)
      }
    }
    return null
  }
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "join") {
    const arr = unwrapExpression(u.expression.expression)
    if (!ts.isArrayLiteralExpression(arr)) return null
    const sep = u.arguments[0] ? (resolveStaticSqlExpr(u.arguments[0], visited) ?? " ") : ","
    const parts = arr.elements.map((el) => (ts.isExpression(el) ? resolveStaticSqlExpr(el, visited) : null))
    const resolved = parts.filter((p): p is string => p !== null)
    return resolved.length > 0 ? resolved.join(sep) : null
  }
  return null
}

function stripSqlComments(sqlText: string): string {
  return sqlText
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\n]*/g, " ")
}

function collectTableAliasesInSql(statement: string, tableName: string): Set<string> {
  const aliases = new Set<string>()
  const pattern = new RegExp(
    `(?:FROM|JOIN|UPDATE|INTO)\\s+["\`\\[]?${escapeRegExp(tableName)}["\`\\]]?(?:\\s+(?:AS\\s+)?([A-Za-z_][A-Za-z0-9_]*))?`,
    "gi",
  )
  for (const match of statement.matchAll(pattern)) {
    const candidate = match[1]
    if (candidate && !SQL_KEYWORDS.has(candidate.toUpperCase())) {
      aliases.add(candidate.toLowerCase())
    }
  }
  return aliases
}

function isWriteOnlySqlStatement(statement: string, entry: DeprecatedColumnEntry): boolean {
  const trimmed = statement.trim()
  const colPattern = new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(entry.column)}\\b`, "i")
  const qualifiedPattern = new RegExp(`\\b${escapeRegExp(entry.table)}\\s*\\.\\s*["\`\\[]?${escapeRegExp(entry.column)}["\`\\]]?\\b`, "i")

  if (/^UPDATE\b/i.test(trimmed)) {
    const setMatch = /\bSET\b([\s\S]*?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|$)/i.exec(trimmed)
    if (!setMatch) return false
    const setClause = setMatch[1] ?? ""
    const tail = trimmed.slice((setMatch.index ?? 0) + setMatch[0].length)
    if (colPattern.test(tail) || qualifiedPattern.test(tail)) return false
    // Ensure deprecated column only appears on the LHS of SET assignments, not as an expression value.
    const assignments = setClause.split(",")
    let sawLhsWrite = false
    for (const assignment of assignments) {
      const eqIdx = assignment.indexOf("=")
      if (eqIdx === -1) continue
      const lhs = assignment.slice(0, eqIdx)
      const rhs = assignment.slice(eqIdx + 1)
      if (colPattern.test(rhs) || qualifiedPattern.test(rhs)) return false
      if (colPattern.test(lhs) || qualifiedPattern.test(lhs)) sawLhsWrite = true
    }
    return sawLhsWrite
  }

  if (/^(?:INSERT|REPLACE)\b/i.test(trimmed)) {
    const intoMatch = new RegExp(
      `\\bINTO\\s+["\`\\[]?${escapeRegExp(entry.table)}["\`\\]]?\\s*\\(([^)]*)\\)`,
      "i",
    ).exec(trimmed)
    if (!intoMatch) return false
    const colList = intoMatch[1] ?? ""
    const tail = trimmed.slice((intoMatch.index ?? 0) + intoMatch[0].length)
    if (colPattern.test(tail) || qualifiedPattern.test(tail)) return false
    return colPattern.test(colList)
  }

  return false
}

function inspectRawSqlText(
  rawText: string,
  entry: DeprecatedColumnEntry,
  relativeFile: string,
  allowedWriteFiles: Set<string>,
  requireSqlHint: boolean,
): { rule: "B"; reason: string } | null {
  const cleaned = stripSqlComments(rawText)
  const qualifiedTableColRe = new RegExp(
    `["\`\\[]?${escapeRegExp(entry.table)}["\`\\]]?\\s*\\.\\s*["\`\\[]?${escapeRegExp(entry.column)}["\`\\]]?(?![A-Za-z0-9_])`,
    "i",
  )
  if (requireSqlHint && !SQL_STATEMENT_HINT_RE.test(cleaned) && !qualifiedTableColRe.test(cleaned)) {
    return null
  }

  const tableWordRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(entry.table)}(?![A-Za-z0-9_])`, "i")
  const unqualifiedColRe = new RegExp(`(?<![A-Za-z0-9_.])${escapeRegExp(entry.column)}(?![A-Za-z0-9_])`, "i")

  for (const statement of cleaned.split(";")) {
    if (!statement.trim()) continue
    let matched = qualifiedTableColRe.test(statement)
    if (!matched && tableWordRe.test(statement)) {
      if (unqualifiedColRe.test(statement)) {
        matched = true
      } else {
        const aliases = collectTableAliasesInSql(statement, entry.table)
        for (const alias of aliases) {
          const aliasColRe = new RegExp(
            `(?<![A-Za-z0-9_])${escapeRegExp(alias)}\\s*\\.\\s*["\`\\[]?${escapeRegExp(entry.column)}["\`\\]]?(?![A-Za-z0-9_])`,
            "i",
          )
          if (aliasColRe.test(statement)) {
            matched = true
            break
          }
        }
      }
    }

    if (!matched) continue

    const isAllowedMirrorWrite =
      entry.mode === "write-mirror-only"
      && allowedWriteFiles.has(relativeFile)
      && isWriteOnlySqlStatement(statement, entry)
    if (isAllowedMirrorWrite) continue

    return {
      rule: "B",
      reason: `Raw SQL references deprecated column ${entry.table}.${entry.column} (use ${entry.replacement})`,
    }
  }

  return null
}

export function isSqlTag(tag: ts.Expression): boolean {
  const unwrapped = unwrapExpression(tag)
  if (ts.isIdentifier(unwrapped)) return unwrapped.text === "sql"
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text === "sql"
  return false
}

function scanSourceForEntry(
  relativeFile: string,
  sourceFile: ts.SourceFile,
  localState: ScopedLocalState,
  entry: DeprecatedColumnEntry,
): DeprecatedColumnViolation[] {
  const violations: DeprecatedColumnViolation[] = []
  const seenKeys = new Set<string>()
  const allowedWriteFiles = new Set(entry.allowedWriteFiles)
  const tracker = buildAliasTracker(sourceFile, entry)

  const recordViolation = (node: ts.Node, rule: DeprecatedColumnRule, reason: string) => {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    const line = pos.line + 1
    const column = pos.character + 1
    const key = `${relativeFile}:${line}:${column}:${rule}:${entry.table}.${entry.column}`
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    violations.push({
      key,
      file: relativeFile,
      line,
      column,
      rule,
      table: entry.table,
      deprecatedColumn: entry.column,
      replacement: entry.replacement,
      mode: entry.mode,
      reason,
    })
  }

  const visit = (node: ts.Node) => {
    // Rule A1: property access <alias>.<drizzleProperty>
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === entry.drizzleProperty && tracker.isTableRef(node.expression)) {
        recordViolation(
          node,
          "A1",
          `Reads/references deprecated column ${entry.drizzleTable}.${entry.drizzleProperty} (use ${entry.replacement})`,
        )
      }
    }

    // Rule A1: element access <alias>["<drizzleProperty>"]
    if (ts.isElementAccessExpression(node)) {
      if (getStaticString(node.argumentExpression) === entry.drizzleProperty && tracker.isTableRef(node.expression)) {
        recordViolation(
          node,
          "A1",
          `Reads/references deprecated column ${entry.drizzleTable}["${entry.drizzleProperty}"] (use ${entry.replacement})`,
        )
      }
    }

    // Rule A1: destructuring const { <drizzleProperty> } = <alias>
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && tracker.isTableRef(node.initializer)) {
      for (const el of node.name.elements) {
        const key = el.propertyName
          ? getPropertyKey(el.propertyName)
          : (ts.isIdentifier(el.name) ? el.name.text : undefined)
        if (key === entry.drizzleProperty) {
          recordViolation(
            el,
            "A1",
            `Destructures deprecated column ${entry.drizzleProperty} from ${entry.drizzleTable} (use ${entry.replacement})`,
          )
        }
      }
    }

    // Rule A1: destructuring assignment ({ <drizzleProperty> } = <alias>)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = unwrapExpression(node.left)
      if (ts.isObjectLiteralExpression(left) && tracker.isTableRef(node.right)) {
        for (const prop of left.properties) {
          const key = ts.isShorthandPropertyAssignment(prop)
            ? prop.name.text
            : (ts.isPropertyAssignment(prop) ? getPropertyKey(prop.name) : undefined)
          if (key === entry.drizzleProperty) {
            recordViolation(
              prop,
              "A1",
              `Destructures deprecated column ${entry.drizzleProperty} from ${entry.drizzleTable} (use ${entry.replacement})`,
            )
          }
        }
      }
    }

    // Rule A2: Drizzle insert/update write properties
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text
      const receiver = node.expression.expression

      if (method === "values" && node.arguments[0] && receiverTargetsMutation(receiver, "insert", tracker)) {
        const hits = findDeprecatedWriteNodes(node.arguments[0], entry.drizzleProperty, node, sourceFile, localState, new Set())
        const allowed = entry.mode === "write-mirror-only" && allowedWriteFiles.has(relativeFile)
        if (!allowed) {
          for (const hit of hits) {
            recordViolation(
              hit,
              "A2",
              `Writes deprecated column ${entry.drizzleTable}.${entry.drizzleProperty} in .values() outside allowed mirror files (mode=${entry.mode}, use ${entry.replacement})`,
            )
          }
        }
      } else if (method === "set" && node.arguments[0] && receiverTargetsMutation(receiver, "update", tracker)) {
        const hits = findDeprecatedWriteNodes(node.arguments[0], entry.drizzleProperty, node, sourceFile, localState, new Set())
        const allowed = entry.mode === "write-mirror-only" && allowedWriteFiles.has(relativeFile)
        if (!allowed) {
          for (const hit of hits) {
            recordViolation(
              hit,
              "A2",
              `Writes deprecated column ${entry.drizzleTable}.${entry.drizzleProperty} in .set() outside allowed mirror files (mode=${entry.mode}, use ${entry.replacement})`,
            )
          }
        }
      } else if (method === "onConflictDoUpdate" && node.arguments[0] && receiverTargetsMutation(receiver, "insert", tracker)) {
        const config = unwrapExpression(node.arguments[0])
        if (ts.isObjectLiteralExpression(config)) {
          for (const prop of config.properties) {
            let setExpr: ts.Expression | undefined
            if (ts.isPropertyAssignment(prop) && getPropertyKey(prop.name) === "set") {
              setExpr = prop.initializer
            } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "set") {
              setExpr = prop.name
            }
            if (setExpr) {
              const hits = findDeprecatedWriteNodes(setExpr, entry.drizzleProperty, node, sourceFile, localState, new Set())
              const allowed = entry.mode === "write-mirror-only" && allowedWriteFiles.has(relativeFile)
              if (!allowed) {
                for (const hit of hits) {
                  recordViolation(
                    hit,
                    "A2",
                    `Writes deprecated column ${entry.drizzleTable}.${entry.drizzleProperty} in .onConflictDoUpdate({ set }) outside allowed mirror files (mode=${entry.mode}, use ${entry.replacement})`,
                  )
                }
              }
            }
          }
        }
      }
    }

    // Rule B: raw SQL tagged template sql`...`
    if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag)) {
      const sqlText = resolveStaticSqlExpr(node.template) ?? extractTemplateText(node.template)
      const hit = inspectRawSqlText(sqlText, entry, relativeFile, allowedWriteFiles, false)
      if (hit) {
        recordViolation(node, hit.rule, hit.reason)
      }
    }

    // Rule B: sql.raw("..."), .prepare("..."), .exec("...")
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.arguments[0]) {
      const method = node.expression.name.text
      const receiver = unwrapExpression(node.expression.expression)
      const isSqlRaw = method === "raw" && isSqlTag(receiver)
      const isPrepareOrExec = (method === "prepare" || method === "exec") && !ts.isRegularExpressionLiteral(receiver)
      if (isSqlRaw || isPrepareOrExec) {
        const arg0 = unwrapExpression(node.arguments[0])
        const rawSql = resolveStaticSqlExpr(arg0)
        if (rawSql) {
          const hit = inspectRawSqlText(rawSql, entry, relativeFile, allowedWriteFiles, !isSqlRaw)
          if (hit) {
            recordViolation(arg0, hit.rule, hit.reason)
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

export function scanDeprecatedColumnViolations(
  root: string,
  manifest: readonly DeprecatedColumnEntry[],
  sourceOverrides?: readonly ScanSourceOverride[],
): DeprecatedColumnViolation[] {
  validateDeprecatedColumnManifest(manifest)

  const targets: Array<{ relativeFile: string; source: string }> = sourceOverrides
    ? sourceOverrides.map((item) => ({
        relativeFile: toPosixPath(item.file),
        source: item.source,
      }))
    : DEPRECATED_COLUMN_SCAN_ROOTS.flatMap((scanRoot) =>
        collectSourceFiles(root, resolve(root, scanRoot)).map((fullPath) => ({
          relativeFile: toPosixPath(relative(root, fullPath)),
          source: readFileSync(fullPath, "utf8"),
        })),
      )

  const entryHints = manifest.map((entry) => ({
    entry,
    colRe: new RegExp(escapeRegExp(entry.column), "i"),
  }))

  const violations: DeprecatedColumnViolation[] = []
  for (const target of targets) {
    // Fast raw-text pre-filter before TS parsing: every Rule A1/A2 match contains
    // `drizzleProperty` verbatim and every Rule B SQL match contains `column`
    // case-insensitively, so skipping non-matching files is mathematically exact.
    const matchingEntries = entryHints.filter(
      ({ entry, colRe }) => target.source.includes(entry.drizzleProperty) || colRe.test(target.source),
    )
    if (matchingEntries.length === 0) continue

    const scriptKind = target.relativeFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sourceFile = ts.createSourceFile(target.relativeFile, target.source, ts.ScriptTarget.Latest, true, scriptKind)
    const localState = collectScopedLocalState(sourceFile)
    for (const { entry } of matchingEntries) {
      violations.push(...scanSourceForEntry(target.relativeFile, sourceFile, localState, entry))
    }
  }

  return violations.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
}
