import ts from "typescript"
import {
  collectAssignedExprs, compareCodePoint, enclosingFn, findBindingPath, isIdent, isMemberExpr,
  isProductionSourcePath, lineOf, memberAccess, propName, resolveLexicalDecl, scriptKindFor,
  strLit, unwrap, walkRepoFiles,
} from "./ast-scan-helpers"

export type BotRunningSsotAllowlistEntry = {
  readonly file: string
  readonly fn: string
  readonly maxCount: number
  readonly reason: string
}

/**
 * Minimal allowlist for direct `OwnedBotRuntimeEntry.state` reads in `src/web/src`.
 * Every other site must derive aggregate running status via `deriveBotRuntimeState`
 * (or `runtimeSuppressesBotActivity`) so active parallel clones are never dropped.
 */
export const BOT_RUNNING_SSOT_ALLOWLIST: readonly BotRunningSsotAllowlistEntry[] = [
  {
    file: "src/web/src/lib/community/bots/bot-activity-status.ts",
    fn: "deriveBotRuntimeState",
    maxCount: 1,
    reason: "SSOT aggregate derivation combining mainWorking with hasWorkingOwnedBotClone (main-only canStop).",
  },
  {
    file: "src/web/src/lib/community/bots/bot-activity-status.ts",
    fn: "runtimeSuppressesBotActivity",
    maxCount: 1,
    reason: "Paired SSOT suppression helper pairing entry.state === 'idle' with !hasWorkingOwnedBotClone.",
  },
  {
    file: "src/web/src/lib/community/rail/active-sessions-model.ts",
    fn: "buildActiveSessionsSnapshot",
    maxCount: 1,
    reason: "Active Sessions Combo Live counter counts main (+1) separately from working clone tasks.",
  },
  {
    file: "src/web/src/components/community/social/profile-card.tsx",
    fn: "ProfileCardContent",
    maxCount: 1,
    reason: "Clears interruptPending once main stops working (agent:interrupt stops only main, not clones).",
  },
] as const

const EQUALITY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
])
const BRANCH_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken,
])
const ITER_METHODS = new Set(["forEach", "map", "filter", "some", "every", "find", "findIndex", "flatMap"])
const MAP_TYPES = new Set(["Map", "ReadonlyMap"])

export type BotRunningSsotSite = { file: string; line: number; fn: string; snippet: string }
type StateKind = "owned" | "generic" | null
type LexicalDecl = NonNullable<ReturnType<typeof resolveLexicalDecl>>

const isWebProdTs = (rel: string): boolean =>
  rel.startsWith("src/web/src/") && /\.(?:ts|tsx)$/.test(rel) && isProductionSourcePath(rel)
const mergeKind = (a: StateKind, b: StateKind): StateKind =>
  a === "owned" || b === "owned" ? "owned" : a ?? b
const isForbiddenLiteral = (lit: string, kind: Exclude<StateKind, null>): boolean =>
  lit === "working" || (lit === "idle" && kind === "owned")

function typeReferences(node: ts.TypeNode | undefined, target: string, insideMap = false): boolean {
  if (!node) return false
  let found = false
  const walk = (cur: ts.Node, inMap: boolean) => {
    if (found) return
    if (ts.isTypeReferenceNode(cur) && ts.isIdentifier(cur.typeName)) {
      if (cur.typeName.text === target && inMap === insideMap) {
        found = true
        return
      }
      if (MAP_TYPES.has(cur.typeName.text)) {
        cur.typeArguments?.forEach((arg) => walk(arg, true))
        return
      }
    }
    ts.forEachChild(cur, (child) => walk(child, inMap))
  }
  walk(node, false)
  return found
}

function expandBranches(expr: ts.Expression): ts.Expression[] {
  const u = unwrap(expr)
  if (ts.isConditionalExpression(u)) return [...expandBranches(u.whenTrue), ...expandBranches(u.whenFalse)]
  if (ts.isBinaryExpression(u) && BRANCH_OPS.has(u.operatorToken.kind)) {
    return [...expandBranches(u.left), ...expandBranches(u.right)]
  }
  return [u]
}

function selectorReturns(call: ts.CallExpression): ts.Expression[] {
  const arg = isIdent(call.expression, "useCommunityWsSelector")
    ? (call.arguments[1] ?? call.arguments[0])
    : undefined
  const fn = arg ? unwrap(arg) : null
  if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) return []
  if (!ts.isBlock(fn.body)) return [unwrap(fn.body)]
  const out: ts.Expression[] = []
  const walk = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n) && n.expression) out.push(unwrap(n.expression))
    ts.forEachChild(n, walk)
  }
  ts.forEachChild(fn.body, walk)
  return out
}

function tupleElementsAt(decl: ts.VariableDeclaration, name: string): ts.Expression[] {
  if (!ts.isArrayBindingPattern(decl.name) || !decl.initializer) return []
  const idx = decl.name.elements.findIndex(
    (el) => !ts.isOmittedExpression(el) && ts.isIdentifier(el.name) && el.name.text === name,
  )
  if (idx < 0) return []
  const init = unwrap(decl.initializer)
  const sources = ts.isCallExpression(init) ? selectorReturns(init) : [init]
  return sources.flatMap(expandBranches).flatMap((b) => {
    if (!ts.isArrayLiteralExpression(b) || idx >= b.elements.length) return []
    const el = b.elements[idx]!
    return ts.isSpreadElement(el) ? [] : [unwrap(el)]
  })
}

function withLexicalDecl<T>(
  id: ts.Identifier, tag: string, seen: Set<string>, empty: T, resolve: (decl: LexicalDecl) => T,
): T {
  const decl = resolveLexicalDecl(id, id.text)
  if (!decl) return empty
  const key = `${tag}:${("decl" in decl ? decl.decl : decl.node).pos}:${id.text}`
  if (seen.has(key)) return empty
  seen.add(key)
  return resolve(decl)
}

function assignedVarExprs(id: ts.Identifier, tag: string, seen: Set<string>): ts.Expression[] {
  return withLexicalDecl(id, tag, seen, [] as ts.Expression[], (decl) =>
    decl.kind !== "var" ? [] : collectAssignedExprs(id, id.text).flatMap((a) => (!a.propPath ? [a.expr] : [])),
  )
}

function isOwnedContainerExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) =>
    (ts.isCallExpression(u) && isIdent(u.expression, "useCanonicalOwnedBotRuntime"))
    || (ts.isIdentifier(u) && assignedVarExprs(u, "ctr", seen).some((e) => isOwnedContainerExpr(e, seen))),
  )
}

function isOwnedMapExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) => {
    if (memberAccess(u)?.prop === "botRuntimeById") return true
    if (ts.isCallExpression(u) && selectorReturns(u).some((r) => isOwnedMapExpr(r, seen))) return true
    if (!ts.isIdentifier(u)) return false
    if (u.text === "botRuntimeById") return true
    return withLexicalDecl(u, "map", seen, false, (decl) => {
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
        const p = decl.node.parameters.find((x) => ts.isIdentifier(x.name) && x.name.text === u.text)
        if (p && typeReferences(p.type, "OwnedBotRuntimeEntry", true)) return true
      } else if (decl.kind === "var" && (
        typeReferences(decl.decl.type, "OwnedBotRuntimeEntry", true)
        || tupleElementsAt(decl.decl, u.text).some((e) => isOwnedMapExpr(e, seen))
      )) return true
      return collectAssignedExprs(u, u.text).some((a) => !a.propPath && isOwnedMapExpr(a.expr, seen))
    })
  })
}

function isOwnedIterableExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) => {
    if (ts.isCallExpression(u)) {
      const m = memberAccess(u.expression)
      if (m?.prop === "values" && isOwnedMapExpr(m.obj, seen)) return true
      if (isMemberExpr(u.expression, "Array", "from") && u.arguments[0]) {
        return isOwnedIterableExpr(u.arguments[0], seen)
      }
    }
    if (ts.isArrayLiteralExpression(u)) {
      return u.elements.some((el) => ts.isSpreadElement(el) && isOwnedIterableExpr(el.expression, seen))
    }
    return ts.isIdentifier(u) && assignedVarExprs(u, "iter", seen).some((e) => isOwnedIterableExpr(e, seen))
  })
}

function isOwnedCallbackParam(fnNode: ts.Node, paramIndex: number, seen: Set<string>): boolean {
  if (paramIndex !== 0) return false
  let cur: ts.Node = fnNode
  while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent))) cur = cur.parent
  if (!cur.parent || !ts.isCallExpression(cur.parent) || cur.parent.arguments[0] !== cur) return false
  const m = memberAccess(cur.parent.expression)
  return Boolean(m && (
    (m.prop === "forEach" && isOwnedMapExpr(m.obj, seen))
    || (ITER_METHODS.has(m.prop) && isOwnedIterableExpr(m.obj, seen))
  ))
}

function isOwnedRuntimeExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) => {
    if (ts.isCallExpression(u)) {
      const m = memberAccess(u.expression)
      if (m?.prop === "get" && isOwnedMapExpr(m.obj, seen)) return true
      if (selectorReturns(u).some((r) => isOwnedRuntimeExpr(r, seen))) return true
    }
    const m = memberAccess(u)
    if (m?.prop === "entry" && isOwnedContainerExpr(m.obj, seen)) return true
    if (!ts.isIdentifier(u)) return false
    return withLexicalDecl(u, "rt", seen, false, (decl) => {
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
        const idx = decl.node.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === u.text)
        if (idx >= 0 && (
          typeReferences(decl.node.parameters[idx]!.type, "OwnedBotRuntimeEntry")
          || isOwnedCallbackParam(decl.node, idx, seen)
        )) return true
      } else if (decl.kind === "var" && (
        typeReferences(decl.decl.type, "OwnedBotRuntimeEntry")
        || (ts.isForOfStatement(decl.scope)
          && decl.decl.parent === decl.scope.initializer
          && isOwnedIterableExpr(decl.scope.expression, seen))
        || tupleElementsAt(decl.decl, u.text).some((e) => isOwnedRuntimeExpr(e, seen))
      )) return true
      return collectAssignedExprs(u, u.text).some((a) =>
        a.propPath
          ? a.propPath.length === 1 && a.propPath[0] === "entry" && isOwnedContainerExpr(a.expr, seen)
          : isOwnedRuntimeExpr(a.expr, seen),
      )
    })
  })
}

function classifyStateExpr(expr: ts.Expression, seen: Set<string>): StateKind {
  let result: StateKind = null
  for (const u of expandBranches(expr)) {
    const m = memberAccess(u)
    if (m?.prop === "state") {
      result = mergeKind(result, isOwnedRuntimeExpr(m.obj, seen) ? "owned" : "generic")
      continue
    }
    if (!ts.isIdentifier(u)) continue
    result = mergeKind(result, withLexicalDecl<StateKind>(u, "st", seen, null, (decl) => {
      let kind: StateKind = null
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
        const fnNode = decl.node
        fnNode.parameters.forEach((p, idx) => {
          if (ts.isIdentifier(p.name) && p.name.text === u.text) {
            if (typeReferences(p.type, "OwnedBotRuntimeState")) kind = mergeKind(kind, "owned")
            return
          }
          const path = findBindingPath(p.name, u.text)
          if (path?.at(-1) !== "state") return
          const owned = path.length === 1
            && (typeReferences(p.type, "OwnedBotRuntimeEntry") || isOwnedCallbackParam(fnNode, idx, seen))
          kind = mergeKind(kind, owned ? "owned" : "generic")
        })
      } else if (decl.kind === "var") {
        if (ts.isIdentifier(decl.decl.name) && typeReferences(decl.decl.type, "OwnedBotRuntimeState")) {
          kind = mergeKind(kind, "owned")
        }
        if (ts.isForOfStatement(decl.scope) && decl.decl.parent === decl.scope.initializer) {
          const path = findBindingPath(decl.decl.name, u.text)
          if (path?.at(-1) === "state") {
            const owned = path.length === 1 && isOwnedIterableExpr(decl.scope.expression, seen)
            kind = mergeKind(kind, owned ? "owned" : "generic")
          }
        }
      }
      for (const a of collectAssignedExprs(u, u.text)) {
        if (!a.propPath) {
          kind = mergeKind(kind, classifyStateExpr(a.expr, seen))
          continue
        }
        if (a.propPath.at(-1) !== "state") continue
        const owned = (a.propPath.length === 1 && isOwnedRuntimeExpr(a.expr, seen))
          || (a.propPath.length === 2 && a.propPath[0] === "entry" && isOwnedContainerExpr(a.expr, seen))
        kind = mergeKind(kind, owned ? "owned" : "generic")
      }
      return kind
    }))
  }
  return result
}

function resolveStrings(expr: ts.Expression, seen: Set<string>): string[] {
  return expandBranches(expr).flatMap((u) => {
    const lit = strLit(u)
    if (lit !== null) return [lit]
    const m = memberAccess(u)
    if (m && ts.isIdentifier(m.obj)) {
      return assignedVarExprs(m.obj, `obj:${m.prop}`, seen).flatMap((val) => {
        const obj = unwrap(val)
        return ts.isObjectLiteralExpression(obj)
          ? obj.properties.flatMap((p) =>
              ts.isPropertyAssignment(p) && propName(p.name) === m.prop ? resolveStrings(p.initializer, seen) : [],
            )
          : []
      })
    }
    return ts.isIdentifier(u) ? assignedVarExprs(u, "str", seen).flatMap((e) => resolveStrings(e, seen)) : []
  })
}

function resolveSetStrings(expr: ts.Expression, seen: Set<string>): string[] {
  return expandBranches(expr).flatMap((u) => {
    if (ts.isArrayLiteralExpression(u)) {
      return u.elements.flatMap((el) => (ts.isSpreadElement(el) ? [] : resolveStrings(el, seen)))
    }
    if (ts.isNewExpression(u) && isIdent(u.expression, "Set") && u.arguments?.[0]) {
      return resolveSetStrings(u.arguments[0], seen)
    }
    return ts.isIdentifier(u) ? assignedVarExprs(u, "set", seen).flatMap((e) => resolveSetStrings(e, seen)) : []
  })
}

function resolveRegexes(expr: ts.Expression, seen: Set<string>): RegExp[] {
  const compile = (pattern: string, flags: string): RegExp[] => {
    try {
      return [new RegExp(pattern, flags.replace(/[gy]/g, ""))]
    } catch {
      return []
    }
  }
  return expandBranches(expr).flatMap((u) => {
    if (ts.isRegularExpressionLiteral(u)) {
      const slash = u.text.lastIndexOf("/")
      return slash > 0 ? compile(u.text.slice(1, slash), u.text.slice(slash + 1)) : []
    }
    if (ts.isNewExpression(u) && isIdent(u.expression, "RegExp") && u.arguments?.[0]) {
      const flags = (u.arguments[1] ? resolveStrings(u.arguments[1], seen)[0] : "") ?? ""
      return resolveStrings(u.arguments[0], seen).flatMap((p) => compile(p, flags))
    }
    return ts.isIdentifier(u) ? assignedVarExprs(u, "re", seen).flatMap((e) => resolveRegexes(e, seen)) : []
  })
}

export function scanFileDirectBotRuntimeStateChecks(file: string, source: string): BotRunningSsotSite[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const sites: BotRunningSsotSite[] = []
  const recorded = new Set<number>()
  const record = (node: ts.Node) => {
    const start = node.getStart(sf)
    if (recorded.has(start)) return
    recorded.add(start)
    sites.push({
      file, line: lineOf(sf, node), fn: enclosingFn(node),
      snippet: node.getText(sf).replace(/\s+/g, " ").trim(),
    })
  }
  const checkPair = (stateExpr: ts.Expression, litExpr: ts.Expression, site: ts.Node) => {
    const kind = classifyStateExpr(stateExpr, new Set())
    if (kind && resolveStrings(litExpr, new Set()).some((v) => isForbiddenLiteral(v, kind))) record(site)
  }

  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
      checkPair(node.left, node.right, node)
      checkPair(node.right, node.left, node)
    } else if (ts.isSwitchStatement(node)) {
      const kind = classifyStateExpr(node.expression, new Set())
      if (kind) {
        for (const clause of node.caseBlock.clauses) {
          if (ts.isCaseClause(clause)
            && resolveStrings(clause.expression, new Set()).some((v) => isForbiddenLiteral(v, kind))) {
            record(clause)
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (isMemberExpr(node.expression, "Object", "is") && node.arguments.length === 2) {
        checkPair(node.arguments[0]!, node.arguments[1]!, node)
        checkPair(node.arguments[1]!, node.arguments[0]!, node)
      } else if (node.arguments.length === 1) {
        const m = memberAccess(node.expression)
        const kind = m ? classifyStateExpr(node.arguments[0]!, new Set()) : null
        if (m && kind) {
          const hitCollection = (m.prop === "includes" || m.prop === "has")
            && resolveSetStrings(m.obj, new Set()).some((v) => isForbiddenLiteral(v, kind))
          const hitRegex = m.prop === "test"
            && resolveRegexes(m.obj, new Set()).some((r) => r.test("working") || (kind === "owned" && r.test("idle")))
          if (hitCollection || hitRegex) record(node)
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
) {
  const entries = filesOverride
    ? Object.entries(filesOverride).map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, ["src/web/src"], isWebProdTs)
  const allowlistByKey = new Map<string, BotRunningSsotAllowlistEntry>(
    BOT_RUNNING_SSOT_ALLOWLIST.map((entry) => [`${entry.file}::${entry.fn}`, entry]),
  )
  const observedCounts = new Map<string, number>()
  const violations: string[] = []

  for (const { file, source } of entries) {
    if (!isWebProdTs(file)) continue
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
      const next = (observedCounts.get(key) ?? 0) + 1
      observedCounts.set(key, next)
      if (next > allowed.maxCount) {
        violations.push(
          `${site.file}:${site.line} (${site.fn}): allowlisted count exceeded `
          + `(${next} > ${allowed.maxCount}) for "${site.snippet}"`,
        )
      }
    }
  }
  if (!filesOverride) {
    for (const entry of BOT_RUNNING_SSOT_ALLOWLIST) {
      const observed = observedCounts.get(`${entry.file}::${entry.fn}`) ?? 0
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

  return { scannedFileCount: entries.length, observedAllowlisted, violations: violations.sort(compareCodePoint) }
}
