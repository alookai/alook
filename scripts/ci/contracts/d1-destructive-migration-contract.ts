import { execFileSync } from "node:child_process"
import ts from "typescript"
import { isolatedRepositoryGitEnvironment } from "../runners/repository-git.mjs"
import {
  compareCodePoint, escapeRegExp, lineOf, memberAccess, propName, scriptKindFor, strLit, toPosix, unwrap, walkAst,
  walkRepoFiles,
} from "./ast-scan-helpers"
import {
  DEPRECATED_COLUMN_SCAN_ROOTS, extractTemplateText, isSqlTag, resolveStaticSqlExpr,
  scanDeprecatedColumnViolations, SQL_STATEMENT_HINT_RE,
  type DeprecatedColumnEntry, type ScanSourceOverride,
} from "./d1-deprecated-column-contract"

interface DestructiveOp {
  kind: "drop_column" | "rename_column" | "drop_table" | "rename_table"
  migrationFile: string
  table: string
  column?: string
  newColumn?: string
  newTable?: string
}
interface SchemaTableDef {
  sqlTable: string
  drizzleTable: string
  file: string
  line: number
  columns: Array<{ drizzleProperty: string; sqlColumn: string; line: number }>
}
type ViolationKind =
  | "missing-release-tag" | "unreadable-release-tag" | "schema-column-still-defined"
  | "schema-table-still-defined" | "query-or-sql-column-reference" | "query-or-sql-table-reference"
interface Violation {
  kind: ViolationKind
  targetRef: string
  migrationFile: string
  file: string
  line: number
  target: string
  reason: string
}
export interface CodeSnapshot {
  ref: string
  schemaFiles: readonly ScanSourceOverride[]
  sourceFiles: readonly ScanSourceOverride[]
}
interface AuditOptions {
  latestTag?: string | null
  migrationsOverride?: ReadonlyArray<{ file: string; sql: string }>
  latestTagSnapshotOverride?: CodeSnapshot
  headSnapshotOverride?: CodeSnapshot
}
const RELEASE_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/
const TEST_OR_DECL_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/
const PURE_SCHEMA_RE = /^src\/shared\/src\/db\/(?:schema|[^/]+-schema)\.ts$/
const MIGRATIONS_DIR = "src/web/migrations"
const SCHEMA_DIR = "src/shared/src/db"
const CONSTRAINT_KW = new Set(["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"])
const TABLE_QUERY_METHODS = new Set([
  "from", "into", "insert", "update", "delete",
  "leftJoin", "innerJoin", "rightJoin", "fullJoin", "aliasedTable", "alias",
])
const ONE_ID = `(?:"(?:[^"]|"")*"|\`(?:[^\`]|\`\`)*\`|\\[[^\\]]+\\]|[A-Za-z_][A-Za-z0-9_$]*)`
const SQL_ID = `(?:${ONE_ID}(?:\\s*\\.\\s*${ONE_ID})*)`
const LEAD_ID_RE = new RegExp(`^(${ONE_ID})(?=\\s|$)`)
const re = (p: string) => new RegExp(p, "i")
const DROP_COL_RE = re(`^ALTER\\s+TABLE\\s+(${SQL_ID})\\s+DROP\\s+(?:COLUMN\\s+)?(${ONE_ID})(?:\\s|$)`)
const RENAME_COL_RE = re(
  `^ALTER\\s+TABLE\\s+(${SQL_ID})\\s+RENAME\\s+(?:COLUMN\\s+)?(${ONE_ID})\\s+TO\\s+(${ONE_ID})(?:\\s|$)`,
)
const RENAME_TBL_RE = re(`^ALTER\\s+TABLE\\s+(${SQL_ID})\\s+RENAME\\s+TO\\s+(${SQL_ID})(?:\\s|$)`)
const DROP_TBL_RE = re(`^DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(${SQL_ID})(?:\\s|$)`)
const CREATE_TBL_RE = re(
  `^CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${SQL_ID})(?=\\s|\\(|$)`,
)
const isSchemaCandidate = (rel: string) =>
  rel.startsWith(`${SCHEMA_DIR}/`) && rel.endsWith(".ts") && !TEST_OR_DECL_RE.test(rel)
const isProdSource = (rel: string) =>
  (rel.endsWith(".ts") || rel.endsWith(".tsx")) && !TEST_OR_DECL_RE.test(rel) && !PURE_SCHEMA_RE.test(rel)
const snakeToCamel = (s: string) => s.replace(/_([a-z0-9])/gi, (_, c: string) => c.toUpperCase())
const runGit = (root: string, args: readonly string[]) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
  env: isolatedRepositoryGitEnvironment(), stdio: ["ignore", "pipe", "pipe"],
})
const listGitTree = (root: string, ref: string, pathSpec: string) =>
  runGit(root, ["ls-tree", "-r", "--name-only", ref, "--", pathSpec])
    .split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort(compareCodePoint)
const verifyGitRefTree = (root: string, ref: string): boolean => {
  try {
    return runGit(root, ["rev-parse", "--verify", `${ref}^{tree}`]).trim().length > 0
  } catch {
    return false
  }
}
function readGitFilesBatch(root: string, ref: string, relPaths: readonly string[]): ScanSourceOverride[] {
  if (relPaths.length === 0) return []
  const buf = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root, input: relPaths.map((f) => `${ref}:${f}\n`).join(""),
    maxBuffer: 64 * 1024 * 1024, env: isolatedRepositoryGitEnvironment(), stdio: ["pipe", "pipe", "pipe"],
  })
  const out: ScanSourceOverride[] = []
  for (let i = 0, off = 0; i < relPaths.length; i += 1) {
    const nl = buf.indexOf(0x0a, off)
    if (nl < 0) break
    const hdr = buf.subarray(off, nl).toString("utf8")
    off = nl + 1
    if (hdr.endsWith(" missing")) continue
    const size = Number(hdr.split(" ").at(-1))
    if (!Number.isFinite(size) || size < 0) break
    out.push({ file: relPaths[i]!, source: buf.subarray(off, off + size).toString("utf8") })
    off += size + 1
  }
  return out
}
export function discoverLatestReleaseTag(root: string): string | null {
  return runGit(root, ["tag", "-l", "v[0-9]*.[0-9]*.*"])
    .split(/\r?\n/).map((l) => RELEASE_TAG_RE.exec(l.trim())).filter((m): m is RegExpExecArray => Boolean(m))
    .sort((a, b) => Number(b[1]) - Number(a[1]) || Number(b[2]) - Number(a[2]) || Number(b[3]) - Number(a[3]))[0]?.[0]
    ?? null
}
function splitSql(sqlText: string, sepChar = ";"): string[] {
  const parts: string[] = []
  let cur = "", depth = 0, q: string | null = null
  for (let i = 0; i < sqlText.length; i += 1) {
    const ch = sqlText[i]!, next = sqlText[i + 1]
    if (q !== null) {
      cur += ch
      if (q === "[" ? ch === "]" : ch === q && next !== q) q = null
      else if (q !== "[" && ch === q && next === q) cur += sqlText[++i]!
    } else if (ch === "-" && next === "-") {
      while (i < sqlText.length && sqlText[i] !== "\n") i += 1
      cur += "\n"
    } else if (ch === "/" && next === "*") {
      for (i += 2; i < sqlText.length && !(sqlText[i] === "*" && sqlText[i + 1] === "/"); i += 1) {}
      i += 1
      cur += " "
    } else if ("'\"`[".includes(ch)) {
      q = ch
      cur += ch
    } else if (ch === sepChar && depth === 0) {
      if (cur.trim()) parts.push(cur.trim())
      cur = ""
    } else {
      if (sepChar !== ";" && ch === "(") depth += 1
      else if (sepChar !== ";" && ch === ")" && depth > 0) depth -= 1
      cur += ch
    }
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}
export function unquoteSqlIdent(raw: string): string {
  const leaf = splitSql(raw.trim(), ".").at(-1)!.trim()
  if (leaf.startsWith('"') && leaf.endsWith('"')) return leaf.slice(1, -1).replace(/""/g, '"')
  if (leaf.startsWith("`") && leaf.endsWith("`")) return leaf.slice(1, -1).replace(/``/g, "`")
  return leaf.startsWith("[") && leaf.endsWith("]") ? leaf.slice(1, -1) : leaf
}
function parseCreateTableColumns(stmt: string, afterNameIdx: number): Set<string> | null {
  const rest = stmt.slice(afterNameIdx).trimStart()
  if (!rest.startsWith("(")) return null
  const body = splitSql(rest.slice(1), ")")[0]
  if (body === undefined) return null
  const cols = new Set<string>()
  for (const item of splitSql(body, ",")) {
    const tok = LEAD_ID_RE.exec(item)?.[1]
    if (tok && (/^["`[]/.test(tok) || !CONSTRAINT_KW.has(tok.toUpperCase()))) {
      cols.add(unquoteSqlIdent(tok).toLowerCase())
    }
  }
  return cols
}
function parseMigrationMutations(migrationFile: string, sqlText: string) {
  const rawOps: DestructiveOp[] = []
  const dropped = new Set<string>()
  const createdNewly = new Set<string>()
  const createdCols = new Map<string, Set<string>>()
  const rebuilt = new Map<string, Set<string>>()
  const u = unquoteSqlIdent
  for (const stmt of splitSql(sqlText)) {
    let m: RegExpExecArray | null
    if ((m = CREATE_TBL_RE.exec(stmt))) {
      const ifNotExists = Boolean(m[1])
      const key = u(m[2]!).toLowerCase()
      const cols = parseCreateTableColumns(stmt, m[0].length)
      const priorDestructed = dropped.has(key)
        || rawOps.some((o) => o.kind === "rename_table" && o.table.toLowerCase() === key)
      if (cols) {
        createdCols.set(key, cols)
        if (!ifNotExists && !priorDestructed) createdNewly.add(key)
        if (priorDestructed) rebuilt.set(key, cols)
      }
    } else if ((m = RENAME_TBL_RE.exec(stmt))) {
      const table = u(m[1]!)
      const newTable = u(m[2]!)
      const src = table.toLowerCase()
      const dst = newTable.toLowerCase()
      rebuilt.delete(src)
      if (createdNewly.has(src) && dropped.has(dst)) rebuilt.set(dst, createdCols.get(src)!)
      rawOps.push({ kind: "rename_table", migrationFile, table, newTable })
    } else if ((m = RENAME_COL_RE.exec(stmt))) {
      rawOps.push({ kind: "rename_column", migrationFile, table: u(m[1]!), column: u(m[2]!), newColumn: u(m[3]!) })
    } else if ((m = DROP_COL_RE.exec(stmt))) {
      rawOps.push({ kind: "drop_column", migrationFile, table: u(m[1]!), column: u(m[2]!) })
    } else if ((m = DROP_TBL_RE.exec(stmt))) {
      const table = u(m[1]!)
      const key = table.toLowerCase()
      dropped.add(key)
      rebuilt.delete(key)
      rawOps.push({ kind: "drop_table", migrationFile, table })
    }
  }
  const ops = rawOps.filter((op) => {
    const k = op.table.toLowerCase()
    if (op.kind === "drop_table") return !rebuilt.has(k)
    if (op.kind === "rename_table") return !createdNewly.has(k) && !rebuilt.has(k)
    return true
  })
  return { ops, rebuilt }
}

const expandRebuiltDropCols = (
  migrationFile: string, rebuilt: ReadonlyMap<string, ReadonlySet<string>>, prior: ReadonlyMap<string, SchemaTableDef>,
): DestructiveOp[] => [...rebuilt.entries()].flatMap(([key, nextCols]) => {
  const prev = prior.get(key)
  return (prev?.columns ?? []).filter((c) => !nextCols.has(c.sqlColumn.toLowerCase()))
    .map((c): DestructiveOp => ({ kind: "drop_column", migrationFile, table: prev!.sqlTable, column: c.sqlColumn }))
})
export function parseDestructiveMigrationOps(
  migrationFile: string, sqlText: string, prior?: ReadonlyMap<string, SchemaTableDef>,
): DestructiveOp[] {
  const { ops, rebuilt } = parseMigrationMutations(migrationFile, sqlText)
  return prior ? [...ops, ...expandRebuiltDropCols(migrationFile, rebuilt, prior)] : ops
}
function extractSchemaTables(schemaFiles: readonly ScanSourceOverride[]): SchemaTableDef[] {
  const tables: SchemaTableDef[] = []
  for (const item of schemaFiles) {
    const file = toPosix(item.file)
    const sf = ts.createSourceFile(file, item.source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    walkAst(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return
      const init = unwrap(node.initializer)
      const callee = ts.isCallExpression(init) ? unwrap(init.expression) : null
      const isTbl = callee && ((ts.isIdentifier(callee) && callee.text === "sqliteTable")
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === "sqliteTable"))
      const sqlTable = isTbl && ts.isCallExpression(init) ? strLit(init.arguments[0]) : null
      const colsArg = sqlTable && ts.isCallExpression(init) && init.arguments[1] ? unwrap(init.arguments[1]) : null
      if (!sqlTable || !colsArg || !ts.isObjectLiteralExpression(colsArg)) return
      const columns = colsArg.properties.flatMap((prop) => {
        const pName = ts.isPropertyAssignment(prop) ? propName(prop.name) : undefined
        if (!pName || !ts.isPropertyAssignment(prop)) return []
        let cur: ts.Expression = unwrap(prop.initializer)
        while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(unwrap(cur.expression))) {
          cur = unwrap((unwrap(cur.expression) as ts.PropertyAccessExpression).expression)
        }
        const sqlColumn = (ts.isCallExpression(cur) ? strLit(cur.arguments[0]) : null) ?? pName
        return [{ drizzleProperty: pName, sqlColumn, line: lineOf(sf, prop.name) }]
      })
      tables.push({ sqlTable, drizzleTable: node.name.text, file, line: lineOf(sf, init), columns })
    })
  }
  return tables
}
const loadSchemas = (root: string, ref: string | "HEAD") => ref === "HEAD"
  ? walkRepoFiles(root, [SCHEMA_DIR], (rel) => isSchemaCandidate(rel))
  : readGitFilesBatch(root, ref, listGitTree(root, ref, SCHEMA_DIR).filter(isSchemaCandidate))
function loadSources(root: string, ref: string | "HEAD", terms: readonly string[]): ScanSourceOverride[] {
  if (ref === "HEAD") return walkRepoFiles(root, DEPRECATED_COLUMN_SCAN_ROOTS, (rel) => isProdSource(rel))
  const uniq = [...new Set(terms.filter(Boolean))]
  if (uniq.length === 0) return []
  let matched: string[] = []
  try {
    const args = ["grep", "-I", "-l", "-F", "-i", ...uniq.flatMap((t) => ["-e", t]), ref, "--"]
    matched = runGit(root, [...args, ...DEPRECATED_COLUMN_SCAN_ROOTS]).split(/\r?\n/)
      .map((l) => (l.includes(":") ? l.slice(l.indexOf(":") + 1) : l).trim())
      .filter((rel) => Boolean(rel) && isProdSource(rel)).sort(compareCodePoint)
  } catch (err) {
    if ((err as { status?: number }).status !== 1) throw err
  }
  return readGitFilesBatch(root, ref, matched)
}

function scanTableRefs(snap: CodeSnapshot, op: DestructiveOp, drizzleTable: string): Violation[] {
  const out: Violation[] = []
  const tblRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(op.table)}(?![A-Za-z0-9_])`, "i")
  for (const item of snap.sourceFiles) {
    const file = toPosix(item.file)
    if (PURE_SCHEMA_RE.test(file) || (!item.source.includes(drizzleTable) && !tblRe.test(item.source))) continue
    const sf = ts.createSourceFile(file, item.source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const ns = new Set<string>()
    const idents = new Set<string>([drizzleTable])
    const seen = new Set<number>()
    const hit = (node: ts.Node, reason: string) => {
      const line = lineOf(sf, node)
      if (!seen.has(line)) {
        seen.add(line)
        out.push({
          kind: "query-or-sql-table-reference", targetRef: snap.ref,
          migrationFile: op.migrationFile, file, line, target: op.table, reason,
        })
      }
    }
    const checkSql = (node: ts.Node, text: string, needHint: boolean) => {
      const cleaned = splitSql(text).join(";")
      if ((!needHint || SQL_STATEMENT_HINT_RE.test(cleaned)) && tblRe.test(cleaned)) {
        hit(node, `Raw SQL references "${op.table}" in ${snap.ref}`)
      }
    }
    walkAst(sf, (node) => {
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
        const b = node.importClause?.namedBindings
        if (b && ts.isNamespaceImport(b)) ns.add(b.name.text)
        else if (b && ts.isNamedImports(b)) {
          for (const el of b.elements) {
            if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === drizzleTable) {
              idents.add(el.name.text)
              hit(el, `Imports "${drizzleTable}" (${op.table}) in ${snap.ref}`)
            }
          }
        }
      } else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)
        && (node.propertyName ? propName(node.propertyName) : node.name.text) === drizzleTable) {
        idents.add(node.name.text)
        hit(node, `Destructures "${drizzleTable}" (${op.table}) in ${snap.ref}`)
      } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const m = memberAccess(node)
        if (m && m.prop === drizzleTable) {
          const base = unwrap(m.obj)
          if (ts.isIdentifier(base) && ns.has(base.text)) hit(node, `References "${base.text}.${drizzleTable}"`)
        }
      } else if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression), arg0 = node.arguments[0] ? unwrap(node.arguments[0]) : null
        const m = ts.isIdentifier(callee) ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
        if (m && TABLE_QUERY_METHODS.has(m) && arg0 && ts.isIdentifier(arg0) && idents.has(arg0.text)) {
          hit(arg0, `Queries "${drizzleTable}" (${op.table}) in ${snap.ref}`)
        }
        if (ts.isPropertyAccessExpression(callee) && arg0) {
          const recv = unwrap(callee.expression), isRaw = callee.name.text === "raw" && isSqlTag(recv)
          const isPrep = (callee.name.text === "prepare" || callee.name.text === "exec")
            && !ts.isRegularExpressionLiteral(recv)
          const s = (isRaw || isPrep) ? resolveStaticSqlExpr(arg0) : null
          if (s) checkSql(arg0, s, !isRaw)
        }
      } else if (ts.isTaggedTemplateExpression(node) && isSqlTag(node.tag)) {
        checkSql(node, resolveStaticSqlExpr(node.template) ?? extractTemplateText(node.template), false)
      }
    })
  }
  return out
}
function auditSnapshot(
  root: string, snap: CodeSnapshot, ops: readonly DestructiveOp[], lookup: ReadonlyMap<string, SchemaTableDef>,
): Violation[] {
  const out: Violation[] = [], manifest: DeprecatedColumnEntry[] = [], opByKey = new Map<string, DestructiveOp>()
  const snapBySql = new Map(extractSchemaTables(snap.schemaFiles).map((t) => [t.sqlTable.toLowerCase(), t]))
  const push = (kind: ViolationKind, mig: string, file: string, line: number, target: string, reason: string) =>
    out.push({ kind, targetRef: snap.ref, migrationFile: mig, file, line, target, reason })
  for (const op of ops) {
    const key = op.table.toLowerCase(), snapTbl = snapBySql.get(key), known = snapTbl ?? lookup.get(key)
    const drizzleTable = known?.drizzleTable ?? snakeToCamel(op.table)
    if (op.kind === "drop_column" || op.kind === "rename_column") {
      const col = op.column!, snapCol = snapTbl?.columns.find((c) => c.sqlColumn.toLowerCase() === col.toLowerCase())
      if (snapTbl && snapCol) {
        push("schema-column-still-defined", op.migrationFile, snapTbl.file, snapCol.line, `${op.table}.${col}`,
          `${op.migrationFile} (${op.kind}) removes ${op.table}.${col}, still in ${snap.ref} ${snapTbl.file}`)
      }
      const mk = `${op.table}.${col}`
      if (!opByKey.has(mk)) {
        opByKey.set(mk, op)
        manifest.push({
          table: op.table, drizzleTable, column: col,
          drizzleProperty: known?.columns.find((c) => c.sqlColumn.toLowerCase() === col.toLowerCase())?.drizzleProperty
            ?? snakeToCamel(col),
          replacement: op.newColumn ? `${op.table}.${op.newColumn}` : "(removed)",
          mode: "zero-refs", allowedWriteFiles: [],
        })
      }
    } else {
      if (snapTbl) {
        push("schema-table-still-defined", op.migrationFile, snapTbl.file, snapTbl.line, op.table,
          `${op.migrationFile} (${op.kind}) removes ${op.table}, still in ${snap.ref} ${snapTbl.file}`)
      }
      out.push(...scanTableRefs(snap, op, drizzleTable))
    }
  }
  if (manifest.length > 0) {
    const nonSchema = snap.sourceFiles.filter((f) => !PURE_SCHEMA_RE.test(toPosix(f.file)))
    for (const v of scanDeprecatedColumnViolations(root, manifest, nonSchema)) {
      const op = opByKey.get(`${v.table}.${v.deprecatedColumn}`)!
      push("query-or-sql-column-reference", op.migrationFile, v.file, v.line, `${v.table}.${v.deprecatedColumn}`,
        `${op.migrationFile} (${op.kind}) conflicts with ${snap.ref} at ${v.file}:${v.line}: ${v.reason}`)
    }
  }
  return out
}
export function auditDestructiveMigrations(root: string, options: AuditOptions = {}) {
  const latestTag = options.latestTag !== undefined ? options.latestTag : discoverLatestReleaseTag(root)
  const fail = (kind: ViolationKind, targetRef: string, target: string, reason: string) => ({
    latestTag, checkedMigrations: [] as string[], destructiveOps: [] as DestructiveOp[],
    violations: [{ kind, targetRef, migrationFile: MIGRATIONS_DIR, file: MIGRATIONS_DIR, line: 1, target, reason }],
  })
  if (!latestTag) return fail("missing-release-tag", "<none>", "vYY.M.*", "No live vYY.M.* release tag found in git.")
  if ((!options.migrationsOverride || !options.latestTagSnapshotOverride) && !verifyGitRefTree(root, latestTag)) {
    return fail("unreadable-release-tag", latestTag, latestTag, `Release tag "${latestTag}" tree is unreadable.`)
  }
  const migrations = options.migrationsOverride ?? (() => {
    const tagFiles = listGitTree(root, latestTag, MIGRATIONS_DIR).filter((f) => f.endsWith(".sql"))
    const byFile = new Map(readGitFilesBatch(root, latestTag, tagFiles).map((f) => [f.file, f.source] as const))
    return walkRepoFiles(root, [MIGRATIONS_DIR], (_r, n) => n.endsWith(".sql"))
      .filter((f) => byFile.get(f.file) !== f.source).map((f) => ({ file: f.file, sql: f.source }))
  })()
  const checkedMigrations = migrations.map((m) => toPosix(m.file)).sort(compareCodePoint)
  const parsed = migrations.map((m) => ({ file: toPosix(m.file), ...parseMigrationMutations(toPosix(m.file), m.sql) }))
  const directOps = parsed.flatMap((p) => p.ops)
  if (directOps.length === 0 && !parsed.some((p) => p.rebuilt.size > 0)) {
    return { latestTag, checkedMigrations, destructiveOps: [] as DestructiveOp[], violations: [] as Violation[] }
  }
  const tagSchemas = options.latestTagSnapshotOverride?.schemaFiles ?? loadSchemas(root, latestTag)
  const headSchemas = options.headSnapshotOverride?.schemaFiles ?? loadSchemas(root, "HEAD")
  const tagTables = extractSchemaTables(tagSchemas)
  const tagLookup = new Map(tagTables.map((t) => [t.sqlTable.toLowerCase(), t]))
  const lookup = new Map<string, SchemaTableDef>()
  for (const t of [...extractSchemaTables(headSchemas), ...tagTables]) {
    const key = t.sqlTable.toLowerCase()
    const prev = lookup.get(key)
    const seen = new Set(t.columns.map((c) => c.sqlColumn.toLowerCase()))
    const cols = prev ? [...t.columns, ...prev.columns.filter((c) => !seen.has(c.sqlColumn.toLowerCase()))] : t.columns
    lookup.set(key, { ...t, columns: cols })
  }
  const destructiveOps = [...directOps, ...parsed.flatMap((p) => expandRebuiltDropCols(p.file, p.rebuilt, tagLookup))]
  if (destructiveOps.length === 0) {
    return { latestTag, checkedMigrations, destructiveOps, violations: [] as Violation[] }
  }
  const terms = destructiveOps.flatMap((op) => [
    op.table, lookup.get(op.table.toLowerCase())?.drizzleTable ?? snakeToCamel(op.table),
  ])
  const snap = (ref: string | "HEAD", ov: CodeSnapshot | undefined, schemas: readonly ScanSourceOverride[]) =>
    ov ?? { ref, schemaFiles: schemas, sourceFiles: loadSources(root, ref, terms) }
  const violations = [
    ...auditSnapshot(root, snap(latestTag, options.latestTagSnapshotOverride, tagSchemas), destructiveOps, lookup),
    ...auditSnapshot(root, snap("HEAD", options.headSnapshotOverride, headSchemas), destructiveOps, lookup),
  ]
  return { latestTag, checkedMigrations, destructiveOps, violations }
}
