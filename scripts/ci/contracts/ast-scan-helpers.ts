import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, extname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

export const DEFAULT_SCAN_SKIP_DIRS = new Set([
  "node_modules", "dist", "bundled", ".cache", ".next", ".turbo", ".wrangler",
  ".render-deps", "storybook-static", "coverage", ".git", "gen", "target", "out",
])

export const toPosix = (p: string): string => p.split(sep).join("/")

export function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export const GUARDED_PRODUCTION_ROOTS = [
  "src/web",
  "src/api",
  "src/shared",
  "src/sdk",
  "src/db-query-check",
  "src/ui-perf-check",
  "src/daemon",
  "src/desktop",
  "src/ws-do",
  "src/queue-worker",
  "src/email-worker",
  "src/page-host",
  "src/release-host",
  "src/app",
  "src/storybook",
  "scripts",
] as const

const PRODUCTION_SOURCE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const PRODUCTION_TEST_OR_DECL_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/
const PRODUCTION_TEST_DIR_RE =
  /(?:^|\/)(?:__tests__|__mocks__|test|tests|test-runtime|test-fixtures|test-utils)(?:\/|$)/

export function isInGuardedRoot(
  relPath: string,
  roots: readonly string[] = GUARDED_PRODUCTION_ROOTS,
): boolean {
  return roots.some(
    (rootPrefix) => relPath === rootPrefix || relPath.startsWith(`${rootPrefix}/`),
  )
}

export function isProductionSourcePath(relPath: string): boolean {
  return (
    PRODUCTION_SOURCE_EXT_RE.test(relPath)
    && !PRODUCTION_TEST_OR_DECL_RE.test(relPath)
    && !PRODUCTION_TEST_DIR_RE.test(relPath)
  )
}

export function collectMatchingFiles(
  rootDir: string,
  directory: string,
  predicate: (relPath: string, fileName: string) => boolean,
  skipDirs: ReadonlySet<string> = DEFAULT_SCAN_SKIP_DIRS,
  out: string[] = [],
): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) {
        collectMatchingFiles(rootDir, resolve(directory, entry.name), predicate, skipDirs, out)
      }
      continue
    }
    if (!entry.isFile()) continue
    const rel = toPosix(relative(rootDir, resolve(directory, entry.name)))
    if (predicate(rel, entry.name)) out.push(rel)
  }
  return out
}

export function walkRepoFiles(
  rootDir: string,
  roots: readonly string[],
  predicate: (relPath: string, fileName: string) => boolean,
  skipDirs: ReadonlySet<string> = DEFAULT_SCAN_SKIP_DIRS,
): Array<{ file: string; source: string }> {
  const files: string[] = []
  for (const root of roots) {
    collectMatchingFiles(rootDir, resolve(rootDir, root), predicate, skipDirs, files)
  }
  files.sort(compareCodePoint)
  return files.map((file) => ({ file, source: readFileSync(resolve(rootDir, file), "utf8") }))
}

export function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".tsx") return ts.ScriptKind.TSX
  if (ext === ".jsx") return ts.ScriptKind.JSX
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

export function propName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)) return name.expression.text
  return undefined
}

export function strLit(expr: ts.Expression | undefined): string | null {
  if (!expr) return null
  const u = unwrap(expr)
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : null
}

export function enclosingFn(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text
    if (ts.isMethodDeclaration(cur) && cur.name) return propName(cur.name) ?? "<method>"
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) return cur.parent.name.text
      if (ts.isPropertyAssignment(cur.parent)) return propName(cur.parent.name) ?? "<property>"
    }
  }
  return "<module>"
}

export function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

export function collectImportAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      if (!el.isTypeOnly && el.propertyName) {
        aliases.set(el.name.text, el.propertyName.text)
      }
    }
  }
  return aliases
}

export function canonicalCallee(expr: ts.Expression, aliases: ReadonlyMap<string, string>): string | null {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) return aliases.get(inner.text) ?? inner.text
  const member = memberAccess(inner)
  return member ? member.prop : null
}

export function walkAst(root: ts.Node, fn: (node: ts.Node) => boolean | void): void {
  const visit = (node: ts.Node) => {
    if (fn(node) === false) return
    ts.forEachChild(node, visit)
  }
  visit(root)
}

export function walkWithLoop(root: ts.Node, fn: (node: ts.Node, inLoop: boolean) => void): void {
  const visit = (node: ts.Node, inLoop: boolean) => {
    fn(node, inLoop)
    const next = inLoop || ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)
    ts.forEachChild(node, (c) => visit(c, next))
  }
  visit(root, false)
}

export const isIdent = (expr: ts.Expression, name: string): boolean => {
  const u = unwrap(expr)
  return ts.isIdentifier(u) && u.text === name
}

export function memberAccess(expr: ts.Expression): { obj: ts.Expression; prop: string } | null {
  const u = unwrap(expr)
  if (ts.isPropertyAccessExpression(u)) return { obj: u.expression, prop: u.name.text }
  const prop = ts.isElementAccessExpression(u) ? strLit(u.argumentExpression) : null
  return ts.isElementAccessExpression(u) && prop !== null ? { obj: u.expression, prop } : null
}

export function isMemberExpr(expr: ts.Expression, obj: string, prop: string): boolean {
  const m = memberAccess(expr)
  return Boolean(m && m.prop === prop && isIdent(m.obj, obj))
}

export const isAssignmentOp = (kind: ts.SyntaxKind): boolean =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

function bindingNameMentions(node: ts.Node, name: string): boolean {
  const u = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isIdentifier(u)) return u.text === name
  if (ts.isBindingElement(u)) return bindingNameMentions(u.name, name)
  if (ts.isObjectBindingPattern(u) || ts.isArrayBindingPattern(u)) {
    return u.elements.some((el) => !ts.isOmittedExpression(el) && bindingNameMentions(el, name))
  }
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) =>
      (ts.isShorthandPropertyAssignment(p) && p.name.text === name)
      || (ts.isPropertyAssignment(p) && bindingNameMentions(p.initializer, name))
      || (ts.isSpreadAssignment(p) && bindingNameMentions(p.expression, name)),
    )
  }
  if (ts.isArrayLiteralExpression(u)) return u.elements.some((el) => bindingNameMentions(el, name))
  if (ts.isSpreadElement(u)) return bindingNameMentions(u.expression, name)
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return bindingNameMentions(u.left, name)
  }
  return false
}

export function enclosingFunctionOrFile(node: ts.Node): ts.Node {
  for (let cur: ts.Node | undefined = node; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) return cur
  }
  return node
}

export function isReassignExpr(n: ts.Node, name: string): boolean {
  if (ts.isBinaryExpression(n) && isAssignmentOp(n.operatorToken.kind)) return bindingNameMentions(n.left, name)
  if (
    (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
    && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
  ) return isIdent(n.operand, name)
  return (ts.isForInStatement(n) || ts.isForOfStatement(n))
    && !ts.isVariableDeclarationList(n.initializer) && bindingNameMentions(n.initializer, name)
}

export function isReassignedInScope(scope: ts.Node, name: string): boolean {
  let mutated = false
  walkAst(scope, (n) => {
    if (mutated) return false
    if (isReassignExpr(n, name)) {
      mutated = true
      return false
    }
  })
  return mutated
}

const OBJECT_MUTATOR_METHODS: ReadonlyArray<readonly [string, string]> = [
  ["Object", "assign"], ["Object", "defineProperty"], ["Object", "defineProperties"], ["Object", "setPrototypeOf"],
  ["Reflect", "set"], ["Reflect", "defineProperty"], ["Reflect", "deleteProperty"], ["Reflect", "setPrototypeOf"],
]
const ARRAY_MUTATOR_METHODS = new Set(["splice", "pop", "shift", "push", "unshift", "fill", "copyWithin"])

export function isObjectMutatorCall(node: ts.CallExpression): boolean {
  return OBJECT_MUTATOR_METHODS.some(([obj, prop]) => isMemberExpr(node.expression, obj, prop))
}

function rootObjectIdent(expr: ts.Expression): ts.Identifier | null {
  let cur = unwrap(expr)
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = unwrap(cur.expression)
  return ts.isIdentifier(cur) ? cur : null
}

export function assignTargetHasMemberWrite(node: ts.Node, name?: string): boolean {
  const u = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u)) {
    return name === undefined || rootObjectIdent(u)?.text === name
  }
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) =>
      (ts.isPropertyAssignment(p) && assignTargetHasMemberWrite(p.initializer, name))
      || (ts.isSpreadAssignment(p) && assignTargetHasMemberWrite(p.expression, name)),
    )
  }
  if (ts.isArrayLiteralExpression(u)) return u.elements.some((el) => assignTargetHasMemberWrite(el, name))
  if (ts.isSpreadElement(u)) return assignTargetHasMemberWrite(u.expression, name)
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return assignTargetHasMemberWrite(u.left, name)
  }
  return false
}

export function hasObjectMutationInScope(
  scope: ts.Node,
  name: string,
  opts: { allowDelete?: boolean } = {},
): boolean {
  let mutated = false
  walkAst(scope, (n) => {
    if (mutated) return false
    const isAssign = ts.isBinaryExpression(n)
      && isAssignmentOp(n.operatorToken.kind) && assignTargetHasMemberWrite(n.left, name)
    const isIncDec = (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
      && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)
      && assignTargetHasMemberWrite(n.operand, name)
    const isDel = !opts.allowDelete && ts.isDeleteExpression(n) && rootObjectIdent(n.expression)?.text === name
    const isForWrite = (ts.isForInStatement(n) || ts.isForOfStatement(n))
      && !ts.isVariableDeclarationList(n.initializer) && assignTargetHasMemberWrite(n.initializer, name)
    const m = ts.isCallExpression(n) ? memberAccess(n.expression) : null
    const isCallMut = ts.isCallExpression(n) && (
      (isObjectMutatorCall(n) && Boolean(n.arguments[0] && rootObjectIdent(n.arguments[0])?.text === name))
      || Boolean(m && ARRAY_MUTATOR_METHODS.has(m.prop) && rootObjectIdent(m.obj)?.text === name)
    )
    if (isAssign || isIncDec || isDel || isForWrite || isCallMut) {
      mutated = true
      return false
    }
  })
  return mutated
}

export function findFunctionByName(sf: ts.SourceFile, targetName: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null
  walkAst(sf, (node) => {
    if (found) return false
    if (ts.isFunctionDeclaration(node) && node.name?.text === targetName) {
      found = node
      return false
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === targetName) {
      const init = node.initializer ? unwrap(node.initializer) : null
      if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) found = init
      return false
    }
  })
  return found
}

export function findCallNodes(
  root: ts.Node, targetNames: ReadonlySet<string>, aliases: ReadonlyMap<string, string>,
): ts.CallExpression[] {
  const calls: ts.CallExpression[] = []
  walkAst(root, (node) => {
    const name = ts.isCallExpression(node) ? canonicalCallee(node.expression, aliases) : null
    if (ts.isCallExpression(node) && name && targetNames.has(name)) calls.push(node)
  })
  return calls.sort((a, b) => a.getStart() - b.getStart())
}

export function objectExprWiresProperty(expr: ts.Expression, targetProp: string): boolean {
  const u = unwrap(expr)
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) =>
      ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && propName(p.name) === targetProp)
      || (ts.isShorthandPropertyAssignment(p) && p.name.text === targetProp)
      || (ts.isSpreadAssignment(p) && objectExprWiresProperty(p.expression, targetProp)),
    )
  }
  if (ts.isConditionalExpression(u)) {
    return objectExprWiresProperty(u.whenTrue, targetProp) || objectExprWiresProperty(u.whenFalse, targetProp)
  }
  return ts.isBinaryExpression(u)
    && (objectExprWiresProperty(u.left, targetProp) || objectExprWiresProperty(u.right, targetProp))
}

export function isModuleLoad(expr: ts.Expression, specs: ReadonlySet<string>): boolean {
  const u = unwrap(expr)
  if (ts.isAwaitExpression(u)) return isModuleLoad(u.expression, specs)
  if (!ts.isCallExpression(u) || u.arguments.length !== 1) return false
  const spec = strLit(u.arguments[0])
  return Boolean(spec && specs.has(spec)
    && (u.expression.kind === ts.SyntaxKind.ImportKeyword || isIdent(u.expression, "require")))
}

export interface ModuleBindings { direct: Map<string, string>; namespaces: Set<string> }

export function collectModuleBindings(
  sf: ts.SourceFile, specs: ReadonlySet<string>,
  filterNames?: ReadonlySet<string>, namespaceExports?: ReadonlySet<string>,
): ModuleBindings {
  const direct = new Map<string, string>()
  const namespaces = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!specs.has(stmt.moduleSpecifier.text) || !stmt.importClause || stmt.importClause.isTypeOnly) continue
    if (stmt.importClause.name) namespaces.add(stmt.importClause.name.text)
    const b = stmt.importClause.namedBindings
    if (b && ts.isNamespaceImport(b)) namespaces.add(b.name.text)
    if (b && ts.isNamedImports(b)) {
      for (const el of b.elements) {
        if (el.isTypeOnly) continue
        const orig = el.propertyName?.text ?? el.name.text
        if (namespaceExports?.has(orig)) namespaces.add(el.name.text)
        else if (!filterNames || filterNames.has(orig)) direct.set(el.name.text, orig)
      }
    }
  }
  return { direct, namespaces }
}

function isShadowedByEnclosingHeader(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node)) return node.parameters.some((p) => bindingNameMentions(p.name, name))
  if (ts.isCatchClause(node)) {
    return Boolean(node.variableDeclaration && bindingNameMentions(node.variableDeclaration.name, name))
  }
  return (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node))
    && Boolean(node.initializer && ts.isVariableDeclarationList(node.initializer)
      && node.initializer.declarations.some((d) => bindingNameMentions(d.name, name)))
}

function containerStmts(node: ts.Node): readonly ts.Statement[] | null {
  if (ts.isBlock(node) || ts.isSourceFile(node)) return node.statements
  return ts.isCaseBlock(node) ? node.clauses.flatMap((c) => [...c.statements]) : null
}

const declScopeOf = (cur: ts.Node, flags: ts.NodeFlags): ts.Node =>
  (flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0 ? cur : enclosingFunctionOrFile(cur)

function patternDefaultInit(node: ts.Node, name: string): { expr: ts.Expression; atNode: ts.Node } | null {
  const u = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isBindingElement(u)) {
    if (ts.isIdentifier(u.name) && u.name.text === name) {
      return u.initializer ? { expr: unwrap(u.initializer), atNode: u } : null
    }
    return patternDefaultInit(u.name, name)
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return isIdent(u.left, name) ? { expr: unwrap(u.right), atNode: u } : patternDefaultInit(u.left, name)
  }
  if (ts.isObjectBindingPattern(u) || ts.isArrayBindingPattern(u)) {
    for (const el of u.elements) {
      const hit = ts.isOmittedExpression(el) ? null : patternDefaultInit(el, name)
      if (hit) return hit
    }
  } else if (ts.isObjectLiteralExpression(u)) {
    for (const p of u.properties) {
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === name && p.objectAssignmentInitializer) {
        return { expr: unwrap(p.objectAssignmentInitializer), atNode: p }
      }
      const hit = ts.isPropertyAssignment(p) ? patternDefaultInit(p.initializer, name) : null
      if (hit) return hit
    }
  } else if (ts.isArrayLiteralExpression(u)) {
    for (const el of u.elements) {
      const hit = patternDefaultInit(el, name)
      if (hit) return hit
    }
  }
  return null
}

type LexicalDecl =
  | { kind: "header"; node: ts.Node }
  | { kind: "var"; decl: ts.VariableDeclaration; flags: ts.NodeFlags; scope: ts.Node; afterUse: boolean }
  | { kind: "fn"; decl: ts.FunctionDeclaration; scope: ts.Node; duplicate: boolean }
  | { kind: "other"; node: ts.Node; scope: ts.Node }

function scanDeclList(
  decls: ts.NodeArray<ts.VariableDeclaration>,
  fromNode: ts.Node,
  name: string,
): { prior: ts.VariableDeclaration | null; later: ts.VariableDeclaration | null } {
  let prior: ts.VariableDeclaration | null = null
  let later: ts.VariableDeclaration | null = null
  for (let j = decls.length - 1; j >= 0; j -= 1) {
    const d = decls[j]!
    if (!bindingNameMentions(d.name, name)) continue
    const contains = fromNode.pos >= d.pos && fromNode.end <= d.end
    if (d.pos < fromNode.pos && !contains) prior ??= d
    else if (d !== fromNode) later ??= d
  }
  return { prior, later }
}

function scanHoistedVars(
  root: ts.Node,
  fromNode: ts.Node,
  name: string,
): { prior: ts.VariableDeclaration | null; later: ts.VariableDeclaration | null } {
  let prior: ts.VariableDeclaration | null = null
  let later: ts.VariableDeclaration | null = null
  const visit = (n: ts.Node) => {
    if (n !== root && ts.isFunctionLike(n)) return
    if (ts.isVariableDeclarationList(n) && (n.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0) {
      const hit = scanDeclList(n.declarations, fromNode, name)
      if (hit.prior) prior = hit.prior
      if (hit.later) later ??= hit.later
    }
    ts.forEachChild(n, visit)
  }
  visit(root)
  return { prior, later }
}

export function resolveLexicalDecl(fromNode: ts.Node, name: string): LexicalDecl | null {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (
      (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur))
      && cur.initializer && ts.isVariableDeclarationList(cur.initializer)
    ) {
      const { prior, later } = scanDeclList(cur.initializer.declarations, fromNode, name)
      const scope = declScopeOf(cur, cur.initializer.flags)
      if (prior) return { kind: "var", decl: prior, flags: cur.initializer.flags, scope, afterUse: Boolean(later) }
      if (later) return { kind: "var", decl: later, flags: cur.initializer.flags, scope, afterUse: true }
    }
    if (isShadowedByEnclosingHeader(cur, name)) return { kind: "header", node: cur }
    const stmts = containerStmts(cur)
    if (!stmts) continue
    let prior: { decl: ts.VariableDeclaration; flags: ts.NodeFlags } | null = null
    let later: { decl: ts.VariableDeclaration; flags: ts.NodeFlags } | null = null
    let fnDecl: ts.FunctionDeclaration | null = null
    let fnCount = 0
    let otherDecl: ts.Node | null = null
    for (let i = stmts.length - 1; i >= 0; i -= 1) {
      const stmt = stmts[i]!
      if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === name) {
        fnDecl = stmt
        fnCount += 1
      } else if ((ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name?.text === name) {
        otherDecl ??= stmt
      } else if (ts.isVariableStatement(stmt)) {
        const hit = scanDeclList(stmt.declarationList.declarations, fromNode, name)
        if (hit.prior) prior ??= { decl: hit.prior, flags: stmt.declarationList.flags }
        if (hit.later) later ??= { decl: hit.later, flags: stmt.declarationList.flags }
      }
    }
    const isHoistRoot = ts.isSourceFile(cur)
      || (ts.isBlock(cur) && Boolean(cur.parent && ts.isFunctionLike(cur.parent)))
    if (isHoistRoot) {
      const hoisted = scanHoistedVars(cur, fromNode, name)
      if (hoisted.prior && (!prior || hoisted.prior.pos > prior.decl.pos)) prior = { decl: hoisted.prior, flags: 0 }
      if (hoisted.later) later ??= { decl: hoisted.later, flags: 0 }
    }
    if (prior) {
      return { kind: "var", ...prior, scope: declScopeOf(cur, prior.flags), afterUse: Boolean(later) }
    }
    if (later) return { kind: "var", ...later, scope: declScopeOf(cur, later.flags), afterUse: true }
    if (fnCount > 0 && fnDecl) return { kind: "fn", decl: fnDecl, scope: cur, duplicate: fnCount > 1 }
    if (otherDecl) return { kind: "other", node: otherDecl, scope: cur }
  }
  return null
}

export function findBindingPath(node: ts.Node, target: string, rejectDefaults = false): string[] | null {
  const u = ts.isExpression(node) ? unwrap(node) : node
  if (ts.isObjectBindingPattern(u)) {
    for (const el of u.elements) {
      if (el.dotDotDotToken) continue
      const key = el.propertyName
        ? (propName(el.propertyName) ?? null)
        : (ts.isIdentifier(el.name) ? el.name.text : null)
      if (!key) continue
      if (ts.isIdentifier(el.name) && el.name.text === target) {
        return rejectDefaults && el.initializer ? null : [key]
      }
      const sub = findBindingPath(el.name, target, rejectDefaults)
      if (sub) return rejectDefaults && el.initializer ? null : [key, ...sub]
    }
  } else if (ts.isObjectLiteralExpression(u)) {
    for (const p of u.properties) {
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === target) return [p.name.text]
      if (ts.isPropertyAssignment(p)) {
        const key = propName(p.name) ?? null
        if (!key) continue
        const rhs = unwrap(p.initializer)
        const lhs = ts.isBinaryExpression(rhs) && rhs.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ? unwrap(rhs.left)
          : rhs
        if (ts.isIdentifier(lhs) && lhs.text === target) return [key]
        const sub = findBindingPath(lhs, target)
        if (sub) return [key, ...sub]
      }
    }
  }
  return null
}

export function findLexicalFunction(fromNode: ts.Node, name: string): ts.FunctionLikeDeclaration | null {
  const found = resolveLexicalDecl(fromNode, name)
  if (!found) return null
  if (found.kind === "fn") return !found.duplicate && !isReassignedInScope(found.scope, name) ? found.decl : null
  if (found.kind === "var" && !found.afterUse && ts.isIdentifier(found.decl.name) && found.decl.initializer) {
    if ((found.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0) return null
    if ((found.flags & ts.NodeFlags.Const) === 0 && isReassignedInScope(found.scope, name)) return null
    const init = unwrap(found.decl.initializer)
    return ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? init : null
  }
  return null
}

export function collectAssignedExprs(
  fromNode: ts.Node,
  name: string,
): Array<{ expr: ts.Expression; atNode: ts.Node; op?: ts.SyntaxKind; propPath?: string[] }> {
  const out: Array<{ expr: ts.Expression; atNode: ts.Node; op?: ts.SyntaxKind; propPath?: string[] }> = []
  const collectIn = (scope: ts.Node) => walkAst(scope, (n) => {
    if (!ts.isBinaryExpression(n) || !isAssignmentOp(n.operatorToken.kind)) return
    if (isIdent(n.left, name)) out.push({ expr: unwrap(n.right), atNode: n, op: n.operatorToken.kind })
    else {
      const def = patternDefaultInit(n.left, name)
      if (def) out.push(def)
      const propPath = n.operatorToken.kind === ts.SyntaxKind.EqualsToken ? findBindingPath(n.left, name) : null
      if (propPath) out.push({ expr: unwrap(n.right), atNode: n, propPath })
    }
  })
  const pushInit = (target: ts.BindingName, init: ts.Expression | undefined, atNode: ts.Node) => {
    if (ts.isIdentifier(target) && target.text === name && init) out.push({ expr: unwrap(init), atNode })
    else {
      const def = patternDefaultInit(target, name)
      if (def) out.push(def)
      const propPath = init ? findBindingPath(target, name) : null
      if (propPath && init) out.push({ expr: unwrap(init), atNode, propPath })
    }
  }
  const found = resolveLexicalDecl(fromNode, name)
  if (!found) return out
  if (found.kind === "header") {
    if (ts.isFunctionLike(found.node)) {
      for (const p of found.node.parameters) pushInit(p.name, p.initializer, p)
      const body = "body" in found.node && found.node.body ? found.node.body : undefined
      if (body) collectIn(body)
    } else {
      if (ts.isCatchClause(found.node) && found.node.variableDeclaration) {
        pushInit(found.node.variableDeclaration.name, undefined, found.node.variableDeclaration)
      }
      collectIn(found.node)
    }
  } else if (found.kind === "var") {
    if ((found.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0) {
      const walkVars = (n: ts.Node) => {
        if (n !== found.scope && ts.isFunctionLike(n)) return
        if (ts.isVariableDeclarationList(n) && (n.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0) {
          for (const d of n.declarations) pushInit(d.name, d.initializer, d)
        }
        ts.forEachChild(n, walkVars)
      }
      walkVars(found.scope)
      if (ts.isFunctionLike(found.scope)) {
        for (const p of found.scope.parameters) pushInit(p.name, p.initializer, p)
      }
    } else {
      pushInit(found.decl.name, found.decl.initializer, found.decl)
    }
    collectIn(found.scope)
  }
  return out
}

function hasEscapingBreakOrContinue(root: ts.Node): boolean {
  let found = false
  const visit = (n: ts.Node, inLoop: boolean, inSwitch: boolean) => {
    if (found || ts.isFunctionLike(n)) return
    if (
      (ts.isBreakStatement(n) && (n.label || (!inLoop && !inSwitch)))
      || (ts.isContinueStatement(n) && (n.label || !inLoop))
    ) {
      found = true
      return
    }
    const nextLoop = inLoop || ts.isIterationStatement(n, false)
    const nextSwitch = inSwitch || ts.isSwitchStatement(n)
    ts.forEachChild(n, (c) => visit(c, nextLoop, nextSwitch))
  }
  visit(root, false, false)
  return found
}

export function stmtAlwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true
  if (ts.isBlock(stmt)) return stmt.statements.some(stmtAlwaysExits)
  if (ts.isIfStatement(stmt)) {
    return Boolean(stmt.elseStatement && stmtAlwaysExits(stmt.thenStatement) && stmtAlwaysExits(stmt.elseStatement))
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock && hasEscapingBreakOrContinue(stmt.finallyBlock)) return false
    if (stmt.finallyBlock && stmtAlwaysExits(stmt.finallyBlock)) return true
    return stmtAlwaysExits(stmt.tryBlock) && (!stmt.catchClause || stmtAlwaysExits(stmt.catchClause.block))
  }
  if (ts.isSwitchStatement(stmt)) {
    const clauses = stmt.caseBlock.clauses
    if (!clauses.some(ts.isDefaultClause)) return false
    let nextExits = false
    for (let i = clauses.length - 1; i >= 0; i -= 1) {
      let exits = false
      for (const s of clauses[i]!.statements) {
        if (hasEscapingBreakOrContinue(s)) return false
        if (stmtAlwaysExits(s)) {
          exits = true
          break
        }
      }
      if (!exits && !nextExits) return false
      nextExits = true
    }
    return true
  }
  return false
}

export function climbAwaitOrParen(node: ts.Node): ts.Node {
  let cur = node
  while (cur.parent && (ts.isAwaitExpression(cur.parent) || ts.isParenthesizedExpression(cur.parent))) cur = cur.parent
  return cur
}

export function varDeclScope(fromNode: ts.Node, varName: string): ts.Node {
  const cur = climbAwaitOrParen(fromNode)
  if (cur.parent && ts.isVariableDeclaration(cur.parent) && ts.isVariableDeclarationList(cur.parent.parent)) {
    const flags = cur.parent.parent.flags
    const listParent = cur.parent.parent.parent
    if (
      (ts.isForStatement(listParent) || ts.isForInStatement(listParent) || ts.isForOfStatement(listParent))
      && listParent.initializer === cur.parent.parent
    ) return declScopeOf(listParent, flags)
    for (let p: ts.Node | undefined = listParent; p; p = p.parent) {
      if (containerStmts(p)) return declScopeOf(p, flags)
    }
  }
  const found = resolveLexicalDecl(fromNode, varName)
  if (found?.kind === "var" || found?.kind === "fn" || found?.kind === "other") return found.scope
  return found?.kind === "header" ? found.node : enclosingFunctionOrFile(fromNode)
}

export function isShadowedBetween(node: ts.Node, scope: ts.Node, varName: string): boolean {
  const found = resolveLexicalDecl(node, varName)
  const inner = found ? (found.kind === "header" ? found.node : found.scope) : null
  return Boolean(inner && inner !== scope && inner.pos >= scope.pos && inner.end <= scope.end)
}

function resolveAliasedModule(
  repoRoot: string,
  aliasPrefix: string,
  aliasRoot: string,
  fromRel: string,
  spec: string,
  knownFiles: ReadonlySet<string>,
): string | null {
  let base: string
  if (spec.startsWith(aliasPrefix)) base = resolve(repoRoot, aliasRoot, spec.slice(aliasPrefix.length))
  else if (spec.startsWith(".")) base = resolve(repoRoot, dirname(fromRel), spec)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    const rel = toPosix(relative(repoRoot, candidate))
    if (knownFiles.has(rel)) return rel
  }
  return null
}

/**
 * Resolves exported string-literal `const` bindings (including re-export barrels)
 * to per-importer maps of local identifier -> resolved string literal value.
 */
export function buildExportedStringConstImports(
  repoRoot: string,
  allFiles: ReadonlyArray<{ file: string; source: string }>,
  aliasPrefix = "@/",
  aliasRoot = "src/web/src",
): Map<string, Map<string, string>> {
  const knownFiles = new Set(allFiles.map((f) => f.file))
  const exportsByFile = new Map<string, Map<string, string>>()
  const parsedImports = new Map<string, Array<{ fromRel: string; local: string; imported: string }>>()
  const reExportDirect = new Map<string, Array<{ fromRel: string; local: string; exported: string }>>()
  const reExportLocal = new Map<string, Array<{ local: string; exported: string }>>()

  for (const { file, source } of allFiles) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, scriptKindFor(file))
    const locals = new Map<string, string>()
    const exps = new Map<string, string>()
    const imps: Array<{ fromRel: string; local: string; imported: string }> = []
    const dirReExps: Array<{ fromRel: string; local: string; exported: string }> = []
    const locReExps: Array<{ local: string; exported: string }> = []

    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        const isExport = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false
        for (const decl of stmt.declarationList.declarations) {
          const val = ts.isIdentifier(decl.name) ? strLit(decl.initializer) : null
          if (val !== null && ts.isIdentifier(decl.name)) {
            locals.set(decl.name.text, val)
            if (isExport) exps.set(decl.name.text, val)
          }
        }
      } else if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const target = resolveAliasedModule(
          repoRoot,
          aliasPrefix,
          aliasRoot,
          file,
          stmt.moduleSpecifier.text,
          knownFiles,
        )
        const named = stmt.importClause?.namedBindings
        if (target && named && ts.isNamedImports(named)) {
          for (const el of named.elements) {
            imps.push({ fromRel: target, local: el.name.text, imported: el.propertyName?.text ?? el.name.text })
          }
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const target = resolveAliasedModule(
            repoRoot,
            aliasPrefix,
            aliasRoot,
            file,
            stmt.moduleSpecifier.text,
            knownFiles,
          )
          if (target) {
            for (const el of stmt.exportClause.elements) {
              dirReExps.push({ fromRel: target, local: el.propertyName?.text ?? el.name.text, exported: el.name.text })
            }
          }
        } else {
          for (const el of stmt.exportClause.elements) {
            const localName = el.propertyName?.text ?? el.name.text
            const localVal = locals.get(localName)
            if (localVal !== undefined) exps.set(el.name.text, localVal)
            else locReExps.push({ local: localName, exported: el.name.text })
          }
        }
      }
    }
    exportsByFile.set(file, exps)
    if (imps.length > 0) parsedImports.set(file, imps)
    if (dirReExps.length > 0) reExportDirect.set(file, dirReExps)
    if (locReExps.length > 0) reExportLocal.set(file, locReExps)
  }

  for (let pass = 0; pass < 3; pass += 1) {
    for (const [file, items] of reExportDirect) {
      const exps = exportsByFile.get(file)!
      for (const item of items) {
        const val = exportsByFile.get(item.fromRel)?.get(item.local)
        if (val !== undefined) exps.set(item.exported, val)
      }
    }
    for (const [file, items] of reExportLocal) {
      const imps = parsedImports.get(file)
      if (!imps) continue
      const exps = exportsByFile.get(file)!
      for (const item of items) {
        const imp = imps.find((entry) => entry.local === item.local)
        const val = imp ? exportsByFile.get(imp.fromRel)?.get(imp.imported) : undefined
        if (val !== undefined) exps.set(item.exported, val)
      }
    }
  }

  const importsByFile = new Map<string, Map<string, string>>()
  for (const [file, imps] of parsedImports) {
    const resolved = new Map<string, string>()
    for (const imp of imps) {
      const val = exportsByFile.get(imp.fromRel)?.get(imp.imported)
      if (val !== undefined) resolved.set(imp.local, val)
    }
    if (resolved.size > 0) importsByFile.set(file, resolved)
  }
  return importsByFile
}
