import { readFileSync, readdirSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"

export type ActorEgressViolationKind =
  | "low-level-masking-helper"
  | "disallowed-owner-self-scope"
  | "raw-bot-identity-egress"
  | "unscoped-handle-lookup"

export interface ActorEgressViolation {
  kind: ActorEgressViolationKind
  file: string
  line: number
  symbol: string
  detail: string
}

const GATEWAY_FILES = new Set([
  "src/api/src/services/actor-egress.ts",
  "src/ws-do/src/ws-durable/ws-actor-egress.ts",
])

const OWNER_SELF_DEFINITION_FILES = new Set([
  "src/shared/src/community/actor-egress.ts",
  "src/shared/src/db/queries/community/user-profile.ts",
  "src/api/src/services/actor-egress.ts",
])

const LOW_LEVEL_MASKING_SYMBOLS = new Set([
  "pickMaskedBotStatus",
  "isHiddenServerBotRow",
  "resolveHiddenBotIds",
  "resolveHiddenBotIdsInServer",
  "resolveHiddenBotIdsForViewer",
  "resolveHiddenBotIdsByUserIds",
  "isBotHiddenForViewer",
  "hiddenBotIdsFromServerProfileRows",
  "projectActorFields",
  "projectCommunityUserFields",
  "resolveHiddenBotChannelKeys",
])

/**
 * Exact, justified policy-only allowlist (`file:symbol`) where low-level hidden
 * bot classification is required for permission math (NOT DTO serialization).
 */
const POLICY_ONLY_HELPER_ALLOWLIST = new Set([
  "src/api/src/routes/channels/access-and-pins.ts:isHiddenServerBotRow",
])

/**
 * Strict exact-file allowlist for `"owner_self"` scopes: ONLY the single
 * verified owner-only bot alert caller may opt in (zero prefix wildcards).
 */
const OWNER_SELF_ALLOWLIST_FILES = new Set([
  "src/ws-do/src/ws-durable/bot-error-alert.ts",
])

/**
 * Global `@handle#NNNN` lookup helpers that can resolve arbitrary users across
 * tenants; callers MUST be verified scoped gateways returning uniform errors.
 */
const UNSCOPED_HANDLE_LOOKUP_SYMBOLS = new Set([
  "getUsersByHandlesInternal",
  "getUserByNameAndDiscriminator",
  "getUserByNameCaseInsensitive",
])

const SCOPED_HANDLE_LOOKUP_ALLOWLIST_FILES = new Set([
  "src/api/src/routes/friends/mutations.ts",
  "src/api/src/routes/messages/mark-blocked-by.ts",
  "src/api/src/services/resolve-ref.ts",
])

/**
 * Cross-user endpoints residing inside owner-management directories that MUST
 * still be scanned for both `owner_self` and raw bot-identity egress.
 */
const CROSS_USER_SURFACE_EXCLUSIONS = new Set([
  "src/api/src/routes/bots/avatar.ts",
  "src/api/src/routes/bots/tasks.ts",
  "src/api/src/routes/bots/telemetry-and-notifications.ts",
])

/**
 * Owner-only management / auth / internal machine surfaces exempt from the
 * third-party actor egress serialization guard.
 */
const OWNER_ONLY_SURFACE_PREFIXES = [
  "src/api/src/routes/bots/",
  "src/api/src/routes/machines/",
  "src/api/src/routes/daemon/",
  "src/api/src/routes/work/",
  "src/api/src/routes/automation/",
  "src/api/src/middleware/",
  "src/api/src/services/billing/",
  "src/api/src/services/webhooks/",
] as const

const OWNER_ONLY_SURFACE_FILES = new Set([
  "src/api/src/routes/auth.ts",
  "src/api/src/routes/billing.ts",
  "src/api/src/routes/schedule.ts",
  "src/api/src/services/better-auth.ts",
  "src/api/src/services/machines-read.ts",
  "src/api/src/services/machine-disconnect.ts",
  "src/api/src/services/misc-domain.ts",
  "src/api/src/services/schedule.ts",
  "src/ws-do/src/routes/audit-broadcast.ts",
  "src/ws-do/src/routes/owner-schedule.ts",
  "src/ws-do/src/ws-durable/bot-error-alert.ts",
  "src/ws-do/src/ws-durable/machine-im.ts",
  "src/ws-do/src/ws-durable/machine-models.ts",
  "src/ws-do/src/ws-durable/machine-pii.ts",
  "src/ws-do/src/ws-durable/machine-telemetry.ts",
  "src/ws-do/src/ws-durable/machine-work.ts",
  "src/ws-do/src/ws-durable/machine-work-broadcast.ts",
  "src/ws-do/src/ws-durable/owned-bot-runtime.ts",
])

const OWNER_ONLY_SERVICE_FILE_PATTERNS = [
  /^src\/api\/src\/services\/(?:bot-|daemon-|automation-|work-thread)/,
  /^src\/ws-do\/src\/routes\/community-machine-/,
]

const SENSITIVE_EGRESS_KEYS = new Set([
  "isBot",
  "botOwnerId",
  "ownerUserId",
  "botRuntime",
  "cliType",
])

/**
 * Exact `file:property` allowlist for non-actor / non-bot-branch egress fields.
 * Keep at zero or minimal exact entries — zero wildcards.
 */
const RAW_EGRESS_PROPERTY_ALLOWLIST = new Set([
  "src/api/src/services/fanout.ts:ownerUserId", // human-only branch of `fanOutProfileUpdate` (bot branch delegates to `broadcastSplitBotProfileUpdate`)
])

const EGRESS_SINK_CALLEE_PATTERNS = [
  /^json$/, // c.json(...) / Response.json(...)
  /^writeCommunityContractJson$/,
  /^broadcastTo/,
  /^broadcastDeliveries/,
  /^fanOutTo/,
  /^fanOutProfileUpdate$/,
  /^fanOutStatusUpdate$/,
  /^fanOutIdentityUpdate$/,
  /^notifyUserDO$/,
  /^sendPresenceSnapshotFrame$/,
  /^sendWsFrame$/,
]

function toPosix(path: string): string {
  return path.split(sep).join("/")
}

function isProductionTsFile(relPath: string): boolean {
  return (
    relPath.endsWith(".ts")
    && !relPath.endsWith(".test.ts")
    && !relPath.endsWith(".d.ts")
    && !relPath.includes("/__mocks__/")
    && !relPath.includes("/test/")
    && !relPath.includes("/test-runtime/")
    && !relPath.endsWith("/test-harness.ts")
  )
}

function listProductionTsFiles(root: string, dir: string): string[] {
  const fullDir = resolve(root, dir)
  return readdirSync(fullDir, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = resolve(fullDir, entry.name)
      if (entry.isDirectory()) return listProductionTsFiles(root, relative(root, fullPath))
      const rel = toPosix(relative(root, fullPath))
      return isProductionTsFile(rel) ? [rel] : []
    })
    .sort()
}

function isOwnerSelfAllowed(file: string): boolean {
  return OWNER_SELF_DEFINITION_FILES.has(file) || OWNER_SELF_ALLOWLIST_FILES.has(file)
}

function isOwnerOnlySurface(file: string): boolean {
  if (CROSS_USER_SURFACE_EXCLUSIONS.has(file)) return false
  if (GATEWAY_FILES.has(file)) return true
  if (OWNER_ONLY_SURFACE_FILES.has(file)) return true
  if (OWNER_ONLY_SURFACE_PREFIXES.some((prefix) => file.startsWith(prefix))) return true
  return OWNER_ONLY_SERVICE_FILE_PATTERNS.some((pattern) => pattern.test(file))
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

function unwrapAssertion(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function stringLiteralValue(expr: ts.Expression): string | null {
  const unwrapped = unwrapAssertion(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return null
}

function calleeName(expr: ts.LeftHandSideExpression): string | null {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return null
}

function isEgressSinkCall(node: ts.CallExpression): boolean {
  const name = calleeName(node.expression)
  if (!name) return false
  if (name === "json") {
    if (!ts.isPropertyAccessExpression(node.expression)) return false
    const receiver = node.expression.expression
    if (ts.isIdentifier(receiver)) {
      return receiver.text === "c" || receiver.text === "Response"
    }
    return false
  }
  return EGRESS_SINK_CALLEE_PATTERNS.some((pattern) => pattern.test(name))
}

function lineNumber(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function scanSourceText(
  relPath: string,
  sourceText: string,
  options: { checkLowLevelHelpers: boolean; checkOwnerSelf: boolean; checkRawEgress: boolean },
): ActorEgressViolation[] {
  const sourceFile = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  )
  const violations: ActorEgressViolation[] = []

  const localVarInitializers = new Map<string, ts.Expression[]>()
  const collectLocalVars = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const existing = localVarInitializers.get(node.name.text)
      if (existing) existing.push(node.initializer)
      else localVarInitializers.set(node.name.text, [node.initializer])
    }
    ts.forEachChild(node, collectLocalVars)
  }
  collectLocalVars(sourceFile)

  const scannedVars = new Set<string>()
  const scanEgressExpr = (node: ts.Node) => {
    if (ts.isIdentifier(node)) {
      const inits = localVarInitializers.get(node.text)
      if (inits && !scannedVars.has(node.text)) {
        scannedVars.add(node.text)
        for (const init of inits) scanEgressExpr(init)
      }
      return
    }
    if (ts.isAwaitExpression(node)) {
      return
    }
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      // Descend into array/transform callbacks like `rows.map((r) => ({ isBot: r.isBot }))`
      // and schema `.parse({ ... })` wrappers, NOT arbitrary DB/helper input argument bags.
      if (name === "map" || name === "flatMap" || name === "parse") {
        for (const arg of node.arguments) scanEgressExpr(arg)
      }
      return
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (ts.isBlock(node.body)) {
        const visitReturns = (n: ts.Node) => {
          if (ts.isReturnStatement(n) && n.expression) {
            scanEgressExpr(n.expression)
            return
          }
          if (ts.isFunctionLike(n)) return
          ts.forEachChild(n, visitReturns)
        }
        visitReturns(node.body)
      } else {
        scanEgressExpr(node.body)
      }
      return
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) {
          const key = prop.name.text
          if (
            SENSITIVE_EGRESS_KEYS.has(key)
            && !RAW_EGRESS_PROPERTY_ALLOWLIST.has(`${relPath}:${key}`)
          ) {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: key,
              detail: `Raw "${key}" serialized in egress sink outside actor-egress gateway`,
            })
          }
          continue
        }
        if (ts.isPropertyAssignment(prop)) {
          const key = propertyNameText(prop.name)
          if (key === "kind" && stringLiteralValue(prop.initializer) === "bot") {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: 'kind: "bot"',
              detail: 'Raw `kind: "bot"` serialized in egress sink outside actor-egress gateway',
            })
          } else if (
            key
            && SENSITIVE_EGRESS_KEYS.has(key)
            && !RAW_EGRESS_PROPERTY_ALLOWLIST.has(`${relPath}:${key}`)
          ) {
            violations.push({
              kind: "raw-bot-identity-egress",
              file: relPath,
              line: lineNumber(sourceFile, prop),
              symbol: key,
              detail: `Raw "${key}" serialized in egress sink outside actor-egress gateway`,
            })
          }
          scanEgressExpr(prop.initializer)
          continue
        }
        if (ts.isSpreadAssignment(prop)) {
          scanEgressExpr(prop.expression)
        }
      }
      return
    }
    ts.forEachChild(node, scanEgressExpr)
  }

  const reportedHandleLookups = new Set<string>()
  const recordHandleLookupViolation = (node: ts.Node, symbol: string, detail: string) => {
    const line = lineNumber(sourceFile, node)
    const key = `${line}:${symbol}`
    if (reportedHandleLookups.has(key)) return
    reportedHandleLookups.add(key)
    violations.push({
      kind: "unscoped-handle-lookup",
      file: relPath,
      line,
      symbol,
      detail,
    })
  }

  const visit = (node: ts.Node) => {
    const checkHandleLookup = options.checkLowLevelHelpers && !SCOPED_HANDLE_LOOKUP_ALLOWLIST_FILES.has(relPath)
    const checkLowLevel = options.checkLowLevelHelpers && !GATEWAY_FILES.has(relPath)

    if (
      (checkHandleLookup || checkLowLevel)
      && ts.isImportDeclaration(node)
      && node.importClause?.namedBindings
      && ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const element of node.importClause.namedBindings.elements) {
        const importedName = element.propertyName?.text ?? element.name.text
        if (checkHandleLookup && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(importedName)) {
          recordHandleLookupViolation(
            element,
            importedName,
            `Global handle lookup "${importedName}" imported outside scoped handle gateways`,
          )
        }
        if (
          checkLowLevel
          && LOW_LEVEL_MASKING_SYMBOLS.has(importedName)
          && !POLICY_ONLY_HELPER_ALLOWLIST.has(`${relPath}:${importedName}`)
        ) {
          violations.push({
            kind: "low-level-masking-helper",
            file: relPath,
            line: lineNumber(sourceFile, element),
            symbol: importedName,
            detail: `Low-level masking helper "${importedName}" imported outside actor-egress gateway`,
          })
        }
      }
    }

    if (checkHandleLookup) {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node.expression)
        if (name && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(name)) {
          recordHandleLookupViolation(
            node,
            name,
            `Global handle lookup "${name}()" called outside scoped handle gateways`,
          )
        }
      } else if (ts.isPropertyAccessExpression(node) && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(node.name.text)) {
        recordHandleLookupViolation(
          node,
          node.name.text,
          `Global handle lookup "${node.name.text}" referenced outside scoped handle gateways`,
        )
      } else if (ts.isElementAccessExpression(node) && node.argumentExpression) {
        const key = stringLiteralValue(node.argumentExpression)
        if (key && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(key)) {
          recordHandleLookupViolation(
            node,
            key,
            `Global handle lookup "${key}" referenced outside scoped handle gateways`,
          )
        }
      } else if (ts.isBindingElement(node)) {
        const bound = node.propertyName
          ? propertyNameText(node.propertyName)
          : (ts.isIdentifier(node.name) ? node.name.text : null)
        if (bound && UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(bound)) {
          recordHandleLookupViolation(
            node,
            bound,
            `Global handle lookup "${bound}" destructured outside scoped handle gateways`,
          )
        }
      } else if (ts.isExportSpecifier(node)) {
        const exported = (node.propertyName ?? node.name).text
        if (UNSCOPED_HANDLE_LOOKUP_SYMBOLS.has(exported)) {
          recordHandleLookupViolation(
            node,
            exported,
            `Global handle lookup "${exported}" re-exported outside scoped handle gateways`,
          )
        }
      }
    }

    if (checkLowLevel && ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      if (
        name
        && LOW_LEVEL_MASKING_SYMBOLS.has(name)
        && !POLICY_ONLY_HELPER_ALLOWLIST.has(`${relPath}:${name}`)
      ) {
        violations.push({
          kind: "low-level-masking-helper",
          file: relPath,
          line: lineNumber(sourceFile, node),
          symbol: name,
          detail: `Low-level masking helper "${name}()" called outside actor-egress gateway`,
        })
      }
    }

    if (
      options.checkOwnerSelf
      && !isOwnerSelfAllowed(relPath)
      && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && node.text === "owner_self"
    ) {
      violations.push({
        kind: "disallowed-owner-self-scope",
        file: relPath,
        line: lineNumber(sourceFile, node),
        symbol: '"owner_self"',
        detail: 'Disallowed "owner_self" scope literal outside exact owner-only allowlist',
      })
    }

    if (options.checkRawEgress && !isOwnerOnlySurface(relPath)) {
      if (ts.isCallExpression(node) && isEgressSinkCall(node)) {
        for (const arg of node.arguments) {
          scanEgressExpr(arg)
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

export function scanActorEgressContracts(
  root: string,
  sourceOverride?: { file: string; source: string },
): ActorEgressViolation[] {
  if (sourceOverride) {
    const file = toPosix(sourceOverride.file)
    return scanSourceText(file, sourceOverride.source, {
      checkLowLevelHelpers: file.startsWith("src/api/src/") || file.startsWith("src/ws-do/src/"),
      checkOwnerSelf: true,
      checkRawEgress:
        file.startsWith("src/api/src/routes/")
        || file.startsWith("src/api/src/services/")
        || file.startsWith("src/ws-do/src/"),
    })
  }

  const violations: ActorEgressViolation[] = []
  const apiFiles = listProductionTsFiles(root, "src/api/src")
  const wsDoFiles = listProductionTsFiles(root, "src/ws-do/src")
  const sharedFiles = listProductionTsFiles(root, "src/shared/src")

  for (const file of [...apiFiles, ...wsDoFiles]) {
    const source = readFileSync(resolve(root, file), "utf8")
    violations.push(
      ...scanSourceText(file, source, {
        checkLowLevelHelpers: true,
        checkOwnerSelf: true,
        checkRawEgress:
          file.startsWith("src/api/src/routes/")
          || file.startsWith("src/api/src/services/")
          || file.startsWith("src/ws-do/src/"),
      }),
    )
  }

  for (const file of sharedFiles) {
    const source = readFileSync(resolve(root, file), "utf8")
    violations.push(
      ...scanSourceText(file, source, {
        checkLowLevelHelpers: false,
        checkOwnerSelf: true,
        checkRawEgress: false,
      }),
    )
  }

  return violations
}
