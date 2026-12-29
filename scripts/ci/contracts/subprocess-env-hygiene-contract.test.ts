import { readdirSync, readFileSync } from "node:fs"
import { dirname, posix, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scrubAgentSpawnEnv, scrubbedProbeEnv } from "../../../src/daemon/agent-driver/src/internal/probe"
import { scrubStrictChildEnv } from "../../../src/daemon/src/util/security"
import { sanitizeChildEnv } from "../../../src/shared/src/lib/child-env"
import { enclosingFn, propName, scriptKindFor, TEST_FILE_RE, toPosix, unwrap } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const GUARDED_ROOTS = ["src/daemon/src", "src/daemon/agent-driver/src", "src/app/src"] as const
const WINDOWS_PATH_GUARDED_ROOTS = ["src/daemon/src", "src/app/src"] as const
const STDIN_WRITE_METHODS = new Set(["write", "end"])
const STDIN_LISTENER_METHODS = new Set(["on", "once", "addListener"])
const VERIFIED_HOST_SYMBOLS = new Set(["createProcessLane", "ProcessLane", "AcpLaneBase"])
const CHILD_METHODS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
const SANITIZERS = new Set(["sanitizeChildEnv", "scrubbedProbeEnv", "scrubStrictChildEnv"])
const DIRECT_PATH_READ_ALLOWLIST: Readonly<Record<string, string>> = {}
const EXPLICIT_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/daemon/src/cli/shell-environment.ts:readShellEnvironment:spawn:1":
    "shellEnvironmentCommand builds command.env from an explicit BASE_KEYS allowlist.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:1":
    "Windows Job Object PowerShell supervisor; scrubs supervisor base via scrubbedProbeEnv and target env via scrubAgentSpawnEnv.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:2":
    "Sanctioned POSIX agent CLI launcher; scrubs opts.env / omitted fallback via scrubAgentSpawnEnv.",
}
const SKIP_DIR_RE = /(?:^|\/)(?:__tests__|test|tests|testing)(?:\/|$)/

function listGuardedFiles(rootDir: string, roots: readonly string[] = GUARDED_ROOTS): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIR_RE.test(toPosix(relative(rootDir, full)))) walk(full)
        continue
      }
      if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts") && !TEST_FILE_RE.test(entry.name)) {
        out.push(full)
      }
    }
  }
  for (const guarded of roots) walk(resolve(rootDir, guarded))
  return out.sort()
}

function isWriteOrDeleteTarget(node: ts.Node): boolean {
  let cur: ts.Node = node
  while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isNonNullExpression(cur.parent))) {
    cur = cur.parent
  }
  return Boolean(
    cur.parent && (
      ts.isDeleteExpression(cur.parent)
      || (ts.isBinaryExpression(cur.parent) && cur.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && cur.parent.left === cur)
    ),
  )
}

function isAssignmentDestructuringTarget(node: ts.Node): boolean {
  let cur: ts.Node = node
  while (cur.parent) {
    const p = cur.parent
    if (ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p)
      || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p) || ts.isParenthesizedExpression(p)) {
      cur = p
      continue
    }
    return ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.left === cur
  }
  return false
}

function isDirectPathReadNode(node: ts.Node): string | undefined {
  for (let cur: ts.Node | undefined = node; cur; cur = cur.parent) {
    if (ts.isTypeNode(cur) || ts.isTypeElement(cur) || ts.isTypeAliasDeclaration(cur) || ts.isInterfaceDeclaration(cur)) return undefined
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === "PATH") return isWriteOrDeleteTarget(node) ? undefined : ".PATH"
  if (ts.isElementAccessExpression(node) && node.argumentExpression) {
    const arg = unwrap(node.argumentExpression)
    if ((ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) && arg.text === "PATH") {
      return isWriteOrDeleteTarget(node) ? undefined : '["PATH"]'
    }
  }
  if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
    const key = node.propertyName ? propName(node.propertyName) : (ts.isIdentifier(node.name) ? node.name.text : undefined)
    if (key === "PATH") return "{ PATH }"
  }
  if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && propName(node.name) === "PATH" && isAssignmentDestructuringTarget(node)) {
    return "{ PATH }"
  }
  return undefined
}

function scanDirectPathEnvReads(
  files: ReadonlyArray<{ file: string; source: string }>,
  allowlist: Readonly<Record<string, string>> = DIRECT_PATH_READ_ALLOWLIST,
) {
  const violations: string[] = []
  const matched = new Set<string>()
  for (const { file, source } of files) {
    if (!source.includes("PATH")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const ordinals = new Map<string, number>()
    const visit = (node: ts.Node) => {
      const form = isDirectPathReadNode(node)
      if (form) {
        const scope = `${file}:${enclosingFn(node)}`
        const ord = (ordinals.get(scope) ?? 0) + 1
        ordinals.set(scope, ord)
        const key = `${scope}:${ord}`
        if (Object.hasOwn(allowlist, key)) matched.add(key)
        else {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          violations.push(`${file}:${line} (${key}) reads ${form} directly; use readPathEnv()`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { scannedFiles: files.length, violations, staleAllowlist: Object.keys(allowlist).filter((k) => !matched.has(k)).sort() }
}

function isChildProcessModuleLoad(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isAwaitExpression(u)) return isChildProcessModuleLoad(u.expression)
  if (!ts.isCallExpression(u) || u.arguments.length !== 1 || !ts.isStringLiteral(u.arguments[0]!)) return false
  const mod = u.arguments[0]!.text
  if (mod !== "child_process" && mod !== "node:child_process") return false
  return u.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(u.expression) && u.expression.text === "require")
}

function findScopedBinding(fromNode: ts.Node, name: string): { expr?: ts.Expression; childMethod?: string } | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === name) return param.initializer ? { expr: unwrap(param.initializer) } : {}
        if (ts.isObjectBindingPattern(param.name)) {
          for (const el of param.name.elements) {
            if (ts.isIdentifier(el.name) && el.name.text === name) return el.initializer ? { expr: unwrap(el.initializer) } : {}
          }
        }
      }
    }
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) return decl.initializer ? { expr: unwrap(decl.initializer) } : {}
        if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (!ts.isIdentifier(el.name) || el.name.text !== name) continue
            if (decl.initializer && isChildProcessModuleLoad(decl.initializer)) {
              const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              if (CHILD_METHODS.has(imported)) return { childMethod: imported }
            }
            return el.initializer ? { expr: unwrap(el.initializer) } : {}
          }
        }
      }
    }
  }
  return undefined
}

function isSanitizedEnv(expr: ts.Expression | undefined, fromNode: ts.Node, depth = 0): boolean {
  if (!expr || depth > 3) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) return SANITIZERS.has(u.expression.text)
  return ts.isIdentifier(u) ? isSanitizedEnv(findScopedBinding(fromNode, u.text)?.expr, fromNode, depth + 1) : false
}

function scanSubprocessEnvHygiene(
  files: ReadonlyArray<{ file: string; source: string }>,
  allowlist: Readonly<Record<string, string>> = EXPLICIT_ALLOWLIST,
) {
  const violations: string[] = []
  const matchedAllowlist = new Set<string>()
  let checkedCalls = 0

  for (const { file, source } of files) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const direct = new Map<string, string>()
    const namespaces = new Set<string>()
    let hasDynamicLoad = false

    const collectImports = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && (node.moduleSpecifier.text === "child_process" || node.moduleSpecifier.text === "node:child_process")
        && node.importClause && !node.importClause.isTypeOnly) {
        if (node.importClause.name) namespaces.add(node.importClause.name.text)
        const bindings = node.importClause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = el.propertyName?.text ?? el.name.text
            if (!el.isTypeOnly && CHILD_METHODS.has(imported)) direct.set(el.name.text, imported)
          }
        }
      } else if (ts.isCallExpression(node) && isChildProcessModuleLoad(node)) {
        hasDynamicLoad = true
      }
      ts.forEachChild(node, collectImports)
    }
    collectImports(sf)
    if (direct.size === 0 && namespaces.size === 0 && !hasDynamicLoad) continue

    const resolveMethod = (expr: ts.Expression, callNode: ts.Node, depth = 0): string | undefined => {
      if (depth > 3) return undefined
      const u = unwrap(expr)
      if (ts.isIdentifier(u)) {
        const scoped = findScopedBinding(callNode, u.text)
        if (scoped) {
          if (scoped.childMethod) return scoped.childMethod
          return scoped.expr ? resolveMethod(scoped.expr, callNode, depth + 1) : undefined
        }
        return direct.get(u.text)
      }
      if (ts.isPropertyAccessExpression(u)) {
        const target = unwrap(u.expression)
        const isNs = (ts.isIdentifier(target) && (namespaces.has(target.text)
          || Boolean(findScopedBinding(callNode, target.text)?.expr && isChildProcessModuleLoad(findScopedBinding(callNode, target.text)!.expr!))))
          || isChildProcessModuleLoad(target)
        if (isNs) return CHILD_METHODS.has(u.name.text) ? u.name.text : undefined
      }
      if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        return resolveMethod(u.right, callNode, depth + 1) ?? resolveMethod(u.left, callNode, depth + 1)
      }
      if (ts.isCallExpression(u) && u.arguments[0] && (
        (ts.isIdentifier(u.expression) && u.expression.text === "promisify")
        || (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "promisify")
      )) {
        return resolveMethod(u.arguments[0], callNode, depth + 1)
      }
      return undefined
    }

    const ordinals = new Map<string, number>()
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const method = resolveMethod(node.expression, node)
        if (method) {
          checkedCalls += 1
          const optsArg = method === "exec" || method === "execSync" ? node.arguments[1] : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
          const rawOpts = optsArg ? unwrap(optsArg) : undefined
          const optsObj = rawOpts && ts.isObjectLiteralExpression(rawOpts) ? rawOpts : (rawOpts && ts.isIdentifier(rawOpts) ? (() => { const i = findScopedBinding(node, rawOpts.text)?.expr; return i && ts.isObjectLiteralExpression(i) ? i : undefined })() : undefined)
          let envExpr: ts.Expression | undefined
          for (const prop of optsObj?.properties ?? []) {
            if (ts.isPropertyAssignment(prop)) {
              const name = propName(prop.name)
              if (name === "env") envExpr = prop.initializer
              else if (name === undefined) envExpr = undefined
            } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") envExpr = prop.name
            else if (ts.isSpreadAssignment(prop)) envExpr = undefined
          }
          if (!isSanitizedEnv(envExpr, node)) {
            const scope = `${file}:${enclosingFn(node)}:${method}`
            const key = `${scope}:${(ordinals.get(scope) ?? 0) + 1}`
            ordinals.set(scope, (ordinals.get(scope) ?? 0) + 1)
            if (Object.hasOwn(allowlist, key)) matchedAllowlist.add(key)
            else violations.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} (${key}) calls ${method} without sanitized env`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { scannedFiles: files.length, checkedCalls, violations, staleAllowlist: Object.keys(allowlist).filter((k) => !matchedAllowlist.has(k)).sort() }
}

function isStringLiteralText(expr: ts.Expression | undefined, expected: string): boolean {
  if (!expr) return false
  const u = unwrap(expr)
  return (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) && u.text === expected
}

function isGlobalProcessExpr(expr: ts.Expression, fromNode: ts.Node): boolean {
  const u = unwrap(expr)
  if (ts.isIdentifier(u) && u.text === "process") return findScopedBinding(fromNode, "process") === undefined
  if (ts.isPropertyAccessExpression(u) && u.name.text === "process") {
    const base = unwrap(u.expression)
    return ts.isIdentifier(base) && (base.text === "globalThis" || base.text === "global")
  }
  return false
}

function findScopedStdinBinding(fromNode: ts.Node, name: string): { isChildStdin?: boolean; expr?: ts.Expression; atNode?: ts.Node } | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === name) {
          return param.initializer ? { expr: unwrap(param.initializer), atNode: param } : {}
        }
        if (ts.isObjectBindingPattern(param.name)) {
          for (const el of param.name.elements) {
            if (!ts.isIdentifier(el.name) || el.name.text !== name) continue
            const key = el.propertyName ? propName(el.propertyName) : el.name.text
            if (key === "stdin") return { isChildStdin: true }
            return el.initializer ? { expr: unwrap(el.initializer), atNode: el } : {}
          }
        }
      }
    }
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (let i = cur.statements.length - 1; i >= 0; i -= 1) {
      const stmt = cur.statements[i]!
      if (stmt.pos >= fromNode.pos) continue
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name) {
            return decl.initializer ? { expr: unwrap(decl.initializer), atNode: decl } : {}
          }
          if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (!ts.isIdentifier(el.name) || el.name.text !== name) continue
              const key = el.propertyName ? propName(el.propertyName) : el.name.text
              if (key === "stdin") {
                const fromGlobalProcess = decl.initializer ? isGlobalProcessExpr(decl.initializer, decl) : false
                return fromGlobalProcess ? { isChildStdin: false } : { isChildStdin: true }
              }
              return el.initializer ? { expr: unwrap(el.initializer), atNode: el } : {}
            }
          }
        }
      } else if (ts.isExpressionStatement(stmt)) {
        const expr = unwrap(stmt.expression)
        if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const left = unwrap(expr.left)
          if (ts.isIdentifier(left) && left.text === name) return { expr: unwrap(expr.right), atNode: stmt }
          if (ts.isObjectLiteralExpression(left)) {
            for (const prop of left.properties) {
              const key = prop.name ? propName(prop.name) : undefined
              const target = ts.isShorthandPropertyAssignment(prop)
                ? prop.name
                : (ts.isPropertyAssignment(prop) ? unwrap(prop.initializer) : undefined)
              if (key === "stdin" && target && ts.isIdentifier(target) && target.text === name) {
                return isGlobalProcessExpr(expr.right, stmt) ? { isChildStdin: false } : { isChildStdin: true }
              }
            }
          }
        }
      }
    }
  }
  return undefined
}

function isChildStdinExpr(expr: ts.Expression | undefined, fromNode: ts.Node, depth = 0): boolean {
  if (!expr || depth > 4) return false
  const u = unwrap(expr)
  if (ts.isPropertyAccessExpression(u)) {
    return u.name.text === "stdin" && !isGlobalProcessExpr(u.expression, fromNode)
  }
  if (ts.isElementAccessExpression(u)) {
    return isStringLiteralText(u.argumentExpression, "stdin") && !isGlobalProcessExpr(u.expression, fromNode)
  }
  if (
    ts.isBinaryExpression(u)
    && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return isChildStdinExpr(u.left, fromNode, depth + 1) || isChildStdinExpr(u.right, fromNode, depth + 1)
  }
  if (ts.isConditionalExpression(u)) {
    return isChildStdinExpr(u.whenTrue, fromNode, depth + 1) || isChildStdinExpr(u.whenFalse, fromNode, depth + 1)
  }
  if (ts.isCallExpression(u)) {
    const callee = unwrap(u.expression)
    if (ts.isIdentifier(callee) && /stdin/i.test(callee.text)) return true
    if (ts.isPropertyAccessExpression(callee) && /stdin/i.test(callee.name.text)) return true
    return false
  }
  if (!ts.isIdentifier(u)) return false
  const name = u.text
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && decl.name.text === name) {
        const iter = unwrap(cur.expression)
        if (ts.isArrayLiteralExpression(iter)) {
          return iter.elements.some((el) => ts.isExpression(el) && isChildStdinExpr(el, cur, depth + 1))
        }
      }
    }
  }
  const binding = findScopedStdinBinding(fromNode, name)
  if (binding?.isChildStdin !== undefined) return binding.isChildStdin
  if (binding?.expr) return isChildStdinExpr(binding.expr, binding.atNode ?? fromNode, depth + 1)
  return false
}

function collectStreamErrorHelpers(sf: ts.SourceFile): Map<string, { streamIdx: number; eventIdx: number }> {
  const helpers = new Map<string, { streamIdx: number; eventIdx: number }>()
  for (const stmt of sf.statements) {
    if (!ts.isFunctionDeclaration(stmt) || !stmt.name || !stmt.body) continue
    const params = stmt.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : undefined))
    let match: { streamIdx: number; eventIdx: number } | undefined
    const walk = (node: ts.Node) => {
      if (match) return
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression)
        if (ts.isPropertyAccessExpression(callee) && STDIN_LISTENER_METHODS.has(callee.name.text)) {
          const recv = unwrap(callee.expression)
          const firstArg = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
          if (ts.isIdentifier(recv) && firstArg && ts.isIdentifier(firstArg) && node.arguments.length >= 2) {
            const streamIdx = params.indexOf(recv.text)
            const eventIdx = params.indexOf(firstArg.text)
            if (streamIdx >= 0 && eventIdx >= 0) match = { streamIdx, eventIdx }
          }
        }
      }
      ts.forEachChild(node, walk)
    }
    walk(stmt.body)
    if (match) helpers.set(stmt.name.text, match)
  }
  return helpers
}

function resolveRelativeTsImport(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined
  const base = posix.normalize(posix.join(dirname(fromFile), specifier))
  if (/\.[cm]?js$/.test(base)) return base.replace(/\.([cm]?)js$/, ".$1ts")
  if (/\.[cm]?ts$/.test(base)) return base
  return `${base}.ts`
}

function scanChildStdinErrorListeners(files: ReadonlyArray<{ file: string; source: string }>) {
  interface FileAnalysis {
    readonly writeLines: number[]
    readonly hasDirectListener: boolean
    readonly delegatedHosts: string[]
  }
  const analyses = new Map<string, FileAnalysis>()

  for (const { file, source } of files) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const helpers = collectStreamErrorHelpers(sf)
    const importedHostSymbols = new Map<string, { hostFile: string; imported: string }>()
    const writeLines: number[] = []
    let hasDirectListener = false
    const delegatedHosts = new Set<string>()

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause || stmt.importClause.isTypeOnly) {
        continue
      }
      const hostFile = resolveRelativeTsImport(file, stmt.moduleSpecifier.text)
      if (!hostFile) continue
      const bindings = stmt.importClause.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)) continue
      for (const el of bindings.elements) {
        const imported = el.propertyName?.text ?? el.name.text
        if (!el.isTypeOnly && VERIFIED_HOST_SYMBOLS.has(imported)) {
          importedHostSymbols.set(el.name.text, { hostFile, imported })
        }
      }
    }

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression)
        if (ts.isPropertyAccessExpression(callee)) {
          const method = callee.name.text
          if (STDIN_WRITE_METHODS.has(method) && isChildStdinExpr(callee.expression, node)) {
            writeLines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1)
          } else if (
            STDIN_LISTENER_METHODS.has(method)
            && isChildStdinExpr(callee.expression, node)
            && isStringLiteralText(node.arguments[0], "error")
            && node.arguments.length >= 2
          ) {
            hasDirectListener = true
          }
        } else if (ts.isIdentifier(callee)) {
          const helper = helpers.get(callee.text)
          if (
            helper
            && isChildStdinExpr(node.arguments[helper.streamIdx], node)
            && isStringLiteralText(node.arguments[helper.eventIdx], "error")
            && node.arguments.length >= 3
          ) {
            hasDirectListener = true
          }
          const host = importedHostSymbols.get(callee.text)
          if (host?.imported === "createProcessLane") delegatedHosts.add(host.hostFile)
        }
      } else if (ts.isNewExpression(node)) {
        const expr = unwrap(node.expression)
        if (ts.isIdentifier(expr)) {
          const host = importedHostSymbols.get(expr.text)
          if (host?.imported === "ProcessLane") delegatedHosts.add(host.hostFile)
        }
      } else if (ts.isClassDeclaration(node) && node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
          for (const type of clause.types) {
            const expr = unwrap(type.expression)
            if (ts.isIdentifier(expr)) {
              const host = importedHostSymbols.get(expr.text)
              if (host?.imported === "AcpLaneBase") delegatedHosts.add(host.hostFile)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    analyses.set(file, { writeLines, hasDirectListener, delegatedHosts: [...delegatedHosts] })
  }

  const violations: string[] = []
  let checkedFiles = 0
  for (const [file, info] of analyses) {
    if (info.writeLines.length === 0) continue
    checkedFiles += 1
    if (info.hasDirectListener) continue
    const coveredByHost = info.delegatedHosts.some((host) => analyses.get(host)?.hasDirectListener === true)
    if (coveredByHost) continue
    violations.push(
      `${file}:${info.writeLines[0]} writes to child stdin without a stdin "error" listener (directly or via a verified lane host)`,
    )
  }
  return { scannedFiles: files.length, checkedFiles, violations }
}

describe("subprocess env hygiene static CI contract", () => {
  it("enforces sanitized env on every child_process call in daemon, agent-driver, and app with zero stale allowlist entries", () => {
    const files = listGuardedFiles(REPO_ROOT).map((abs) => ({ file: toPosix(relative(REPO_ROOT, abs)), source: readFileSync(abs, "utf8") }))
    const report = scanSubprocessEnvHygiene(files)
    expect(report.scannedFiles).toBeGreaterThan(50)
    expect(report.checkedCalls).toBeGreaterThanOrEqual(20)
    expect(report.violations).toEqual([])
    expect(report.staleAllowlist).toEqual([])
  })

  it("catches bypasses (missing env, spreads, require/import, util.promisify, destructured defaults, mergeEnvLayers, trailing ...opts) without scope bleed", () => {
    const report = scanSubprocessEnvHygiene([{
      file: "src/daemon/src/bad.ts",
      source: [
        'import { spawn, execFile } from "node:child_process";',
        'import * as util from "node:util";',
        'const execFileAsync = util.promisify(execFile);',
        'export async function leaky(deps: { spawnProcess?: typeof spawn }, extra: Record<string, unknown>, { runner = spawn }: { runner?: typeof spawn } = {}) {',
        '  spawn("chrome", ["--headless"], { stdio: "ignore" });',
        '  spawn("wrangler", ["dev"], { env: { ...process.env, NODE_ENV: "development" } });',
        '  const { spawnProcess = spawn } = deps; spawnProcess("npm", ["exec"], { env: process.env });',
        '  runner("r", [], { stdio: "ignore" });',
        '  void execFileAsync("reg", ["query"], { encoding: "utf8" });',
        '  const { spawn: reqSpawn } = require("node:child_process"); reqSpawn("a", [], { stdio: "ignore" });',
        '  require("child_process").execFileSync("b", []);',
        '  const dynCp = await import("node:child_process"); dynCp.spawn("c", []);',
        '  (await import("child_process")).execSync("d");',
        '  spawn("e", [], { env: mergeEnvLayers(process.env, []) });',
        '  spawn("f", [], { env: sanitizeChildEnv(process.env), ...extra });',
        '}',
        'export function clean(opts: Record<string, unknown>, runner: () => void) {',
        '  runner();',
        '  const env = sanitizeChildEnv(process.env, { NODE_ENV: "development" });',
        '  spawn("ok-1", [], { env });',
        '  spawn("ok-2", [], { ...opts, env: sanitizeChildEnv(process.env) });',
        '  const re = /foo/; re.exec("foo");',
        '}',
      ].join("\n"),
    }], { "src/daemon/src/stale.ts:oldFn:spawn:1": "obsolete" })
    expect(report.violations).toEqual([
      "src/daemon/src/bad.ts:5 (src/daemon/src/bad.ts:leaky:spawn:1) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:6 (src/daemon/src/bad.ts:leaky:spawn:2) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:7 (src/daemon/src/bad.ts:leaky:spawn:3) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:8 (src/daemon/src/bad.ts:leaky:spawn:4) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:9 (src/daemon/src/bad.ts:leaky:execFile:1) calls execFile without sanitized env",
      "src/daemon/src/bad.ts:10 (src/daemon/src/bad.ts:leaky:spawn:5) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:11 (src/daemon/src/bad.ts:leaky:execFileSync:1) calls execFileSync without sanitized env",
      "src/daemon/src/bad.ts:12 (src/daemon/src/bad.ts:leaky:spawn:6) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:13 (src/daemon/src/bad.ts:leaky:execSync:1) calls execSync without sanitized env",
      "src/daemon/src/bad.ts:14 (src/daemon/src/bad.ts:leaky:spawn:7) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:15 (src/daemon/src/bad.ts:leaky:spawn:8) calls spawn without sanitized env",
    ])
    expect(report.staleAllowlist).toEqual(["src/daemon/src/stale.ts:oldFn:spawn:1"])
  })

  it("proves scrubbedProbeEnv is a strict superset of sanitizeChildEnv and scrubAgentSpawnEnv scrubs daemon secrets without breaking scoped vouchers", () => {
    const fixture: NodeJS.ProcessEnv = {
      ALOOK_MACHINE_KEY: "cmk", alook_machine_key: "cmt", ALOOK_ACCESS_CODE: "acc",
      ALOOK_PROXY_TOKEN: "raw", ALOOK_PROXY_TOKEN_FILE: "/tmp/v", alook_proxy_token_extra: "x",
      ALOOK_PROXY_CONFIG: "/tmp/proxy-config.json", alook_proxy_config: "/tmp/proxy-config-lower.json",
      ALOOK_LOCAL_BRIDGE_TOKEN: "b", ALOOK_LOCAL_BRIDGE_TOKEN_PATH: "/tmp/b", ALOOK_PAGE_SERVICE_KEY: "pk",
      npm_config_package: "@alook/daemon@latest", NODE_OPTIONS: "--r", LD_PRELOAD: "/x.so", DYLD_INSERT_LIBRARIES: "/x.dylib",
      CI: "true", PATH: "/usr/bin", ALOOK_DATA_DIR: "/home/.alook",
    }
    const shared = sanitizeChildEnv(fixture)
    const probe = scrubbedProbeEnv(undefined, fixture)
    const strict = scrubStrictChildEnv(fixture)
    const probeOverrideCi = scrubbedProbeEnv({ CI: "0" }, fixture)
    const agent = scrubAgentSpawnEnv(fixture)
    for (const key of Object.keys(fixture)) {
      if (!(key in shared)) {
        expect(probe, `probe must strip ${key}`).not.toHaveProperty(key)
        expect(strict, `strict must strip ${key}`).not.toHaveProperty(key)
      }
    }
    expect(probe).toEqual({ PATH: "/usr/bin", CI: "1" })
    expect(strict).toEqual({ PATH: "/usr/bin", CI: "true" })
    expect(probeOverrideCi).toEqual({ PATH: "/usr/bin", CI: "0" })
    expect(agent).toMatchObject({ PATH: "/usr/bin", ALOOK_DATA_DIR: "/home/.alook", ALOOK_PROXY_TOKEN_FILE: "/tmp/v" })
    for (const k of ["ALOOK_MACHINE_KEY", "alook_machine_key", "ALOOK_ACCESS_CODE", "ALOOK_PROXY_TOKEN", "ALOOK_PROXY_CONFIG", "alook_proxy_config", "ALOOK_LOCAL_BRIDGE_TOKEN", "ALOOK_LOCAL_BRIDGE_TOKEN_PATH", "ALOOK_PAGE_SERVICE_KEY", "npm_config_package"]) {
      expect(agent).not.toHaveProperty(k)
    }
  })

  it("forbids direct .PATH and [\"PATH\"] reads in daemon and app production code for Windows case-insensitivity", () => {
    const files = listGuardedFiles(REPO_ROOT, WINDOWS_PATH_GUARDED_ROOTS).map((abs) => ({
      file: toPosix(relative(REPO_ROOT, abs)),
      source: readFileSync(abs, "utf8"),
    }))
    const report = scanDirectPathEnvReads(files)
    expect(report.scannedFiles).toBeGreaterThan(30)
    expect(report.violations).toEqual([])
    expect(report.staleAllowlist).toEqual([])
  })

  it("rejects direct .PATH, [\"PATH\"], ['PATH'], template, and destructuring PATH reads while allowing readPathEnv, writes, and deletes", () => {
    const report = scanDirectPathEnvReads([{
      file: "src/daemon/src/bad-path.ts",
      source: [
        "export function leaky(env: NodeJS.ProcessEnv) {",
        "  const a = process.env.PATH;",
        "  const b = env.PATH;",
        "  const c = env?.PATH;",
        '  const d = env["PATH"];',
        "  const e = env['PATH'];",
        "  const f = env[`PATH`];",
        "  const { PATH } = env;",
        "  const { PATH: aliased } = process.env;",
        "  let assigned: string | undefined;",
        "  ({ PATH: assigned } = env);",
        "  return [a, b, c, d, e, f, PATH, aliased, assigned];",
        "}",
        "export function clean(env: NodeJS.ProcessEnv, readPathEnv: (e: NodeJS.ProcessEnv) => string | undefined) {",
        '  type PathVal = NodeJS.ProcessEnv["PATH"];',
        "  const baseline: NodeJS.ProcessEnv = { PATH: readPathEnv(env) };",
        '  baseline.PATH = "/usr/bin";',
        '  baseline["PATH"] = "/usr/bin";',
        "  delete baseline.PATH;",
        '  delete baseline["PATH"];',
        "  const val: PathVal = readPathEnv(baseline);",
        "  return val;",
        "}",
      ].join("\n"),
    }], { "src/daemon/src/stale.ts:oldFn:1": "obsolete" })

    expect(report.violations).toEqual([
      "src/daemon/src/bad-path.ts:2 (src/daemon/src/bad-path.ts:leaky:1) reads .PATH directly; use readPathEnv()",
      "src/daemon/src/bad-path.ts:3 (src/daemon/src/bad-path.ts:leaky:2) reads .PATH directly; use readPathEnv()",
      "src/daemon/src/bad-path.ts:4 (src/daemon/src/bad-path.ts:leaky:3) reads .PATH directly; use readPathEnv()",
      'src/daemon/src/bad-path.ts:5 (src/daemon/src/bad-path.ts:leaky:4) reads ["PATH"] directly; use readPathEnv()',
      'src/daemon/src/bad-path.ts:6 (src/daemon/src/bad-path.ts:leaky:5) reads ["PATH"] directly; use readPathEnv()',
      'src/daemon/src/bad-path.ts:7 (src/daemon/src/bad-path.ts:leaky:6) reads ["PATH"] directly; use readPathEnv()',
      "src/daemon/src/bad-path.ts:8 (src/daemon/src/bad-path.ts:leaky:7) reads { PATH } directly; use readPathEnv()",
      "src/daemon/src/bad-path.ts:9 (src/daemon/src/bad-path.ts:leaky:8) reads { PATH } directly; use readPathEnv()",
      "src/daemon/src/bad-path.ts:11 (src/daemon/src/bad-path.ts:leaky:9) reads { PATH } directly; use readPathEnv()",
    ])
    expect(report.staleAllowlist).toEqual(["src/daemon/src/stale.ts:oldFn:1"])
  })

  it("enforces a stdin error listener on every child-process stdin write/end host/lane in daemon and app", () => {
    const files = listGuardedFiles(REPO_ROOT, GUARDED_ROOTS).map((abs) => ({
      file: toPosix(relative(REPO_ROOT, abs)),
      source: readFileSync(abs, "utf8"),
    }))
    const report = scanChildStdinErrorListeners(files)
    expect(report.scannedFiles).toBeGreaterThan(50)
    expect(report.checkedFiles).toBeGreaterThanOrEqual(7)
    expect(report.violations).toEqual([])
  })

  it("catches unguarded child stdin write/end, destructuring, nullish coalescing, wrong events, and unguarded hosts while allowing process.stdin", () => {
    const report = scanChildStdinErrorListeners([
      {
        file: "src/daemon/agent-driver/src/controller/process-host.ts",
        source: [
          "export class ProcessLane {",
          "  attach(proc: any) { proc.on('error', () => {}); proc.stdin?.on('close', () => {}); }",
          "  send(proc: any) { const stdin = proc.stdin; stdin.write('hi\\n'); }",
          "}",
          "export function createProcessLane() { return new ProcessLane(); }",
        ].join("\n"),
      },
      {
        file: "src/daemon/agent-driver/src/adapters/fake/index.ts",
        source: [
          'import { createProcessLane } from "../../controller/process-host.js";',
          "export class FakeDriver {",
          "  openLane() { return createProcessLane(); }",
          "  spawn(proc: any) { proc.stdin?.write('init\\n'); }",
          "}",
        ].join("\n"),
      },
      {
        file: "src/daemon/src/unguarded-end.ts",
        source: [
          "export function sendInput(child: any) {",
          "  child.on('error', () => {});",
          "  child.stdin!.end('payload\\n');",
          "}",
        ].join("\n"),
      },
      {
        file: "src/daemon/src/unguarded-destructured.ts",
        source: [
          "export function sendInput(child: any) {",
          "  const { stdin: input } = child;",
          "  input?.write('payload\\n');",
          "}",
        ].join("\n"),
      },
      {
        file: "src/app/src/unguarded-nullish.ts",
        source: [
          "export function sendInput(child: any, fallback: any) {",
          "  const stream = child.stdin ?? fallback;",
          "  stream.end('done');",
          "}",
        ].join("\n"),
      },
      {
        file: "src/app/src/process-stdin-allowed.ts",
        source: [
          "export function closeSelf() {",
          "  process.stdin.end();",
          "  const { stdin } = process;",
          "  stdin.end();",
          "  globalThis.process.stdin.end();",
          "}",
        ].join("\n"),
      },
      {
        file: "src/daemon/src/guarded-helper.ts",
        source: [
          "export function sendInput(child: any) {",
          "  const { stdin } = child;",
          "  stdin?.on?.('error', () => {});",
          "  stdin?.end('payload\\n');",
          "}",
        ].join("\n"),
      },
    ])

    expect(report.violations).toEqual([
      'src/daemon/agent-driver/src/controller/process-host.ts:3 writes to child stdin without a stdin "error" listener (directly or via a verified lane host)',
      'src/daemon/agent-driver/src/adapters/fake/index.ts:4 writes to child stdin without a stdin "error" listener (directly or via a verified lane host)',
      'src/daemon/src/unguarded-end.ts:3 writes to child stdin without a stdin "error" listener (directly or via a verified lane host)',
      'src/daemon/src/unguarded-destructured.ts:3 writes to child stdin without a stdin "error" listener (directly or via a verified lane host)',
      'src/app/src/unguarded-nullish.ts:3 writes to child stdin without a stdin "error" listener (directly or via a verified lane host)',
    ])
  })
})
