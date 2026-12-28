import { readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import ts from "typescript"
import { propName, toPosix, unwrap as unwrapExpr } from "./ast-scan-helpers"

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

export interface NonFkActorColumn {
  sqlTable: string
  column: string
  notNull: boolean
}

export interface SoftDeleteBotFkAuditOptions {
  schemaOverrides?: ReadonlyArray<{ file: string; source: string }>
  botSourceOverrides?: Readonly<Record<string, string>>
  intentionalAllowlist?: Readonly<Record<string, string>>
  retiredSqliteAllowlist?: Readonly<Record<string, string>>
  nonFkAllowlist?: Readonly<Record<string, string>>
  skipMigrations?: boolean
}

export interface SoftDeleteBotFkAuditResult {
  schemaForeignKeys: SchemaMessageFk[]
  migratedForeignKeys: MigratedSqliteMessageFk[]
  handledColumns: string[]
  nonFkActorColumns: NonFkActorColumn[]
  violations: string[]
}

// Active Drizzle schema tables with an intentional exemption from cleanup in
// `softDeleteMessage` (currently empty: all 13 live child tables are cleaned).
export const INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST: Readonly<Record<string, string>> = {}

const RETIRED_MIGRATION_ONLY =
  "Retired legacy table in migrations only; zero Drizzle schema or runtime readers/writers."
const HISTORICAL_SET_NULL =
  "Historical actor preserved; ON DELETE SET NULL on hard delete."
const DM_CARD_REQUESTER =
  "Historical DM approval card requester preserved in 1:1 DM; cleaned on message delete."
const OWNER_COL_CLEANED_BY_BOT =
  "Human owner column; bot rows cleaned via bot column in softDeleteBot."
const HUMAN_ONLY_ACCOUNT = "Human-only account/billing/UI metadata."

// Historical SQLite-only tables kept in migrations with no Drizzle schema or
// runtime readers/writers.
export const RETIRED_SQLITE_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  community_bot_approval_request: RETIRED_MIGRATION_ONLY,
}

// Active Drizzle schema `table.column` FKs referencing `user.id` intentionally
// not cleaned directly in `softDeleteBot`.
export const INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  "account.userId": HUMAN_ONLY_ACCOUNT,
  "account_channel_cursor.account_id":
    "Inert per-bot read cursors after deleted_at/binding cleanup; 1:1 DM preserved; hard-delete cascades.",
  "automation_access_code.owner_id": HUMAN_ONLY_ACCOUNT,
  "billing_analytics_consent.user_id": HUMAN_ONLY_ACCOUNT,
  "billing_purchase_delivery.user_id": HUMAN_ONLY_ACCOUNT,
  "community_agent_runner_key.user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_bot_activity_event.bot_id":
    "Historical rolling bot audit log preserved; owner queries filter user.deleted_at IS NULL.",
  "community_bot_creation_request.owner_id": "Human owner who approves bot creation cards.",
  "community_bot_creation_request.requester_id": DM_CARD_REQUESTER,
  "community_bot_daily_token_usage.bot_id":
    "Historical daily token usage preserved; owner queries filter user.deleted_at IS NULL.",
  "community_bot_feedback.bot_id": "Historical owner feedback about bot preserved on soft-delete.",
  "community_bot_feedback.owner_id": "Human owner who submitted bot feedback.",
  "community_bot_im_reply_ref.owner_user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_bot_private_inbox.owner_user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_bot_task_event.owner_user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_bot_trigger_request.owner_id": "Human owner who approves trigger cards.",
  "community_bot_trigger_request.requester_id":
    "Historical DM trigger card preserved; approval checks getBotOwnedBy (deleted_at IS NULL).",
  "community_bot_webhook.owner_user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_category.creator_id": HISTORICAL_SET_NULL,
  "community_channel.creator_id": HISTORICAL_SET_NULL,
  "community_channel_member.added_by": HISTORICAL_SET_NULL,
  "community_channel_pin.user_id": HUMAN_ONLY_ACCOUNT,
  "community_friendship.needs_owner_approval":
    "Human owner approval column; bot friendships deleted via requester_id/addressee_id.",
  "community_funnel_analytics_event.owner_user_id": "Human owner funnel analytics events.",
  "community_machine.user_id": "Human owner of connected machines.",
  "community_machine_credential.user_id": "Human owner of machine credentials.",
  "community_machine_token.user_id": "Human owner of machine auth tokens.",
  "community_mention.user_id": "Historical message @mentions preserved; cleaned on message delete.",
  "community_message.author_id": "Historical message authorship preserved in channels and preserved 1:1 DMs.",
  "community_notification_setting.user_id":
    "Inert per-bot overrides once deleted_at and bindings/memberships are cleared; hard-delete cascades.",
  "community_page.bot_id":
    "Historical creator bot attribution on owner-owned Pages preserved; ON DELETE SET NULL on hard delete.",
  "community_page.owner_user_id": "Human household owner of Alook Pages.",
  "community_pin.pinned_by": HISTORICAL_SET_NULL,
  "community_push_device.user_id": HUMAN_ONLY_ACCOUNT,
  "community_question_todo.user_id":
    "Message-anchored decision card todos; human inbox filters live users; cleaned on message delete.",
  "community_reaction.user_id": "Historical message reactions preserved.",
  "community_read_state_revision.user_id": HUMAN_ONLY_ACCOUNT,
  "community_schedule_event.owner_user_id": OWNER_COL_CLEANED_BY_BOT,
  "community_schedule_run.bot_user_id":
    "Cascaded via event_id ON DELETE CASCADE from community_schedule_event (bot_user_id === created_by_user_id).",
  "community_schedule_run.owner_user_id": "Human owner column; runs cascade on community_schedule_event delete.",
  "community_server.owner_id": "Human-only server ownership.",
  "community_server_ban.banned_by": HISTORICAL_SET_NULL,
  "community_server_ban.user_id": "Historical server ban audit record preserved; hard-delete cascades.",
  "community_server_folder.user_id": HUMAN_ONLY_ACCOUNT,
  "community_server_invite.created_by": HISTORICAL_SET_NULL,
  "community_server_rail.user_id": HUMAN_ONLY_ACCOUNT,
  "community_server_setup_request.owner_id": "Human owner who approves server setup cards.",
  "community_server_setup_request.requester_id": DM_CARD_REQUESTER,
  "community_user_meme.owner_user_id": HUMAN_ONLY_ACCOUNT,
  "session.userId": HUMAN_ONLY_ACCOUNT,
  "user.ownerUserId": "Human owner FK on bot rows; bots cannot own other bots.",
  "user_attribution.user_id": HUMAN_ONLY_ACCOUNT,
  "user_billing.user_id": HUMAN_ONLY_ACCOUNT,
  "user_product_plan.user_id": HUMAN_ONLY_ACCOUNT,
}

// Historical SQLite-only `table.column` FKs referencing `user.id` with zero
// Drizzle schema or runtime readers/writers.
export const RETIRED_SQLITE_BOT_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  "community_bot_approval_request.bot_id": RETIRED_MIGRATION_ONLY,
  "community_bot_approval_request.requested_by_user_id": RETIRED_MIGRATION_ONLY,
  "community_bot_daily_activity.bot_id": RETIRED_MIGRATION_ONLY,
  "community_dm_pin.user_id": "Retired legacy table folded into community_channel_pin; zero Drizzle schema/readers.",
  "product_analytics_event.actor_user_id": "Retired legacy table replaced by WAE analytics; zero Drizzle schema.",
}

// Non-FK actor/user/bot ID columns in migrated SQLite tables not cleaned directly
// in `softDeleteBot`.
export const INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  "account.accountId": "External Better-Auth OAuth provider account identifier, not an Alook user.id.",
  "community_diagnostic_report.agent_id":
    "Historical 7-day diagnostic bundle owned by owner_user_id; expires and cleaned on account deletion.",
  "community_diagnostic_report.owner_user_id": "Human owner of diagnostic report bundles.",
  "deviceCode.userId": "Human-only Better-Auth OAuth device-code flow.",
}

const DB_DIR_REL = "src/shared/src/db"
const MESSAGE_DELETE_REL = "src/shared/src/db/queries/community/message-delete.ts"
const BOT_QUERIES_REL = "src/shared/src/db/queries/community/bot.ts"
const MIGRATIONS_DIR_REL = "src/web/migrations"
const NON_FK_ACTOR_COL_RE =
  /^(?:user_?id|bot_?id|creator_?id|owner_?user_?id|owner_?id|agent_?id|target_?bot_?id|account_?id)$/i

function getStringLiteral(node: ts.Expression | undefined): string | null {
  if (!node) return null
  const unwrapped = unwrapExpr(node)
  return ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)
    ? unwrapped.text
    : null
}

function listSchemaFiles(root: string): Array<{ file: string; source: string }> {
  const dbDir = resolve(root, DB_DIR_REL)
  return readdirSync(dbDir)
    .filter((name) => name === "schema.ts" || name.endsWith("-schema.ts"))
    .sort()
    .map((name) => {
      const full = resolve(dbDir, name)
      return { file: toPosix(relative(root, full)), source: readFileSync(full, "utf8") }
    })
}

function isTargetTableIdAccess(
  node: ts.Node,
  targetExportName: string,
  targetLocalNames: ReadonlySet<string>,
  namespaceAliases: ReadonlySet<string>,
): boolean {
  let matched = false
  const visit = (current: ts.Node) => {
    if (matched) return
    if (ts.isPropertyAccessExpression(current) && current.name.text === "id") {
      const target = unwrapExpr(current.expression)
      if (ts.isIdentifier(target) && targetLocalNames.has(target.text)) {
        matched = true
        return
      }
      if (
        ts.isPropertyAccessExpression(target)
        && target.name.text === targetExportName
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
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === "onDelete") {
      return getStringLiteral(prop.initializer)
    }
  }
  return null
}

function findTableIdReference(
  columnExpr: ts.Expression,
  targetExportName: string,
  targetLocalNames: ReadonlySet<string>,
  namespaceAliases: ReadonlySet<string>,
): { onDelete: string | null } | null {
  let found: { onDelete: string | null } | null = null
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "references"
      && node.arguments[0]
      && isTargetTableIdAccess(node.arguments[0], targetExportName, targetLocalNames, namespaceAliases)
    ) {
      found = { onDelete: extractOnDeleteOption(node.arguments[1]) }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(columnExpr)
  return found
}

interface ScannedSchemaMetadata {
  exportToSqlTable: Map<string, string>
  exportColumnToSql: Map<string, Map<string, string>>
  foreignKeys: SchemaMessageFk[]
}

function scanSchemaTablesAndForeignKeys(
  root: string,
  targetExportName: string,
  schemaOverrides?: ReadonlyArray<{ file: string; source: string }>,
): ScannedSchemaMetadata {
  const files = schemaOverrides ? [...schemaOverrides] : listSchemaFiles(root)
  const exportToSqlTable = new Map<string, string>()
  const exportColumnToSql = new Map<string, Map<string, string>>()
  const foreignKeys: SchemaMessageFk[] = []

  for (const entry of files) {
    const sf = ts.createSourceFile(entry.file, entry.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const targetLocalNames = new Set<string>()
    const namespaceAliases = new Set<string>()

    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt)
        && stmt.importClause
        && stmt.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword
      ) {
        const bindings = stmt.importClause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) {
          namespaceAliases.add(bindings.name.text)
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const spec of bindings.elements) {
            if (spec.isTypeOnly) continue
            const imported = spec.propertyName ? spec.propertyName.text : spec.name.text
            if (imported === targetExportName) targetLocalNames.add(spec.name.text)
          }
        }
      }
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === targetExportName) {
            targetLocalNames.add(targetExportName)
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
        const colMap = new Map<string, string>()
        exportColumnToSql.set(exportName, colMap)

        const colsArg = init.arguments[1] ? unwrapExpr(init.arguments[1]) : null
        if (!colsArg || !ts.isObjectLiteralExpression(colsArg)) continue
        for (const prop of colsArg.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const colPropName = propName(prop.name)
          if (!colPropName) continue
          const sqlCol = extractColumnSqlName(prop.initializer, colPropName)
          colMap.set(colPropName, sqlCol)
          const ref = findTableIdReference(prop.initializer, targetExportName, targetLocalNames, namespaceAliases)
          if (!ref) continue
          foreignKeys.push({ exportName, sqlTable, column: sqlCol, onDelete: ref.onDelete, file: entry.file })
        }
      }
    }
  }

  foreignKeys.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
  return { exportToSqlTable, exportColumnToSql, foreignKeys }
}

interface ParsedModuleImports {
  localExportByIdent: Map<string, string>
  namespaceAliases: Set<string>
  importedFunctions: Map<string, { targetFile: string; importedName: string }>
}

function resolveRelativeTsModule(fromRelFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null
  const base = toPosix(resolve("/", dirname(fromRelFile), specifier)).slice(1)
  return base.endsWith(".ts") ? base : `${base}.ts`
}

function collectModuleImports(
  relFile: string,
  sf: ts.SourceFile,
  exportToSqlTable: ReadonlyMap<string, string>,
): ParsedModuleImports {
  const localExportByIdent = new Map<string, string>()
  const namespaceAliases = new Set<string>()
  const importedFunctions = new Map<string, { targetFile: string; importedName: string }>()

  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt)
      || !stmt.importClause
      || stmt.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword
    ) {
      continue
    }
    const specifier = getStringLiteral(stmt.moduleSpecifier)
    const targetFile = specifier ? resolveRelativeTsModule(relFile, specifier) : null
    const bindings = stmt.importClause.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) {
      namespaceAliases.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue
        const imported = spec.propertyName ? spec.propertyName.text : spec.name.text
        if (exportToSqlTable.has(imported)) {
          localExportByIdent.set(spec.name.text, imported)
        } else if (targetFile) {
          importedFunctions.set(spec.name.text, { targetFile, importedName: imported })
        }
      }
    }
  }

  return { localExportByIdent, namespaceAliases, importedFunctions }
}

function resolveExportNameFromExpr(
  expr: ts.Expression | undefined,
  imports: ParsedModuleImports,
  exportToSqlTable: ReadonlyMap<string, string>,
): string | null {
  if (!expr) return null
  const unwrapped = unwrapExpr(expr)
  if (ts.isIdentifier(unwrapped)) return imports.localExportByIdent.get(unwrapped.text) ?? null
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const base = unwrapExpr(unwrapped.expression)
    if (ts.isIdentifier(base) && imports.namespaceAliases.has(base.text)) {
      return exportToSqlTable.has(unwrapped.name.text) ? unwrapped.name.text : null
    }
  }
  return null
}

function scanSoftDeleteHandledTables(
  root: string,
  exportToSqlTable: ReadonlyMap<string, string>,
  sourceOverride?: string,
): string[] {
  const source = sourceOverride ?? readFileSync(resolve(root, MESSAGE_DELETE_REL), "utf8")
  const sf = ts.createSourceFile(MESSAGE_DELETE_REL, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const imports = collectModuleImports(MESSAGE_DELETE_REL, sf, exportToSqlTable)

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
        for (const t of varTables.get(unwrapped.text) ?? []) out.add(t)
      }
      return out
    }
    if (ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression)) {
      if (unwrapped.expression.name.text === "delete" && unwrapped.arguments[0]) {
        const expName = resolveExportNameFromExpr(unwrapped.arguments[0], imports, exportToSqlTable)
        const table = expName ? exportToSqlTable.get(expName) : null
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
    }
    return out
  }

  const varTables = new Map<string, Set<string>>()
  const batchedTables = new Set<string>()
  const collectDecls = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const tables = extractDeletedTablesFromExpr(node.initializer, varTables)
      if (tables.size > 0) varTables.set(node.name.text, tables)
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
      for (const t of extractDeletedTablesFromExpr(node.arguments[0], varTables)) batchedTables.add(t)
    }
    ts.forEachChild(node, collectBatches)
  }
  collectBatches(sf)

  return [...batchedTables].sort()
}

function collectMigratedSqliteForeignKeys(
  root: string,
  targetTable: string,
): { foreignKeys: MigratedSqliteMessageFk[]; nonFkActorColumns: NonFkActorColumn[] } {
  const migrationsDir = resolve(root, MIGRATIONS_DIR_REL)
  const files = readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("PRAGMA foreign_keys = ON")
    for (const file of files) db.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
    const results: MigratedSqliteMessageFk[] = []
    const fkKeys = new Set<string>()
    for (const { name } of tables) {
      const fks = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as Array<{
        table: string
        from: string
        to: string
        on_delete: string
      }>
      for (const fk of fks) {
        if (fk.table !== targetTable || fk.to !== "id") continue
        fkKeys.add(`${name}.${fk.from}`)
        const planRows = db
          .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM "${name}" WHERE "${fk.from}" = ?`)
          .all("probe_id") as Array<{ detail: string }>
        const planDetails = planRows.map((row) => row.detail)
        results.push({
          sqlTable: name,
          column: fk.from,
          onDelete: fk.on_delete.toLowerCase(),
          indexed: !planDetails.some((detail) => /\bSCAN\b/i.test(detail)),
          planDetails,
        })
      }
    }

    const nonFkActorColumns: NonFkActorColumn[] = []
    if (targetTable === "user") {
      for (const { name } of tables) {
        const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{
          name: string
          notnull: number
        }>
        for (const col of cols) {
          const key = `${name}.${col.name}`
          if (fkKeys.has(key) || !NON_FK_ACTOR_COL_RE.test(col.name)) continue
          nonFkActorColumns.push({ sqlTable: name, column: col.name, notNull: col.notnull === 1 })
        }
      }
    }

    results.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
    nonFkActorColumns.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
    return { foreignKeys: results, nonFkActorColumns }
  } finally {
    db.close()
  }
}

interface FkAuditLabels {
  opName: string
  targetDesc: string
  unitLabel: string
  intentionalName: string
  retiredName: string
  handledVerb: string
}

function collectFkAuditViolations(params: {
  schemaForeignKeys: readonly SchemaMessageFk[]
  migratedForeignKeys: readonly MigratedSqliteMessageFk[]
  handledSet: ReadonlySet<string>
  intentionalAllowlist: Readonly<Record<string, string>>
  retiredSqliteAllowlist: Readonly<Record<string, string>>
  skipMigrations: boolean
  keyOf: (fk: { sqlTable: string; column: string }) => string
  labels: FkAuditLabels
}): string[] {
  const { schemaForeignKeys, migratedForeignKeys, handledSet, intentionalAllowlist } = params
  const { retiredSqliteAllowlist, skipMigrations, keyOf, labels } = params
  const schemaKeySet = new Set(schemaForeignKeys.map(keyOf))
  const migratedByKey = new Map(migratedForeignKeys.map((fk) => [keyOf(fk), fk]))
  const violations: string[] = []

  for (const fk of schemaForeignKeys) {
    const key = keyOf(fk)
    const fullCol = `${fk.sqlTable}.${fk.column}`
    if (!handledSet.has(key) && !Object.hasOwn(intentionalAllowlist, key)) {
      violations.push(
        `Unhandled FK ${labels.unitLabel} "${fullCol}" -> ${labels.targetDesc} (${fk.file}): `
          + `add cleanup in ${labels.opName} db.batch(...) or register in ${labels.intentionalName}.`,
      )
    }
    if (!skipMigrations && !migratedByKey.has(key)) {
      violations.push(
        `Schema/migration drift: "${fullCol}" declares a FK to ${labels.targetDesc} `
          + `in ${fk.file} but is missing from migrated SQLite.`,
      )
    }
  }

  for (const [key, rationale] of Object.entries(intentionalAllowlist)) {
    if (!rationale.trim()) violations.push(`Allowlist entry "${key}" must include a non-empty rationale.`)
    if (!schemaKeySet.has(key)) {
      violations.push(
        `Stale ${labels.intentionalName} entry "${key}": `
          + `${labels.unitLabel} has no Drizzle FK to ${labels.targetDesc}.`,
      )
    } else if (handledSet.has(key)) {
      violations.push(
        `Stale ${labels.intentionalName} entry "${key}": `
          + `${labels.unitLabel} is actively ${labels.handledVerb} in ${labels.opName}.`,
      )
    }
  }

  if (skipMigrations) return violations

  for (const fk of migratedForeignKeys) {
    const key = keyOf(fk)
    const fullCol = `${fk.sqlTable}.${fk.column}`
    if (!schemaKeySet.has(key) && !Object.hasOwn(retiredSqliteAllowlist, key)) {
      violations.push(
        `Migrated SQLite ${labels.unitLabel} "${fullCol}" references ${labels.targetDesc} `
          + `without a Drizzle schema definition or ${labels.retiredName} entry.`,
      )
    }
    if (handledSet.has(key) && !fk.indexed) {
      violations.push(
        `Unindexed ${labels.opName} cleanup on "${fullCol}": `
          + `EXPLAIN QUERY PLAN returned [${fk.planDetails.join(" | ")}].`,
      )
    }
  }

  for (const [key, rationale] of Object.entries(retiredSqliteAllowlist)) {
    if (!rationale.trim()) violations.push(`Retired allowlist entry "${key}" must include a non-empty rationale.`)
    if (!migratedByKey.has(key)) {
      violations.push(
        `Stale ${labels.retiredName} entry "${key}": `
          + `${labels.unitLabel} no longer has a SQLite FK to ${labels.targetDesc}.`,
      )
    } else if (schemaKeySet.has(key)) {
      violations.push(
        `Stale ${labels.retiredName} entry "${key}": `
          + `${labels.unitLabel} is present in Drizzle schema and must be handled directly.`,
      )
    }
  }
  return violations
}

export function auditSoftDeleteMessageForeignKeys(
  root: string,
  options?: SoftDeleteFkAuditOptions,
): SoftDeleteFkAuditResult {
  const { exportToSqlTable, foreignKeys: schemaForeignKeys } = scanSchemaTablesAndForeignKeys(
    root,
    "communityMessage",
    options?.schemaOverrides,
  )
  const handledTables = scanSoftDeleteHandledTables(
    root,
    exportToSqlTable,
    options?.messageDeleteSourceOverride,
  )
  const migratedForeignKeys = options?.skipMigrations
    ? []
    : collectMigratedSqliteForeignKeys(root, "community_message").foreignKeys
  const violations = collectFkAuditViolations({
    schemaForeignKeys,
    migratedForeignKeys,
    handledSet: new Set(handledTables),
    intentionalAllowlist: options?.intentionalAllowlist ?? INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST,
    retiredSqliteAllowlist: options?.retiredSqliteAllowlist ?? RETIRED_SQLITE_FK_ALLOWLIST,
    skipMigrations: Boolean(options?.skipMigrations),
    keyOf: (fk) => fk.sqlTable,
    labels: {
      opName: "softDeleteMessage",
      targetDesc: "community_message.id",
      unitLabel: "table",
      intentionalName: "INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST",
      retiredName: "RETIRED_SQLITE_FK_ALLOWLIST",
      handledVerb: "deleted",
    },
  })
  return { schemaForeignKeys, migratedForeignKeys, handledTables, violations }
}

function resolveTableColumnKey(
  expr: ts.Expression | undefined,
  imports: ParsedModuleImports,
  schema: ScannedSchemaMetadata,
): { sqlTable: string; sqlCol: string } | null {
  if (!expr) return null
  const unwrapped = unwrapExpr(expr)
  if (!ts.isPropertyAccessExpression(unwrapped)) return null
  const exportName = resolveExportNameFromExpr(unwrapped.expression, imports, schema.exportToSqlTable)
  if (!exportName) return null
  const sqlTable = schema.exportToSqlTable.get(exportName)
  const sqlCol = schema.exportColumnToSql.get(exportName)?.get(unwrapped.name.text)
  return sqlTable && sqlCol ? { sqlTable, sqlCol } : null
}

function exprReferencesAnyIdentifier(node: ts.Node, names: ReadonlySet<string>): boolean {
  let matched = false
  const visit = (cur: ts.Node) => {
    if (matched) return
    if (ts.isIdentifier(cur) && names.has(cur.text)) {
      const p = cur.parent
      const isPropKey = p && (
        (ts.isPropertyAccessExpression(p) && p.name === cur)
        || (ts.isPropertyAssignment(p) && p.name === cur)
      )
      if (!isPropKey) {
        matched = true
        return
      }
    }
    ts.forEachChild(cur, visit)
  }
  visit(node)
  return matched
}

function extractBotStatementColumns(
  expr: ts.Expression,
  imports: ParsedModuleImports,
  schema: ScannedSchemaMetadata,
  botIdVars: ReadonlySet<string>,
): string[] {
  let targetTable: string | null = null
  const whereArgs: ts.Expression[] = []
  let cur: ts.Expression | undefined = unwrapExpr(expr)
  while (cur && ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const method = cur.expression.name.text
    if (method === "where" && cur.arguments[0]) {
      whereArgs.push(cur.arguments[0])
    } else if ((method === "delete" || method === "update") && cur.arguments[0]) {
      const exportName = resolveExportNameFromExpr(cur.arguments[0], imports, schema.exportToSqlTable)
      if (exportName) targetTable = schema.exportToSqlTable.get(exportName) ?? null
    }
    cur = unwrapExpr(cur.expression.expression)
  }
  if (!targetTable) return []

  const handled = new Set<string>()
  const inspectPredicate = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression)
      const fnName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
      if ((fnName === "eq" || fnName === "inArray") && node.arguments.length >= 2) {
        const col = resolveTableColumnKey(node.arguments[0], imports, schema)
        if (col && col.sqlTable === targetTable && exprReferencesAnyIdentifier(node.arguments[1]!, botIdVars)) {
          handled.add(`${col.sqlTable}.${col.sqlCol}`)
        }
      } else if (
        fnName === "ownerBotWhere"
        && targetTable === "user"
        && node.arguments[0]
        && exprReferencesAnyIdentifier(node.arguments[0], botIdVars)
      ) {
        handled.add("user.id")
      }
    }
    ts.forEachChild(node, inspectPredicate)
  }
  for (const arg of whereArgs) inspectPredicate(arg)
  return [...handled]
}

function findFunctionDecl(sf: ts.SourceFile, fnName: string): ts.FunctionDeclaration | null {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) return stmt
  }
  return null
}

function collectBotIdAliasVars(body: ts.Block, botIdVars: Set<string>): void {
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      if (ts.isCallExpression(init)) {
        const callee = unwrapExpr(init.expression)
        if (
          ts.isIdentifier(callee)
          && callee.text === "selectOwnerScopedBotIds"
          && init.arguments[1]
          && exprReferencesAnyIdentifier(init.arguments[1], botIdVars)
        ) {
          botIdVars.add(node.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
}

function scanSoftDeleteBotHandledColumns(
  root: string,
  schema: ScannedSchemaMetadata,
  botSourceOverrides?: Readonly<Record<string, string>>,
): string[] {
  const loadSourceFile = (relFile: string): ts.SourceFile | null => {
    let source: string
    if (botSourceOverrides && Object.hasOwn(botSourceOverrides, relFile)) {
      source = botSourceOverrides[relFile]!
    } else {
      try {
        source = readFileSync(resolve(root, relFile), "utf8")
      } catch {
        return null
      }
    }
    return ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  }

  const botSf = loadSourceFile(BOT_QUERIES_REL)
  const softDeleteFn = botSf ? findFunctionDecl(botSf, "softDeleteBot") : null
  if (!botSf || !softDeleteFn?.body) return []

  const botImports = collectModuleImports(BOT_QUERIES_REL, botSf, schema.exportToSqlTable)
  const handled = new Set<string>()
  const visitedHelpers = new Set<string>()

  const inspectBuilderFunction = (relFile: string, fnName: string, argBotIdPositions: ReadonlySet<number>) => {
    const visitKey = `${relFile}:${fnName}:${[...argBotIdPositions].sort().join(",")}`
    if (visitedHelpers.has(visitKey)) return
    visitedHelpers.add(visitKey)
    const sf = loadSourceFile(relFile)
    const fn = sf ? findFunctionDecl(sf, fnName) : null
    if (!sf || !fn?.body) return

    const imports = collectModuleImports(relFile, sf, schema.exportToSqlTable)
    const botIdVars = new Set<string>()
    fn.parameters.forEach((param, idx) => {
      if (argBotIdPositions.has(idx) && ts.isIdentifier(param.name)) botIdVars.add(param.name.text)
    })
    collectBotIdAliasVars(fn.body, botIdVars)
    const visitReturn = (node: ts.Node) => {
      if (ts.isFunctionLike(node) && node !== fn) return
      if (ts.isReturnStatement(node) && node.expression) {
        collectStatementsExpr(node.expression, relFile, imports, botIdVars)
        return
      }
      ts.forEachChild(node, visitReturn)
    }
    visitReturn(fn.body)
  }

  const collectStatementsExpr = (
    expr: ts.Expression,
    relFile: string,
    imports: ParsedModuleImports,
    botIdVars: ReadonlySet<string>,
  ) => {
    const unwrapped = unwrapExpr(expr)
    if (ts.isArrayLiteralExpression(unwrapped)) {
      for (const el of unwrapped.elements) {
        collectStatementsExpr(ts.isSpreadElement(el) ? el.expression : el, relFile, imports, botIdVars)
      }
      return
    }
    if (ts.isConditionalExpression(unwrapped)) {
      collectStatementsExpr(unwrapped.whenTrue, relFile, imports, botIdVars)
      collectStatementsExpr(unwrapped.whenFalse, relFile, imports, botIdVars)
      return
    }
    const directCols = extractBotStatementColumns(unwrapped, imports, schema, botIdVars)
    if (directCols.length > 0) {
      for (const col of directCols) handled.add(col)
      return
    }
    if (ts.isCallExpression(unwrapped)) {
      const callee = unwrapExpr(unwrapped.expression)
      if (!ts.isIdentifier(callee)) return
      const argBotPositions = new Set<number>()
      unwrapped.arguments.forEach((arg, idx) => {
        if (exprReferencesAnyIdentifier(arg, botIdVars)) argBotPositions.add(idx)
      })
      const target = imports.importedFunctions.get(callee.text)
        ?? { targetFile: relFile, importedName: callee.text }
      inspectBuilderFunction(target.targetFile, target.importedName, argBotPositions)
    }
  }

  const botIdVars = new Set<string>()
  const botIdParam = softDeleteFn.parameters[1]
  if (botIdParam && ts.isIdentifier(botIdParam.name)) botIdVars.add(botIdParam.name.text)
  collectBotIdAliasVars(softDeleteFn.body, botIdVars)

  const visitBatch = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "batch"
      && node.arguments[0]
    ) {
      collectStatementsExpr(node.arguments[0], BOT_QUERIES_REL, botImports, botIdVars)
    }
    ts.forEachChild(node, visitBatch)
  }
  visitBatch(softDeleteFn.body)

  return [...handled].sort()
}

export function auditSoftDeleteBotForeignKeys(
  root: string,
  options?: SoftDeleteBotFkAuditOptions,
): SoftDeleteBotFkAuditResult {
  const schema = scanSchemaTablesAndForeignKeys(root, "user", options?.schemaOverrides)
  const handledColumns = scanSoftDeleteBotHandledColumns(root, schema, options?.botSourceOverrides)
  const handledSet = new Set(handledColumns)
  const skipMigrations = Boolean(options?.skipMigrations)
  const migrated = skipMigrations
    ? { foreignKeys: [] as MigratedSqliteMessageFk[], nonFkActorColumns: [] as NonFkActorColumn[] }
    : collectMigratedSqliteForeignKeys(root, "user")

  const violations = collectFkAuditViolations({
    schemaForeignKeys: schema.foreignKeys,
    migratedForeignKeys: migrated.foreignKeys,
    handledSet,
    intentionalAllowlist: options?.intentionalAllowlist ?? INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST,
    retiredSqliteAllowlist: options?.retiredSqliteAllowlist ?? RETIRED_SQLITE_BOT_FK_ALLOWLIST,
    skipMigrations,
    keyOf: (fk) => `${fk.sqlTable}.${fk.column}`,
    labels: {
      opName: "softDeleteBot",
      targetDesc: "user.id",
      unitLabel: "column",
      intentionalName: "INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST",
      retiredName: "RETIRED_SQLITE_BOT_FK_ALLOWLIST",
      handledVerb: "cleaned",
    },
  })

  if (!skipMigrations) {
    const nonFkAllowlist = options?.nonFkAllowlist ?? INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST
    const nonFkKeySet = new Set(migrated.nonFkActorColumns.map((c) => `${c.sqlTable}.${c.column}`))
    for (const col of migrated.nonFkActorColumns) {
      const key = `${col.sqlTable}.${col.column}`
      if (!handledSet.has(key) && !Object.hasOwn(nonFkAllowlist, key)) {
        violations.push(
          `Unhandled non-FK actor column "${key}": clean in softDeleteBot or register in `
            + "INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST.",
        )
      }
    }
    for (const [key, rationale] of Object.entries(nonFkAllowlist)) {
      if (!rationale.trim()) violations.push(`Non-FK allowlist entry "${key}" must include a non-empty rationale.`)
      if (!nonFkKeySet.has(key)) {
        violations.push(
          `Stale INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST entry "${key}": `
            + "column is no longer a non-FK actor column in migrated SQLite.",
        )
      } else if (handledSet.has(key)) {
        violations.push(
          `Stale INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST entry "${key}": `
            + "column is actively cleaned in softDeleteBot.",
        )
      }
    }
  }

  return {
    schemaForeignKeys: schema.foreignKeys,
    migratedForeignKeys: migrated.foreignKeys,
    handledColumns,
    nonFkActorColumns: migrated.nonFkActorColumns,
    violations,
  }
}
