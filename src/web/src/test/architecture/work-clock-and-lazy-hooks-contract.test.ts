import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION, type AccountAttentionSnapshot } from "@alook/shared"
import { FORUM_SIDEBAR_ACTIVITY_WINDOW_MS } from "@alook/shared/community-forum-sidebar"
import { canonicalChannelMembershipRow, canonicalChannelRow } from "@/lib/community-db/schema"
import { channelResourceFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { SRC_ROOT, collectReturnExprs, findConstInit, parseTs, parseTsFixture, unwrapTsExpression, walkProductionTs } from "./ts-scan-utils"

const CLOCK_SKEW_GUARDED_FILES = [
  "lib/community-db/sync-attention.ts",
  "lib/community/forum-sidebar-window.ts",
] as const

const OWNER_ID = "user-clock-skew-1"
const STORAGE_KEY = `alook:work-threads:unread:${OWNER_ID}`
const SERVER_T0 = "2026-12-18T10:00:00.000Z"
const SERVER_T0_MS = Date.parse(SERVER_T0)
const SERVER_T_EARLIER = "2026-12-18T09:00:00.000Z"
const TEN_MINUTES_MS = 10 * 60 * 1000

type StoredUnread = { seenAt: Record<string, string>; unread: Record<string, true> }

const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

function resolveStaticString(node: ts.Expression, depth = 0): string | null {
  if (depth > 6) return null
  const expr = unwrapTsExpression(node)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  if (ts.isIdentifier(expr)) {
    const found = findConstInit(expr.text, expr)
    return found && !found.destructuredProp ? resolveStaticString(found.init, depth + 1) : null
  }
  return null
}

function resolvePropName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  return ts.isComputedPropertyName(name) ? resolveStaticString(name.expression) : null
}

function isBareAlwaysReconnectExpr(node: ts.Expression, depth = 0): boolean {
  if (depth > 6) return false
  const expr = unwrapTsExpression(node)
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true
  if ((ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) && expr.text === "always") return true
  if (ts.isIdentifier(expr)) {
    const found = findConstInit(expr.text, expr)
    return Boolean(found && !found.destructuredProp && isBareAlwaysReconnectExpr(found.init, depth + 1))
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    if (!ts.isBlock(expr.body)) return isBareAlwaysReconnectExpr(expr.body, depth + 1)
    let hasEmptyReturn = false
    const checkEmpty = (n: ts.Node): void => {
      if (n !== expr.body && (ts.isFunctionLike(n) || ts.isClassLike(n))) return
      if (ts.isReturnStatement(n) && !n.expression) hasEmptyReturn = true
      ts.forEachChild(n, checkEmpty)
    }
    checkEmpty(expr.body)
    const returns = collectReturnExprs(expr.body)
    return !hasEmptyReturn && returns.length > 0 && returns.every((r) => isBareAlwaysReconnectExpr(r, depth + 1))
  }
  return false
}

function findBareRefetchOnReconnectTrue(sf: ts.SourceFile): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && resolvePropName(node.name) === "refetchOnReconnect" && isBareAlwaysReconnectExpr(node.initializer)) {
      violations.push(`refetchOnReconnect: ${node.initializer.getText(sf)} at line ${lineOf(sf, node)}`)
    } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === "refetchOnReconnect" && isBareAlwaysReconnectExpr(node.name)) {
      violations.push(`refetchOnReconnect shorthand at line ${lineOf(sf, node)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

function findRawBrowserClockCalls(sf: ts.SourceFile): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date" && !node.arguments?.length) {
      violations.push(`new Date() at line ${lineOf(sf, node)}`)
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Date" && node.expression.name.text === "now") {
      violations.push(`Date.now() at line ${lineOf(sf, node)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

const BLOG_SRC_ROOT = path.resolve(SRC_ROOT, "../blog/src")

function isNullishResetAssignment(node: ts.Node, varName: string): boolean {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false
  if (!ts.isIdentifier(node.left) || node.left.text !== varName) return false
  const rhs = unwrapTsExpression(node.right)
  return rhs.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(rhs) && rhs.text === "undefined")
}

function isPromiseWriteExpr(expr: ts.Expression): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) found = true
    else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Promise") found = true
    else ts.forEachChild(n, visit)
  }
  visit(expr)
  return found
}

function isNullablePromiseDecl(decl: ts.VariableDeclaration, sf: ts.SourceFile): {
  isNullish: boolean
  explicitPromise: boolean
} {
  if (!ts.isIdentifier(decl.name)) return { isNullish: false, explicitPromise: false }
  const typeText = decl.type ? decl.type.getText(sf) : ""
  const initRawText = decl.initializer ? decl.initializer.getText(sf) : ""
  const init = decl.initializer ? unwrapTsExpression(decl.initializer) : null
  const isNullish = !init
    || init.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(init) && init.text === "undefined")
  if (!isNullish) return { isNullish: false, explicitPromise: false }
  const explicitPromise = /Promise$/i.test(decl.name.text)
    || /\bPromise</.test(typeText)
    || /\bPromise</.test(initRawText)
  return { isNullish: true, explicitPromise }
}

function containsNullishReset(subtree: ts.Node | undefined, varName: string): boolean {
  if (!subtree) return false
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (isNullishResetAssignment(n, varName)) found = true
    else ts.forEachChild(n, visit)
  }
  visit(subtree)
  return found
}

function hasPromiseChainReset(node: ts.Node, varName: string): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text
      if ((method === "catch" || method === "finally") && containsNullishReset(n.arguments[0], varName)) {
        found = true
        return
      }
      if (method === "then" && containsNullishReset(n.arguments[1], varName)) {
        found = true
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

function hasNewPromiseFailureReset(expr: ts.Expression, varName: string): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (
    !ts.isNewExpression(unwrapped)
    || !ts.isIdentifier(unwrapped.expression)
    || unwrapped.expression.text !== "Promise"
  ) {
    return false
  }
  const exec = unwrapped.arguments?.[0]
  if (!exec || (!ts.isArrowFunction(exec) && !ts.isFunctionExpression(exec))) return false
  const rejectParam = exec.parameters[1] && ts.isIdentifier(exec.parameters[1].name)
    ? exec.parameters[1].name.text
    : null
  const callsReject = (block: ts.Node): boolean => {
    if (!rejectParam) return false
    let called = false
    const scan = (n: ts.Node): void => {
      if (called) return
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === rejectParam) called = true
      else ts.forEachChild(n, scan)
    }
    scan(block)
    return called
  }
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (
      (ts.isCatchClause(n) && containsNullishReset(n.block, varName))
      || (ts.isTryStatement(n) && containsNullishReset(n.finallyBlock, varName))
    ) {
      found = true
      return
    }
    if (
      (ts.isBlock(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n))
      && n !== exec
      && n !== exec.body
      && containsNullishReset(n, varName)
      && callsReject(n)
    ) {
      found = true
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(exec.body)
  return found
}

function hasAsyncIifeFailureReset(expr: ts.Expression, varName: string): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (!ts.isCallExpression(unwrapped)) return false
  const callee = unwrapTsExpression(unwrapped.expression)
  if (!ts.isArrowFunction(callee) && !ts.isFunctionExpression(callee)) return false
  if (!ts.isBlock(callee.body)) return false
  return callee.body.statements.some(
    (stmt) =>
      ts.isTryStatement(stmt)
      && (containsNullishReset(stmt.catchClause, varName) || containsNullishReset(stmt.finallyBlock, varName)),
  )
}

function hasExprFailureReset(expr: ts.Expression, varName: string): boolean {
  return (
    hasPromiseChainReset(expr, varName)
    || hasNewPromiseFailureReset(expr, varName)
    || hasAsyncIifeFailureReset(expr, varName)
  )
}

function localVarWritesHaveFailureReset(
  localName: string,
  varName: string,
  enclosingScope: ts.Node,
  beforePos: number,
): boolean {
  const rhsExprs: ts.Expression[] = []
  const scan = (n: ts.Node): void => {
    if (n !== enclosingScope && ts.isFunctionLike(n)) return
    if (n.pos >= beforePos) return
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === localName && n.initializer) {
      const init = unwrapTsExpression(n.initializer)
      const isSkip = init.kind === ts.SyntaxKind.NullKeyword
        || (ts.isIdentifier(init) && (init.text === "undefined" || init.text === varName))
      if (!isSkip) rhsExprs.push(n.initializer)
    } else if (
      ts.isBinaryExpression(n)
      && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(n.left)
      && n.left.text === localName
    ) {
      const rhs = unwrapTsExpression(n.right)
      const isSkip = rhs.kind === ts.SyntaxKind.NullKeyword
        || (ts.isIdentifier(rhs) && (rhs.text === "undefined" || rhs.text === varName))
      if (!isSkip) rhsExprs.push(n.right)
    }
    ts.forEachChild(n, scan)
  }
  scan(enclosingScope)
  return rhsExprs.length > 0 && rhsExprs.every((rhs) => hasExprFailureReset(rhs, varName))
}

function awaitsAnyTarget(node: ts.Node, targetNames: ReadonlySet<string>): boolean {
  let found = false
  const containsIdent = (n: ts.Node): boolean => {
    if (ts.isIdentifier(n) && targetNames.has(n.text)) return true
    return ts.forEachChild(n, containsIdent) ?? false
  }
  const visit = (n: ts.Node): void => {
    if (found) return
    if (n !== node && ts.isFunctionLike(n)) return
    if (ts.isAwaitExpression(n) && containsIdent(n.expression)) {
      found = true
      return
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

function stmtHasChainedReset(stmt: ts.Node, varName: string, targetNames: ReadonlySet<string>): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isFunctionLike(n)) return
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const target = unwrapTsExpression(n.expression.expression)
      if (ts.isIdentifier(target) && targetNames.has(target.text) && hasPromiseChainReset(n, varName)) {
        found = true
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(stmt)
  return found
}

function findEnclosingStatementList(
  node: ts.Node,
): { statements: ts.NodeArray<ts.Statement>; index: number } | null {
  let cur: ts.Node | undefined = node
  while (cur?.parent) {
    const parent: ts.Node = cur.parent
    if (
      ts.isBlock(parent)
      || ts.isSourceFile(parent)
      || ts.isCaseClause(parent)
      || ts.isDefaultClause(parent)
    ) {
      const index = parent.statements.indexOf(cur as ts.Statement)
      if (index >= 0) return { statements: parent.statements, index }
    }
    if (ts.isFunctionLike(parent)) return null
    cur = parent
  }
  return null
}

function writeHasFailureReset(write: ts.BinaryExpression, varName: string): boolean {
  if (hasExprFailureReset(write.right, varName)) return true
  let cur: ts.Node | undefined = write.parent
  let enclosingScope: ts.Node | undefined
  while (cur) {
    if (ts.isCallExpression(cur) && hasPromiseChainReset(cur, varName)) return true
    if (ts.isTryStatement(cur)) {
      const inTry = write.pos >= cur.tryBlock.pos && write.end <= cur.tryBlock.end
      if (
        inTry
        && (containsNullishReset(cur.catchClause, varName) || containsNullishReset(cur.finallyBlock, varName))
      ) {
        return true
      }
    }
    if (
      !enclosingScope
      && (ts.isFunctionLike(cur) || ts.isSourceFile(cur))
    ) {
      enclosingScope = cur
      break
    }
    cur = cur.parent
  }
  if (!enclosingScope) return false
  const rhs = unwrapTsExpression(write.right)
  if (
    ts.isIdentifier(rhs)
    && rhs.text !== varName
    && localVarWritesHaveFailureReset(rhs.text, varName, enclosingScope, write.pos)
  ) {
    return true
  }
  const targetNames = new Set<string>([varName])
  if (ts.isIdentifier(rhs)) targetNames.add(rhs.text)
  const blockCtx = findEnclosingStatementList(write)
  if (!blockCtx) return false
  const writeStmt = blockCtx.statements[blockCtx.index]!
  if (stmtHasChainedReset(writeStmt, varName, targetNames)) return true
  for (let i = blockCtx.index + 1; i < blockCtx.statements.length; i += 1) {
    const stmt = blockCtx.statements[i]!
    if (
      ts.isTryStatement(stmt)
      && (containsNullishReset(stmt.catchClause, varName) || containsNullishReset(stmt.finallyBlock, varName))
      && awaitsAnyTarget(stmt.tryBlock, targetNames)
    ) {
      return true
    }
    if (stmtHasChainedReset(stmt, varName, targetNames)) return true
    if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) break
  }
  return false
}

function findPoisonableModulePromiseCaches(sf: ts.SourceFile): string[] {
  const candidates: Array<{ name: string; line: number; explicitPromise: boolean }> = []
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Let)) continue
    for (const decl of stmt.declarationList.declarations) {
      const check = isNullablePromiseDecl(decl, sf)
      if (check.isNullish && ts.isIdentifier(decl.name)) {
        candidates.push({ name: decl.name.text, line: lineOf(sf, decl), explicitPromise: check.explicitPromise })
      }
    }
  }
  if (candidates.length === 0) return []

  const violations: string[] = []
  for (const { name, line, explicitPromise } of candidates) {
    const writes: ts.BinaryExpression[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.left.text === name) {
        const op = node.operatorToken.kind
        if (
          op === ts.SyntaxKind.EqualsToken
          || op === ts.SyntaxKind.QuestionQuestionEqualsToken
          || op === ts.SyntaxKind.BarBarEqualsToken
        ) {
          if (!isNullishResetAssignment(node, name)) writes.push(node)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    const isPromiseCache = explicitPromise || writes.some((w) => isPromiseWriteExpr(w.right))
    if (!isPromiseCache || writes.length === 0) continue
    for (const w of writes) {
      if (!writeHasFailureReset(w, name)) {
        violations.push(
          `let ${name} (decl line ${line}) write at line ${lineOf(sf, w)} caches a Promise without clearing on failure`,
        )
      }
    }
  }
  return violations
}

function stubWindowStorage(ownerId = OWNER_ID): Storage {
  const map = new Map<string, string>([["community:localStorageOwner", ownerId]])
  const storage: Storage = {
    get length() { return map.size },
    clear() { map.clear() },
    getItem(key: string) { return map.get(key) ?? null },
    key(index: number) { return [...map.keys()][index] ?? null },
    removeItem(key: string) { map.delete(key) },
    setItem(key: string, value: string) { map.set(key, String(value)) },
  }
  vi.stubGlobal("localStorage", storage)
  vi.stubGlobal("window", { localStorage: storage, addEventListener: vi.fn(), removeEventListener: vi.fn() })
  return storage
}

const readStored = (storage: Storage) => JSON.parse(storage.getItem(STORAGE_KEY) ?? "{}") as StoredUnread

const makeAttentionSnapshot = (channelId: string, lastUnreadSeq: number): AccountAttentionSnapshot => ({
  scopes: [{
    scopeId: channelId, channelId, kind: "work_thread", serverId: null, parentChannelId: null,
    ordinaryUnread: true, passiveUnread: true, lastUnreadSeq, unreadCount: 1, lastAttentionSeq: null, attentionCount: 0,
  }],
  items: [], limit: 50, truncated: false,
  included: {
    servers: [], channels: [], dms: [], profiles: [], messages: [],
  },
  resources: {
    viewerId: OWNER_ID, servers: [], serverMemberships: [], profiles: [], messages: [],
    channels: [],
    memberships: [],
  },
}) as unknown as AccountAttentionSnapshot

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe("work clock-skew & reconnect static AST contracts", () => {
  it("forbids raw browser new Date() and Date.now() calls in all four server-UTC comparison modules", () => {
    for (const file of CLOCK_SKEW_GUARDED_FILES) {
      expect(findRawBrowserClockCalls(parseTs(file)), `${file} must not use raw browser clock`).toEqual([])
    }
  })

  it("requires an explicit serverNowMs argument with no default initializer on forumSidebarWindowComplete", () => {
    const fnDecl = parseTs("lib/community/forum-sidebar-window.ts").statements.find(
      (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "forumSidebarWindowComplete",
    )
    const serverNowParam = fnDecl?.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === "serverNowMs")
    expect(serverNowParam).toBeDefined()
    expect(serverNowParam!.questionToken).toBeUndefined()
    expect(serverNowParam!.initializer).toBeUndefined()
  })

  it("forbids bare refetchOnReconnect: true / always anywhere under hooks/community/** and lib/community/**", () => {
    const violations = ["hooks/community", "lib/community"].flatMap((dir) =>
      walkProductionTs(path.join(SRC_ROOT, dir)).flatMap((file) =>
        findBareRefetchOnReconnectTrue(parseTs(file)).map((hit) => `${file} :: ${hit}`),
      ),
    )
    expect(violations).toEqual([])
  })

  it("rejects bare true/always, shorthand, const refs, computed keys, template literals, and unconditional lambdas", () => {
    const bad = parseTsFixture([
      "const refetchOnReconnect = true",
      "const ALWAYS_FN = () => true",
      "const KEY = 'refetchOnReconnect'",
      "useQuery({ refetchOnReconnect: true })",
      "useQuery({ refetchOnReconnect: (true as const) })",
      "useQuery({ 'refetchOnReconnect': 'always' })",
      "useQuery({ refetchOnReconnect: `always` })",
      "useQuery({ refetchOnReconnect })",
      "useQuery({ refetchOnReconnect: ALWAYS_FN })",
      "useQuery({ ['refetchOnReconnect']: true })",
      "useQuery({ [`refetchOnReconnect`]: () => 'always' })",
      "useQuery({ [KEY]: function () { return true } })",
    ].join("\n"))
    expect(findBareRefetchOnReconnectTrue(bad)).toEqual([
      "refetchOnReconnect: true at line 4",
      "refetchOnReconnect: (true as const) at line 5",
      "refetchOnReconnect: 'always' at line 6",
      "refetchOnReconnect: `always` at line 7",
      "refetchOnReconnect shorthand at line 8",
      "refetchOnReconnect: ALWAYS_FN at line 9",
      "refetchOnReconnect: true at line 10",
      "refetchOnReconnect: () => 'always' at line 11",
      "refetchOnReconnect: function () { return true } at line 12",
    ])

    const good = parseTsFixture([
      "useQuery({ refetchOnReconnect: shouldRefetchCommunityQueryOnReconnect })",
      "useQuery({ refetchOnReconnect: false })",
      "useQuery({ refetchOnReconnect: (q) => q.state.status === 'success' })",
      "useQuery({ refetchOnReconnect: function (q) { if (q.state.error) return false; return true } })",
    ].join("\n"))
    expect(findBareRefetchOnReconnectTrue(good)).toEqual([])
  })

  it("requires every module-level single-flight Promise cache to clear on rejection (PR #2963)", () => {
    const violations = [
      ...walkProductionTs(SRC_ROOT).flatMap((fileRel) =>
        findPoisonableModulePromiseCaches(parseTs(fileRel)).map((hit) => `${fileRel} :: ${hit}`),
      ),
      ...walkProductionTs(BLOG_SRC_ROOT, [], BLOG_SRC_ROOT).flatMap((blogRel) => {
        const fullPath = path.join(BLOG_SRC_ROOT, blogRel)
        const sf = parseTsFixture(readFileSync(fullPath, "utf8"), fullPath)
        return findPoisonableModulePromiseCaches(sf).map((hit) => `blog/src/${blogRel} :: ${hit}`)
      }),
    ]
    expect(violations).toEqual([])

    // Covers all 4 bypasses: ||=, multi-write-site missing second reset, new Promise resolve-only clear,
    // `null as Promise<T> | null` / unannotated `import(...)` cache, and unsafe local variable indirection.
    const bad = parseTsFixture([
      "let orPromise: Promise<string> | null = null",
      "let multiPromise: Promise<string> | null = null",
      "let resolveOnlyPromise: Promise<number> | null = null",
      "let assertedCache = null as Promise<string> | null",
      "let unannotatedLoader = null",
      "let localIndir: Promise<string> | null = null",
      "let siblingBranch: Promise<string> | null = null",
      "let unrelatedTry: Promise<string> | null = null",
      "export function loadOr() { return (orPromise ||= import('./a').then((m) => m.default)) }",
      "export function loadMulti1() {",
      "  return (multiPromise ??= import('./a').catch((e) => { multiPromise = null; throw e }))",
      "}",
      "export function loadMulti2() { return (multiPromise ??= import('./b')) }",
      "export function loadResolveOnly() {",
      "  resolveOnlyPromise ??= new Promise((res, rej) => { res(1); resolveOnlyPromise = null; void rej })",
      "  return resolveOnlyPromise",
      "}",
      "export function loadAsserted() { return (assertedCache ??= init()) }",
      "export function loadUnannotated() { return (unannotatedLoader ??= import('./c')) }",
      "export function loadLocalBad() { const pending = import('./d'); localIndir = pending; return pending }",
      "export async function loadSibling(flag: boolean) {",
      "  if (flag) { return (siblingBranch ??= import('./e')) }",
      "  try { return await import('./other') } catch (e) { siblingBranch = null; throw e }",
      "}",
      "export async function loadUnrelatedTry() {",
      "  unrelatedTry ??= import('./f')",
      "  try { await otherWork() } catch (e) { unrelatedTry = null; throw e }",
      "  return unrelatedTry",
      "}",
    ].join("\n"))
    expect(findPoisonableModulePromiseCaches(bad)).toEqual([
      "let orPromise (decl line 1) write at line 9 caches a Promise without clearing on failure",
      "let multiPromise (decl line 2) write at line 13 caches a Promise without clearing on failure",
      "let resolveOnlyPromise (decl line 3) write at line 15 caches a Promise without clearing on failure",
      "let assertedCache (decl line 4) write at line 18 caches a Promise without clearing on failure",
      "let unannotatedLoader (decl line 5) write at line 19 caches a Promise without clearing on failure",
      "let localIndir (decl line 6) write at line 20 caches a Promise without clearing on failure",
      "let siblingBranch (decl line 7) write at line 22 caches a Promise without clearing on failure",
      "let unrelatedTry (decl line 8) write at line 26 caches a Promise without clearing on failure",
    ])

    const good = parseTsFixture([
      "let aPromise: Promise<string> | null = null",
      "let bPromise: Promise<number> | undefined",
      "let cPromise: Promise<number> | null = null",
      "let dPromise: Promise<number> | null = null",
      "export function loadA() {",
      "  return (aPromise ??= import('./a').then((m) => m.default).catch((e) => { aPromise = null; throw e }))",
      "}",
      "export async function loadB() {",
      "  bPromise ??= init()",
      "  try { return await bPromise } catch (e) { bPromise = undefined; throw e }",
      "}",
      "export function loadC() {",
      "  cPromise ??= new Promise((resolve, reject) => {",
      "    try { resolve(1) } catch (e) { cPromise = null; reject(e) }",
      "  })",
      "  return cPromise",
      "}",
      "export function loadD() {",
      "  const run = (async () => { try { return await work() } finally { if (dPromise === run) dPromise = null } })()",
      "  dPromise = run",
      "  return run",
      "}",
    ].join("\n"))
    expect(findPoisonableModulePromiseCaches(good)).toEqual([])
  })
})

describe("±10 minute client/server clock-skew behavioral contract", () => {
  for (const [label, skewMs] of [
    ["+10m fast browser clock", TEN_MINUTES_MS],
    ["-10m slow browser clock", -TEN_MINUTES_MS],
  ] as const) {
    describe(label, () => {
      beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(SERVER_T0_MS + skewMs) })

      it("sync-attention ignores work_thread scopes without writing browser-clock seenAt into storage", async () => {
        vi.resetModules()
        const storage = stubWindowStorage()
        const initial = {
          seenAt: { wt_with_ts: SERVER_T_EARLIER, wt_null_ts: SERVER_T_EARLIER, wt_unrelated: SERVER_T_EARLIER },
          unread: { wt_with_ts: true, wt_null_ts: true },
        }
        storage.setItem(STORAGE_KEY, JSON.stringify(initial))
        const { createCommunityQueryOwner } = await import("@/test/community-query-owner")
        const { clearAttentionOptimistically, clearAttentionScopeOptimistically, ingestAttentionSnapshot, restoreAttentionOptimisticSnapshot } = await import("@/lib/community-db/sync-attention")
        const { registry } = await createCommunityQueryOwner(OWNER_ID)

        ingestAttentionSnapshot(registry, makeAttentionSnapshot("wt_with_ts", 3))
        expect(registry.collections.attentionScopes.get("wt_with_ts")).toBeUndefined()
        const single = clearAttentionScopeOptimistically(registry, "wt_with_ts", 3)
        expect(readStored(storage)).toEqual(initial)
        restoreAttentionOptimisticSnapshot(registry, single)
        expect(readStored(storage)).toEqual(initial)

        clearAttentionOptimistically(registry)
        expect(readStored(storage)).toEqual(initial)
      })

      it("forumSidebarWindowComplete evaluates 72h thread expiry against explicit serverNowMs, immune to browser clock skew", async () => {
        const { forumSidebarWindowComplete } = await import("@/lib/community/forum-sidebar-window")
        const serverId = "srv_clock"
        const serverNowMs = Date.now() + (SERVER_T0_MS - Date.now())
        const baseWindow = { version: BUSINESS_SCHEMA_VERSION, accountId: OWNER_ID, serverId, parents: ["forum_1"], base: [], retained: null }
        const makeRows = (postId: string, lastMessageAt: string) => ({
          directory: { schemaVersion: BUSINESS_SCHEMA_VERSION, accountId: OWNER_ID, serverId, categoryIds: [], channelIds: ["forum_1"] },
          servers: [serverResourceFixture({ id: serverId, name: "Clock Server", discriminator: "0001", ownerId: OWNER_ID })],
          channels: [
            canonicalChannelRow(channelResourceFixture({ id: "forum_1", type: "forum", serverId })),
            canonicalChannelRow(channelResourceFixture({ id: postId, type: "thread", serverId, parentChannelId: "forum_1", parentMessageId: "missing_opener", lastMessageAt })),
          ],
          channelMemberships: [canonicalChannelMembershipRow(postId, OWNER_ID, "notify", { source: "spoke" })],
          messages: [],
        })

        const stillActiveAt = new Date(SERVER_T0_MS + 5 * 60 * 1000 - FORUM_SIDEBAR_ACTIVITY_WINDOW_MS).toISOString()
        expect(forumSidebarWindowComplete(baseWindow, makeRows("post_active", stillActiveAt), OWNER_ID, serverId, null, serverNowMs)).toBe(false)
        const alreadyExpiredAt = new Date(SERVER_T0_MS - 5 * 60 * 1000 - FORUM_SIDEBAR_ACTIVITY_WINDOW_MS).toISOString()
        expect(forumSidebarWindowComplete(baseWindow, makeRows("post_expired", alreadyExpiredAt), OWNER_ID, serverId, null, serverNowMs)).toBe(true)
      })
    })
  }
})
