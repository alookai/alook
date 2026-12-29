import ts from "typescript"
import {
  collectImportAliases, compareCodePoint, lineOf, scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles,
} from "./ast-scan-helpers"

export const WEB_SDK_EXEMPT_FILES = new Set([
  "src/web/src/lib/alook-sdk-keepalive.ts",
  "src/web/src/lib/alook-sdk.ts",
  "src/web/src/lib/api/client.ts",
])

const FORBIDDEN_API_RE = /\/api\/(?:community(?:\/|$)|ws\/token(?:$|[/?#]))/
const RAW_FORBIDDEN_API_RE = /\/api\/(?:community|ws\/token)/
const ESCAPE_RE =
  /\\(?:u|x|[0-7]|\r?\n|[\r\u2028\u2029])|(?:["'][^"'\n]*|`[^`]*)\\[^nrtbfv0'"`\\]/
const CALLEE_RE =
  /\b(?:fetch|apiFetch|fetchRaw|fetchResponse|sendBeacon|get|post|put|patch|delete|request|open)\b/
const SLASH1_RE = /\/(?:api\/|api(?=["'`$])|ap(?=["'`$])|a(?=["'`$])|(?=["'`$]))/
const SLASH2_RE = /(?:\/api|(?<=["'`}])(?:api|pi|i|))\/(?:c|w|(?=["'`$]))/
const DIRECT = new Set(["fetch", "apiFetch"])
const WS_CTOR = "WebSocket"
const MEMBER = new Set([
  "fetch", "apiFetch", "fetchRaw", "fetchResponse", "sendBeacon", "get", "post", "put", "patch", "delete",
])

export function mayContainWebSdkTransportTarget(source: string): boolean {
  if (source.includes(WS_CTOR) || ESCAPE_RE.test(source)) return true
  if (!CALLEE_RE.test(source)) return false
  if (RAW_FORBIDDEN_API_RE.test(source)) return true
  return (source.includes("+") || source.includes("${"))
    && SLASH1_RE.test(source)
    && SLASH2_RE.test(source)
}

const isWebProdFile = (rel: string) =>
  rel.startsWith("src/web/src/") && !rel.startsWith("src/web/src/test/") && !rel.startsWith("src/web/src/app/api/")
  && !TEST_FILE_RE.test(rel) && !/\.d\.[cm]?ts$/.test(rel) && /\.[cm]?[jt]sx?$/.test(rel)

function memberAccess(expr: ts.Expression) {
  if (ts.isPropertyAccessExpression(expr)) return { recv: unwrap(expr.expression), name: expr.name.text }
  if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
    return { recv: unwrap(expr.expression), name: expr.argumentExpression.text }
  }
  return null
}

const isFetchName = (name: string) => MEMBER.has(name) || name === "request" || name === "open"

function isWsTarget(
  expr: ts.Expression,
  aliases: ReadonlyMap<string, string>,
  wsAliases: ReadonlySet<string>,
): boolean {
  const n = unwrap(expr)
  if (ts.isIdentifier(n)) return n.text === WS_CTOR || wsAliases.has(n.text) || aliases.get(n.text) === WS_CTOR
  if (ts.isCallExpression(n)) {
    const m = memberAccess(unwrap(n.expression))
    return m?.name === "bind" ? isWsTarget(m.recv, aliases, wsAliases) : false
  }
  const m = memberAccess(n)
  return Boolean(m && m.name === WS_CTOR)
}

function isReflectRef(expr: ts.Expression): boolean {
  const n = unwrap(expr)
  if (ts.isIdentifier(n)) return n.text === "Reflect"
  const m = memberAccess(n)
  return Boolean(m && m.name === "Reflect")
}

function directFetchTarget(expr: ts.Expression, aliases: ReadonlyMap<string, string>): string | null {
  const n = unwrap(expr)
  if (ts.isIdentifier(n)) {
    const aliased = aliases.get(n.text)
    if (aliased && isFetchName(aliased)) return aliased
    return DIRECT.has(n.text) ? n.text : null
  }
  if (ts.isCallExpression(n)) {
    const m = memberAccess(unwrap(n.expression))
    return m?.name === "bind" ? directFetchTarget(m.recv, aliases) : null
  }
  const m = memberAccess(n)
  return m && isFetchName(m.name) ? m.name : null
}

function urlArgsAt(callee: string, name: string, callArgs: readonly ts.Expression[]) {
  if (MEMBER.has(name) && callArgs[0]) return { callee, args: [callArgs[0]] }
  if (name === "open" && callArgs[1]) return { callee, args: [callArgs[1]] }
  if (name !== "request") return null
  const args = [callArgs[0], callArgs[1]].filter((a): a is ts.Expression => Boolean(a))
  return args.length ? { callee, args } : null
}

function extractUrlArgs(
  call: ts.CallExpression, aliases: ReadonlyMap<string, string>, helpers?: ReadonlyMap<string, number>,
) {
  const expr = unwrap(call.expression)
  const callArgs = [...call.arguments]
  if (ts.isIdentifier(expr)) {
    const target = aliases.get(expr.text) ?? (DIRECT.has(expr.text) ? expr.text : null)
    const match = target ? urlArgsAt(target, target, callArgs) : null
    if (match) return match
    const idx = helpers?.get(expr.text)
    return idx !== undefined && callArgs[idx] ? { callee: expr.text, args: [callArgs[idx]!] } : null
  }
  if (ts.isCallExpression(expr)) {
    const target = directFetchTarget(expr, aliases)
    return target ? urlArgsAt(expr.getText(), target, callArgs) : null
  }
  const m = memberAccess(expr)
  if (!m) return null
  if (m.name === "apply" && ts.isIdentifier(m.recv) && m.recv.text === "Reflect" && callArgs[0]) {
    const target = directFetchTarget(callArgs[0], aliases)
    const argList = callArgs[2] ? unwrap(callArgs[2]) : null
    const elems = argList && ts.isArrayLiteralExpression(argList) ? [...argList.elements] : []
    return target ? urlArgsAt("Reflect.apply", target, elems) : null
  }
  if (m.name === "call" || m.name === "apply") {
    const target = directFetchTarget(m.recv, aliases)
    if (!target) return null
    if (m.name === "call") return urlArgsAt(`${m.recv.getText()}.call`, target, callArgs.slice(1))
    const argList = callArgs[1] ? unwrap(callArgs[1]) : null
    const elems = argList && ts.isArrayLiteralExpression(argList) ? [...argList.elements] : []
    return urlArgsAt(`${m.recv.getText()}.apply`, target, elems)
  }
  return urlArgsAt(`${m.recv.getText()}.${m.name}`, m.name, callArgs)
}

function returnExprs(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body]
  const out: ts.Expression[] = []
  const walk = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
    ts.forEachChild(n, walk)
  }
  ts.forEachChild(body, walk)
  return out
}

function propKeyName(name: ts.PropertyName): string | null {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null
}

export function scanFileCommunityFetches(
  file: string,
  source: string,
  options?: { skipPreFilter?: boolean },
) {
  if (WEB_SDK_EXEMPT_FILES.has(file)) return []
  if (!options?.skipPreFilter && !mayContainWebSdkTransportTarget(source)) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const aliases = new Map(collectImportAliases(sf))
  const wsAliases = new Set<string>()
  const consts = new Map<string, ts.Expression>()
  const fnRets = new Map<string, ts.Expression[]>()
  const helpers = new Map<string, number>()
  const cbHelpers = new Map<string, { argIndex: number; prop: string }>()

  const scannedFns: Array<{ name: string; params: ts.NodeArray<ts.ParameterDeclaration>; body: ts.ConciseBody }> = []
  const scanFn = (name: string, params: ts.NodeArray<ts.ParameterDeclaration>, body: ts.ConciseBody) => {
    fnRets.set(name, returnExprs(body))
    const pIdx = new Map(params.flatMap((p, i) => (ts.isIdentifier(p.name) ? [[p.name.text, i] as const] : [])))
    const cbRes = new Map<string, number>()
    const walk = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrap(n.initializer)
        const callee = ts.isCallExpression(init) ? unwrap(init.expression) : null
        if (callee && ts.isIdentifier(callee) && pIdx.has(callee.text)) cbRes.set(n.name.text, pIdx.get(callee.text)!)
      }
      if (ts.isCallExpression(n)) {
        for (const rawArg of extractUrlArgs(n, aliases, helpers)?.args ?? []) {
          const u = unwrap(rawArg)
          if (!helpers.has(name) && ts.isIdentifier(u) && pIdx.has(u.text)) helpers.set(name, pIdx.get(u.text)!)
          const ma = !cbHelpers.has(name) ? memberAccess(u) : null
          if (ma && ts.isIdentifier(ma.recv) && cbRes.has(ma.recv.text)) {
            cbHelpers.set(name, { argIndex: cbRes.get(ma.recv.text)!, prop: ma.name })
          }
        }
      }
      ts.forEachChild(n, walk)
    }
    if (ts.isBlock(body)) ts.forEachChild(body, walk)
    else walk(body)
  }

  const collectBinding = (pat: ts.ObjectBindingPattern) => {
    for (const el of pat.elements) {
      if (ts.isObjectBindingPattern(el.name)) {
        collectBinding(el.name)
        continue
      }
      if (!ts.isIdentifier(el.name)) continue
      if (el.initializer && isWsTarget(el.initializer, aliases, wsAliases)) {
        wsAliases.add(el.name.text)
        continue
      }
      const defTarget = el.initializer ? directFetchTarget(el.initializer, aliases) : null
      if (defTarget) {
        aliases.set(el.name.text, defTarget)
        continue
      }
      const prop = el.propertyName ? propKeyName(el.propertyName) : el.name.text
      if (prop === WS_CTOR) wsAliases.add(el.name.text)
      else if (prop && isFetchName(prop)) aliases.set(el.name.text, prop)
    }
  }

  const collect = (n: ts.Node) => {
    if (ts.isParameter(n) || ts.isVariableDeclaration(n)) {
      if (ts.isObjectBindingPattern(n.name)) collectBinding(n.name)
      else if (ts.isIdentifier(n.name) && n.initializer) {
        const init = unwrap(n.initializer)
        const target = directFetchTarget(init, aliases)
        if (isWsTarget(init, aliases, wsAliases)) wsAliases.add(n.name.text)
        else if (target) aliases.set(n.name.text, target)
        else if (ts.isVariableDeclaration(n)) {
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            scannedFns.push({ name: n.name.text, params: init.parameters, body: init.body })
            scanFn(n.name.text, init.parameters, init.body)
          } else consts.set(n.name.text, init)
        }
      }
    } else if (ts.isFunctionDeclaration(n) && n.name && n.body) {
      scannedFns.push({ name: n.name.text, params: n.parameters, body: n.body })
      scanFn(n.name.text, n.parameters, n.body)
    }
    ts.forEachChild(n, collect)
  }
  ts.forEachChild(sf, collect)
  for (let pass = 0; pass < 3; pass += 1) {
    const before = helpers.size
    for (const fn of scannedFns) scanFn(fn.name, fn.params, fn.body)
    if (helpers.size === before) break
  }

  const resolveExpr = (expr: ts.Expression, seen: Set<string>): ts.Expression | null => {
    const n = unwrap(expr)
    if (ts.isIdentifier(n) && !seen.has(`i:${n.text}`) && consts.has(n.text)) return unwrap(consts.get(n.text)!)
    const m = memberAccess(n)
    if (!m) return null
    const owner = resolveExpr(m.recv, seen)
    if (!owner || !ts.isObjectLiteralExpression(owner)) return null
    for (const p of owner.properties) {
      if (ts.isPropertyAssignment(p) && propKeyName(p.name) === m.name) return unwrap(p.initializer)
      if (ts.isShorthandPropertyAssignment(p) && p.name.text === m.name) return p.name
    }
    return null
  }

  const str = (expr: ts.Expression, seen = new Set<string>()): string[] => {
    const n = unwrap(expr)
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return [n.text]
    if (ts.isTemplateExpression(n)) {
      let acc = [n.head.text]
      for (const s of n.templateSpans) {
        const parts = str(s.expression, seen)
        const choices = parts.length ? parts : ["${...}"]
        acc = acc.flatMap((pre) => choices.map((c) => pre + c + s.literal.text)).slice(0, 64)
      }
      return acc
    }
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.arguments?.[0]) {
      if (n.expression.text === "Request" || n.expression.text === "URL") return str(n.arguments[0], seen)
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const ls = str(n.left, seen)
      const rs = str(n.right, seen)
      return (ls.length ? ls : ["${...}"]).flatMap((a) => (rs.length ? rs : ["${...}"]).map((b) => a + b)).slice(0, 64)
    }
    if (ts.isConditionalExpression(n)) return [...str(n.whenTrue, seen), ...str(n.whenFalse, seen)]
    if (ts.isIdentifier(n) && !seen.has(`i:${n.text}`) && consts.has(n.text)) {
      return str(consts.get(n.text)!, new Set([...seen, `i:${n.text}`]))
    }
    const propTarget = memberAccess(n) ? resolveExpr(n, seen) : null
    if (propTarget) {
      const key = `p:${n.getText()}`
      if (!seen.has(key)) return str(propTarget, new Set([...seen, key]))
    }
    const c = ts.isCallExpression(n) ? unwrap(n.expression) : null
    return c && ts.isIdentifier(c) && !seen.has(`f:${c.text}`) && fnRets.has(c.text)
      ? fnRets.get(c.text)!.flatMap((r) => str(r, new Set([...seen, `f:${c.text}`])))
      : []
  }

  const sites: Array<{ file: string; line: number; callee: string; urlSample: string; kind: "fetch" | "ws" }> = []
  const visit = (n: ts.Node) => {
    if (ts.isClassLike(n) && n.heritageClauses) {
      for (const h of n.heritageClauses) {
        if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue
        for (const t of h.types) {
          if (isWsTarget(t.expression, aliases, wsAliases)) {
            sites.push({
              file,
              line: lineOf(sf, t),
              callee: `extends ${t.expression.getText()}`,
              urlSample: "WebSocket",
              kind: "ws",
            })
          }
        }
      }
    }
    if (ts.isNewExpression(n) && isWsTarget(n.expression, aliases, wsAliases)) {
      sites.push({
        file, line: lineOf(sf, n), callee: `new ${n.expression.getText()}`, urlSample: "WebSocket", kind: "ws",
      })
    }
    if (ts.isCallExpression(n)) {
      const u = unwrap(n.expression)
      const rc = memberAccess(u)
      if (rc?.name === "construct" && isReflectRef(rc.recv)
        && n.arguments[0] && isWsTarget(n.arguments[0], aliases, wsAliases)) {
        sites.push({ file, line: lineOf(sf, n), callee: "Reflect.construct", urlSample: "WebSocket", kind: "ws" })
      }
      const m = extractUrlArgs(n, aliases, helpers)
      const callee = ts.isIdentifier(u) ? u.text : null
      const cb = callee ? cbHelpers.get(callee) : undefined
      const exprs = m ? [...m.args] : []
      if (cb && n.arguments[cb.argIndex]) {
        const fn = unwrap(n.arguments[cb.argIndex]!)
        if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
          for (const ret of returnExprs(fn.body)) {
            const obj = unwrap(ret)
            if (!ts.isObjectLiteralExpression(obj)) continue
            for (const p of obj.properties) {
              if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === cb.prop) {
                exprs.push(p.initializer)
              }
            }
          }
        }
      }
      const hit = exprs.flatMap((e) => str(e)).find((c) => FORBIDDEN_API_RE.test(c))
      if (hit) {
        sites.push({ file, line: lineOf(sf, n), callee: m?.callee ?? callee ?? "call", urlSample: hit, kind: "fetch" })
      }
    }
    ts.forEachChild(n, visit)
  }
  ts.forEachChild(sf, visit)
  return sites
}

export function validateWebSdkTransportContract(
  rootDir: string,
  filesOverride?: Readonly<Record<string, string>>,
) {
  const entries = filesOverride
    ? Object.entries(filesOverride).map(([file, source]) => ({ file, source }))
    : walkRepoFiles(rootDir, ["src/web/src"], isWebProdFile)
  const violations: string[] = []
  for (const { file, source } of entries) {
    if (!isWebProdFile(file)) continue
    for (const s of scanFileCommunityFetches(file, source)) {
      const label = s.kind === "ws"
        ? `forbidden raw WebSocket via ${s.callee}`
        : `forbidden raw community fetch via ${s.callee} (${s.urlSample})`
      violations.push(`${s.file}:${s.line}: ${label}`)
    }
  }
  return { scannedFileCount: entries.length, violations: violations.sort(compareCodePoint) }
}
