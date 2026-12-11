import { readFileSync, statSync } from "node:fs"
import { dirname, extname, resolve } from "node:path"
import ts from "typescript"

type ScheduledState = "present" | "undefined" | "absent"

interface EvalResult {
  state: ScheduledState
  cycleHit: boolean
}

interface ExportLookupResult extends EvalResult {
  found: boolean
}

type LocalBinding =
  | { kind: "state"; state: ScheduledState }
  | { kind: "expr"; expr: ts.Expression; scope: Map<string, LocalBinding>; frameId: number }
  | { kind: "fn"; fn: ts.FunctionLikeDeclaration; scope: Map<string, LocalBinding> }

interface ModuleIndex {
  filePath: string
  sourceFile: ts.SourceFile
  variables: Map<string, ts.Expression>
  functions: Map<string, ts.FunctionDeclaration>
  classes: Map<string, ts.ClassDeclaration>
  imports: Map<string, { specifier: string; importedName: string }>
}

interface AnalysisContext {
  cache: Map<string, ModuleIndex>
  visiting: Set<string>
  memo: Map<string, { found: boolean; state: ScheduledState }>
  nextFrameId: number
}

const RESOLVABLE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".mjs", ".js", ".cjs", ".jsx"] as const

function isFile(filePath: string): boolean {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".tsx") return ts.ScriptKind.TSX
  if (ext === ".jsx") return ts.ScriptKind.JSX
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function resolveRelativeModule(fromFile: string, specifier: string): string | null {
  if (specifier !== "." && specifier !== ".." && !specifier.startsWith("./") && !specifier.startsWith("../")) {
    return null
  }
  const base = resolve(dirname(fromFile), specifier)
  if (isFile(base)) return base
  const jsSwapped = base.replace(/\.(?:js|jsx|mjs|cjs)$/i, "")
  if (jsSwapped !== base) {
    for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
      if (isFile(`${jsSwapped}${ext}`)) return `${jsSwapped}${ext}`
    }
  }
  for (const ext of RESOLVABLE_EXTS) {
    if (isFile(`${base}${ext}`)) return `${base}${ext}`
  }
  for (const ext of RESOLVABLE_EXTS) {
    const indexCandidate = resolve(base, `index${ext}`)
    if (isFile(indexCandidate)) return indexCandidate
  }
  return null
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isTypeAssertionExpression(current)
    || ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function staticPropertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text
  }
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpression(name.expression)
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
  }
  return null
}

function isExplicitUndefined(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  return (ts.isIdentifier(inner) && inner.text === "undefined") || ts.isVoidExpression(inner)
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === kind) ?? false)
}

function mergeScheduledState(current: ScheduledState, incoming: ScheduledState): ScheduledState {
  return incoming === "absent" ? current : incoming
}

function indexModule(filePath: string, cache: Map<string, ModuleIndex>): ModuleIndex {
  const cached = cache.get(filePath)
  if (cached) return cached
  const source = readFileSync(filePath, "utf8")
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
  const variables = new Map<string, ts.Expression>()
  const functions = new Map<string, ts.FunctionDeclaration>()
  const classes = new Map<string, ts.ClassDeclaration>()
  const imports = new Map<string, { specifier: string; importedName: string }>()

  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) variables.set(decl.name.text, decl.initializer)
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      functions.set(stmt.name.text, stmt)
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      classes.set(stmt.name.text, stmt)
    } else if (
      ts.isImportDeclaration(stmt)
      && ts.isStringLiteral(stmt.moduleSpecifier)
      && stmt.importClause
      && !stmt.importClause.isTypeOnly
    ) {
      const specifier = stmt.moduleSpecifier.text
      if (stmt.importClause.name) imports.set(stmt.importClause.name.text, { specifier, importedName: "default" })
      if (stmt.importClause.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
        for (const elem of stmt.importClause.namedBindings.elements) {
          if (elem.isTypeOnly) continue
          imports.set(elem.name.text, { specifier, importedName: elem.propertyName?.text ?? elem.name.text })
        }
      }
    }
  }

  const index: ModuleIndex = { filePath, sourceFile, variables, functions, classes, imports }
  cache.set(filePath, index)
  return index
}

interface ScopedReturn {
  expr: ts.Expression
  scope: Map<string, LocalBinding>
}

function joinBranchResults(branches: readonly EvalResult[]): EvalResult {
  if (branches.length === 0) return { state: "absent", cycleHit: false }
  let cycleHit = false
  let allUndefined = true
  for (const branch of branches) {
    if (branch.cycleHit) cycleHit = true
    if (branch.state === "present") return { state: "present", cycleHit }
    if (branch.state !== "undefined") allUndefined = false
  }
  return { state: allUndefined ? "undefined" : "absent", cycleHit }
}

function collectFunctionScopeAndReturns(
  fn: ts.FunctionLikeDeclaration,
  argStates: readonly ScheduledState[],
  frameId: number,
  parentScope?: ReadonlyMap<string, LocalBinding>,
): ScopedReturn[] {
  const rootScope = new Map<string, LocalBinding>(parentScope)
  fn.parameters.forEach((param, idx) => {
    if (!ts.isIdentifier(param.name)) return
    if (idx < argStates.length) {
      rootScope.set(param.name.text, { kind: "state", state: argStates[idx]! })
    } else if (param.initializer) {
      rootScope.set(param.name.text, { kind: "expr", expr: param.initializer, scope: new Map(rootScope), frameId })
    } else {
      rootScope.set(param.name.text, { kind: "state", state: "absent" })
    }
  })

  if (!fn.body) return []
  if (!ts.isBlock(fn.body)) return [{ expr: fn.body, scope: rootScope }]

  const returns: ScopedReturn[] = []
  const hoistFunctions = (stmts: readonly ts.Statement[], scope: Map<string, LocalBinding>) => {
    for (const stmt of stmts) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        scope.set(stmt.name.text, { kind: "fn", fn: stmt, scope })
      }
    }
  }
  const visit = (node: ts.Node, scope: Map<string, LocalBinding>) => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return
    if (ts.isBlock(node)) {
      const blockScope = new Map(scope)
      hoistFunctions(node.statements, blockScope)
      for (const stmt of node.statements) visit(stmt, blockScope)
      return
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      scope.set(node.name.text, { kind: "expr", expr: node.initializer, scope: new Map(scope), frameId })
      return
    }
    if (ts.isReturnStatement(node) && node.expression) {
      returns.push({ expr: node.expression, scope: new Map(scope) })
      return
    }
    ts.forEachChild(node, (child) => visit(child, scope))
  }
  hoistFunctions(fn.body.statements, rootScope)
  for (const stmt of fn.body.statements) visit(stmt, rootScope)
  return returns
}

function functionBodyScheduledState(
  fn: ts.FunctionLikeDeclaration,
  argStates: readonly ScheduledState[],
  mod: ModuleIndex,
  ctx: AnalysisContext,
  parentScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  const frameId = ++ctx.nextFrameId
  const returns = collectFunctionScopeAndReturns(fn, argStates, frameId, parentScope)
  return joinBranchResults(returns.map((item) => expressionScheduledState(item.expr, mod, ctx, item.scope)))
}

function resolveCallableInModule(
  name: string,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  seen: Set<string>,
): { fn: ts.FunctionLikeDeclaration; mod: ModuleIndex; key: string } | null {
  const seenKey = `${mod.filePath}#id-call:${name}`
  if (seen.has(seenKey)) return null
  seen.add(seenKey)

  const fnDecl = mod.functions.get(name)
  if (fnDecl) return { fn: fnDecl, mod, key: `${mod.filePath}#fn:${name}` }

  const varInit = mod.variables.get(name)
  if (varInit) {
    const inner = unwrapExpression(varInit)
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
      return { fn: inner, mod, key: `${mod.filePath}#fn:${name}` }
    }
    if (ts.isIdentifier(inner)) return resolveCallableInModule(inner.text, mod, ctx, seen)
  }

  const imp = mod.imports.get(name)
  if (imp) {
    const resolved = resolveRelativeModule(mod.filePath, imp.specifier)
    if (resolved) return resolveExportedCallable(resolved, imp.importedName, ctx, seen)
  }
  return null
}

function resolveExportedCallable(
  filePath: string,
  exportName: string,
  ctx: AnalysisContext,
  seen: Set<string>,
): { fn: ts.FunctionLikeDeclaration; mod: ModuleIndex; key: string } | null {
  const seenKey = `${filePath}#export-call:${exportName}`
  if (seen.has(seenKey)) return null
  seen.add(seenKey)

  const mod = indexModule(filePath, ctx.cache)
  const starSpecifiers: string[] = []
  for (const stmt of mod.sourceFile.statements) {
    if (exportName === "default") {
      if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        const inner = unwrapExpression(stmt.expression)
        if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
          return { fn: inner, mod, key: `${filePath}#fn:default` }
        }
        if (ts.isIdentifier(inner)) return resolveCallableInModule(inner.text, mod, ctx, seen)
      }
      if (
        ts.isFunctionDeclaration(stmt)
        && stmt.body
        && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
        && hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
      ) {
        return { fn: stmt, mod, key: `${filePath}#fn:default` }
      }
    } else {
      if (
        ts.isFunctionDeclaration(stmt)
        && stmt.body
        && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
        && !hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
        && stmt.name?.text === exportName
      ) {
        return { fn: stmt, mod, key: `${filePath}#fn:${exportName}` }
      }
      if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === exportName && decl.initializer) {
            const inner = unwrapExpression(decl.initializer)
            if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
              return { fn: inner, mod, key: `${filePath}#fn:${exportName}` }
            }
            if (ts.isIdentifier(inner)) return resolveCallableInModule(inner.text, mod, ctx, seen)
          }
        }
      }
    }

    if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly || spec.name.text !== exportName) continue
        const targetName = spec.propertyName?.text ?? spec.name.text
        if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const resolved = resolveRelativeModule(filePath, stmt.moduleSpecifier.text)
          return resolved ? resolveExportedCallable(resolved, targetName, ctx, seen) : null
        }
        return resolveCallableInModule(targetName, mod, ctx, seen)
      }
    }

    if (
      exportName !== "default"
      && ts.isExportDeclaration(stmt)
      && !stmt.isTypeOnly
      && !stmt.exportClause
      && stmt.moduleSpecifier
      && ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      starSpecifiers.push(stmt.moduleSpecifier.text)
    }
  }

  for (const specifier of starSpecifiers) {
    const resolved = resolveRelativeModule(filePath, specifier)
    if (resolved) {
      const hit = resolveExportedCallable(resolved, exportName, ctx, seen)
      if (hit) return hit
    }
  }
  return null
}

function classScheduledState(
  cls: ts.ClassLikeDeclaration,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  let state: ScheduledState = "absent"
  let cycleHit = false
  if (cls.heritageClauses) {
    for (const clause of cls.heritageClauses) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
      const baseExpr = clause.types[0]?.expression
      if (baseExpr) {
        const inherited = expressionScheduledState(baseExpr, mod, ctx, localScope)
        state = mergeScheduledState(state, inherited.state)
        if (inherited.cycleHit) cycleHit = true
      }
    }
  }
  for (const member of cls.members) {
    if (
      hasModifier(member, ts.SyntaxKind.StaticKeyword)
      || hasModifier(member, ts.SyntaxKind.DeclareKeyword)
      || hasModifier(member, ts.SyntaxKind.AbstractKeyword)
    ) {
      continue
    }
    if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) {
      if (staticPropertyName(member.name) === "scheduled") state = "present"
    } else if (ts.isPropertyDeclaration(member)) {
      if (staticPropertyName(member.name) === "scheduled") {
        state = member.initializer && !isExplicitUndefined(member.initializer) ? "present" : "undefined"
      }
    }
  }
  return { state, cycleHit }
}

function shorthandScheduledIsUndefined(mod: ModuleIndex, localScope?: ReadonlyMap<string, LocalBinding>): boolean {
  const localBinding = localScope?.get("scheduled")
  if (localBinding) {
    return localBinding.kind === "expr" ? isExplicitUndefined(localBinding.expr) : false
  }
  const modInit = mod.variables.get("scheduled")
  return modInit ? isExplicitUndefined(modInit) : false
}

function extractScheduledAccessBase(expr: ts.Expression): ts.Expression | null {
  const inner = unwrapExpression(expr)
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "scheduled") {
    return inner.expression
  }
  if (
    ts.isElementAccessExpression(inner)
    && inner.argumentExpression
    && (ts.isStringLiteral(inner.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(inner.argumentExpression))
    && inner.argumentExpression.text === "scheduled"
  ) {
    return inner.expression
  }
  return null
}

function extractScheduledGuardBase(expr: ts.Expression): { base: ts.Expression; negated: boolean } | null {
  const inner = unwrapExpression(expr)
  const direct = extractScheduledAccessBase(inner)
  if (direct) return { base: direct, negated: false }

  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    const sub = extractScheduledGuardBase(inner.operand)
    return sub ? { base: sub.base, negated: !sub.negated } : null
  }
  if (
    ts.isCallExpression(inner)
    && ts.isIdentifier(inner.expression)
    && inner.expression.text === "Boolean"
    && inner.arguments.length === 1
  ) {
    return extractScheduledGuardBase(inner.arguments[0]!)
  }
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind
    if (op === ts.SyntaxKind.InKeyword) {
      const lhs = unwrapExpression(inner.left)
      if ((ts.isStringLiteral(lhs) || ts.isNoSubstitutionTemplateLiteral(lhs)) && lhs.text === "scheduled") {
        return { base: inner.right, negated: false }
      }
    }
    const isEq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken
    const isNeq = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken
    if (isEq || isNeq) {
      const checkPair = (a: ts.Expression, b: ts.Expression) => {
        const ua = unwrapExpression(a)
        const ub = unwrapExpression(b)
        if (ts.isTypeOfExpression(ua) && (ts.isStringLiteral(ub) || ts.isNoSubstitutionTemplateLiteral(ub))) {
          const base = extractScheduledAccessBase(ua.expression)
          if (!base) return null
          if (ub.text === "function") return { base, negated: isNeq }
          if (ub.text === "undefined") return { base, negated: isEq }
        }
        const base = extractScheduledAccessBase(ua)
        if (base && (isExplicitUndefined(ub) || ub.kind === ts.SyntaxKind.NullKeyword)) {
          return { base, negated: isEq }
        }
        return null
      }
      return checkPair(inner.left, inner.right) ?? checkPair(inner.right, inner.left)
    }
  }
  return null
}

function evaluateScheduledGuard(
  condition: ts.Expression,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): { known: boolean; truthy: boolean; cycleHit: boolean } {
  const guard = extractScheduledGuardBase(condition)
  if (!guard) return { known: false, truthy: false, cycleHit: false }
  const baseRes = expressionScheduledState(guard.base, mod, ctx, localScope)
  if (baseRes.cycleHit) return { known: false, truthy: false, cycleHit: true }
  const present = baseRes.state === "present"
  return { known: true, truthy: guard.negated ? !present : present, cycleHit: false }
}

function evaluateScheduledPropertyInitializer(
  init: ts.Expression,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  const inner = unwrapExpression(init)
  if (isExplicitUndefined(inner)) return { state: "undefined", cycleHit: false }

  const accessBase = extractScheduledAccessBase(inner)
  if (accessBase) {
    const baseRes = expressionScheduledState(accessBase, mod, ctx, localScope)
    return { state: baseRes.state === "present" ? "present" : "undefined", cycleHit: baseRes.cycleHit }
  }
  if (ts.isConditionalExpression(inner)) {
    const guard = evaluateScheduledGuard(inner.condition, mod, ctx, localScope)
    if (guard.known) {
      const picked = evaluateScheduledPropertyInitializer(
        guard.truthy ? inner.whenTrue : inner.whenFalse,
        mod,
        ctx,
        localScope,
      )
      return { state: picked.state, cycleHit: guard.cycleHit || picked.cycleHit }
    }
    return joinBranchResults([
      evaluateScheduledPropertyInitializer(inner.whenTrue, mod, ctx, localScope),
      evaluateScheduledPropertyInitializer(inner.whenFalse, mod, ctx, localScope),
    ])
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    const guard = evaluateScheduledGuard(inner.left, mod, ctx, localScope)
    if (guard.known) {
      if (!guard.truthy) return { state: "undefined", cycleHit: guard.cycleHit }
      const rhs = evaluateScheduledPropertyInitializer(inner.right, mod, ctx, localScope)
      return { state: rhs.state, cycleHit: guard.cycleHit || rhs.cycleHit }
    }
    return joinBranchResults([
      evaluateScheduledPropertyInitializer(inner.right, mod, ctx, localScope),
      { state: "undefined", cycleHit: guard.cycleHit },
    ])
  }
  return { state: "present", cycleHit: false }
}

function applyObjectLiteralScheduled(
  obj: ts.ObjectLiteralExpression,
  initial: EvalResult,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  let state: ScheduledState = initial.state
  let cycleHit = initial.cycleHit
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const spread = expressionScheduledState(prop.expression, mod, ctx, localScope)
      state = mergeScheduledState(state, spread.state)
      if (spread.cycleHit) cycleHit = true
      continue
    }
    if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop)) {
      if (staticPropertyName(prop.name) === "scheduled") state = "present"
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === "scheduled") {
        state = shorthandScheduledIsUndefined(mod, localScope) ? "undefined" : "present"
      }
    } else if (ts.isPropertyAssignment(prop)) {
      if (staticPropertyName(prop.name) === "scheduled") {
        const initRes = evaluateScheduledPropertyInitializer(prop.initializer, mod, ctx, localScope)
        state = initRes.state
        if (initRes.cycleHit) cycleHit = true
      }
    }
  }
  return { state, cycleHit }
}

function invokeCallable(
  fn: ts.FunctionLikeDeclaration,
  targetMod: ModuleIndex,
  callKey: string,
  argResults: readonly EvalResult[],
  ctx: AnalysisContext,
  parentScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  const argCycleHit = argResults.some((r) => r.cycleHit)
  const cached = !parentScope ? ctx.memo.get(callKey) : undefined
  if (cached) return { state: cached.state, cycleHit: argCycleHit }
  if (ctx.visiting.has(callKey)) return { state: "absent", cycleHit: true }

  ctx.visiting.add(callKey)
  try {
    const bodyResult = functionBodyScheduledState(
      fn,
      argResults.map((r) => r.state),
      targetMod,
      ctx,
      parentScope,
    )
    const combinedCycle = argCycleHit || bodyResult.cycleHit
    if (!parentScope && !combinedCycle) {
      ctx.memo.set(callKey, { found: true, state: bodyResult.state })
    }
    return { state: bodyResult.state, cycleHit: combinedCycle }
  } finally {
    ctx.visiting.delete(callKey)
  }
}

function expressionScheduledState(
  expr: ts.Expression,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  const inner = unwrapExpression(expr)
  if (ts.isObjectLiteralExpression(inner)) {
    return applyObjectLiteralScheduled(inner, { state: "absent", cycleHit: false }, mod, ctx, localScope)
  }
  if (ts.isClassExpression(inner)) {
    return classScheduledState(inner, mod, ctx, localScope)
  }
  if (ts.isIdentifier(inner)) {
    return identifierScheduledState(inner.text, mod, ctx, localScope)
  }
  if (ts.isConditionalExpression(inner)) {
    const guard = evaluateScheduledGuard(inner.condition, mod, ctx, localScope)
    if (guard.known) {
      const picked = expressionScheduledState(
        guard.truthy ? inner.whenTrue : inner.whenFalse,
        mod,
        ctx,
        localScope,
      )
      return { state: picked.state, cycleHit: guard.cycleHit || picked.cycleHit }
    }
    return joinBranchResults([
      expressionScheduledState(inner.whenTrue, mod, ctx, localScope),
      expressionScheduledState(inner.whenFalse, mod, ctx, localScope),
    ])
  }
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const guard = evaluateScheduledGuard(inner.left, mod, ctx, localScope)
      if (guard.known) {
        if (!guard.truthy) return { state: "absent", cycleHit: guard.cycleHit }
        const rhs = expressionScheduledState(inner.right, mod, ctx, localScope)
        return { state: rhs.state, cycleHit: guard.cycleHit || rhs.cycleHit }
      }
      return joinBranchResults([
        expressionScheduledState(inner.right, mod, ctx, localScope),
        { state: "absent", cycleHit: guard.cycleHit },
      ])
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      return joinBranchResults([
        expressionScheduledState(inner.left, mod, ctx, localScope),
        expressionScheduledState(inner.right, mod, ctx, localScope),
      ])
    }
  }
  if (ts.isCallExpression(inner)) {
    const callee = unwrapExpression(inner.expression)
    if (
      ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(callee.expression)
      && callee.expression.text === "Object"
      && callee.name.text === "assign"
    ) {
      let result: EvalResult = { state: "absent", cycleHit: false }
      for (const arg of inner.arguments) {
        const unwrappedArg = unwrapExpression(arg)
        if (ts.isObjectLiteralExpression(unwrappedArg)) {
          result = applyObjectLiteralScheduled(unwrappedArg, result, mod, ctx, localScope)
        } else {
          const argRes = expressionScheduledState(unwrappedArg, mod, ctx, localScope)
          result = {
            state: mergeScheduledState(result.state, argRes.state),
            cycleHit: result.cycleHit || argRes.cycleHit,
          }
        }
      }
      return result
    }
    if (ts.isIdentifier(callee)) {
      const argResults = inner.arguments.map((arg) => expressionScheduledState(arg, mod, ctx, localScope))
      const argSig = argResults.map((r) => r.state).join(",")
      const localBinding = localScope?.get(callee.text)
      if (localBinding) {
        if (localBinding.kind === "fn") {
          return invokeCallable(
            localBinding.fn,
            mod,
            `${mod.filePath}#local-fn:${callee.text}@${localBinding.fn.pos}(${argSig})`,
            argResults,
            ctx,
            localBinding.scope,
          )
        }
        if (localBinding.kind === "expr") {
          const targetExpr = unwrapExpression(localBinding.expr)
          if (ts.isArrowFunction(targetExpr) || ts.isFunctionExpression(targetExpr)) {
            return invokeCallable(
              targetExpr,
              mod,
              `${mod.filePath}#local-fn:${callee.text}@${targetExpr.pos}(${argSig})`,
              argResults,
              ctx,
              localBinding.scope,
            )
          }
        }
        return { state: "absent", cycleHit: argResults.some((r) => r.cycleHit) }
      }
      const target = resolveCallableInModule(callee.text, mod, ctx, new Set())
      if (target) {
        return invokeCallable(target.fn, target.mod, `${target.key}(${argSig})`, argResults, ctx)
      }
    }
  }
  return { state: "absent", cycleHit: false }
}

function exportedSymbolScheduledState(
  filePath: string,
  exportName: string,
  ctx: AnalysisContext,
): ExportLookupResult {
  const visitKey = `${filePath}#export:${exportName}`
  const cached = ctx.memo.get(visitKey)
  if (cached) return { found: cached.found, state: cached.state, cycleHit: false }
  if (ctx.visiting.has(visitKey)) return { found: false, state: "absent", cycleHit: true }
  ctx.visiting.add(visitKey)

  try {
    const mod = indexModule(filePath, ctx.cache)
    let result: ExportLookupResult = { found: false, state: "absent", cycleHit: false }
    const starSpecifiers: string[] = []

    for (const stmt of mod.sourceFile.statements) {
      if (exportName === "default") {
        if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
          const evaluated = expressionScheduledState(stmt.expression, mod, ctx)
          result = { found: true, ...evaluated }
          break
        }
        if (
          ts.isClassDeclaration(stmt)
          && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
          && hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
        ) {
          result = { found: true, ...classScheduledState(stmt, mod, ctx) }
          break
        }
        if (
          ts.isFunctionDeclaration(stmt)
          && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
          && hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
        ) {
          result = { found: true, state: "absent", cycleHit: false }
          break
        }
      } else {
        if (ts.isVariableStatement(stmt) && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)) {
          let matched = false
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === exportName && decl.initializer) {
              result = { found: true, ...expressionScheduledState(decl.initializer, mod, ctx) }
              matched = true
              break
            }
          }
          if (matched) break
        }
        if (
          ts.isClassDeclaration(stmt)
          && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
          && !hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
          && stmt.name?.text === exportName
        ) {
          result = { found: true, ...classScheduledState(stmt, mod, ctx) }
          break
        }
        if (
          ts.isFunctionDeclaration(stmt)
          && hasModifier(stmt, ts.SyntaxKind.ExportKeyword)
          && !hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
          && stmt.name?.text === exportName
        ) {
          result = { found: true, state: "absent", cycleHit: false }
          break
        }
      }

      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        let matched = false
        for (const spec of stmt.exportClause.elements) {
          if (spec.isTypeOnly || spec.name.text !== exportName) continue
          const targetName = spec.propertyName?.text ?? spec.name.text
          if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
            const resolved = resolveRelativeModule(filePath, stmt.moduleSpecifier.text)
            result = resolved
              ? exportedSymbolScheduledState(resolved, targetName, ctx)
              : { found: true, state: "absent", cycleHit: false }
          } else {
            result = resolveLocalExportBinding(targetName, mod, ctx)
          }
          matched = true
          break
        }
        if (matched) break
      }

      if (
        exportName !== "default"
        && ts.isExportDeclaration(stmt)
        && !stmt.isTypeOnly
        && !stmt.exportClause
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        starSpecifiers.push(stmt.moduleSpecifier.text)
      }
    }

    if (!result.found) {
      let sawCycle = result.cycleHit
      for (const specifier of starSpecifiers) {
        const resolved = resolveRelativeModule(filePath, specifier)
        if (!resolved) continue
        const delegated = exportedSymbolScheduledState(resolved, exportName, ctx)
        if (delegated.found) {
          result = { found: true, state: delegated.state, cycleHit: sawCycle || delegated.cycleHit }
          break
        }
        if (delegated.cycleHit) sawCycle = true
      }
      if (!result.found && sawCycle) {
        result = { found: false, state: "absent", cycleHit: true }
      }
    }

    if (!result.cycleHit) {
      ctx.memo.set(visitKey, { found: result.found, state: result.state })
    }
    return result
  } finally {
    ctx.visiting.delete(visitKey)
  }
}

function resolveLocalExportBinding(
  name: string,
  mod: ModuleIndex,
  ctx: AnalysisContext,
): ExportLookupResult {
  if (mod.variables.has(name) || mod.classes.has(name) || mod.functions.has(name)) {
    return { found: true, ...identifierScheduledState(name, mod, ctx) }
  }
  const imp = mod.imports.get(name)
  if (imp) {
    const resolved = resolveRelativeModule(mod.filePath, imp.specifier)
    return resolved
      ? exportedSymbolScheduledState(resolved, imp.importedName, ctx)
      : { found: true, state: "absent", cycleHit: false }
  }
  return { found: false, state: "absent", cycleHit: false }
}

function identifierScheduledState(
  name: string,
  mod: ModuleIndex,
  ctx: AnalysisContext,
  localScope?: ReadonlyMap<string, LocalBinding>,
): EvalResult {
  const localBinding = localScope?.get(name)
  if (localBinding) {
    if (localBinding.kind === "state") return { state: localBinding.state, cycleHit: false }
    if (localBinding.kind === "fn") return { state: "absent", cycleHit: false }
    const localKey = `${mod.filePath}#local:${localBinding.frameId}:${name}@${localBinding.expr.pos}`
    if (ctx.visiting.has(localKey)) return { state: "absent", cycleHit: true }
    ctx.visiting.add(localKey)
    try {
      return expressionScheduledState(localBinding.expr, mod, ctx, localBinding.scope)
    } finally {
      ctx.visiting.delete(localKey)
    }
  }

  const visitKey = `${mod.filePath}#id:${name}`
  const cached = ctx.memo.get(visitKey)
  if (cached) return { state: cached.state, cycleHit: false }
  if (ctx.visiting.has(visitKey)) return { state: "absent", cycleHit: true }
  ctx.visiting.add(visitKey)

  try {
    let evaluated: EvalResult = { state: "absent", cycleHit: false }
    const varInit = mod.variables.get(name)
    if (varInit) {
      evaluated = expressionScheduledState(varInit, mod, ctx)
    } else {
      const cls = mod.classes.get(name)
      if (cls) {
        evaluated = classScheduledState(cls, mod, ctx)
      } else {
        const imp = mod.imports.get(name)
        if (imp) {
          const resolved = resolveRelativeModule(mod.filePath, imp.specifier)
          if (resolved) {
            const exported = exportedSymbolScheduledState(resolved, imp.importedName, ctx)
            evaluated = { state: exported.state, cycleHit: exported.cycleHit }
          }
        }
      }
    }
    if (!evaluated.cycleHit) {
      ctx.memo.set(visitKey, { found: true, state: evaluated.state })
    }
    return evaluated
  } finally {
    ctx.visiting.delete(visitKey)
  }
}

export function inspectWorkerEntryScheduled(entryPath: string): { foundDefaultExport: boolean; hasScheduled: boolean } {
  const ctx: AnalysisContext = {
    cache: new Map(),
    visiting: new Set(),
    memo: new Map(),
    nextFrameId: 0,
  }
  const result = exportedSymbolScheduledState(entryPath, "default", ctx)
  return { foundDefaultExport: result.found, hasScheduled: result.state === "present" }
}
