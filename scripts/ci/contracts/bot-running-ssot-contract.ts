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
  {
    file: "src/web/src/lib/community/ws/presence-machine-events.ts",
    fn: "syncOwnedBotRuntimeSideEffects",
    maxCount: 2,
    reason: "Clears stale main-channel typing on main working->idle transition while preserving active clone channels.",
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
const ITER_TYPES = new Set(["Array", "ReadonlyArray", "Set", "ReadonlySet", "Iterable", "IterableIterator"])
const TYPE_WRAPPERS = new Set(["Readonly", "Partial", "Required", "NonNullable"])
const STATE_LIT_RE = /["'`](?:working|idle)["'`]/
const TEST_CALL_RE = /(?:\.\s*test\b|["'`]test["'`])/
const STATE_REF_RE = /(?:\bstate\b|OwnedBotRuntimeState)/
const ESCAPE_RE = /\\(?:u00[4-7][0-9a-fA-F]|u\{0*[4-7][0-9a-fA-F]\}|x[4-7][0-9a-fA-F]|\r?\n)/

export type BotRunningSsotSite = { file: string; line: number; fn: string; snippet: string }
type StateKind = "owned" | "generic" | null
type TypeMatchMode = "direct" | "map" | "iterable"
type LexicalDecl = NonNullable<ReturnType<typeof resolveLexicalDecl>>
type AssignedEntry = ReturnType<typeof collectAssignedExprs>[number]
type FileIndex = { varNames: Set<string>; assigned: Map<string, AssignedEntry[]> }

const fileIndexBySf = new WeakMap<ts.SourceFile, FileIndex>()

function collectBindingIdents(node: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(node)) {
    out.add(node.text)
    return
  }
  for (const el of node.elements) {
    if (!ts.isOmittedExpression(el)) collectBindingIdents(el.name, out)
  }
}

const isWebProdTs = (rel: string): boolean =>
  rel.startsWith("src/web/src/") && /\.(?:ts|tsx)$/.test(rel) && isProductionSourcePath(rel)
const mergeKind = (a: StateKind, b: StateKind): StateKind =>
  a === "owned" || b === "owned" ? "owned" : a ?? b
const isForbiddenLiteral = (lit: string, kind: Exclude<StateKind, null>): boolean =>
  lit === "working" || (lit === "idle" && kind === "owned")
const typeRefName = (name: ts.EntityName): string => (ts.isIdentifier(name) ? name.text : name.right.text)

function typeMatches(
  node: ts.TypeNode | undefined,
  target: string,
  mode: TypeMatchMode = "direct",
  sf?: ts.SourceFile,
  seen = new Set<string>(),
): boolean {
  if (!node) return false
  if (ts.isParenthesizedTypeNode(node)) return typeMatches(node.type, target, mode, sf, seen)
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    return node.types.some((t) => typeMatches(t, target, mode, sf, seen))
  }
  if (ts.isTypeOperatorNode(node)) {
    return node.operator === ts.SyntaxKind.ReadonlyKeyword && typeMatches(node.type, target, mode, sf, seen)
  }
  if (mode === "iterable" && ts.isArrayTypeNode(node)) {
    return typeMatches(node.elementType, target, "direct", sf, seen)
  }
  if (!ts.isTypeReferenceNode(node)) return false
  const name = typeRefName(node.typeName)
  if (TYPE_WRAPPERS.has(name) && node.typeArguments?.[0]) {
    return typeMatches(node.typeArguments[0], target, mode, sf, seen)
  }
  if (mode === "direct") {
    if (name === target) return true
  } else if (mode === "map") {
    if (MAP_TYPES.has(name)) {
      return Boolean(node.typeArguments?.[1] && typeMatches(node.typeArguments[1], target, "direct", sf, seen))
    }
  } else if (ITER_TYPES.has(name)) {
    return Boolean(node.typeArguments?.[0] && typeMatches(node.typeArguments[0], target, "direct", sf, seen))
  }
  if (!sf || seen.has(name)) return false
  seen.add(name)
  return sf.statements.some((stmt) =>
    ts.isTypeAliasDeclaration(stmt) && stmt.name.text === name && typeMatches(stmt.type, target, mode, sf, seen),
  )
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

function objectPropExprs(expr: ts.Expression, prop: string, seen: Set<string>): ts.Expression[] {
  const out: ts.Expression[] = []
  for (const u of expandBranches(expr)) {
    if (ts.isCallExpression(u)) {
      for (const r of selectorReturns(u)) out.push(...objectPropExprs(r, prop, seen))
    } else if (ts.isObjectLiteralExpression(u)) {
      for (const p of u.properties) {
        if (ts.isPropertyAssignment(p) && propName(p.name) === prop) out.push(unwrap(p.initializer))
        else if (ts.isShorthandPropertyAssignment(p) && p.name.text === prop) out.push(p.name)
        else if (ts.isSpreadAssignment(p)) out.push(...objectPropExprs(p.expression, prop, seen))
      }
    } else if (ts.isIdentifier(u)) {
      for (const e of assignedVarExprs(u, `obj:${prop}`, seen)) out.push(...objectPropExprs(e, prop, seen))
    }
  }
  return out
}

function walkObjectPath(expr: ts.Expression, path: readonly string[], seen: Set<string>): ts.Expression[] {
  let cur: ts.Expression[] = [expr]
  for (const prop of path) cur = cur.flatMap((e) => objectPropExprs(e, prop, seen))
  return cur
}

function arrayBindingAt(node: ts.BindingName, target: string): { idx: number; propPath: string[] } | null {
  if (!ts.isArrayBindingPattern(node)) return null
  for (let idx = 0; idx < node.elements.length; idx += 1) {
    const el = node.elements[idx]!
    if (ts.isOmittedExpression(el) || el.dotDotDotToken) continue
    if (ts.isIdentifier(el.name) && el.name.text === target) return { idx, propPath: [] }
    const propPath = findBindingPath(el.name, target)
    if (propPath) return { idx, propPath }
  }
  return null
}

function tupleBindingExprs(
  decl: ts.VariableDeclaration,
  name: string,
  seen: Set<string>,
): { exprs: ts.Expression[]; propPath: string[] } | null {
  if (!decl.initializer) return null
  const hit = arrayBindingAt(decl.name, name)
  if (!hit) return null
  const expandInit = (e: ts.Expression): ts.Expression[] =>
    expandBranches(e).flatMap((u) => {
      if (ts.isCallExpression(u)) return selectorReturns(u).flatMap(expandInit)
      if (ts.isIdentifier(u)) return assignedVarExprs(u, `tup:${hit.idx}`, seen).flatMap(expandInit)
      return [u]
    })
  const exprs = expandInit(decl.initializer).flatMap((b) => {
    if (!ts.isArrayLiteralExpression(b) || hit.idx >= b.elements.length) return []
    const el = b.elements[hit.idx]!
    return ts.isSpreadElement(el) ? [] : [unwrap(el)]
  })
  return { exprs, propPath: hit.propPath }
}

const propSigTypes = (members: ts.NodeArray<ts.TypeElement>, prop: string): ts.TypeNode[] =>
  members.flatMap((m) => (ts.isPropertySignature(m) && propName(m.name) === prop && m.type ? [m.type] : []))

function typePropertyNodes(
  node: ts.TypeNode | undefined, prop: string, sf: ts.SourceFile, seen = new Set<string>(),
): ts.TypeNode[] {
  if (!node) return []
  if (ts.isParenthesizedTypeNode(node)) return typePropertyNodes(node.type, prop, sf, seen)
  if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node)) {
    return node.types.flatMap((t) => typePropertyNodes(t, prop, sf, seen))
  }
  if (ts.isTypeLiteralNode(node)) return propSigTypes(node.members, prop)
  if (!ts.isTypeReferenceNode(node) || !ts.isIdentifier(node.typeName)) return []
  const name = node.typeName.text
  if (TYPE_WRAPPERS.has(name) && node.typeArguments?.[0]) {
    return typePropertyNodes(node.typeArguments[0], prop, sf, seen)
  }
  if (seen.has(name)) return []
  seen.add(name)
  return sf.statements.flatMap((stmt) =>
    ts.isTypeAliasDeclaration(stmt) && stmt.name.text === name
      ? typePropertyNodes(stmt.type, prop, sf, seen)
      : ts.isInterfaceDeclaration(stmt) && stmt.name.text === name
        ? propSigTypes(stmt.members, prop)
        : [],
  )
}

const hasTypeAtPath = (
  typeNode: ts.TypeNode | undefined,
  path: readonly string[],
  sf: ts.SourceFile,
  target: string,
  mode: TypeMatchMode = "direct",
): boolean => {
  let types: ts.TypeNode[] = typeNode ? [typeNode] : []
  for (const key of path) types = types.flatMap((t) => typePropertyNodes(t, key, sf))
  return types.some((t) => typeMatches(t, target, mode, sf))
}

const bindingPathOf = (name: ts.BindingName, target: string): string[] | null =>
  ts.isIdentifier(name) ? (name.text === target ? [] : null) : findBindingPath(name, target)

function hasDeclType(
  decl: LexicalDecl,
  name: string,
  sf: ts.SourceFile,
  target: string,
  mode: TypeMatchMode = "direct",
  extraProp?: string,
): boolean {
  const step = (binding: ts.BindingName, type: ts.TypeNode | undefined) => {
    const path = bindingPathOf(binding, name)
    return Boolean(path && hasTypeAtPath(type, extraProp ? [...path, extraProp] : path, sf, target, mode))
  }
  if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
    return decl.node.parameters.some((p) => step(p.name, p.type))
  }
  return decl.kind === "var" && step(decl.decl.name, decl.decl.type)
}

function hasIdentMemberType(
  id: ts.Identifier, prop: string, target: string, mode: TypeMatchMode = "direct",
): boolean {
  const decl = resolveLexicalDecl(id, id.text)
  return Boolean(decl && hasDeclType(decl, id.text, id.getSourceFile(), target, mode, prop))
}

function isRuntimeBinding(
  binding: ts.BindingName, name: string, isValues: () => boolean, isEntries: () => boolean,
): boolean {
  if (ts.isIdentifier(binding) && binding.text === name) return isValues()
  const arr = arrayBindingAt(binding, name)
  return Boolean(arr && arr.idx === 1 && arr.propPath.length === 0 && isEntries())
}

function classifyBindingState(
  binding: ts.BindingName, name: string,
  isValues: () => boolean, isEntries: () => boolean,
  parentTypeOwned?: (parentPath: readonly string[]) => boolean,
): StateKind {
  const path = findBindingPath(binding, name)
  if (path?.at(-1) === "state") {
    const owned = Boolean(parentTypeOwned?.(path.slice(0, -1))) || (path.length === 1 && isValues())
    return owned ? "owned" : "generic"
  }
  const arr = arrayBindingAt(binding, name)
  if (arr && arr.propPath.at(-1) === "state") {
    return arr.idx === 1 && arr.propPath.length === 1 && isEntries() ? "owned" : "generic"
  }
  return null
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

function cachedAssignedExprs(id: ts.Identifier, decl: LexicalDecl): AssignedEntry[] {
  const sf = id.getSourceFile()
  let fileCache = fileIndexBySf.get(sf)?.assigned
  if (!fileCache) {
    fileCache = new Map<string, AssignedEntry[]>()
    fileIndexBySf.set(sf, { varNames: new Set(), assigned: fileCache })
  }
  const key = `${("decl" in decl ? decl.decl : decl.node).pos}:${id.text}`
  let hit = fileCache.get(key)
  if (!hit) {
    if (decl.kind === "var" && (decl.flags & ts.NodeFlags.Const) !== 0) {
      const d = decl.decl
      if (ts.isIdentifier(d.name) && d.name.text === id.text) {
        hit = d.initializer ? [{ expr: unwrap(d.initializer), atNode: d }] : []
      } else if (ts.isObjectBindingPattern(d.name)) {
        const noDefPath = findBindingPath(d.name, id.text, true)
        if (noDefPath) {
          hit = d.initializer ? [{ expr: unwrap(d.initializer), atNode: d, propPath: noDefPath }] : []
        }
      }
    }
    hit ??= collectAssignedExprs(id, id.text)
    fileCache.set(key, hit)
  }
  return hit
}

function assignedVarExprs(id: ts.Identifier, tag: string, seen: Set<string>): ts.Expression[] {
  const idx = fileIndexBySf.get(id.getSourceFile())
  if (idx && !idx.varNames.has(id.text)) return []
  return withLexicalDecl(id, tag, seen, [] as ts.Expression[], (decl) =>
    decl.kind !== "var" ? [] : cachedAssignedExprs(id, decl).flatMap((a) => (!a.propPath ? [a.expr] : [])),
  )
}

function isOwnedContainerExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) =>
    (ts.isCallExpression(u) && isIdent(u.expression, "useCanonicalOwnedBotRuntime"))
    || (ts.isIdentifier(u) && assignedVarExprs(u, "ctr", seen).some((e) => isOwnedContainerExpr(e, seen))),
  )
}

const tupleMatches = (
  decl: ts.VariableDeclaration, name: string, seen: Set<string>, check: (e: ts.Expression) => boolean,
): boolean => {
  const tup = tupleBindingExprs(decl, name, seen)
  return Boolean(tup?.exprs.some((e) => walkObjectPath(e, tup.propPath, seen).some(check)))
}

function isOwnedMapExpr(expr: ts.Expression, seen: Set<string>): boolean {
  return expandBranches(expr).some((u) => {
    const m = memberAccess(u)
    if (m && (
      m.prop === "botRuntimeById"
      || objectPropExprs(m.obj, m.prop, seen).some((e) => isOwnedMapExpr(e, seen))
      || (ts.isIdentifier(m.obj) && hasIdentMemberType(m.obj, m.prop, "OwnedBotRuntimeEntry", "map"))
    )) return true
    if (ts.isCallExpression(u) && selectorReturns(u).some((r) => isOwnedMapExpr(r, seen))) return true
    if (!ts.isIdentifier(u)) return false
    if (u.text === "botRuntimeById") return true
    return withLexicalDecl(u, "map", seen, false, (decl) => {
      if (hasDeclType(decl, u.text, u.getSourceFile(), "OwnedBotRuntimeEntry", "map")) return true
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)
        && decl.node.parameters.some((p) => findBindingPath(p.name, u.text)?.at(-1) === "botRuntimeById")) {
        return true
      }
      if (decl.kind === "var" && tupleMatches(decl.decl, u.text, seen, (x) => isOwnedMapExpr(x, seen))) return true
      return cachedAssignedExprs(u, decl).some((a) =>
        a.propPath
          ? a.propPath.at(-1) === "botRuntimeById"
            || walkObjectPath(a.expr, a.propPath, seen).some((e) => isOwnedMapExpr(e, seen))
          : isOwnedMapExpr(a.expr, seen),
      )
    })
  })
}

function isOwnedIterExpr(expr: ts.Expression, mode: "values" | "entries", seen: Set<string>): boolean {
  return expandBranches(expr).some((u) => {
    if (mode === "entries" && isOwnedMapExpr(u, seen)) return true
    if (ts.isCallExpression(u)) {
      const m = memberAccess(u.expression)
      if (m?.prop === mode && isOwnedMapExpr(m.obj, seen)) return true
      if (isMemberExpr(u.expression, "Array", "from") && u.arguments[0]) {
        return isOwnedIterExpr(u.arguments[0], mode, seen)
      }
    }
    if (ts.isArrayLiteralExpression(u)) {
      return u.elements.some((el) => ts.isSpreadElement(el) && isOwnedIterExpr(el.expression, mode, seen))
    }
    const m = memberAccess(u)
    if (mode === "values" && m && ts.isIdentifier(m.obj)
      && hasIdentMemberType(m.obj, m.prop, "OwnedBotRuntimeEntry", "iterable")) return true
    if (!ts.isIdentifier(u)) return false
    return withLexicalDecl(u, `iter:${mode}`, seen, false, (decl) =>
      (mode === "values" && hasDeclType(decl, u.text, u.getSourceFile(), "OwnedBotRuntimeEntry", "iterable"))
      || (decl.kind === "var" && cachedAssignedExprs(u, decl).some((a) =>
        !a.propPath && isOwnedIterExpr(a.expr, mode, seen),
      )),
    )
  })
}

function isOwnedCallbackParam(
  fnNode: ts.Node, paramIndex: number, mode: "values" | "entries", seen: Set<string>,
): boolean {
  if (paramIndex !== 0) return false
  let cur: ts.Node = fnNode
  while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent))) cur = cur.parent
  if (!cur.parent || !ts.isCallExpression(cur.parent) || cur.parent.arguments[0] !== cur) return false
  const m = memberAccess(cur.parent.expression)
  return Boolean(m && (
    (mode === "values" && m.prop === "forEach" && isOwnedMapExpr(m.obj, seen))
    || (ITER_METHODS.has(m.prop) && isOwnedIterExpr(m.obj, mode, seen))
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
    if (m && (
      (m.prop === "entry" && isOwnedContainerExpr(m.obj, seen))
      || objectPropExprs(m.obj, m.prop, seen).some((e) => isOwnedRuntimeExpr(e, seen))
      || (ts.isIdentifier(m.obj) && hasIdentMemberType(m.obj, m.prop, "OwnedBotRuntimeEntry"))
    )) return true
    if (!ts.isIdentifier(u)) return false
    return withLexicalDecl(u, "rt", seen, false, (decl) => {
      if (hasDeclType(decl, u.text, u.getSourceFile(), "OwnedBotRuntimeEntry")) return true
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
        const fnNode = decl.node
        if (fnNode.parameters.some((p, idx) => isRuntimeBinding(
          p.name, u.text,
          () => isOwnedCallbackParam(fnNode, idx, "values", seen),
          () => isOwnedCallbackParam(fnNode, idx, "entries", seen),
        ))) return true
      } else if (decl.kind === "var") {
        if (ts.isForOfStatement(decl.scope) && decl.decl.parent === decl.scope.initializer) {
          const iterExpr = decl.scope.expression
          if (isRuntimeBinding(
            decl.decl.name, u.text,
            () => isOwnedIterExpr(iterExpr, "values", seen),
            () => isOwnedIterExpr(iterExpr, "entries", seen),
          )) return true
        }
        if (tupleMatches(decl.decl, u.text, seen, (x) => isOwnedRuntimeExpr(x, seen))) return true
      }
      return cachedAssignedExprs(u, decl).some((a) =>
        a.propPath
          ? (a.propPath.length === 1 && a.propPath[0] === "entry" && isOwnedContainerExpr(a.expr, seen))
            || walkObjectPath(a.expr, a.propPath, seen).some((e) => isOwnedRuntimeExpr(e, seen))
          : isOwnedRuntimeExpr(a.expr, seen),
      )
    })
  })
}

function classifyPropPathOnExpr(
  expr: ts.Expression, propPath: readonly string[], seen: Set<string>,
): StateKind {
  let kind: StateKind = null
  for (const resolved of walkObjectPath(expr, propPath, seen)) {
    kind = mergeKind(kind, classifyStateExpr(resolved, seen))
  }
  if (propPath.at(-1) === "state") {
    const parentPath = propPath.slice(0, -1)
    const owned = parentPath.length === 0
      ? isOwnedRuntimeExpr(expr, seen)
      : (parentPath.length === 1 && parentPath[0] === "entry" && isOwnedContainerExpr(expr, seen))
        || walkObjectPath(expr, parentPath, seen).some((e) => isOwnedRuntimeExpr(e, seen))
    kind = mergeKind(kind, owned ? "owned" : "generic")
  }
  return kind
}

function classifyStateExpr(expr: ts.Expression, seen: Set<string>): StateKind {
  let result: StateKind = null
  for (const u of expandBranches(expr)) {
    if (ts.isCallExpression(u)) {
      for (const r of selectorReturns(u)) result = mergeKind(result, classifyStateExpr(r, seen))
    }
    const m = memberAccess(u)
    if (m) {
      if (m.prop === "state") result = mergeKind(result, isOwnedRuntimeExpr(m.obj, seen) ? "owned" : "generic")
      for (const e of objectPropExprs(m.obj, m.prop, seen)) result = mergeKind(result, classifyStateExpr(e, seen))
      if (ts.isIdentifier(m.obj) && hasIdentMemberType(m.obj, m.prop, "OwnedBotRuntimeState")) {
        result = mergeKind(result, "owned")
      }
      continue
    }
    if (!ts.isIdentifier(u)) continue
    result = mergeKind(result, withLexicalDecl<StateKind>(u, "st", seen, null, (decl) => {
      const sf = u.getSourceFile()
      let kind: StateKind = hasDeclType(decl, u.text, sf, "OwnedBotRuntimeState") ? "owned" : null
      if (decl.kind === "header" && ts.isFunctionLike(decl.node)) {
        const fnNode = decl.node
        fnNode.parameters.forEach((p, idx) => {
          kind = mergeKind(kind, classifyBindingState(
            p.name, u.text,
            () => isOwnedCallbackParam(fnNode, idx, "values", seen),
            () => isOwnedCallbackParam(fnNode, idx, "entries", seen),
            (parentPath) => hasTypeAtPath(p.type, parentPath, sf, "OwnedBotRuntimeEntry"),
          ))
        })
      } else if (decl.kind === "var") {
        if (ts.isForOfStatement(decl.scope) && decl.decl.parent === decl.scope.initializer) {
          const iterExpr = decl.scope.expression
          kind = mergeKind(kind, classifyBindingState(
            decl.decl.name, u.text,
            () => isOwnedIterExpr(iterExpr, "values", seen),
            () => isOwnedIterExpr(iterExpr, "entries", seen),
          ))
        }
        const tup = tupleBindingExprs(decl.decl, u.text, seen)
        if (tup) {
          if (tup.exprs.length === 0 && tup.propPath.at(-1) === "state") kind = mergeKind(kind, "generic")
          for (const e of tup.exprs) {
            kind = mergeKind(
              kind,
              tup.propPath.length > 0 ? classifyPropPathOnExpr(e, tup.propPath, seen) : classifyStateExpr(e, seen),
            )
          }
        }
      }
      for (const a of cachedAssignedExprs(u, decl)) {
        kind = mergeKind(
          kind,
          a.propPath ? classifyPropPathOnExpr(a.expr, a.propPath, seen) : classifyStateExpr(a.expr, seen),
        )
      }
      return kind
    }))
  }
  return result
}

function resolveStrings(expr: ts.Expression, seen: Set<string>, followRefs = true): string[] {
  return expandBranches(expr).flatMap((u) => {
    const lit = strLit(u)
    if (lit !== null) return [lit]
    if (!followRefs) return []
    const m = memberAccess(u)
    if (m) return objectPropExprs(m.obj, m.prop, seen).flatMap((e) => resolveStrings(e, seen))
    return ts.isIdentifier(u) ? assignedVarExprs(u, "str", seen).flatMap((e) => resolveStrings(e, seen)) : []
  })
}

function resolveSetStrings(expr: ts.Expression, seen: Set<string>): string[] {
  return expandBranches(expr).flatMap((u) => {
    if (ts.isArrayLiteralExpression(u)) {
      return u.elements.flatMap((el) =>
        ts.isSpreadElement(el) ? resolveSetStrings(el.expression, seen) : resolveStrings(el, seen),
      )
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
    if ((ts.isNewExpression(u) || ts.isCallExpression(u)) && isIdent(u.expression, "RegExp") && u.arguments?.[0]) {
      const flags = (u.arguments[1] ? resolveStrings(u.arguments[1], seen)[0] : "") ?? ""
      return resolveStrings(u.arguments[0], seen).flatMap((p) => compile(p, flags))
    }
    return ts.isIdentifier(u) ? assignedVarExprs(u, "re", seen).flatMap((e) => resolveRegexes(e, seen)) : []
  })
}

const matchesForbiddenRegex = (r: RegExp, kind: Exclude<StateKind, null>): boolean =>
  (r.test("working") && !r.test("unrelated"))
  || (kind === "owned" && ((r.test("idle") && !r.test("unrelated")) || r.test("working") !== r.test("idle")))

export function scanFileDirectBotRuntimeStateChecks(file: string, source: string): BotRunningSsotSite[] {
  const hasEscape = ESCAPE_RE.test(source)
  if (!hasEscape && !STATE_REF_RE.test(source)) return []
  const hasStateLitHint = hasEscape || STATE_LIT_RE.test(source)
  const hasTestCall = hasEscape || TEST_CALL_RE.test(source)
  if (!hasStateLitHint && !hasTestCall) return []

  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const varNames = new Set<string>()
  fileIndexBySf.set(sf, { varNames, assigned: new Map() })
  let hasStateLit = false
  let hasIndirectStateLit = false
  let hasRegex = false
  const prescan = (node: ts.Node) => {
    if (ts.isTypeNode(node)) return
    if (ts.isVariableDeclaration(node)) collectBindingIdents(node.name, varNames)
    if (ts.isRegularExpressionLiteral(node) || (ts.isIdentifier(node) && node.text === "RegExp")) {
      hasRegex = true
    } else if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
      && (node.text === "working" || node.text === "idle")
    ) {
      hasStateLit = true
      let cur: ts.Node = node
      while (cur.parent && (
        ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent)
        || ts.isSatisfiesExpression(cur.parent) || ts.isNonNullExpression(cur.parent)
        || ts.isTypeAssertionExpression(cur.parent) || ts.isConditionalExpression(cur.parent)
        || (ts.isBinaryExpression(cur.parent) && BRANCH_OPS.has(cur.parent.operatorToken.kind))
      )) cur = cur.parent
      const p = cur.parent
      const directSite = Boolean(p && (
        (ts.isBinaryExpression(p) && EQUALITY_OPS.has(p.operatorToken.kind))
        || ts.isCaseClause(p)
        || (ts.isCallExpression(p) && isMemberExpr(p.expression, "Object", "is"))
      ))
      if (!directSite) hasIndirectStateLit = true
    }
    ts.forEachChild(node, prescan)
  }
  ts.forEachChild(sf, prescan)
  if (!hasStateLit && !(hasTestCall && hasRegex)) return []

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
    const lits = resolveStrings(litExpr, new Set(), hasIndirectStateLit)
    if (!lits.some((v) => v === "working" || v === "idle")) return
    const kind = classifyStateExpr(stateExpr, new Set())
    if (kind && lits.some((v) => isForbiddenLiteral(v, kind))) record(site)
  }

  const visit = (node: ts.Node) => {
    if (hasStateLit && ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
      checkPair(node.left, node.right, node)
      checkPair(node.right, node.left, node)
    } else if (hasStateLit && ts.isSwitchStatement(node)) {
      const candidates = node.caseBlock.clauses.flatMap((clause) => {
        if (!ts.isCaseClause(clause)) return []
        const lits = resolveStrings(clause.expression, new Set(), hasIndirectStateLit)
        return lits.some((v) => v === "working" || v === "idle") ? [{ clause, lits }] : []
      })
      if (candidates.length > 0) {
        const kind = classifyStateExpr(node.expression, new Set())
        if (kind) {
          for (const { clause, lits } of candidates) {
            if (lits.some((v) => isForbiddenLiteral(v, kind))) record(clause)
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (hasStateLit && isMemberExpr(node.expression, "Object", "is") && node.arguments.length === 2) {
        checkPair(node.arguments[0]!, node.arguments[1]!, node)
        checkPair(node.arguments[1]!, node.arguments[0]!, node)
      } else if (node.arguments.length === 1) {
        const m = memberAccess(node.expression)
        if (hasIndirectStateLit && m && (m.prop === "includes" || m.prop === "has")) {
          const lits = resolveSetStrings(m.obj, new Set())
          if (lits.some((v) => v === "working" || v === "idle")) {
            const kind = classifyStateExpr(node.arguments[0]!, new Set())
            if (kind && lits.some((v) => isForbiddenLiteral(v, kind))) record(node)
          }
        } else if (hasTestCall && hasRegex && m?.prop === "test") {
          const regexes = resolveRegexes(m.obj, new Set())
          if (regexes.some((r) => matchesForbiddenRegex(r, "owned"))) {
            const kind = classifyStateExpr(node.arguments[0]!, new Set())
            if (kind && regexes.some((r) => matchesForbiddenRegex(r, kind))) record(node)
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
