import { execFileSync } from "node:child_process"
import ts from "typescript"
import {
  compareCodePoint,
  escapeRegExp,
  lineOf,
  propName,
  scriptKindFor,
  strLit,
  toPosix,
  unwrap,
  walkAst,
  walkRepoFiles,
} from "./ast-scan-helpers"
import {
  DEPRECATED_COLUMN_SCAN_ROOTS,
  scanDeprecatedColumnViolations,
  type DeprecatedColumnEntry,
  type ScanSourceOverride,
} from "./d1-deprecated-column-contract"

export type DestructiveMigrationOpKind = "drop_column" | "rename_column" | "drop_table" | "rename_table"

export interface DestructiveMigrationOp {
  kind: DestructiveMigrationOpKind
  migrationFile: string
  table: string
  column?: string
  newColumn?: string
  newTable?: string
}

export interface DrizzleSchemaColumnDef {
  drizzleProperty: string
  sqlColumn: string
  line: number
}

export interface DrizzleSchemaTableDef {
  sqlTable: string
  drizzleTable: string
  file: string
  line: number
  columns: DrizzleSchemaColumnDef[]
}

export type DestructiveMigrationViolationKind =
  | "missing-release-tag"
  | "schema-column-still-defined"
  | "schema-table-still-defined"
  | "query-or-sql-column-reference"
  | "query-or-sql-table-reference"

export interface DestructiveMigrationViolation {
  kind: DestructiveMigrationViolationKind
  targetRef: string
  migrationFile: string
  file: string
  line: number
  target: string
  reason: string
}

export interface DestructiveMigrationAuditResult {
  latestTag: string | null
  checkedMigrations: string[]
  destructiveOps: DestructiveMigrationOp[]
  violations: DestructiveMigrationViolation[]
}

export interface CodeSnapshot {
  ref: string
  schemaFiles: readonly ScanSourceOverride[]
  sourceFiles: readonly ScanSourceOverride[]
}

export interface DestructiveMigrationAuditOptions {
  latestTag?: string | null
  migrationsOverride?: ReadonlyArray<{ file: string; sql: string }>
  latestTagSnapshotOverride?: CodeSnapshot
  headSnapshotOverride?: CodeSnapshot
}

const RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/
const DRIZZLE_SCHEMA_FILE_RE = /^src\/shared\/src\/db\/(?:schema|[^/]+-schema)\.ts$/
const TEST_OR_DECL_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/
const MIGRATIONS_DIR = "src/web/migrations"
const SCHEMA_DIR = "src/shared/src/db"
const SQL_STATEMENT_HINT_RE = /\b(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH|FROM|JOIN|INTO|TABLE)\b/i
const TABLE_QUERY_METHODS = new Set([
  "from", "into", "insert", "update", "delete",
  "leftJoin", "innerJoin", "rightJoin", "fullJoin", "aliasedTable", "alias",
])
const GIT_ROUTING_ENV_KEYS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_DIR", "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY", "GIT_PREFIX", "GIT_QUARANTINE_PATH", "GIT_WORK_TREE",
]
const SQL_IDENT =
  `(?:(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)(?:\\s*\\.\\s*)?)+`
const SINGLE_IDENT = `(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)`
const DROP_COL_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(${SQL_IDENT})\\s+DROP\\s+(?:COLUMN\\s+)?(${SINGLE_IDENT})(?:\\s|$)`,
  "i",
)
const RENAME_COL_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(${SQL_IDENT})\\s+RENAME\\s+(?:COLUMN\\s+)?`
  + `(${SINGLE_IDENT})\\s+TO\\s+(${SINGLE_IDENT})(?:\\s|$)`,
  "i",
)
const RENAME_TBL_RE = new RegExp(
  `^ALTER\\s+TABLE\\s+(${SQL_IDENT})\\s+RENAME\\s+TO\\s+(${SINGLE_IDENT})(?:\\s|$)`,
  "i",
)
const DROP_TBL_RE = new RegExp(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_IDENT})(?:\\s|$)`, "i")
const CREATE_TBL_RE = new RegExp(
  `^CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_IDENT})(?:\\s|\\(|$)`,
  "i",
)

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of GIT_ROUTING_ENV_KEYS) delete env[key]
  return env
}

function runGit(root: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: cleanGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  })
}

function readGitFilesBatch(root: string, ref: string, relPaths: readonly string[]): ScanSourceOverride[] {
  if (relPaths.length === 0) return []
  const input = relPaths.map((file) => `${ref}:${file}\n`).join("")
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input,
    maxBuffer: 64 * 1024 * 1024,
    env: cleanGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  })
  const out: ScanSourceOverride[] = []
  let offset = 0
  for (const file of relPaths) {
    const nl = buf.indexOf(0x0a, offset)
    if (nl < 0) break
    const header = buf.subarray(offset, nl).toString("utf8")
    offset = nl + 1
    if (header.endsWith(" missing")) continue
    const size = Number(header.split(" ").at(-1))
    if (!Number.isFinite(size) || size < 0) break
    out.push({ file, source: buf.subarray(offset, offset + size).toString("utf8") })
    offset += size + 1
  }
  return out
}

export function discoverLatestReleaseTag(root: string): string | null {
  const tags = runGit(root, ["tag", "-l", "v[0-9]*.[0-9]*.*"])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => RELEASE_TAG_RE.test(tag))
    .sort((left, right) => {
      const lm = RELEASE_TAG_RE.exec(left)!
      const rm = RELEASE_TAG_RE.exec(right)!
      for (let i = 1; i <= 3; i += 1) {
        const diff = Number(rm[i]) - Number(lm[i])
        if (diff !== 0) return diff
      }
      return 0
    })
  return tags[0] ?? null
}

const snakeToCamel = (name: string): string =>
  name.replace(/_([a-z0-9])/gi, (_, ch: string) => ch.toUpperCase())

function stripSqlCommentsAndSplit(sqlText: string): string[] {
  const statements: string[] = []
  let cur = ""
  let quote: "'" | '"' | "`" | "[" | null = null
  for (let i = 0; i < sqlText.length; i += 1) {
    const ch = sqlText[i]!
    const next = sqlText[i + 1]
    if (quote !== null) {
      cur += ch
      if (quote === "[") {
        if (ch === "]") quote = null
      } else if (ch === quote) {
        if (next === quote) {
          cur += next
          i += 1
        } else {
          quote = null
        }
      }
      continue
    }
    if (ch === "-" && next === "-") {
      i += 2
      while (i < sqlText.length && sqlText[i] !== "\n") i += 1
      cur += "\n"
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < sqlText.length && !(sqlText[i] === "*" && sqlText[i + 1] === "/")) i += 1
      i += 1
      cur += " "
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === ";") {
      if (cur.trim()) statements.push(cur.trim())
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim()) statements.push(cur.trim())
  return statements
}

function unquoteSqlIdent(raw: string): string {
  const leaf = raw.trim().split(/\s*\.\s*/).at(-1)!.trim()
  if (leaf.startsWith('"') && leaf.endsWith('"')) return leaf.slice(1, -1).replace(/""/g, '"')
  if (leaf.startsWith("`") && leaf.endsWith("`")) return leaf.slice(1, -1).replace(/``/g, "`")
  if (leaf.startsWith("[") && leaf.endsWith("]")) return leaf.slice(1, -1)
  return leaf
}

export function parseDestructiveMigrationOps(migrationFile: string, sqlText: string): DestructiveMigrationOp[] {
  const rawOps: DestructiveMigrationOp[] = []
  const created = new Set<string>()
  const renameTargets = new Set<string>()
  for (const stmt of stripSqlCommentsAndSplit(sqlText)) {
    const cm = CREATE_TBL_RE.exec(stmt)
    if (cm) {
      created.add(unquoteSqlIdent(cm[1]!).toLowerCase())
      continue
    }
    const rt = RENAME_TBL_RE.exec(stmt)
    if (rt) {
      const table = unquoteSqlIdent(rt[1]!)
      const newTable = unquoteSqlIdent(rt[2]!)
      renameTargets.add(newTable.toLowerCase())
      rawOps.push({ kind: "rename_table", migrationFile, table, newTable })
      continue
    }
    const rc = RENAME_COL_RE.exec(stmt)
    if (rc) {
      rawOps.push({
        kind: "rename_column",
        migrationFile,
        table: unquoteSqlIdent(rc[1]!),
        column: unquoteSqlIdent(rc[2]!),
        newColumn: unquoteSqlIdent(rc[3]!),
      })
      continue
    }
    const dc = DROP_COL_RE.exec(stmt)
    if (dc) {
      rawOps.push({
        kind: "drop_column",
        migrationFile,
        table: unquoteSqlIdent(dc[1]!),
        column: unquoteSqlIdent(dc[2]!),
      })
      continue
    }
    const dt = DROP_TBL_RE.exec(stmt)
    if (dt) rawOps.push({ kind: "drop_table", migrationFile, table: unquoteSqlIdent(dt[1]!) })
  }
  return rawOps.filter((op) => {
    const key = op.table.toLowerCase()
    if (op.kind === "drop_table") return !renameTargets.has(key) && !created.has(key)
    if (op.kind === "rename_table") return !created.has(key)
    return true
  })
}

function extractDrizzleColumnSqlName(initializer: ts.Expression, fallbackProp: string): string {
  let cur: ts.Expression = unwrap(initializer)
  while (ts.isCallExpression(cur)) {
    const callee = unwrap(cur.expression)
    if (ts.isPropertyAccessExpression(callee)) {
      cur = unwrap(callee.expression)
      continue
    }
    return (cur.arguments[0] ? strLit(cur.arguments[0]) : null) ?? fallbackProp
  }
  return fallbackProp
}

export function extractDrizzleSchemaTables(schemaFiles: readonly ScanSourceOverride[]): DrizzleSchemaTableDef[] {
  const tables: DrizzleSchemaTableDef[] = []
  for (const item of schemaFiles) {
    const file = toPosix(item.file)
    const sf = ts.createSourceFile(file, item.source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    walkAst(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return
      const init = unwrap(node.initializer)
      if (!ts.isCallExpression(init)) return
      const callee = unwrap(init.expression)
      const isSqliteTable = (ts.isIdentifier(callee) && callee.text === "sqliteTable")
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === "sqliteTable")
      const sqlTable = isSqliteTable ? strLit(init.arguments[0]) : null
      const colsArg = sqlTable && init.arguments[1] ? unwrap(init.arguments[1]) : null
      if (!sqlTable || !colsArg || !ts.isObjectLiteralExpression(colsArg)) return
      const columns: DrizzleSchemaColumnDef[] = []
      for (const prop of colsArg.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const drizzleProperty = propName(prop.name)
        if (!drizzleProperty) continue
        columns.push({
          drizzleProperty,
          sqlColumn: extractDrizzleColumnSqlName(prop.initializer, drizzleProperty),
          line: lineOf(sf, prop.name),
        })
      }
      tables.push({ sqlTable, drizzleTable: node.name.text, file, line: lineOf(sf, init), columns })
    })
  }
  return tables
}

function listGitTreeFiles(root: string, ref: string, pathSpec: string): string[] {
  try {
    return runGit(root, ["ls-tree", "-r", "--name-only", ref, "--", pathSpec])
      .split(/\r?\n/).map((line) => line.trim()).filter(Boolean).sort(compareCodePoint)
  } catch {
    return []
  }
}

const isScannableProdSource = (rel: string): boolean =>
  (rel.endsWith(".ts") || rel.endsWith(".tsx")) && !TEST_OR_DECL_RE.test(rel) && !DRIZZLE_SCHEMA_FILE_RE.test(rel)

function discoverMigrationsAfterTag(root: string, latestTag: string): Array<{ file: string; sql: string }> {
  const tagSqlFiles = listGitTreeFiles(root, latestTag, MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"))
  const tagByFile = new Map(readGitFilesBatch(root, latestTag, tagSqlFiles).map((f) => [f.file, f.source] as const))
  const diskMigrations = walkRepoFiles(root, [MIGRATIONS_DIR], (_rel, name) => name.endsWith(".sql"))
  return diskMigrations
    .filter((item) => tagByFile.get(item.file) !== item.source)
    .map((item) => ({ file: item.file, sql: item.source }))
}

function loadSchemaFilesAtRef(root: string, ref: string | "HEAD"): ScanSourceOverride[] {
  if (ref === "HEAD") return walkRepoFiles(root, [SCHEMA_DIR], (rel) => DRIZZLE_SCHEMA_FILE_RE.test(rel))
  return readGitFilesBatch(
    root, ref, listGitTreeFiles(root, ref, SCHEMA_DIR).filter((rel) => DRIZZLE_SCHEMA_FILE_RE.test(rel)),
  )
}

function loadCandidateSourceFilesAtRef(
  root: string,
  ref: string | "HEAD",
  searchTerms: readonly string[],
): ScanSourceOverride[] {
  if (ref === "HEAD") return walkRepoFiles(root, DEPRECATED_COLUMN_SCAN_ROOTS, (rel) => isScannableProdSource(rel))
  const terms = [...new Set(searchTerms.filter(Boolean))]
  if (terms.length === 0) return []
  const args = [
    "grep", "-I", "-l", "-F", "-i",
    ...terms.flatMap((t) => ["-e", t]),
    ref, "--", ...DEPRECATED_COLUMN_SCAN_ROOTS,
  ]
  let matched: string[] = []
  try {
    matched = runGit(root, args)
      .split(/\r?\n/)
      .map((line) => {
        const idx = line.indexOf(":")
        return idx >= 0 ? line.slice(idx + 1).trim() : line.trim()
      })
      .filter((rel) => Boolean(rel) && isScannableProdSource(rel))
      .sort(compareCodePoint)
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err
  }
  return readGitFilesBatch(root, ref, matched)
}

function extractTemplateText(template: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(template)) return template.text
  return [template.head.text, ...template.templateSpans.flatMap((s) => [" ? ", s.literal.text])].join("")
}

const isSqlTag = (tag: ts.Expression): boolean => {
  const u = unwrap(tag)
  return (ts.isIdentifier(u) && u.text === "sql") || (ts.isPropertyAccessExpression(u) && u.name.text === "sql")
}

function scanTableReferenceViolations(
  snapshot: CodeSnapshot,
  op: DestructiveMigrationOp,
  drizzleTable: string,
): DestructiveMigrationViolation[] {
  const violations: DestructiveMigrationViolation[] = []
  const tableWordRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(op.table)}(?![A-Za-z0-9_])`, "i")
  for (const item of snapshot.sourceFiles) {
    const file = toPosix(item.file)
    if (DRIZZLE_SCHEMA_FILE_RE.test(file)) continue
    if (!item.source.includes(drizzleTable) && !tableWordRe.test(item.source)) continue
    const sf = ts.createSourceFile(file, item.source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const namespaces = new Set<string>()
    const seenLines = new Set<number>()
    const pushHit = (node: ts.Node, reason: string) => {
      const line = lineOf(sf, node)
      if (seenLines.has(line)) return
      seenLines.add(line)
      violations.push({
        kind: "query-or-sql-table-reference",
        targetRef: snapshot.ref, migrationFile: op.migrationFile, file, line, target: op.table, reason,
      })
    }
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue
      const bindings = stmt.importClause?.namedBindings
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
      else if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === drizzleTable) {
            pushHit(el, `Imports dropped/renamed Drizzle table "${drizzleTable}" (${op.table}) in ${snapshot.ref}`)
          }
        }
      }
    }
    const checkSql = (node: ts.Node, text: string, requireHint: boolean) => {
      const cleaned = stripSqlCommentsAndSplit(text).join(";")
      if (requireHint && !SQL_STATEMENT_HINT_RE.test(cleaned)) return
      if (tableWordRe.test(cleaned)) {
        pushHit(node, `Raw SQL references dropped/renamed table "${op.table}" in ${snapshot.ref}`)
      }
    }
    walkAst(sf, (node) => {
      if (ts.isPropertyAccessExpression(node) && node.name.text === drizzleTable) {
        const base = unwrap(node.expression)
        if (ts.isIdentifier(base) && namespaces.has(base.text)) {
          pushHit(node, `References dropped/renamed Drizzle table "${base.text}.${drizzleTable}" in ${snapshot.ref}`)
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression)
        const methodName = ts.isIdentifier(callee)
          ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
        const arg0 = node.arguments[0] ? unwrap(node.arguments[0]) : null
        const isTableQuery =
          Boolean(methodName && TABLE_QUERY_METHODS.has(methodName))
          && Boolean(arg0 && ts.isIdentifier(arg0) && arg0.text === drizzleTable)
        if (isTableQuery && arg0) {
          pushHit(
            arg0,
            `Queries dropped/renamed Drizzle table "${drizzleTable}" (${op.table}) in ${snapshot.ref}`,
          )
        }
        if (ts.isPropertyAccessExpression(callee) && arg0) {
          const recv = unwrap(callee.expression)
          const isSqlRaw = callee.name.text === "raw" && isSqlTag(recv)
          const isPrep =
            (callee.name.text === "prepare" || callee.name.text === "exec")
            && !ts.isRegularExpressionLiteral(recv)
          if (isSqlRaw || isPrep) {
            const rawSql = ts.isStringLiteral(arg0)
              ? arg0.text : ts.isTemplateLiteral(arg0) ? extractTemplateText(arg0) : null
            if (rawSql) checkSql(arg0, rawSql, !isSqlRaw)
          }
        }
      }
      if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag)) {
        checkSql(node, extractTemplateText(node.template), false)
      }
    })
  }
  return violations
}

function auditSnapshotAgainstOps(
  root: string,
  snapshot: CodeSnapshot,
  ops: readonly DestructiveMigrationOp[],
  schemaLookup: ReadonlyMap<string, DrizzleSchemaTableDef>,
): DestructiveMigrationViolation[] {
  const violations: DestructiveMigrationViolation[] = []
  const snapshotTableBySql = new Map(
    extractDrizzleSchemaTables(snapshot.schemaFiles).map((t) => [t.sqlTable.toLowerCase(), t] as const),
  )
  const manifest: DeprecatedColumnEntry[] = []
  const opByKey = new Map<string, DestructiveMigrationOp>()

  for (const op of ops) {
    const sqlKey = op.table.toLowerCase()
    const snapTable = snapshotTableBySql.get(sqlKey)
    const knownTable = snapTable ?? schemaLookup.get(sqlKey)
    const drizzleTable = knownTable?.drizzleTable ?? snakeToCamel(op.table)

    if (op.kind === "drop_column" || op.kind === "rename_column") {
      const col = op.column!
      const snapCol = snapTable?.columns.find((c) => c.sqlColumn.toLowerCase() === col.toLowerCase())
      if (snapTable && snapCol) {
        violations.push({
          kind: "schema-column-still-defined",
          targetRef: snapshot.ref, migrationFile: op.migrationFile,
          file: snapTable.file, line: snapCol.line, target: `${op.table}.${col}`,
          reason:
            `Migration ${op.migrationFile} (${op.kind}) removes ${op.table}.${col}, `
            + `but ${snapshot.ref} Drizzle schema still defines "${snapCol.drizzleProperty}" `
            + `in ${snapTable.file}:${snapCol.line}. Ship schema removal in a release tag first.`,
        })
      }
      const key = `${op.table}.${col}`
      if (!opByKey.has(key)) {
        const knownCol = knownTable?.columns.find((c) => c.sqlColumn.toLowerCase() === col.toLowerCase())
        opByKey.set(key, op)
        manifest.push({
          table: op.table, drizzleTable, column: col,
          drizzleProperty: knownCol?.drizzleProperty ?? snakeToCamel(col),
          replacement: op.newColumn ? `${op.table}.${op.newColumn}` : "(removed)",
          mode: "zero-refs", allowedWriteFiles: [],
        })
      }
    } else {
      if (snapTable) {
        violations.push({
          kind: "schema-table-still-defined",
          targetRef: snapshot.ref, migrationFile: op.migrationFile,
          file: snapTable.file, line: snapTable.line, target: op.table,
          reason:
            `Migration ${op.migrationFile} (${op.kind}) removes table ${op.table}, `
            + `but ${snapshot.ref} Drizzle schema still defines "${snapTable.drizzleTable}" `
            + `in ${snapTable.file}:${snapTable.line}. Ship schema removal in a release tag first.`,
        })
      }
      violations.push(...scanTableReferenceViolations(snapshot, op, drizzleTable))
    }
  }

  if (manifest.length > 0) {
    const nonSchema = snapshot.sourceFiles.filter((f) => !DRIZZLE_SCHEMA_FILE_RE.test(toPosix(f.file)))
    for (const v of scanDeprecatedColumnViolations(root, manifest, nonSchema)) {
      const op = opByKey.get(`${v.table}.${v.deprecatedColumn}`)!
      violations.push({
        kind: "query-or-sql-column-reference",
        targetRef: snapshot.ref, migrationFile: op.migrationFile,
        file: v.file, line: v.line, target: `${v.table}.${v.deprecatedColumn}`,
        reason:
          `Migration ${op.migrationFile} (${op.kind}) conflicts with ${snapshot.ref} `
          + `at ${v.file}:${v.line}: ${v.reason}`,
      })
    }
  }
  return violations
}

export function auditDestructiveMigrations(
  root: string,
  options: DestructiveMigrationAuditOptions = {},
): DestructiveMigrationAuditResult {
  const latestTag = options.latestTag !== undefined ? options.latestTag : discoverLatestReleaseTag(root)
  if (!latestTag) {
    return {
      latestTag: null, checkedMigrations: [], destructiveOps: [],
      violations: [{
        kind: "missing-release-tag", targetRef: "<none>", migrationFile: MIGRATIONS_DIR,
        file: MIGRATIONS_DIR, line: 1, target: "vYY.M.*",
        reason: "No live vYY.M.* release tag found in git; fetch release tags before running D1 migration checks.",
      }],
    }
  }

  const migrations = options.migrationsOverride ?? discoverMigrationsAfterTag(root, latestTag)
  const checkedMigrations = migrations.map((m) => toPosix(m.file)).sort(compareCodePoint)
  const destructiveOps = migrations.flatMap((m) => parseDestructiveMigrationOps(toPosix(m.file), m.sql))
  if (destructiveOps.length === 0) return { latestTag, checkedMigrations, destructiveOps, violations: [] }

  const tagSchemaFiles = options.latestTagSnapshotOverride?.schemaFiles ?? loadSchemaFilesAtRef(root, latestTag)
  const headSchemaFiles = options.headSnapshotOverride?.schemaFiles ?? loadSchemaFilesAtRef(root, "HEAD")
  const schemaLookup = new Map<string, DrizzleSchemaTableDef>()
  for (const t of extractDrizzleSchemaTables(headSchemaFiles)) schemaLookup.set(t.sqlTable.toLowerCase(), t)
  for (const t of extractDrizzleSchemaTables(tagSchemaFiles)) schemaLookup.set(t.sqlTable.toLowerCase(), t)

  const searchTerms = destructiveOps.flatMap((op) => {
    const known = schemaLookup.get(op.table.toLowerCase())
    return [op.table, known?.drizzleTable ?? snakeToCamel(op.table)]
  })
  const tagSnapshot: CodeSnapshot = options.latestTagSnapshotOverride ?? {
    ref: latestTag, schemaFiles: tagSchemaFiles,
    sourceFiles: loadCandidateSourceFilesAtRef(root, latestTag, searchTerms),
  }
  const headSnapshot: CodeSnapshot = options.headSnapshotOverride ?? {
    ref: "HEAD", schemaFiles: headSchemaFiles,
    sourceFiles: loadCandidateSourceFilesAtRef(root, "HEAD", searchTerms),
  }
  return {
    latestTag, checkedMigrations, destructiveOps,
    violations: [
      ...auditSnapshotAgainstOps(root, tagSnapshot, destructiveOps, schemaLookup),
      ...auditSnapshotAgainstOps(root, headSnapshot, destructiveOps, schemaLookup),
    ],
  }
}
