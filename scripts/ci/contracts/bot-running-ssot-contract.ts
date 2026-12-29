import ts from "typescript"
import {
  compareCodePoint,
  enclosingFn,
  isProductionSourcePath,
  lineOf,
  memberAccess,
  propName,
  scriptKindFor,
  strLit,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export type BotRunningSsotAllowlistEntry = {
  readonly file: string
  readonly fn: string
  readonly maxCount: number
  readonly reason: string
}

/**
 * Minimal explicit allowlist for direct `OwnedBotRuntimeEntry.state` reads in
 * `src/web/src`. Every other site must derive aggregate bot running status via
 * `deriveBotRuntimeState` (or `runtimeSuppressesBotActivity`) so working
 * parallel clones are never dropped when the main session is idle.
 */
export const BOT_RUNNING_SSOT_ALLOWLIST: readonly BotRunningSsotAllowlistEntry[] = [
  {
    file: "src/web/src/lib/community/bots/bot-activity-status.ts",
    fn: "deriveBotRuntimeState",
    maxCount: 1,
    reason:
      "SSOT aggregate derivation: combines mainWorking with hasWorkingOwnedBotClone "
      + "and scopes canStop to main session only.",
  },
  {
    file: "src/web/src/lib/community/bots/bot-activity-status.ts",
    fn: "runtimeSuppressesBotActivity",
    maxCount: 1,
    reason:
      "Paired SSOT suppression helper: checks entry.state === 'idle' only together "
      + "with !hasWorkingOwnedBotClone.",
  },
  {
    file: "src/web/src/lib/community/rail/active-sessions-model.ts",
    fn: "buildActiveSessionsSnapshot",
    maxCount: 1,
    reason:
      "Active Sessions Combo Live counter counts the main session (+1) separately "
      + "from individual working clone tasks.",
  },
  {
    file: "src/web/src/components/community/social/profile-card.tsx",
    fn: "ProfileCardContent",
    maxCount: 1,
    reason:
      "Clears interruptPending once main session is no longer working, because "
      + "agent:interrupt stops only the main session while clones may keep running.",
  },
] as const

const EQUALITY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
])

const RUNTIME_SOURCE_CALLS = new Set(["useCanonicalOwnedBotRuntime"])
const RUNTIME_TYPE_NAME = "OwnedBotRuntimeEntry"
const RUNTIME_MAP_PROP = "botRuntimeById"

export type BotRunningSsotSite = {
  file: string
  line: number
  fn: string
  snippet: string
}

const isWebProductionTsFile = (rel: string): boolean =>
  rel.startsWith("src/web/src/")
  && /\.(?:ts|tsx)$/.test(rel)
  && isProductionSourcePath(rel)

function typeNodeReferencesOwnedRuntime(node: ts.TypeNode | undefined): boolean {
  if (!node) return false
  let found = false
  const walk = (cur: ts.Node) => {
    if (found) return
    if (ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName)) {
      if (cur.typeName.text === RUNTIME_TYPE_NAME) {
        found = true
        return
      }
    }
    ts.forEachChild(cur, walk)
  }
  walk(node)
  return found
}

function isRuntimeMapLookup(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const callee = unwrap(u.expression)
    if (ts.isIdentifier(callee) && RUNTIME_SOURCE_CALLS.has(callee.text)) return true
    const m = memberAccess(callee)
    if (m && (m.prop === "get" || m.prop === "values")) {
      const recv = unwrap(m.obj)
      if (ts.isIdentifier(recv) && recv.text === RUNTIME_MAP_PROP) return true
      const rm = memberAccess(recv)
      if (rm?.prop === RUNTIME_MAP_PROP) return true
    }
  }
  return false
}

function isOwnedRuntimeExpr(
  expr: ts.Expression,
  runtimeVars: ReadonlySet<string>,
): boolean {
  const u = unwrap(expr)
  if (ts.isIdentifier(u)) return runtimeVars.has(u.text)
  if (isRuntimeMapLookup(u)) return true
  if (ts.isConditionalExpression(u)) {
    return isOwnedRuntimeExpr(u.whenTrue, runtimeVars)
      || isOwnedRuntimeExpr(u.whenFalse, runtimeVars)
  }
  if (ts.isBinaryExpression(u)) {
    return isOwnedRuntimeExpr(u.left, runtimeVars)
      || isOwnedRuntimeExpr(u.right, runtimeVars)
  }
  return false
}

function collectRuntimeBindings(sf: ts.SourceFile): {
  runtimeVars: Set<string>
  stateAliasVars: Set<string>
  ownedStateAliasVars: Set<string>
} {
  const runtimeVars = new Set<string>()
  const stateAliasVars = new Set<string>()
  const ownedStateAliasVars = new Set<string>()

  const recordObjectDestructure = (
    pattern: ts.ObjectBindingPattern,
    fromOwnedRuntime: boolean,
  ) => {
    for (const el of pattern.elements) {
      if (!ts.isIdentifier(el.name)) continue
      const key = el.propertyName ? propName(el.propertyName) : el.name.text
      if (key === "state") {
        stateAliasVars.add(el.name.text)
        if (fromOwnedRuntime) ownedStateAliasVars.add(el.name.text)
      }
      if (key === "entry" && fromOwnedRuntime) {
        runtimeVars.add(el.name.text)
      }
    }
  }

  const recordArrayDestructure = (
    pattern: ts.ArrayBindingPattern,
    init: ts.Expression,
  ) => {
    const u = unwrap(init)
    if (!ts.isCallExpression(u)) return
    const firstEl = pattern.elements[0]
    if (!firstEl || ts.isOmittedExpression(firstEl) || !ts.isIdentifier(firstEl.name)) return
    const sourceText = u.getText(sf)
    if (sourceText.includes(`${RUNTIME_MAP_PROP}.get(`)) {
      runtimeVars.add(firstEl.name.text)
    }
  }

  const collect = (node: ts.Node) => {
    if (ts.isParameter(node)) {
      const isOwned = typeNodeReferencesOwnedRuntime(node.type)
      if (ts.isIdentifier(node.name) && isOwned) {
        runtimeVars.add(node.name.text)
      } else if (ts.isObjectBindingPattern(node.name) && isOwned) {
        recordObjectDestructure(node.name, true)
      }
    } else if (ts.isVariableDeclaration(node)) {
      const typedOwned = typeNodeReferencesOwnedRuntime(node.type)
      const init = node.initializer ? unwrap(node.initializer) : null
      const initOwned = Boolean(init && isOwnedRuntimeExpr(init, runtimeVars))
      const fromOwned = typedOwned || initOwned

      if (ts.isIdentifier(node.name)) {
        if (fromOwned) runtimeVars.add(node.name.text)
        if (init) {
          const m = memberAccess(init)
          if (m?.prop === "state") {
            stateAliasVars.add(node.name.text)
            if (isOwnedRuntimeExpr(m.obj, runtimeVars)) {
              ownedStateAliasVars.add(node.name.text)
            }
          }
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        const initFromOwned = fromOwned
          || Boolean(init && isRuntimeMapLookup(init))
        if (initFromOwned || init) {
          recordObjectDestructure(node.name, initFromOwned)
        }
      } else if (ts.isArrayBindingPattern(node.name) && init) {
        recordArrayDestructure(node.name, init)
      }
    }
    ts.forEachChild(node, collect)
  }

  for (let pass = 0; pass < 3; pass += 1) {
    const before = runtimeVars.size + stateAliasVars.size + ownedStateAliasVars.size
    ts.forEachChild(sf, collect)
    if (runtimeVars.size + stateAliasVars.size + ownedStateAliasVars.size === before) break
  }

  return { runtimeVars, stateAliasVars, ownedStateAliasVars }
}

function classifyStateExpr(
  expr: ts.Expression,
  bindings: {
    runtimeVars: ReadonlySet<string>
    stateAliasVars: ReadonlySet<string>
    ownedStateAliasVars: ReadonlySet<string>
  },
): "owned" | "generic" | null {
  const u = unwrap(expr)
  const m = memberAccess(u)
  if (m?.prop === "state") {
    return isOwnedRuntimeExpr(m.obj, bindings.runtimeVars) ? "owned" : "generic"
  }
  if (ts.isIdentifier(u)) {
    if (bindings.ownedStateAliasVars.has(u.text)) return "owned"
    if (bindings.stateAliasVars.has(u.text)) return "generic"
  }
  return null
}

function isForbiddenLiteralForKind(
  literal: string | null,
  kind: "owned" | "generic",
): boolean {
  if (literal === "working") return true
  if (literal === "idle" && kind === "owned") return true
  return false
}

function extractLiteralSetValues(expr: ts.Expression): string[] {
  const u = unwrap(expr)
  if (ts.isArrayLiteralExpression(u)) {
    return u.elements
      .map((el) => (ts.isSpreadElement(el) ? null : strLit(el)))
      .filter((v): v is string => v !== null)
  }
  if (
    ts.isNewExpression(u)
    && ts.isIdentifier(u.expression)
    && u.expression.text === "Set"
    && u.arguments?.[0]
  ) {
    return extractLiteralSetValues(u.arguments[0])
  }
  return []
}

export function scanFileDirectBotRuntimeStateChecks(
  file: string,
  source: string,
): BotRunningSsotSite[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(file),
  )
  const bindings = collectRuntimeBindings(sf)
  const sites: BotRunningSsotSite[] = []
  const recordedNodes = new Set<number>()

  const record = (node: ts.Node) => {
    const start = node.getStart(sf)
    if (recordedNodes.has(start)) return
    recordedNodes.add(start)
    sites.push({
      file,
      line: lineOf(sf, node),
      fn: enclosingFn(node),
      snippet: node.getText(sf).replace(/\s+/g, " ").trim(),
    })
  }

  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
      const leftKind = classifyStateExpr(node.left, bindings)
      const rightLit = strLit(node.right)
      if (leftKind && isForbiddenLiteralForKind(rightLit, leftKind)) {
        record(node)
      }
      const rightKind = classifyStateExpr(node.right, bindings)
      const leftLit = strLit(node.left)
      if (rightKind && isForbiddenLiteralForKind(leftLit, rightKind)) {
        record(node)
      }
    } else if (ts.isSwitchStatement(node)) {
      const kind = classifyStateExpr(node.expression, bindings)
      if (kind) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause)) {
            const lit = strLit(clause.expression)
            if (isForbiddenLiteralForKind(lit, kind)) {
              record(clause)
            }
          }
        }
      }
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const m = memberAccess(node.expression)
      if (m && (m.prop === "includes" || m.prop === "has")) {
        const argKind = classifyStateExpr(node.arguments[0]!, bindings)
        if (argKind) {
          const values = extractLiteralSetValues(m.obj)
          if (values.some((v) => isForbiddenLiteralForKind(v, argKind))) {
            record(node)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  ts.forEachChild(sf, visit)
  return sites
}

export function validateBotRunningSsotContract(
  rootDir: string,
  filesOverride?: Readonly<Record<string, string>>,
): {
  scannedFileCount: number
  observedAllowlisted: Array<{ file: string; fn: string; count: number }>
  violations: string[]
} {
  const entries = filesOverride
    ? Object.entries(filesOverride).map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, ["src/web/src"], isWebProductionTsFile)

  const allowlistByKey = new Map<string, BotRunningSsotAllowlistEntry>(
    BOT_RUNNING_SSOT_ALLOWLIST.map((entry) => [`${entry.file}::${entry.fn}`, entry]),
  )
  const observedCounts = new Map<string, number>()
  const violations: string[] = []

  for (const { file, source } of entries) {
    if (!isWebProductionTsFile(file)) continue
    for (const site of scanFileDirectBotRuntimeStateChecks(file, source)) {
      const key = `${site.file}::${site.fn}`
      const allowed = allowlistByKey.get(key)
      if (!allowed) {
        violations.push(
          `${site.file}:${site.line} (${site.fn}): direct bot runtime state check `
          + `"${site.snippet}" bypasses deriveBotRuntimeState SSOT`,
        )
        continue
      }
      const nextCount = (observedCounts.get(key) ?? 0) + 1
      observedCounts.set(key, nextCount)
      if (nextCount > allowed.maxCount) {
        violations.push(
          `${site.file}:${site.line} (${site.fn}): allowlisted count exceeded `
          + `(${nextCount} > ${allowed.maxCount}) for "${site.snippet}"`,
        )
      }
    }
  }

  if (!filesOverride) {
    for (const entry of BOT_RUNNING_SSOT_ALLOWLIST) {
      const key = `${entry.file}::${entry.fn}`
      const observed = observedCounts.get(key) ?? 0
      if (observed < entry.maxCount) {
        violations.push(
          `${entry.file} (${entry.fn}): stale allowlist entry `
          + `(observed ${observed} < maxCount ${entry.maxCount}) — tighten allowlist`,
        )
      }
    }
  }

  const observedAllowlisted = [...observedCounts.entries()]
    .map(([key, count]) => {
      const [file, fn] = key.split("::")
      return { file: file!, fn: fn!, count }
    })
    .sort((a, b) => compareCodePoint(`${a.file}::${a.fn}`, `${b.file}::${b.fn}`))

  return {
    scannedFileCount: entries.length,
    observedAllowlisted,
    violations: violations.sort(compareCodePoint),
  }
}
