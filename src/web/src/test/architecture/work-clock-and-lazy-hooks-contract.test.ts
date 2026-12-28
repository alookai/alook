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

function isNullishResetAssignment(node: ts.Node, varName: string): boolean {
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return false
  if (!ts.isIdentifier(node.left) || node.left.text !== varName) return false
  const rhs = unwrapTsExpression(node.right)
  return rhs.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(rhs) && rhs.text === "undefined")
}

function isNullablePromiseDecl(decl: ts.VariableDeclaration, sf: ts.SourceFile): boolean {
  if (!ts.isIdentifier(decl.name)) return false
  const typeText = decl.type ? decl.type.getText(sf) : ""
  const init = decl.initializer ? unwrapTsExpression(decl.initializer) : null
  const initNullish = !init
    || init.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(init) && init.text === "undefined")
  if (!initNullish) return false
  return /Promise$/i.test(decl.name.text) || /\bPromise</.test(typeText)
}

function isInsideFailureOrFinallyCleanup(node: ts.Node): boolean {
  const within = (container: ts.Node | undefined) =>
    Boolean(container && node.pos >= container.pos && node.end <= container.end)
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isCatchClause(cur)) return true
    if (ts.isTryStatement(cur) && within(cur.finallyBlock)) return true
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const method = cur.expression.name.text
      if ((method === "catch" || method === "finally") && within(cur.arguments[0])) return true
      if (method === "then" && within(cur.arguments[1])) return true
    }
    if (ts.isNewExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === "Promise") {
      return true
    }
    cur = cur.parent
  }
  return false
}

function findPoisonableModulePromiseCaches(sf: ts.SourceFile): string[] {
  const candidates: Array<{ name: string; line: number }> = []
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Let)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (isNullablePromiseDecl(decl, sf) && ts.isIdentifier(decl.name)) {
        candidates.push({ name: decl.name.text, line: lineOf(sf, decl) })
      }
    }
  }
  if (candidates.length === 0) return []

  const violations: string[] = []
  for (const { name, line } of candidates) {
    let hasAsyncWrite = false
    let hasFailureReset = false
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.left.text === name) {
        const op = node.operatorToken.kind
        if (op === ts.SyntaxKind.EqualsToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken) {
          if (isNullishResetAssignment(node, name)) {
            if (isInsideFailureOrFinallyCleanup(node)) hasFailureReset = true
          } else {
            hasAsyncWrite = true
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    if (hasAsyncWrite && !hasFailureReset) {
      violations.push(`let ${name} at line ${line} caches a Promise without clearing it to null/undefined on rejection`)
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

  it("requires every module-level single-flight Promise cache in src/web/src to clear on rejection (PR #2963)", () => {
    const violations = walkProductionTs(SRC_ROOT).flatMap((fileRel) =>
      findPoisonableModulePromiseCaches(parseTs(fileRel)).map((hit) => `${fileRel} :: ${hit}`),
    )
    expect(violations).toEqual([])

    const bad = parseTsFixture([
      "let summaryPromise: Promise<string> | null = null",
      "let runtimeCache: Promise<number> | undefined",
      "export function loadA() { return (summaryPromise ??= import('./a').then((m) => m.default)) }",
      "export async function loadB() { runtimeCache ??= init(); return runtimeCache }",
    ].join("\n"))
    expect(findPoisonableModulePromiseCaches(bad)).toEqual([
      "let summaryPromise at line 1 caches a Promise without clearing it to null/undefined on rejection",
      "let runtimeCache at line 2 caches a Promise without clearing it to null/undefined on rejection",
    ])

    const good = parseTsFixture([
      "let aPromise: Promise<string> | null = null",
      "let bPromise: Promise<number> | undefined",
      "export function loadA() {",
      "  return (aPromise ??= import('./a').then((m) => m.default).catch((e) => { aPromise = null; throw e }))",
      "}",
      "export async function loadB() {",
      "  bPromise ??= init()",
      "  try { return await bPromise } catch (e) { bPromise = undefined; throw e }",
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
