import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import { DatabaseSync } from "node:sqlite"
import ts from "typescript"

export interface SchemaMessageFk {
  exportName: string
  sqlTable: string
  column: string
  onDelete: string | null
  file: string
}

export interface MigratedSqliteMessageFk {
  sqlTable: string
  column: string
  onDelete: string
  indexed: boolean
  planDetails: string[]
}

export interface SoftDeleteFkAuditOptions {
  schemaOverrides?: ReadonlyArray<{ file: string; source: string }>
  messageDeleteSourceOverride?: string
  intentionalAllowlist?: Readonly<Record<string, string>>
  retiredSqliteAllowlist?: Readonly<Record<string, string>>
  skipMigrations?: boolean
}

export interface SoftDeleteFkAuditResult {
  schemaForeignKeys: SchemaMessageFk[]
  migratedForeignKeys: MigratedSqliteMessageFk[]
  handledTables: string[]
  violations: string[]
}

// Active Drizzle schema tables with an intentional exemption from cleanup in
// `softDeleteMessage` (currently empty: all 12 live child tables are cleaned).
export const INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST: Readonly<Record<string, string>> = {}

// Historical SQLite-only tables kept in migrations with no Drizzle schema or
// runtime readers/writers.
export const RETIRED_SQLITE_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  community_bot_approval_request:
    "Retired legacy table present only in historical migrations; zero Drizzle schema or runtime readers/writers.",
}

const DB_DIR_REL = "src/shared/src/db"
const MESSAGE_DELETE_REL = "src/shared/src/db/queries/community/message-delete.ts"
const MIGRATIONS_DIR_REL = "src/web/migrations"

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/")
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  let current = node
  while (true) {
    if (ts.isParenthesizedExpression(current)) {
      current = current.expression
    } else if (
      ts.isAsExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression
    } else {
      return current
    }
  }
}

function getStringLiteral(node: ts.Expression | undefined): string | null {
  if (!node) return null
  const unwrapped = unwrapExpr(node)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return null
}

function getPropName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  return null
}

function listSchemaFiles(root: string): Array<{ file: string; source: string }> {
  const dbDir = resolve(root, DB_DIR_REL)
  return readdirSync(dbDir)
    .filter((name) => name === "schema.ts" || name.endsWith("-schema.ts"))
    .sort()
    .map((name) => {
      const full = resolve(dbDir, name)
      return {
        file: toPosix(relative(root, full)),
        source: readFileSync(full, "utf8"),
      }
    })
}

function isCommunityMessageIdAccess(
  node: ts.Node,
  communityMessageNames: Set<string>,
  namespaceAliases: Set<string>,
): boolean {
  let matched = false
  const visit = (current: ts.Node) => {
    if (matched) return
    if (ts.isPropertyAccessExpression(current) && current.name.text === "id") {
      const target = unwrapExpr(current.expression)
      if (ts.isIdentifier(target) && communityMessageNames.has(target.text)) {
        matched = true
        return
      }
      if (
        ts.isPropertyAccessExpression(target)
        && target.name.text === "communityMessage"
        && ts.isIdentifier(unwrapExpr(target.expression))
        && namespaceAliases.has((unwrapExpr(target.expression) as ts.Identifier).text)
      ) {
        matched = true
        return
      }
    }
    ts.forEachChild(current, visit)
  }
  visit(node)
  return matched
}

function extractColumnSqlName(columnExpr: ts.Expression, fallbackProp: string): string {
  let current: ts.Expression | undefined = unwrapExpr(columnExpr)
  while (current && ts.isCallExpression(current)) {
    const callee = unwrapExpr(current.expression)
    if (ts.isIdentifier(callee)) {
      const arg0 = getStringLiteral(current.arguments[0])
      if (arg0) return arg0
      break
    }
    if (ts.isPropertyAccessExpression(callee)) {
      current = unwrapExpr(callee.expression)
      continue
    }
    break
  }
  return fallbackProp
}

function extractOnDeleteOption(optsExpr: ts.Expression | undefined): string | null {
  if (!optsExpr) return null
  const unwrapped = unwrapExpr(optsExpr)
  if (!ts.isObjectLiteralExpression(unwrapped)) return null
  for (const prop of unwrapped.properties) {
    if (ts.isPropertyAssignment(prop) && getPropName(prop.name) === "onDelete") {
      return getStringLiteral(prop.initializer)
    }
  }
  return null
}

function findCommunityMessageReference(
  columnExpr: ts.Expression,
  communityMessageNames: Set<string>,
  namespaceAliases: Set<string>,
): { onDelete: string | null } | null {
  let found: { onDelete: string | null } | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "references"
      && node.arguments[0]
      && isCommunityMessageIdAccess(node.arguments[0], communityMessageNames, namespaceAliases)
    ) {
      found = { onDelete: extractOnDeleteOption(node.arguments[1]) }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(columnExpr)
  return found
}

function scanSchemaTablesAndMessageForeignKeys(
  root: string,
  schemaOverrides?: ReadonlyArray<{ file: string; source: string }>,
): { exportToSqlTable: Map<string, string>; foreignKeys: SchemaMessageFk[] } {
  const files = schemaOverrides ? [...schemaOverrides] : listSchemaFiles(root)
  const exportToSqlTable = new Map<string, string>()
  const foreignKeys: SchemaMessageFk[] = []

  for (const entry of files) {
    const sf = ts.createSourceFile(entry.file, entry.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const communityMessageNames = new Set<string>()
    const namespaceAliases = new Set<string>()

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        const bindings = stmt.importClause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          namespaceAliases.add(bindings.name.text)
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (spec.isTypeOnly) continue
            const imported = spec.propertyName ? spec.propertyName.text : spec.name.text
            if (imported === "communityMessage") {
              communityMessageNames.add(spec.name.text)
            }
          }
        }
      }
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === "communityMessage") {
            communityMessageNames.add("communityMessage")
          }
        }
      }
    }

    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
        const init = unwrapExpr(decl.initializer)
        if (!ts.isCallExpression(init)) continue
        const callee = unwrapExpr(init.expression)
        const isSqliteTable =
          (ts.isIdentifier(callee) && callee.text === "sqliteTable")
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === "sqliteTable")
        if (!isSqliteTable) continue

        const sqlTable = getStringLiteral(init.arguments[0])
        if (!sqlTable) continue
        const exportName = decl.name.text
        exportToSqlTable.set(exportName, sqlTable)

        const colsArg = init.arguments[1] ? unwrapExpr(init.arguments[1]) : null
        if (!colsArg || !ts.isObjectLiteralExpression(colsArg)) continue
        for (const prop of colsArg.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const propName = getPropName(prop.name)
          if (!propName) continue
          const ref = findCommunityMessageReference(prop.initializer, communityMessageNames, namespaceAliases)
          if (!ref) continue
          foreignKeys.push({
            exportName,
            sqlTable,
            column: extractColumnSqlName(prop.initializer, propName),
            onDelete: ref.onDelete,
            file: entry.file,
          })
        }
      }
    }
  }

  foreignKeys.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
  return { exportToSqlTable, foreignKeys }
}

function scanSoftDeleteHandledTables(
  root: string,
  exportToSqlTable: ReadonlyMap<string, string>,
  sourceOverride?: string,
): string[] {
  const filePath = resolve(root, MESSAGE_DELETE_REL)
  const source = sourceOverride ?? readFileSync(filePath, "utf8")
  const sf = ts.createSourceFile(MESSAGE_DELETE_REL, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

  const localTableMap = new Map<string, string>()
  const namespaceAliases = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.importClause || stmt.importClause.isTypeOnly) continue
    const bindings = stmt.importClause.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue
        const imported = spec.propertyName ? spec.propertyName.text : spec.name.text
        const sqlTable = exportToSqlTable.get(imported)
        if (sqlTable) localTableMap.set(spec.name.text, sqlTable)
      }
    }
  }

  const resolveTableExpr = (expr: ts.Expression | undefined): string | null => {
    if (!expr) return null
    const unwrapped = unwrapExpr(expr)
    if (ts.isIdentifier(unwrapped)) {
      return localTableMap.get(unwrapped.text) ?? null
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const base = unwrapExpr(unwrapped.expression)
      if (ts.isIdentifier(base) && namespaceAliases.has(base.text)) {
        return exportToSqlTable.get(unwrapped.name.text) ?? null
      }
    }
    return null
  }

  const extractDeletedTablesFromExpr = (
    expr: ts.Expression,
    varTables: ReadonlyMap<string, Set<string>>,
    seenVars = new Set<string>(),
  ): Set<string> => {
    const out = new Set<string>()
    const unwrapped = unwrapExpr(expr)

    if (ts.isIdentifier(unwrapped)) {
      if (!seenVars.has(unwrapped.text)) {
        seenVars.add(unwrapped.text)
        const bound = varTables.get(unwrapped.text)
        if (bound) {
          for (const t of bound) out.add(t)
        }
      }
      return out
    }

    if (ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression)) {
      const method = unwrapped.expression.name.text
      if (method === "delete" && unwrapped.arguments[0]) {
        const table = resolveTableExpr(unwrapped.arguments[0])
        if (table) out.add(table)
      }
      for (const t of extractDeletedTablesFromExpr(unwrapped.expression.expression, varTables, seenVars)) {
        out.add(t)
      }
      return out
    }

    if (ts.isConditionalExpression(unwrapped)) {
      for (const t of extractDeletedTablesFromExpr(unwrapped.whenTrue, varTables, seenVars)) out.add(t)
      for (const t of extractDeletedTablesFromExpr(unwrapped.whenFalse, varTables, seenVars)) out.add(t)
      return out
    }

    if (ts.isArrayLiteralExpression(unwrapped)) {
      for (const el of unwrapped.elements) {
        const target = ts.isSpreadElement(el) ? el.expression : el
        for (const t of extractDeletedTablesFromExpr(target, varTables, seenVars)) out.add(t)
      }
      return out
    }

    return out
  }

  const varTables = new Map<string, Set<string>>()
  const batchedTables = new Set<string>()

  const collectDecls = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const tables = extractDeletedTablesFromExpr(node.initializer, varTables)
      if (tables.size > 0) {
        varTables.set(node.name.text, tables)
      }
    }
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  const collectBatches = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "batch"
      && node.arguments[0]
    ) {
      for (const t of extractDeletedTablesFromExpr(node.arguments[0], varTables)) {
        batchedTables.add(t)
      }
    }
    ts.forEachChild(node, collectBatches)
  }
  collectBatches(sf)

  return [...batchedTables].sort()
}

function collectMigratedSqliteMessageForeignKeys(root: string): MigratedSqliteMessageFk[] {
  const migrationsDir = resolve(root, MIGRATIONS_DIR_REL)
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("PRAGMA foreign_keys = ON")
    for (const file of files) {
      db.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
    const results: MigratedSqliteMessageFk[] = []
    for (const { name } of tables) {
      const fks = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as Array<{
        table: string
        from: string
        to: string
        on_delete: string
      }>
      for (const fk of fks) {
        if (fk.table !== "community_message" || fk.to !== "id") continue
        const planRows = db
          .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM "${name}" WHERE "${fk.from}" = ?`)
          .all("msg_probe") as Array<{ detail: string }>
        const planDetails = planRows.map((row) => row.detail)
        const hasFullScan = planDetails.some((detail) => /\bSCAN\b/i.test(detail))
        results.push({
          sqlTable: name,
          column: fk.from,
          onDelete: fk.on_delete.toLowerCase(),
          indexed: !hasFullScan,
          planDetails,
        })
      }
    }
    return results.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
  } finally {
    db.close()
  }
}

export function auditSoftDeleteMessageForeignKeys(
  root: string,
  options?: SoftDeleteFkAuditOptions,
): SoftDeleteFkAuditResult {
  const intentionalAllowlist = options?.intentionalAllowlist ?? INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST
  const retiredSqliteAllowlist = options?.retiredSqliteAllowlist ?? RETIRED_SQLITE_FK_ALLOWLIST

  const { exportToSqlTable, foreignKeys: schemaForeignKeys } = scanSchemaTablesAndMessageForeignKeys(
    root,
    options?.schemaOverrides,
  )
  const handledTables = scanSoftDeleteHandledTables(
    root,
    exportToSqlTable,
    options?.messageDeleteSourceOverride,
  )
  const handledSet = new Set(handledTables)
  const schemaTableSet = new Set(schemaForeignKeys.map((fk) => fk.sqlTable))
  const migratedForeignKeys = options?.skipMigrations ? [] : collectMigratedSqliteMessageForeignKeys(root)
  const migratedByTable = new Map(migratedForeignKeys.map((fk) => [fk.sqlTable, fk]))

  const violations: string[] = []

  for (const fk of schemaForeignKeys) {
    if (!handledSet.has(fk.sqlTable) && !Object.hasOwn(intentionalAllowlist, fk.sqlTable)) {
      violations.push(
        `Unhandled FK table "${fk.sqlTable}.${fk.column}" -> community_message.id (${fk.file}): add cleanup in softDeleteMessage db.batch(...) or document an explicit exemption in INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST.`,
      )
    }
    if (!options?.skipMigrations && !migratedByTable.has(fk.sqlTable)) {
      violations.push(
        `Schema/migration drift: "${fk.sqlTable}.${fk.column}" declares a FK to community_message.id in ${fk.file} but is missing from migrated SQLite.`,
      )
    }
  }

  for (const [table, rationale] of Object.entries(intentionalAllowlist)) {
    if (!rationale.trim()) {
      violations.push(`Allowlist entry "${table}" must include a non-empty rationale.`)
    }
    if (!schemaTableSet.has(table)) {
      violations.push(`Stale INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST entry "${table}": table has no Drizzle FK to community_message.id.`)
    } else if (handledSet.has(table)) {
      violations.push(`Stale INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST entry "${table}": table is actively deleted in softDeleteMessage.`)
    }
  }

  if (!options?.skipMigrations) {
    for (const fk of migratedForeignKeys) {
      if (!schemaTableSet.has(fk.sqlTable) && !Object.hasOwn(retiredSqliteAllowlist, fk.sqlTable)) {
        violations.push(
          `Migrated SQLite table "${fk.sqlTable}.${fk.column}" references community_message.id without a Drizzle schema definition or RETIRED_SQLITE_FK_ALLOWLIST entry.`,
        )
      }
      if (handledSet.has(fk.sqlTable) && !fk.indexed) {
        violations.push(
          `Unindexed softDeleteMessage cleanup on "${fk.sqlTable}.${fk.column}": EXPLAIN QUERY PLAN returned [${fk.planDetails.join(" | ")}].`,
        )
      }
    }

    for (const [table, rationale] of Object.entries(retiredSqliteAllowlist)) {
      if (!rationale.trim()) {
        violations.push(`Retired allowlist entry "${table}" must include a non-empty rationale.`)
      }
      if (!migratedByTable.has(table)) {
        violations.push(`Stale RETIRED_SQLITE_FK_ALLOWLIST entry "${table}": table no longer has a SQLite FK to community_message.id.`)
      } else if (schemaTableSet.has(table)) {
        violations.push(`Stale RETIRED_SQLITE_FK_ALLOWLIST entry "${table}": table is present in Drizzle schema and must be handled directly.`)
      }
    }
  }

  return {
    schemaForeignKeys,
    migratedForeignKeys,
    handledTables,
    violations,
  }
}
