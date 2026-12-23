import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  compareCodePoint,
  enclosingFn,
  propName,
  scriptKindFor,
  TEST_FILE_RE,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const WORKERS_SCAN_ROOTS = ["src/api/src", "src/page-host/src"] as const
const SCRIPTS_SCAN_ROOTS = ["scripts"] as const
const WORKER_EXT_RE = /\.(?:ts|mjs|js)$/
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]s)$/
const MAINTENANCE_OR_GC_FILE_RE = /(?:account-maintenance|account-deletion|cron|gc|cleanup|prune)/i

export interface WorkersStreamAndR2Violation {
  file: string
  line: number
  rule:
    | "no-r2-retry-non-replayable-stream"
    | "no-unpaginated-r2-list"
    | "no-unbounded-request-body-read"
    | "no-sync-subprocess-in-promise-all"
  siteId?: string
  detail: string
}

/**
 * Frozen shrinking baseline of verified pre-existing unbounded `c.req.raw.text()` /
 * `c.req.raw.json()` sites on `origin/main`.
 *
 * ZERO new entries are allowed. Delete each entry as Track 2 converts it to
 * `readBoundedJsonRequest` / `readBoundedTextRequest` until this reaches 0.
 */
const LEGACY_UNBOUNDED_REQUEST_READ_CEILING = 9
const LEGACY_UNBOUNDED_REQUEST_READ_SITES = new Set<string>([
  "src/api/src/routes/bots/session.ts:c.req.raw.json()",
  "src/api/src/routes/channels/create.ts:c.req.raw.json()",
  "src/api/src/routes/channels/item.ts:c.req.raw.json()",
  "src/api/src/routes/channels/participants-batch.ts:c.req.raw.json()",
  "src/api/src/routes/notifications-devices.ts:c.req.raw.text()",
  "src/api/src/routes/servers/invites-and-icon.ts:c.req.raw.json()",
  "src/api/src/routes/users/account-deletion.ts:c.req.raw.json()",
  "src/api/src/routes/users/inbox.ts:c.req.raw.text()",
  "src/api/src/routes/users/profile-and-peers.ts:c.req.raw.text()",
])

const SYNC_SUBPROCESS_CALLEES = new Set(["execFileSync", "spawnSync"])
const NON_REPLAYABLE_STREAM_CTORS = new Set(["FixedLengthStream", "ReadableStream", "TransformStream"])
const NON_REPLAYABLE_STREAM_PROPS = new Set(["readable", "body"])

function collectImportAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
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

function canonicalCallee(expr: ts.Expression, aliases: Map<string, string>): string | null {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) return aliases.get(inner.text) ?? inner.text
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text
  return null
}

function collectEnclosingVars(target: ts.Node): Map<string, ts.Expression> {
  const vars = new Map<string, ts.Expression>()
  for (let cur: ts.Node | undefined = target.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= target.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && !vars.has(decl.name.text)) {
          vars.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return vars
}

function isNonReplayableStreamExpr(
  expr: ts.Expression,
  vars: Map<string, ts.Expression>,
  depth = 0,
): string | null {
  if (depth > 4) return null
  const inner = unwrap(expr)
  if (ts.isNewExpression(inner)) {
    const ctor = unwrap(inner.expression)
    if (ts.isIdentifier(ctor)) {
      if (NON_REPLAYABLE_STREAM_CTORS.has(ctor.text)) return `new ${ctor.text}(...)`
      const ctorInit = vars.get(ctor.text)
      if (ctorInit && ctorInit.getText().includes("FixedLengthStream")) {
        return `new ${ctor.text}(...) [FixedLengthStream]`
      }
    }
    if (ts.isPropertyAccessExpression(ctor) && NON_REPLAYABLE_STREAM_CTORS.has(ctor.name.text)) {
      return `new ${ctor.name.text}(...)`
    }
  }
  if (ts.isPropertyAccessExpression(inner)) {
    if (NON_REPLAYABLE_STREAM_PROPS.has(inner.name.text)) {
      return `.${inner.name.text}`
    }
    return isNonReplayableStreamExpr(inner.expression, vars, depth + 1)
  }
  if (ts.isConditionalExpression(inner)) {
    return (
      isNonReplayableStreamExpr(inner.whenTrue, vars, depth + 1)
      ?? isNonReplayableStreamExpr(inner.whenFalse, vars, depth + 1)
    )
  }
  if (ts.isBinaryExpression(inner)) {
    return (
      isNonReplayableStreamExpr(inner.left, vars, depth + 1)
      ?? isNonReplayableStreamExpr(inner.right, vars, depth + 1)
    )
  }
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
    const method = inner.expression.name.text
    if (method === "pipeThrough" || method === "tee") return `.${method}(...)`
  }
  if (ts.isIdentifier(inner)) {
    const init = vars.get(inner.text)
    if (init) return isNonReplayableStreamExpr(init, vars, depth + 1)
  }
  return null
}

function isLoopNode(node: ts.Node): boolean {
  return (
    ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
  )
}

function findEnclosingLoop(node: ts.Node): ts.Node | null {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) return null
    if (isLoopNode(cur)) return cur
  }
  return null
}

function findEnclosingBlock(node: ts.Node): ts.Block | null {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isBlock(cur)) return cur
    if (ts.isFunctionLike(cur)) return null
  }
  return null
}

function subtreeReferencesProperty(root: ts.Node, prop: string): boolean {
  let found = false
  const walk = (n: ts.Node) => {
    if (found) return
    if (ts.isPropertyAccessExpression(n) && n.name.text === prop) {
      found = true
      return
    }
    ts.forEachChild(n, walk)
  }
  walk(root)
  return found
}

function objectLiteralHasProperty(obj: ts.ObjectLiteralExpression, targetProp: string): boolean {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === targetProp) return true
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetProp) return true
    if (ts.isSpreadAssignment(prop)) {
      let nested = false
      const walk = (n: ts.Node) => {
        if (nested) return
        if (ts.isPropertyAssignment(n) && propName(n.name) === targetProp) {
          nested = true
          return
        }
        if (ts.isShorthandPropertyAssignment(n) && n.name.text === targetProp) {
          nested = true
          return
        }
        ts.forEachChild(n, walk)
      }
      walk(prop.expression)
      if (nested) return true
    }
  }
  return false
}

function classifyUnboundedRequestRead(call: ts.CallExpression, sf: ts.SourceFile): string | null {
  const expr = unwrap(call.expression)
  if (!ts.isPropertyAccessExpression(expr)) return null
  const method = expr.name.text
  const receiverText = expr.expression.getText(sf).replace(/\s+/g, "")
  if (method === "arrayBuffer") {
    if (
      receiverText === "req"
      || receiverText === "request"
      || receiverText === "c.req"
      || receiverText === "c.req.raw"
      || receiverText.endsWith(".req")
      || receiverText.endsWith(".req.raw")
    ) {
      return `${receiverText}.arrayBuffer()`
    }
  }
  if ((method === "text" || method === "json") && (receiverText === "c.req.raw" || receiverText.endsWith(".req.raw"))) {
    return `${receiverText}.${method}()`
  }
  return null
}

export function scanWorkersStreamAndR2Source(relPath: string, source: string): WorkersStreamAndR2Violation[] {
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const aliases = collectImportAliases(sf)
  const violations: WorkersStreamAndR2Violation[] = []
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = canonicalCallee(node.expression, aliases)

      // Rule 1: withR2Retry must never wrap a non-replayable stream put
      if (callee === "withR2Retry" && node.arguments.length >= 1) {
        const retryCallback = node.arguments[0]!
        const inspectRetryBody = (inner: ts.Node) => {
          if (
            ts.isCallExpression(inner)
            && ts.isPropertyAccessExpression(inner.expression)
            && inner.expression.name.text === "put"
            && inner.arguments.length >= 2
          ) {
            const vars = collectEnclosingVars(inner)
            const badStream = isNonReplayableStreamExpr(inner.arguments[1]!, vars)
            if (badStream) {
              violations.push({
                file: relPath,
                line: lineOf(inner),
                rule: "no-r2-retry-non-replayable-stream",
                detail: `withR2Retry wraps bucket.put(..., ${badStream}), which cannot be replayed on retry; buffer into Uint8Array or call bucket.put without withR2Retry.`,
              })
            }
          }
          ts.forEachChild(inner, inspectRetryBody)
        }
        inspectRetryBody(retryCallback)
      }

      // Rule 2: R2 .list({ prefix }) must paginate via loop checking .truncated & .cursor
      if (
        ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "list"
        && node.arguments.length >= 1
      ) {
        const arg0 = unwrap(node.arguments[0]!)
        if (ts.isObjectLiteralExpression(arg0) && objectLiteralHasProperty(arg0, "prefix")) {
          const loop = findEnclosingLoop(node)
          if (loop) {
            const hasCursorParam = objectLiteralHasProperty(arg0, "cursor")
            const checksTruncated = subtreeReferencesProperty(loop, "truncated")
            const checksCursor = subtreeReferencesProperty(loop, "cursor")
            if (!hasCursorParam || !checksTruncated || !checksCursor) {
              violations.push({
                file: relPath,
                line: lineOf(node),
                rule: "no-unpaginated-r2-list",
                detail: "R2 .list({ prefix }) loop must pass cursor and check both .truncated and .cursor.",
              })
            }
          } else {
            const isMaintenance = MAINTENANCE_OR_GC_FILE_RE.test(relPath)
            const block = findEnclosingBlock(node)
            const checksTruncated = block ? subtreeReferencesProperty(block, "truncated") : false
            if (isMaintenance || !checksTruncated) {
              violations.push({
                file: relPath,
                line: lineOf(node),
                rule: "no-unpaginated-r2-list",
                detail: isMaintenance
                  ? "R2 .list({ prefix }) in maintenance/GC code must run inside a cursor pagination loop checking .truncated and .cursor."
                  : "R2 .list({ prefix }) outside a pagination loop must check .truncated or paginate with cursor.",
              })
            }
          }
        }
      }

      // Rule 3: unbounded req.arrayBuffer() / c.req.arrayBuffer() / c.req.raw.text() / c.req.raw.json()
      const unboundedCall = classifyUnboundedRequestRead(node, sf)
      if (unboundedCall) {
        violations.push({
          file: relPath,
          line: lineOf(node),
          rule: "no-unbounded-request-body-read",
          siteId: `${relPath}:${unboundedCall}`,
          detail: `Unbounded request body read "${unboundedCall}" in ${enclosingFn(node)}(); use readBoundedJsonRequest / readBoundedTextRequest / bounded stream reader.`,
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function bodyDirectlyInvokesSyncSubprocess(
  fnNode: ts.FunctionLikeDeclaration,
  aliases: Map<string, string>,
): string | null {
  if (!fnNode.body) return null
  let found: string | null = null
  const walk = (n: ts.Node) => {
    if (found) return
    if (n !== fnNode && ts.isFunctionLike(n)) return
    if (ts.isCallExpression(n)) {
      const callee = canonicalCallee(n.expression, aliases)
      if (callee && SYNC_SUBPROCESS_CALLEES.has(callee)) {
        found = callee
        return
      }
    }
    ts.forEachChild(n, walk)
  }
  walk(fnNode.body)
  return found
}

export function scanScriptsPromiseAllSyncSubprocess(relPath: string, source: string): WorkersStreamAndR2Violation[] {
  if (!source.includes("Promise.") || (!source.includes("execFileSync") && !source.includes("spawnSync"))) {
    return []
  }
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const aliases = collectImportAliases(sf)
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1

  const syncHelperFns = new Map<string, string>()
  const collectSyncHelpers = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) {
      const syncCall = bodyDirectlyInvokesSyncSubprocess(node, aliases)
      if (syncCall) syncHelperFns.set(node.name.text, syncCall)
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const syncCall = bodyDirectlyInvokesSyncSubprocess(init, aliases)
        if (syncCall) syncHelperFns.set(node.name.text, syncCall)
      }
    }
    ts.forEachChild(node, collectSyncHelpers)
  }
  collectSyncHelpers(sf)

  const violations: WorkersStreamAndR2Violation[] = []
  const reportedLines = new Set<number>()

  const inspectPromiseAllSubtree = (rootNode: ts.Node, promiseMethod: string) => {
    const walk = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callee = canonicalCallee(n.expression, aliases)
        if (callee && SYNC_SUBPROCESS_CALLEES.has(callee)) {
          const line = lineOf(n)
          if (!reportedLines.has(line)) {
            reportedLines.add(line)
            violations.push({
              file: relPath,
              line,
              rule: "no-sync-subprocess-in-promise-all",
              detail: `${callee}() inside Promise.${promiseMethod}() blocks the event loop and defeats concurrency; use async execFile/spawn.`,
            })
          }
        } else if (ts.isIdentifier(n.expression) && syncHelperFns.has(n.expression.text)) {
          const line = lineOf(n)
          if (!reportedLines.has(line)) {
            reportedLines.add(line)
            const helperSync = syncHelperFns.get(n.expression.text)!
            violations.push({
              file: relPath,
              line,
              rule: "no-sync-subprocess-in-promise-all",
              detail: `Helper ${n.expression.text}() invokes synchronous ${helperSync}() inside Promise.${promiseMethod}(); use async execFile/spawn.`,
            })
          }
        }
      } else if (ts.isIdentifier(n) && syncHelperFns.has(n.text) && ts.isCallExpression(n.parent) && n.parent.arguments.includes(n)) {
        const line = lineOf(n)
        if (!reportedLines.has(line)) {
          reportedLines.add(line)
          const helperSync = syncHelperFns.get(n.text)!
          violations.push({
            file: relPath,
            line,
            rule: "no-sync-subprocess-in-promise-all",
            detail: `Callback ${n.text} invokes synchronous ${helperSync}() inside Promise.${promiseMethod}(); use async execFile/spawn.`,
          })
        }
      }
      ts.forEachChild(n, walk)
    }
    walk(rootNode)
  }

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === "Promise"
      && (node.expression.name.text === "all" || node.expression.name.text === "allSettled")
    ) {
      for (const arg of node.arguments) {
        inspectPromiseAllSubtree(arg, node.expression.name.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

describe("Workers stream safety, R2 pagination, bounded body reads, and script concurrency contract", () => {
  it("has zero withR2Retry non-replayable stream puts and zero unpaginated R2.list calls across Workers", () => {
    const files = walkRepoFiles(
      REPO_ROOT,
      WORKERS_SCAN_ROOTS,
      (rel, name) => WORKER_EXT_RE.test(name) && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts"),
    )
    expect(files.length).toBeGreaterThan(50)

    const allViolations = files.flatMap((entry) => scanWorkersStreamAndR2Source(entry.file, entry.source))
    const streamAndListViolations = allViolations.filter(
      (v) => v.rule === "no-r2-retry-non-replayable-stream" || v.rule === "no-unpaginated-r2-list",
    )
    expect(streamAndListViolations).toEqual([])
  })

  it("ratchets unbounded req.arrayBuffer()/c.req.raw.text()/c.req.raw.json() sites with zero new entries allowed", () => {
    expect(LEGACY_UNBOUNDED_REQUEST_READ_SITES.size).toBeLessThanOrEqual(LEGACY_UNBOUNDED_REQUEST_READ_CEILING)

    const files = walkRepoFiles(
      REPO_ROOT,
      WORKERS_SCAN_ROOTS,
      (rel, name) => WORKER_EXT_RE.test(name) && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts"),
    )
    const liveSites = new Set(
      files
        .flatMap((entry) => scanWorkersStreamAndR2Source(entry.file, entry.source))
        .filter((v) => v.rule === "no-unbounded-request-body-read" && v.siteId)
        .map((v) => v.siteId!),
    )

    const unexpected = [...liveSites]
      .filter((site) => !LEGACY_UNBOUNDED_REQUEST_READ_SITES.has(site))
      .sort(compareCodePoint)
    const stale = [...LEGACY_UNBOUNDED_REQUEST_READ_SITES]
      .filter((site) => !liveSites.has(site))
      .sort(compareCodePoint)

    expect(
      unexpected,
      "New unbounded req.arrayBuffer()/c.req.raw.text()/c.req.raw.json() site detected; use readBoundedJsonRequest / readBoundedTextRequest instead.",
    ).toEqual([])
    expect(
      stale,
      "Fixed legacy unbounded request read site(s) still listed in LEGACY_UNBOUNDED_REQUEST_READ_SITES; remove them and tighten LEGACY_UNBOUNDED_REQUEST_READ_CEILING.",
    ).toEqual([])
  })

  it("has zero execFileSync/spawnSync calls inside Promise.all/Promise.allSettled across scripts/**", () => {
    const files = walkRepoFiles(
      REPO_ROOT,
      SCRIPTS_SCAN_ROOTS,
      (rel, name) => SCRIPT_EXT_RE.test(name) && !TEST_FILE_RE.test(rel) && !name.endsWith(".d.ts"),
    )
    expect(files.length).toBeGreaterThan(20)

    const violations = files.flatMap((entry) => scanScriptsPromiseAllSyncSubprocess(entry.file, entry.source))
    expect(violations).toEqual([])
  })

  it("catches synthetic non-replayable withR2Retry streams, unpaginated R2.list, unbounded request reads, and sync subprocesses in Promise.all", () => {
    const badWorker = [
      'import { withR2Retry as retryR2 } from "./r2-retry"',
      "async function bad(c: any, env: any, bucket: any, req: Request) {",
      "  const fixed = new FixedLengthStream(128)",
      "  await retryR2(() => bucket.put('k1', fixed.readable))",
      "  await retryR2(() => bucket.put('k2', c.req.raw.body))",
      "  const rs = new ReadableStream()",
      "  await retryR2(() => bucket.put('k3', rs))",
      "  const listed = await env.COMMUNITY_MEDIA.list({ prefix: 'tmp/' })",
      "  const buf = await req.arrayBuffer()",
      "  const buf2 = await c.req.arrayBuffer()",
      "  const txt = await c.req.raw.text()",
      "  const json = await c.req.raw.json()",
      "  return [listed, buf, buf2, txt, json]",
      "}",
    ].join("\n")

    const workerViolations = scanWorkersStreamAndR2Source("src/api/src/services/account-maintenance/synthetic-bad.ts", badWorker)
    expect(workerViolations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-r2-retry-non-replayable-stream" },
      { line: 5, rule: "no-r2-retry-non-replayable-stream" },
      { line: 7, rule: "no-r2-retry-non-replayable-stream" },
      { line: 8, rule: "no-unpaginated-r2-list" },
      { line: 9, rule: "no-unbounded-request-body-read" },
      { line: 10, rule: "no-unbounded-request-body-read" },
      { line: 11, rule: "no-unbounded-request-body-read" },
      { line: 12, rule: "no-unbounded-request-body-read" },
    ])

    const okWorker = [
      'import { withR2Retry } from "./r2-retry"',
      "async function ok(c: any, env: any, bucket: any, obj: any) {",
      "  const bytes = new Uint8Array(16)",
      "  await withR2Retry(() => bucket.put('k1', bytes))",
      "  await bucket.put('k2', new FixedLengthStream(16).readable)",
      "  let cursor: string | undefined",
      "  for (let i = 0; i < 10; i += 1) {",
      "    const page = await env.COMMUNITY_MEDIA.list({ prefix: 'tmp/', cursor })",
      "    if (!page.truncated || !page.cursor) break",
      "    cursor = page.cursor",
      "  }",
      "  return await obj.arrayBuffer()",
      "}",
    ].join("\n")
    expect(scanWorkersStreamAndR2Source("src/api/src/services/account-maintenance/synthetic-ok.ts", okWorker)).toEqual([])

    const badScript = [
      'import { execFileSync, spawnSync as runSync } from "node:child_process"',
      "const runOne = (id: string) => execFileSync('git', ['show', id])",
      "export async function runAll(ids: string[]) {",
      "  await Promise.all(ids.map(async (id) => execFileSync('git', ['rev-parse', id])))",
      "  await Promise.allSettled(ids.map((id) => runSync('git', ['status', id])))",
      "  await Promise.all(ids.map(runOne))",
      "}",
    ].join("\n")
    const scriptViolations = scanScriptsPromiseAllSyncSubprocess("scripts/synthetic-bad.mjs", badScript)
    expect(scriptViolations.map((v) => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 4, rule: "no-sync-subprocess-in-promise-all" },
      { line: 5, rule: "no-sync-subprocess-in-promise-all" },
      { line: 6, rule: "no-sync-subprocess-in-promise-all" },
    ])

    const okScript = [
      'import { execFile, execFileSync } from "node:child_process"',
      'import { promisify } from "node:util"',
      "const execFileAsync = promisify(execFile)",
      "const head = execFileSync('git', ['rev-parse', 'HEAD'])",
      "export async function runAll(ids: string[]) {",
      "  return Promise.all(ids.map((id) => execFileAsync('git', ['show', id])))",
      "}",
    ].join("\n")
    expect(scanScriptsPromiseAllSyncSubprocess("scripts/synthetic-ok.mjs", okScript)).toEqual([])
  })
})
