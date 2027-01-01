import { readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import ts from "typescript"
import { propName, strLit, toPosix, unwrap as unwrapExpr } from "./ast-scan-helpers"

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

function allowGroup(rationale: string, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.map((key) => [key, rationale]))
}

const RETIRED_MIGRATION_ONLY =
  "Retired legacy table in migrations only; zero Drizzle schema or runtime readers/writers."

export const INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST: Readonly<Record<string, string>> = {}

export const RETIRED_SQLITE_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  community_bot_approval_request: RETIRED_MIGRATION_ONLY,
}

export const INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  ...allowGroup("Human-only account, billing, auth, or UI preference metadata.", [
    "account.userId", "automation_access_code.owner_id", "billing_analytics_consent.user_id",
    "billing_purchase_delivery.user_id", "community_channel_pin.user_id", "community_push_device.user_id",
    "community_server.owner_id", "community_server_folder.user_id", "community_server_rail.user_id",
    "community_user_meme.owner_user_id", "community_user_spotlight_dismissal.user_id", "session.userId",
    "user_attribution.user_id", "user_billing.user_id", "user_product_plan.user_id",
  ]),
  ...allowGroup("Human owner column; bot rows cleaned via bot column in softDeleteBot.", [
    "community_agent_runner_key.user_id", "community_bot_im_reply_ref.owner_user_id",
    "community_bot_private_inbox.owner_user_id", "community_bot_task_event.owner_user_id",
    "community_bot_webhook.owner_user_id", "community_schedule_event.owner_user_id",
    "community_schedule_run.owner_user_id",
  ]),
  ...allowGroup("Human owner of machines, Pages, analytics, feedback, or approval cards.", [
    "community_bot_creation_request.owner_id", "community_bot_feedback.owner_id",
    "community_bot_trigger_request.owner_id", "community_funnel_analytics_event.owner_user_id",
    "community_machine.user_id", "community_machine_credential.user_id",
    "community_machine_token.user_id", "community_page.owner_user_id",
    "community_server_setup_request.owner_id", "community_user_feedback.user_id",
  ]),
  ...allowGroup("Historical actor preserved; ON DELETE SET NULL on hard delete.", [
    "community_category.creator_id", "community_channel.creator_id",
    "community_channel_member.added_by", "community_page.bot_id", "community_page_writer.granted_by",
    "community_pin.pinned_by", "community_server_ban.banned_by", "community_server_invite.created_by",
  ]),
  ...allowGroup("Historical DM approval card requester preserved in 1:1 DM; cleaned on message delete.", [
    "community_bot_creation_request.requester_id", "community_bot_trigger_request.requester_id",
    "community_server_setup_request.requester_id",
  ]),
  ...allowGroup("Historical bot audit/usage/feedback preserved; owner queries filter user.deleted_at IS NULL.", [
    "community_bot_activity_event.bot_id", "community_bot_daily_token_usage.bot_id",
    "community_bot_feedback.bot_id",
  ]),
  ...allowGroup("Historical channel/DM message authorship, mentions, or reactions preserved.", [
    "community_mention.user_id", "community_message.author_id", "community_reaction.user_id",
  ]),
  ...allowGroup(
    "Inert per-bot cursor/override/revision row after deleted_at and binding/membership cleanup; hard-delete cascades.",
    [
      "account_channel_cursor.account_id", "community_notification_setting.user_id",
      "community_read_state_revision.user_id",
    ],
  ),
  "community_friendship.needs_owner_approval":
    "Human owner approval column; bot friendships deleted via requester_id/addressee_id.",
  "community_question_todo.user_id":
    "Message-anchored decision card todos; human inbox filters live users; cleaned on message delete.",
  "community_schedule_run.bot_user_id":
    "Cascaded via event_id ON DELETE CASCADE from community_schedule_event (bot_user_id === created_by_user_id).",
  "community_server_ban.user_id": "Historical server ban audit record preserved; hard-delete cascades.",
  "user.ownerUserId": "Human owner FK on bot rows; bots cannot own other bots.",
}

export const RETIRED_SQLITE_BOT_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  ...allowGroup(RETIRED_MIGRATION_ONLY, [
    "community_bot_approval_request.bot_id", "community_bot_approval_request.requested_by_user_id",
    "community_bot_daily_activity.bot_id",
  ]),
  "community_dm_pin.user_id": "Retired legacy table folded into community_channel_pin; zero Drizzle schema/readers.",
  "product_analytics_event.actor_user_id": "Retired legacy table replaced by WAE analytics; zero Drizzle schema.",
}

export const INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST: Readonly<Record<string, string>> = {
  "account.accountId": "External Better-Auth OAuth provider account identifier, not an Alook user.id.",
  "community_diagnostic_report.agent_id":
    "Historical 7-day diagnostic bundle owned by owner_user_id; expires and cleaned on account deletion.",
  "community_diagnostic_report.owner_user_id": "Human owner of diagnostic report bundles.",
  "deviceCode.userId": "Human-only Better-Auth OAuth device-code flow.",
  "mobile_signin_handoff.user_id":
    "Human-only desktop-to-mobile QR/code sign-in handoff; bots are rejected by requireCookieHumanAuth.",
  "qr_signin_session.user_id":
    "Human-only mobile-to-desktop/web QR sign-in; bots/deleted users rejected by cookie auth and Better Auth.",
}

const DB_DIR_REL = "src/shared/src/db"
const MESSAGE_DELETE_REL = "src/shared/src/db/queries/community/message-delete.ts"
const BOT_QUERIES_REL = "src/shared/src/db/queries/community/bot.ts"
const MIGRATIONS_DIR_REL = "src/web/migrations"
const NON_FK_ACTOR_COL_RE =
  /^(?:user_?id|bot_?(?:user_?)?id|creator_?id|owner_?user_?id|owner_?id|agent_?id|target_?bot_?id|account_?id)$/i

function extractColumnSqlName(columnExpr: ts.Expression, fallbackProp: string): string {
  let cur: ts.Expression | undefined = unwrapExpr(columnExpr)
  while (cur && ts.isCallExpression(cur)) {
    const callee = unwrapExpr(cur.expression)
    if (ts.isIdentifier(callee)) return strLit(cur.arguments[0]) ?? fallbackProp
    if (!ts.isPropertyAccessExpression(callee)) break
    cur = unwrapExpr(callee.expression)
  }
  return fallbackProp
}

function findTableIdReference(
  columnExpr: ts.Expression,
  targetExportName: string,
  targetLocalNames: ReadonlySet<string>,
  namespaceAliases: ReadonlySet<string>,
): { onDelete: string | null } | null {
  let found: { onDelete: string | null } | null = null
  const matchesIdAccess = (rootNode: ts.Node): boolean => {
    let ok = false
    const walk = (n: ts.Node) => {
      if (ok) return
      if (ts.isPropertyAccessExpression(n) && n.name.text === "id") {
        const target = unwrapExpr(n.expression)
        const baseNs = ts.isPropertyAccessExpression(target) && target.name.text === targetExportName
          ? unwrapExpr(target.expression)
          : null
        if (
          (ts.isIdentifier(target) && targetLocalNames.has(target.text))
          || (baseNs && ts.isIdentifier(baseNs) && namespaceAliases.has(baseNs.text))
        ) {
          ok = true
          return
        }
      }
      ts.forEachChild(n, walk)
    }
    walk(rootNode)
    return ok
  }
  const visit = (node: ts.Node) => {
    if (found) return
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "references" && node.arguments[0] && matchesIdAccess(node.arguments[0])
    ) {
      let onDelete: string | null = null
      const opts = node.arguments[1] ? unwrapExpr(node.arguments[1]) : null
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const prop of opts.properties) {
          if (ts.isPropertyAssignment(prop) && propName(prop.name) === "onDelete") onDelete = strLit(prop.initializer)
        }
      }
      found = { onDelete }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(columnExpr)
  return found
}

function scanSchemaTablesAndForeignKeys(
  root: string,
  targetExportName: string,
  schemaOverrides?: ReadonlyArray<{ file: string; source: string }>,
) {
  const dbDir = resolve(root, DB_DIR_REL)
  const files = schemaOverrides
    ? [...schemaOverrides]
    : readdirSync(dbDir)
        .filter((name) => name === "schema.ts" || name.endsWith("-schema.ts"))
        .sort()
        .map((name) => {
          const full = resolve(dbDir, name)
          return { file: toPosix(relative(root, full)), source: readFileSync(full, "utf8") }
        })

  const exportToSqlTable = new Map<string, string>()
  const exportColumnToSql = new Map<string, Map<string, string>>()
  const foreignKeys: SchemaMessageFk[] = []
  const targetStub = new Map([[targetExportName, targetExportName]])

  for (const entry of files) {
    const sf = ts.createSourceFile(entry.file, entry.source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const { localExportByIdent, namespaceAliases } = collectModuleImports(entry.file, sf, targetStub)
    const targetLocalNames = new Set(localExportByIdent.keys())
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === targetExportName) targetLocalNames.add(targetExportName)
      }
    }
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
        const init = unwrapExpr(decl.initializer)
        if (!ts.isCallExpression(init)) continue
        const callee = unwrapExpr(init.expression)
        const isTable = (ts.isIdentifier(callee) && callee.text === "sqliteTable")
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === "sqliteTable")
        const sqlTable = isTable ? strLit(init.arguments[0]) : null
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
          if (ref) foreignKeys.push({ exportName, sqlTable, column: sqlCol, onDelete: ref.onDelete, file: entry.file })
        }
      }
    }
  }
  foreignKeys.sort((a, b) => a.sqlTable.localeCompare(b.sqlTable) || a.column.localeCompare(b.column))
  return { exportToSqlTable, exportColumnToSql, foreignKeys }
}

type ScannedSchemaMetadata = ReturnType<typeof scanSchemaTablesAndForeignKeys>

interface ParsedModuleImports {
  localExportByIdent: Map<string, string>
  namespaceAliases: Set<string>
  importedFunctions: Map<string, { targetFile: string; importedName: string }>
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
    const specStr = strLit(stmt.moduleSpecifier)
    const targetFile = specStr?.startsWith(".")
      ? (() => {
          const base = toPosix(resolve("/", dirname(relFile), specStr)).slice(1)
          return base.endsWith(".ts") ? base : `${base}.ts`
        })()
      : null
    const bindings = stmt.importClause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) namespaceAliases.add(bindings.name.text)
    else if (bindings && ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue
        const imported = (spec.propertyName ?? spec.name).text
        if (exportToSqlTable.has(imported)) localExportByIdent.set(spec.name.text, imported)
        else if (targetFile) importedFunctions.set(spec.name.text, { targetFile, importedName: imported })
      }
    }
  }
  return { localExportByIdent, namespaceAliases, importedFunctions }
}

function resolveExportName(
  expr: ts.Expression | undefined,
  imports: ParsedModuleImports,
  exportToSqlTable: ReadonlyMap<string, string>,
): string | null {
  if (!expr) return null
  const u = unwrapExpr(expr)
  if (ts.isIdentifier(u)) return imports.localExportByIdent.get(u.text) ?? null
  if (ts.isPropertyAccessExpression(u)) {
    const base = unwrapExpr(u.expression)
    if (ts.isIdentifier(base) && imports.namespaceAliases.has(base.text)) {
      return exportToSqlTable.has(u.name.text) ? u.name.text : null
    }
  }
  return null
}

function exprUsesIdent(node: ts.Node, names: ReadonlySet<string>): boolean {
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

function findCallableByName(
  sf: ts.SourceFile,
  fnName: string,
): { params: readonly ts.ParameterDeclaration[]; body: ts.ConciseBody } | null {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) {
      return { params: stmt.parameters, body: stmt.body }
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || decl.name.text !== fnName || !decl.initializer) continue
        const init = unwrapExpr(decl.initializer)
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          return { params: init.parameters, body: init.body }
        }
      }
    }
  }
  return null
}

function collectScopeBindings(
  scopeNode: ts.Node,
  descendIntoFunctions: boolean,
  botIdVars: Set<string>,
): Map<string, ts.Expression[]> {
  const varInits = new Map<string, ts.Expression[]>()
  const visit = (node: ts.Node) => {
    if (!descendIntoFunctions && node !== scopeNode && ts.isFunctionLike(node)) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const list = varInits.get(node.name.text)
      if (list) list.push(node.initializer)
      else varInits.set(node.name.text, [node.initializer])

      const init = unwrapExpr(node.initializer)
      if (ts.isCallExpression(init)) {
        const callee = unwrapExpr(init.expression)
        if (
          ts.isIdentifier(callee)
          && callee.text === "selectOwnerScopedBotIds"
          && init.arguments[1]
          && exprUsesIdent(init.arguments[1], botIdVars)
        ) {
          botIdVars.add(node.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(scopeNode)
  return varInits
}

function extractDirectStatementKeys(
  expr: ts.Expression,
  imports: ParsedModuleImports,
  schema: ScannedSchemaMetadata,
  mode: "message" | "bot",
  botIdVars: ReadonlySet<string>,
): string[] {
  let targetTable: string | null = null
  const whereArgs: ts.Expression[] = []
  let cur: ts.Expression | undefined = unwrapExpr(expr)
  while (cur && ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    const method = cur.expression.name.text
    if (method === "where" && cur.arguments[0]) whereArgs.push(cur.arguments[0])
    else if (
      (method === "delete" || (mode === "bot" && method === "update"))
      && cur.arguments[0]
    ) {
      const expName = resolveExportName(cur.arguments[0], imports, schema.exportToSqlTable)
      if (expName) targetTable = schema.exportToSqlTable.get(expName) ?? null
    }
    cur = unwrapExpr(cur.expression.expression)
  }
  if (!targetTable) return []
  if (mode === "message") return [targetTable]

  const handled = new Set<string>()
  const inspectPredicate = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression)
      const fnName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text : null
      if ((fnName === "eq" || fnName === "inArray") && node.arguments.length >= 2) {
        const lhs = unwrapExpr(node.arguments[0]!)
        const expName = ts.isPropertyAccessExpression(lhs)
          ? resolveExportName(lhs.expression, imports, schema.exportToSqlTable)
          : null
        const sqlTable = expName ? schema.exportToSqlTable.get(expName) : null
        const sqlCol = expName && ts.isPropertyAccessExpression(lhs)
          ? schema.exportColumnToSql.get(expName)?.get(lhs.name.text)
          : null
        if (sqlTable === targetTable && sqlCol && exprUsesIdent(node.arguments[1]!, botIdVars)) {
          handled.add(`${sqlTable}.${sqlCol}`)
        }
      } else if (
        fnName === "ownerBotWhere"
        && targetTable === "user"
        && node.arguments[0]
        && exprUsesIdent(node.arguments[0], botIdVars)
      ) {
        handled.add("user.id")
      }
    }
    ts.forEachChild(node, inspectPredicate)
  }
  for (const arg of whereArgs) inspectPredicate(arg)
  return [...handled]
}

function scanBatchedSoftDeleteTargets(params: {
  root: string
  entryRelFile: string
  entryFnName: string | null
  mode: "message" | "bot"
  schema: ScannedSchemaMetadata
  sourceOverrides?: Readonly<Record<string, string>>
}): string[] {
  const { root, entryRelFile, entryFnName, mode, schema, sourceOverrides } = params
  const loadSf = (relFile: string): ts.SourceFile | null => {
    let source: string
    if (sourceOverrides && Object.hasOwn(sourceOverrides, relFile)) {
      source = sourceOverrides[relFile]!
    } else {
      try {
        source = readFileSync(resolve(root, relFile), "utf8")
      } catch {
        return null
      }
    }
    return ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  }

  const entrySf = loadSf(entryRelFile)
  if (!entrySf) return []
  const entryCallable = entryFnName ? findCallableByName(entrySf, entryFnName) : null
  if (entryFnName && !entryCallable) return []

  const handled = new Set<string>()
  const visitedHelpers = new Set<string>()

  const inspectBuilder = (relFile: string, fnName: string, argBotIdPositions: ReadonlySet<number>) => {
    const visitKey = `${relFile}:${fnName}:${[...argBotIdPositions].sort().join(",")}`
    if (visitedHelpers.has(visitKey)) return
    visitedHelpers.add(visitKey)
    const sf = loadSf(relFile)
    const callable = sf ? findCallableByName(sf, fnName) : null
    if (!sf || !callable) return

    const imports = collectModuleImports(relFile, sf, schema.exportToSqlTable)
    const botIdVars = new Set<string>()
    callable.params.forEach((param, idx) => {
      if (argBotIdPositions.has(idx) && ts.isIdentifier(param.name)) botIdVars.add(param.name.text)
    })
    const varInits = collectScopeBindings(callable.body, false, botIdVars)
    if (!ts.isBlock(callable.body)) {
      walkExpr(callable.body, relFile, imports, varInits, botIdVars, new Set())
      return
    }
    const visitReturn = (node: ts.Node) => {
      if (node !== callable.body && ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) {
        walkExpr(node.expression, relFile, imports, varInits, botIdVars, new Set())
        return
      }
      ts.forEachChild(node, visitReturn)
    }
    visitReturn(callable.body)
  }

  const walkExpr = (
    expr: ts.Expression,
    relFile: string,
    imports: ParsedModuleImports,
    varInits: ReadonlyMap<string, readonly ts.Expression[]>,
    botIdVars: ReadonlySet<string>,
    seenVars: Set<string>,
  ) => {
    const u = unwrapExpr(expr)
    if (ts.isIdentifier(u)) {
      if (seenVars.has(u.text)) return
      seenVars.add(u.text)
      for (const init of varInits.get(u.text) ?? []) {
        walkExpr(init, relFile, imports, varInits, botIdVars, seenVars)
      }
      return
    }
    if (ts.isArrayLiteralExpression(u)) {
      for (const el of u.elements) {
        walkExpr(ts.isSpreadElement(el) ? el.expression : el, relFile, imports, varInits, botIdVars, seenVars)
      }
      return
    }
    if (ts.isConditionalExpression(u)) {
      walkExpr(u.whenTrue, relFile, imports, varInits, botIdVars, seenVars)
      walkExpr(u.whenFalse, relFile, imports, varInits, botIdVars, seenVars)
      return
    }

    const direct = extractDirectStatementKeys(u, imports, schema, mode, botIdVars)
    if (direct.length > 0) {
      for (const key of direct) handled.add(key)
      return
    }
    if (mode === "bot" && ts.isCallExpression(u)) {
      const callee = unwrapExpr(u.expression)
      if (!ts.isIdentifier(callee)) return
      const argBotPositions = new Set<number>()
      u.arguments.forEach((arg, idx) => {
        if (exprUsesIdent(arg, botIdVars)) argBotPositions.add(idx)
      })
      const target = imports.importedFunctions.get(callee.text)
        ?? { targetFile: relFile, importedName: callee.text }
      inspectBuilder(target.targetFile, target.importedName, argBotPositions)
    }
  }

  const entryImports = collectModuleImports(entryRelFile, entrySf, schema.exportToSqlTable)
  const rootNode: ts.Node = entryCallable ? entryCallable.body : entrySf
  const entryBotIdVars = new Set<string>()
  const botIdParam = entryCallable?.params[1]
  if (botIdParam && ts.isIdentifier(botIdParam.name)) entryBotIdVars.add(botIdParam.name.text)
  const entryVarInits = collectScopeBindings(rootNode, !entryCallable, entryBotIdVars)

  const visitBatch = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "batch"
      && node.arguments[0]
    ) {
      walkExpr(node.arguments[0], entryRelFile, entryImports, entryVarInits, entryBotIdVars, new Set())
    }
    ts.forEachChild(node, visitBatch)
  }
  visitBatch(rootNode)
  return [...handled].sort()
}

function collectMigratedSqliteForeignKeys(
  root: string,
  targetTable: string,
): { foreignKeys: MigratedSqliteMessageFk[]; nonFkActorColumns: NonFkActorColumn[] } {
  const migrationsDir = resolve(root, MIGRATIONS_DIR_REL)
  const db = new DatabaseSync(":memory:")
  try {
    db.exec("PRAGMA foreign_keys = ON")
    for (const file of readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort()) {
      db.exec(readFileSync(resolve(migrationsDir, file), "utf8"))
    }
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
    const results: MigratedSqliteMessageFk[] = []
    const fkKeys = new Set<string>()
    for (const { name } of tables) {
      const fks = db.prepare(`PRAGMA foreign_key_list("${name}")`).all() as Array<{
        table: string; from: string; to: string; on_delete: string
      }>
      for (const fk of fks) {
        if (fk.table !== targetTable || fk.to !== "id") continue
        fkKeys.add(`${name}.${fk.from}`)
        const planDetails = (
          db.prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM "${name}" WHERE "${fk.from}" = ?`).all("probe_id") as Array<{
            detail: string
          }>
        ).map((row) => row.detail)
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
        const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; notnull: number }>
        for (const col of cols) {
          if (!fkKeys.has(`${name}.${col.name}`) && NON_FK_ACTOR_COL_RE.test(col.name)) {
            nonFkActorColumns.push({ sqlTable: name, column: col.name, notNull: col.notnull === 1 })
          }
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

function auditAllowlist(
  allowlist: Readonly<Record<string, string>>,
  validKeys: ReadonlySet<string>,
  disallowedKeys: ReadonlySet<string>,
  msg: { emptyPrefix: string; allowlistName: string; missingDetail: string; disallowedDetail: string },
): string[] {
  const violations: string[] = []
  for (const [key, rationale] of Object.entries(allowlist)) {
    if (!rationale.trim()) violations.push(`${msg.emptyPrefix} "${key}" must include a non-empty rationale.`)
    if (!validKeys.has(key)) violations.push(`Stale ${msg.allowlistName} entry "${key}": ${msg.missingDetail}.`)
    else if (disallowedKeys.has(key)) {
      violations.push(`Stale ${msg.allowlistName} entry "${key}": ${msg.disallowedDetail}.`)
    }
  }
  return violations
}

function collectFkAuditViolations(params: {
  schemaForeignKeys: readonly SchemaMessageFk[]
  migratedForeignKeys: readonly MigratedSqliteMessageFk[]
  handledSet: ReadonlySet<string>
  intentionalAllowlist: Readonly<Record<string, string>>
  retiredSqliteAllowlist: Readonly<Record<string, string>>
  skipMigrations: boolean
  keyOf: (fk: { sqlTable: string; column: string }) => string
  labels: {
    opName: string; targetDesc: string; unitLabel: string
    intentionalName: string; retiredName: string; handledVerb: string
  }
}): string[] {
  const { schemaForeignKeys, migratedForeignKeys, handledSet, intentionalAllowlist } = params
  const { retiredSqliteAllowlist, skipMigrations, keyOf, labels } = params
  const schemaKeySet = new Set(schemaForeignKeys.map(keyOf))
  const migratedKeySet = new Set(migratedForeignKeys.map(keyOf))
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
    if (!skipMigrations && !migratedKeySet.has(key)) {
      violations.push(
        `Schema/migration drift: "${fullCol}" declares a FK to ${labels.targetDesc} `
          + `in ${fk.file} but is missing from migrated SQLite.`,
      )
    }
  }

  violations.push(
    ...auditAllowlist(intentionalAllowlist, schemaKeySet, handledSet, {
      emptyPrefix: "Allowlist entry",
      allowlistName: labels.intentionalName,
      missingDetail: `${labels.unitLabel} has no Drizzle FK to ${labels.targetDesc}`,
      disallowedDetail: `${labels.unitLabel} is actively ${labels.handledVerb} in ${labels.opName}`,
    }),
  )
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

  violations.push(
    ...auditAllowlist(retiredSqliteAllowlist, migratedKeySet, schemaKeySet, {
      emptyPrefix: "Retired allowlist entry",
      allowlistName: labels.retiredName,
      missingDetail: `${labels.unitLabel} no longer has a SQLite FK to ${labels.targetDesc}`,
      disallowedDetail: `${labels.unitLabel} is present in Drizzle schema and must be handled directly`,
    }),
  )
  return violations
}

export function auditSoftDeleteMessageForeignKeys(
  root: string,
  options?: SoftDeleteFkAuditOptions,
): SoftDeleteFkAuditResult {
  const schema = scanSchemaTablesAndForeignKeys(root, "communityMessage", options?.schemaOverrides)
  const handledTables = scanBatchedSoftDeleteTargets({
    root,
    entryRelFile: MESSAGE_DELETE_REL,
    entryFnName: null,
    mode: "message",
    schema,
    ...(options?.messageDeleteSourceOverride
      ? { sourceOverrides: { [MESSAGE_DELETE_REL]: options.messageDeleteSourceOverride } }
      : {}),
  })
  const skipMigrations = Boolean(options?.skipMigrations)
  const migratedForeignKeys = skipMigrations
    ? []
    : collectMigratedSqliteForeignKeys(root, "community_message").foreignKeys
  const violations = collectFkAuditViolations({
    schemaForeignKeys: schema.foreignKeys,
    migratedForeignKeys,
    handledSet: new Set(handledTables),
    intentionalAllowlist: options?.intentionalAllowlist ?? INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST,
    retiredSqliteAllowlist: options?.retiredSqliteAllowlist ?? RETIRED_SQLITE_FK_ALLOWLIST,
    skipMigrations,
    keyOf: (fk) => fk.sqlTable,
    labels: {
      opName: "softDeleteMessage", targetDesc: "community_message.id", unitLabel: "table",
      intentionalName: "INTENTIONAL_SOFT_DELETE_FK_ALLOWLIST",
      retiredName: "RETIRED_SQLITE_FK_ALLOWLIST", handledVerb: "deleted",
    },
  })
  return { schemaForeignKeys: schema.foreignKeys, migratedForeignKeys, handledTables, violations }
}

export function auditSoftDeleteBotForeignKeys(
  root: string,
  options?: SoftDeleteBotFkAuditOptions,
): SoftDeleteBotFkAuditResult {
  const schema = scanSchemaTablesAndForeignKeys(root, "user", options?.schemaOverrides)
  const handledColumns = scanBatchedSoftDeleteTargets({
    root,
    entryRelFile: BOT_QUERIES_REL,
    entryFnName: "softDeleteBot",
    mode: "bot",
    schema,
    sourceOverrides: options?.botSourceOverrides,
  })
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
      opName: "softDeleteBot", targetDesc: "user.id", unitLabel: "column",
      intentionalName: "INTENTIONAL_SOFT_DELETE_BOT_FK_ALLOWLIST",
      retiredName: "RETIRED_SQLITE_BOT_FK_ALLOWLIST", handledVerb: "cleaned",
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
    violations.push(
      ...auditAllowlist(nonFkAllowlist, nonFkKeySet, handledSet, {
        emptyPrefix: "Non-FK allowlist entry",
        allowlistName: "INTENTIONAL_SOFT_DELETE_BOT_NON_FK_ALLOWLIST",
        missingDetail: "column is no longer a non-FK actor column in migrated SQLite",
        disallowedDetail: "column is actively cleaned in softDeleteBot",
      }),
    )
  }

  return {
    schemaForeignKeys: schema.foreignKeys,
    migratedForeignKeys: migrated.foreignKeys,
    handledColumns,
    nonFkActorColumns: migrated.nonFkActorColumns,
    violations,
  }
}
