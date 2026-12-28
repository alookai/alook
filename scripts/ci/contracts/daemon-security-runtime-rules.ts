import ts from "typescript"
import { lineOf, propName, scriptKindFor, unwrap } from "./ast-scan-helpers"
import {
  findFunctionByName,
  MAX_SAFE_TIMEOUT_MS,
  type DaemonSecurityViolation,
} from "./daemon-security-contract"

// ---------------------------------------------------------------------------
// Rule A: O_NOFOLLOW + fstat.isFile() in src/daemon/src/triggers/** & helpers
// ---------------------------------------------------------------------------

const FS_MODULE_SPECS = new Set(["fs", "node:fs", "fs/promises", "node:fs/promises"])
const UNSAFE_TRIGGER_FS_METHODS = new Set([
  "readFile", "readFileSync", "writeFile", "writeFileSync",
  "appendFile", "appendFileSync", "createReadStream", "createWriteStream",
  "copyFile", "copyFileSync",
])
const OPEN_FS_METHODS = new Set(["open", "openSync"])

function collectFsBindings(sf: ts.SourceFile): {
  direct: Map<string, string>
  namespaces: Set<string>
} {
  const direct = new Map<string, string>()
  const namespaces = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!FS_MODULE_SPECS.has(stmt.moduleSpecifier.text)) continue
    if (!stmt.importClause || stmt.importClause.isTypeOnly) continue
    if (stmt.importClause.name) namespaces.add(stmt.importClause.name.text)
    const bindings = stmt.importClause.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue
        direct.set(el.name.text, el.propertyName?.text ?? el.name.text)
      }
    }
  }
  return { direct, namespaces }
}

function resolveFsCallMethod(
  callee: ts.Expression,
  direct: ReadonlyMap<string, string>,
  namespaces: ReadonlySet<string>,
): string | null {
  const expr = unwrap(callee)
  if (ts.isIdentifier(expr)) return direct.get(expr.text) ?? null
  if (ts.isPropertyAccessExpression(expr)) {
    const base = unwrap(expr.expression)
    if (ts.isIdentifier(base) && namespaces.has(base.text)) return expr.name.text
    if (
      ts.isPropertyAccessExpression(base)
      && base.name.text === "promises"
      && ts.isIdentifier(unwrap(base.expression))
      && namespaces.has((unwrap(base.expression) as ts.Identifier).text)
    ) {
      return expr.name.text
    }
  }
  return null
}

function scanNodeFeatures(root: ts.Node): {
  hasNoFollow: boolean
  hasNonBlock: boolean
  hasExcl: boolean
  hasFstat: boolean
  hasIsFile: boolean
  hasOpen: boolean
  hasReadLoop: boolean
  hasUnboundedReadFile: boolean
} {
  const out = {
    hasNoFollow: false,
    hasNonBlock: false,
    hasExcl: false,
    hasFstat: false,
    hasIsFile: false,
    hasOpen: false,
    hasReadLoop: false,
    hasUnboundedReadFile: false,
  }
  const visit = (node: ts.Node, inLoop: boolean) => {
    const ident = ts.isIdentifier(node)
      ? node.text
      : ts.isPropertyAccessExpression(node)
        ? node.name.text
        : null
    if (ident === "O_NOFOLLOW") out.hasNoFollow = true
    if (ident === "O_NONBLOCK") out.hasNonBlock = true
    if (ident === "O_EXCL") out.hasExcl = true
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null
      if (name === "fstat" || name === "fstatSync" || name === "stat") out.hasFstat = true
      if (name === "isFile") out.hasIsFile = true
      if (name === "open" || name === "openSync") out.hasOpen = true
      if (inLoop && (name === "read" || name === "readSync")) out.hasReadLoop = true
      if (name === "readFile" || name === "readFileSync") out.hasUnboundedReadFile = true
    }
    const nextInLoop =
      inLoop || ts.isWhileStatement(node) || ts.isForStatement(node) || ts.isDoStatement(node)
    ts.forEachChild(node, (child) => visit(child, nextInLoop))
  }
  visit(root, false)
  return out
}

function enclosingFunctionOrFile(node: ts.Node, sf: ts.SourceFile): ts.Node {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) return cur
  }
  return sf
}

export function inspectTriggersRegularFileIo(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const { direct, namespaces } = collectFsBindings(sf)
  if (direct.size === 0 && namespaces.size === 0) return []
  const violations: DaemonSecurityViolation[] = []

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const method = resolveFsCallMethod(node.expression, direct, namespaces)
      if (method && UNSAFE_TRIGGER_FS_METHODS.has(method)) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "triggers-nofollow-regular-file-io",
          detail: `Raw fs.${method}() is forbidden in triggers/; use readPrivateRegularFile / `
            + "readBoundedRegularFileUtf8 / writePrivateTextAtomic / writePrivateTextExclusive.",
        })
      } else if (method && OPEN_FS_METHODS.has(method)) {
        const scope = enclosingFunctionOrFile(node, sf)
        const feats = scanNodeFeatures(scope)
        if (!feats.hasNoFollow || !feats.hasFstat || !feats.hasIsFile) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "triggers-nofollow-regular-file-io",
            detail: `fs.${method}() in triggers/ must pass O_NOFOLLOW and verify fstat().isFile().`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

export function inspectPrivateFileHelpers(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []

  for (const fnName of ["readPrivateRegularFile", "readBoundedRegularFileUtf8"] as const) {
    const fn = findFunctionByName(sf, fnName)
    if (!fn) continue
    const feats = scanNodeFeatures(fn)
    if (
      !feats.hasOpen
      || !feats.hasNoFollow
      || !feats.hasNonBlock
      || !feats.hasFstat
      || !feats.hasIsFile
      || !feats.hasReadLoop
      || feats.hasUnboundedReadFile
    ) {
      violations.push({
        file: relPath,
        line: lineOf(sf, fn),
        rule: "triggers-nofollow-regular-file-io",
        detail: `${fnName} must open with O_NOFOLLOW | O_NONBLOCK, verify fstatSync().isFile(), `
          + "and read in bounded chunks (never unbounded readFileSync).",
      })
    }
  }

  const writeExcl = findFunctionByName(sf, "writePrivateTextExclusive")
  if (writeExcl) {
    const feats = scanNodeFeatures(writeExcl)
    if (!feats.hasOpen || !feats.hasNoFollow || !feats.hasExcl || !feats.hasFstat || !feats.hasIsFile) {
      violations.push({
        file: relPath,
        line: lineOf(sf, writeExcl),
        rule: "triggers-nofollow-regular-file-io",
        detail: "writePrivateTextExclusive must open with O_EXCL | O_NOFOLLOW and verify fstatSync().isFile().",
      })
    }
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule B: Strict env scrubbing for user scripts / tool runners / probes
// ---------------------------------------------------------------------------

const CHILD_SPAWN_METHODS = new Set([
  "spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork",
])

function findLocalInit(fromNode: ts.Node, name: string): ts.Expression | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (let i = cur.statements.length - 1; i >= 0; i -= 1) {
        const stmt = cur.statements[i]!
        if (stmt.pos >= fromNode.pos) continue
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
            return unwrap(decl.initializer)
          }
        }
      }
    }
  }
  return undefined
}

function exprUsesAllowedScrubber(
  expr: ts.Expression | undefined,
  fromNode: ts.Node,
  allowedScrubbers: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const callee = unwrap(u.expression)
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null
    if (name && allowedScrubbers.has(name)) return true
    if (name === "sanitizeChildEnv" && u.arguments.length >= 1) {
      return exprUsesAllowedScrubber(u.arguments[0], fromNode, allowedScrubbers, depth + 1)
    }
    return false
  }
  if (ts.isIdentifier(u)) {
    return exprUsesAllowedScrubber(findLocalInit(fromNode, u.text), fromNode, allowedScrubbers, depth + 1)
  }
  return false
}

function extractEnvFromOptionsArg(
  optsArg: ts.Expression | undefined,
  callNode: ts.Node,
): ts.Expression | undefined {
  if (!optsArg) return undefined
  const raw = unwrap(optsArg)
  const obj = ts.isObjectLiteralExpression(raw)
    ? raw
    : ts.isIdentifier(raw)
      ? (() => {
          const init = findLocalInit(callNode, raw.text)
          return init && ts.isObjectLiteralExpression(init) ? init : undefined
        })()
      : undefined
  if (!obj) return undefined
  let envExpr: ts.Expression | undefined
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = propName(prop.name)
      if (name === "env") envExpr = prop.initializer
      else if (name === undefined) envExpr = undefined
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") {
      envExpr = prop.name
    } else if (ts.isSpreadAssignment(prop)) {
      envExpr = undefined
    }
  }
  return envExpr
}

export function inspectUserRunnerEnvScrub(
  relPath: string,
  source: string,
  allowedScrubbers: ReadonlySet<string>,
): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const childDirect = new Map<string, string>()
  const childNs = new Set<string>()
  const workerCtors = new Set<string>()
  const spawnWrappers = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!stmt.importClause || stmt.importClause.isTypeOnly) continue
    const spec = stmt.moduleSpecifier.text
    const bindings = stmt.importClause.namedBindings
    if (spec === "child_process" || spec === "node:child_process") {
      if (stmt.importClause.name) childNs.add(stmt.importClause.name.text)
      if (bindings && ts.isNamespaceImport(bindings)) childNs.add(bindings.name.text)
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text
          if (!el.isTypeOnly && CHILD_SPAWN_METHODS.has(imported)) childDirect.set(el.name.text, imported)
        }
      }
    } else if (spec === "worker_threads" || spec === "node:worker_threads") {
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text
          if (!el.isTypeOnly && imported === "Worker") workerCtors.add(el.name.text)
        }
      }
    } else if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = el.propertyName?.text ?? el.name.text
        if (!el.isTypeOnly && imported === "spawnAgentProcess") spawnWrappers.add(el.name.text)
      }
    }
  }

  const resolveSpawnKind = (expr: ts.Expression, callNode: ts.Node, depth = 0): string | null => {
    if (depth > 3) return null
    const u = unwrap(expr)
    if (ts.isIdentifier(u)) {
      if (spawnWrappers.has(u.text)) return "spawnAgentProcess"
      const init = findLocalInit(callNode, u.text)
      if (init) return resolveSpawnKind(init, callNode, depth + 1)
      return childDirect.get(u.text) ?? null
    }
    if (ts.isPropertyAccessExpression(u)) {
      const target = unwrap(u.expression)
      if (ts.isIdentifier(target) && childNs.has(target.text) && CHILD_SPAWN_METHODS.has(u.name.text)) {
        return u.name.text
      }
    }
    if (
      ts.isBinaryExpression(u)
      && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      return resolveSpawnKind(u.right, callNode, depth + 1) ?? resolveSpawnKind(u.left, callNode, depth + 1)
    }
    if (
      ts.isCallExpression(u)
      && u.arguments[0]
      && ((ts.isIdentifier(u.expression) && u.expression.text === "promisify")
        || (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "promisify"))
    ) {
      return resolveSpawnKind(u.arguments[0], callNode, depth + 1)
    }
    return null
  }

  const violations: DaemonSecurityViolation[] = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const kind = resolveSpawnKind(node.expression, node)
      if (kind) {
        const optsArg = kind === "exec" || kind === "execSync"
          ? node.arguments[1]
          : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
        const envExpr = extractEnvFromOptionsArg(optsArg, node)
        if (!exprUsesAllowedScrubber(envExpr, node, allowedScrubbers)) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "user-runner-strict-env-scrub",
            detail: `${kind}() must scrub env via ${[...allowedScrubbers].join(" / ")} `
              + "(stripping ALOOK_*, LD_*, DYLD_*, NODE_OPTIONS).",
          })
        }
      }
    } else if (ts.isNewExpression(node)) {
      const ctor = unwrap(node.expression)
      if (ts.isIdentifier(ctor) && workerCtors.has(ctor.text)) {
        const envExpr = extractEnvFromOptionsArg(node.arguments?.[1], node)
        if (!exprUsesAllowedScrubber(envExpr, node, allowedScrubbers)) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "user-runner-strict-env-scrub",
            detail: `new Worker() must scrub env via ${[...allowedScrubbers].join(" / ")} `
              + "(stripping ALOOK_*, LD_*, DYLD_*, NODE_OPTIONS).",
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

export function inspectComputerDriverFactoryRedaction(relPath: string, source: string): DaemonSecurityViolation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []
  let foundCall = false
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "createComputerDriver"
    ) {
      foundCall = true
      const opts = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
      let hasAlookRedact = false
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const prop of opts.properties) {
          if (ts.isPropertyAssignment(prop) && propName(prop.name) === "redactEnvPatterns") {
            const val = unwrap(prop.initializer)
            if (ts.isArrayLiteralExpression(val)) {
              hasAlookRedact = val.elements.some(
                (el) => ts.isRegularExpressionLiteral(el) && el.text.toUpperCase().includes("ALOOK_"),
              )
            }
          }
        }
      }
      if (!hasAlookRedact) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "user-runner-strict-env-scrub",
          detail: "createComputerDriver() must pass redactEnvPatterns including /^ALOOK_/i.",
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (!foundCall) {
    violations.push({
      file: relPath,
      line: 1,
      rule: "user-runner-strict-env-scrub",
      detail: `Expected createComputerDriver() call in ${relPath}.`,
    })
  }
  return violations
}

// ---------------------------------------------------------------------------
// Rule C: setTimeout 32-bit overflow guard (MAX_TIMEOUT_MS = 2_147_483_647)
// ---------------------------------------------------------------------------

const LONG_DELAY_PROP_RE = /(?:interval|retention|ttl|lifetime|expiry|inactivity|schedule|delay|sleep|idle)/i
const CLAMP_HELPER_NAMES = new Set(["clampTimeoutMs"])
const MAX_CAP_IDENT_RE = /^MAX_TIMEOUT_MS$/
const MAX_CAP_METHOD_RE = /^maxTimerDelayMs$/

function evalConstNumber(
  expr: ts.Expression,
  fromNode: ts.Node,
  depth = 0,
): number | null {
  if (depth > 5) return null
  const u = unwrap(expr)
  if (ts.isNumericLiteral(u)) return Number(u.text)
  if (ts.isPrefixUnaryExpression(u)) {
    const inner = evalConstNumber(u.operand, fromNode, depth + 1)
    if (inner === null) return null
    if (u.operator === ts.SyntaxKind.MinusToken) return -inner
    if (u.operator === ts.SyntaxKind.PlusToken) return inner
    return null
  }
  if (ts.isBinaryExpression(u)) {
    const left = evalConstNumber(u.left, fromNode, depth + 1)
    const right = evalConstNumber(u.right, fromNode, depth + 1)
    if (left === null || right === null) return null
    switch (u.operatorToken.kind) {
      case ts.SyntaxKind.AsteriskToken: return left * right
      case ts.SyntaxKind.PlusToken: return left + right
      case ts.SyntaxKind.MinusToken: return left - right
      case ts.SyntaxKind.SlashToken: return right !== 0 ? left / right : null
      case ts.SyntaxKind.AsteriskAsteriskToken: return left ** right
      default: return null
    }
  }
  if (ts.isIdentifier(u)) {
    const init = findLocalInit(fromNode, u.text)
    return init ? evalConstNumber(init, fromNode, depth + 1) : null
  }
  return null
}

function isClampedDelayExpr(expr: ts.Expression, fromNode: ts.Node, depth = 0): boolean {
  if (depth > 4) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u)) {
    const callee = unwrap(u.expression)
    if (ts.isIdentifier(callee) && CLAMP_HELPER_NAMES.has(callee.text)) return true
    if (
      ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(unwrap(callee.expression))
      && (unwrap(callee.expression) as ts.Identifier).text === "Math"
      && callee.name.text === "min"
    ) {
      return u.arguments.some((arg) => {
        const a = unwrap(arg)
        const c = evalConstNumber(a, fromNode, depth + 1)
        if (c !== null && c >= 0 && c <= MAX_SAFE_TIMEOUT_MS) return true
        if (ts.isIdentifier(a) && MAX_CAP_IDENT_RE.test(a.text)) return true
        if (ts.isCallExpression(a)) {
          const ac = unwrap(a.expression)
          const name = ts.isIdentifier(ac)
            ? ac.text
            : ts.isPropertyAccessExpression(ac)
              ? ac.name.text
              : ""
          if (MAX_CAP_METHOD_RE.test(name)) return true
        }
        return false
      })
    }
  }
  if (ts.isIdentifier(u)) {
    const init = findLocalInit(fromNode, u.text)
    return init ? isClampedDelayExpr(init, fromNode, depth + 1) : false
  }
  return false
}

function hasRiskyUnclampedArithmetic(
  expr: ts.Expression,
  fromNode: ts.Node,
  sf: ts.SourceFile,
  depth = 0,
): string | null {
  if (depth > 3) return null
  const u = unwrap(expr)
  if (isClampedDelayExpr(u, fromNode, depth)) return null

  if (ts.isIdentifier(u)) {
    const init = findLocalInit(fromNode, u.text)
    return init ? hasRiskyUnclampedArithmetic(init, fromNode, sf, depth + 1) : null
  }

  let risk: string | null = null
  const visit = (node: ts.Node) => {
    if (risk) return
    if (ts.isCallExpression(node) && isClampedDelayExpr(node, fromNode, depth + 1)) return
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.AsteriskAsteriskToken) {
        risk = "unclamped exponential (**) delay"
        return
      }
      if (op === ts.SyntaxKind.AsteriskToken) {
        const lConst = evalConstNumber(node.left, fromNode, depth + 1)
        const rConst = evalConstNumber(node.right, fromNode, depth + 1)
        const hasLargeUnit =
          (lConst !== null && lConst >= 1_000 && rConst === null)
          || (rConst !== null && rConst >= 1_000 && lConst === null)
        if (hasLargeUnit) {
          risk = `unclamped large-unit multiplication (${node.getText(sf)})`
          return
        }
      }
      if (op === ts.SyntaxKind.MinusToken) {
        const rightText = node.right.getText(sf)
        if (/\b(?:Date\.now|nowMs|now)\s*\(\s*\)/.test(rightText)) {
          risk = `unclamped timestamp diff (${node.getText(sf)})`
          return
        }
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const recv = unwrap(node.expression.expression)
      if (ts.isIdentifier(recv) && recv.text === "Math" && node.expression.name.text === "pow") {
        risk = "unclamped Math.pow() delay"
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(u)
  return risk
}

function isUnclampedConfigLongDelayProp(expr: ts.Expression, sf: ts.SourceFile): boolean {
  const u = unwrap(expr)
  if (!ts.isPropertyAccessExpression(u)) return false
  if (!LONG_DELAY_PROP_RE.test(u.name.text)) return false
  const root = u.expression.getText(sf)
  return /\b(?:config|opts|options|host|record|this)\b/.test(root)
}

export function inspectSetTimeoutOverflowGuard(
  relPath: string,
  source: string,
  options: { requireClampOnNonLiteral?: boolean } = {},
): DaemonSecurityViolation[] {
  if (!source.includes("setTimeout") && !source.includes("MAX_TIMEOUT_MS")) return []
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: DaemonSecurityViolation[] = []

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === "MAX_TIMEOUT_MS"
      && node.initializer
    ) {
      const val = evalConstNumber(node.initializer, node)
      if (val === null || val <= 0 || val > MAX_SAFE_TIMEOUT_MS) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "settimeout-32bit-overflow-guard",
          detail: `MAX_TIMEOUT_MS must be a constant <= ${MAX_SAFE_TIMEOUT_MS} (got ${String(val)}).`,
        })
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "setTimeout"
      && node.arguments.length >= 2
    ) {
      const delayArg = node.arguments[1]!
      const constVal = evalConstNumber(delayArg, node)
      if (constVal !== null && constVal > MAX_SAFE_TIMEOUT_MS) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "settimeout-32bit-overflow-guard",
          detail: `setTimeout delay (${constVal}ms) exceeds 32-bit signed max ${MAX_SAFE_TIMEOUT_MS}ms.`,
        })
      } else if (!isClampedDelayExpr(delayArg, node)) {
        const arithRisk = hasRiskyUnclampedArithmetic(delayArg, node, sf)
        if (arithRisk) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "settimeout-32bit-overflow-guard",
            detail: `Raw setTimeout with ${arithRisk}; clamp via clampTimeoutMs() or Math.min(..., MAX_TIMEOUT_MS).`,
          })
        } else if (isUnclampedConfigLongDelayProp(delayArg, sf)) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "settimeout-32bit-overflow-guard",
            detail: `Raw setTimeout with configurable delay ${delayArg.getText(sf)}; clamp via clampTimeoutMs().`,
          })
        } else if (options.requireClampOnNonLiteral && constVal === null) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            rule: "settimeout-32bit-overflow-guard",
            detail: `Scheduler/retention setTimeout(${delayArg.getText(sf)}) must clamp via clampTimeoutMs() `
              + "or Math.min(..., MAX_TIMEOUT_MS).",
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}
