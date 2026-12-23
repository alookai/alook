import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { findConstInit, parseTs, parseTsFixture, resolveRelativeModule, SRC_ROOT, walkProductionTs } from "./ts-scan-utils"

const CORE_PERSISTER_INFRA = new Set([
  "lib/query-cache-store.ts",
  "lib/persisted-account-identity.ts",
  "lib/persisted-account-store.ts",
  "lib/query-persister.ts",
  "lib/application-query-persister.ts",
  "lib/legacy-chat-persistence.ts",
  "lib/community/media/preview-cache-utils.ts",
])

interface CallSummary {
  calls: Set<string>
  hasPut: boolean
  hasEmptyChannelFallback: boolean
}

function summarizeNode(node: ts.Node): CallSummary {
  const calls = new Set<string>()
  let hasPut = false
  let hasEmptyChannelFallback = false

  const visit = (current: ts.Node): void => {
    if (ts.isCallExpression(current)) {
      if (ts.isIdentifier(current.expression)) {
        calls.add(current.expression.text)
      } else if (ts.isPropertyAccessExpression(current.expression)) {
        const name = current.expression.name.text
        calls.add(name)
        if (name === "put") hasPut = true
      }
    }
    if (
      ts.isBinaryExpression(current)
      && (
        current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || current.operatorToken.kind === ts.SyntaxKind.BarBarToken
      )
      && ts.isStringLiteral(current.right)
      && current.right.text === ""
      && ts.isCallExpression(current.left)
      && ts.isIdentifier(current.left.expression)
      && current.left.expression.text === "attachmentChannelIdFromUrl"
    ) {
      hasEmptyChannelFallback = true
    }
    ts.forEachChild(current, visit)
  }

  visit(node)
  return { calls, hasPut, hasEmptyChannelFallback }
}

function collectFunctionBodies(sf: ts.SourceFile): Map<string, ts.Node> {
  const map = new Map<string, ts.Node>()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      map.set(stmt.name.text, stmt.body)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          map.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return map
}

function collectRelativeImports(sf: ts.SourceFile, fileRel: string | null): Map<string, { moduleRel: string; exportedName: string }> {
  const imports = new Map<string, { moduleRel: string; exportedName: string }>()
  if (!fileRel) return imports
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const resolved = resolveRelativeModule(fileRel, stmt.moduleSpecifier.text)
    if (!resolved) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      const localName = el.name.text
      const exportedName = el.propertyName ? el.propertyName.text : el.name.text
      imports.set(localName, { moduleRel: resolved, exportedName })
    }
  }
  return imports
}

function expandTransitiveCalls(
  sf: ts.SourceFile,
  fileRel: string | null,
  seedNode: ts.Node,
  visited = new Set<string>(),
): Set<string> {
  const result = new Set<string>()
  const localFns = collectFunctionBodies(sf)
  const relImports = collectRelativeImports(sf, fileRel)
  const effectiveSeed = ts.isIdentifier(seedNode)
    ? (findConstInit(seedNode.text, seedNode)?.init ?? localFns.get(seedNode.text) ?? seedNode)
    : seedNode
  const queue = [...summarizeNode(effectiveSeed).calls]

  while (queue.length > 0) {
    const name = queue.pop()!
    result.add(name)
    const visitKey = `${fileRel ?? "<fixture>"}::${name}`
    if (visited.has(visitKey)) continue
    visited.add(visitKey)

    const localBody = localFns.get(name)
    if (localBody) {
      for (const nested of summarizeNode(localBody).calls) {
        if (!result.has(nested)) queue.push(nested)
      }
      continue
    }

    const imported = relImports.get(name)
    if (imported) {
      const importedSf = parseTs(imported.moduleRel)
      const importedBody = collectFunctionBodies(importedSf).get(imported.exportedName)
      if (importedBody) {
        for (const nested of expandTransitiveCalls(importedSf, imported.moduleRel, importedBody, visited)) {
          result.add(nested)
        }
      }
    }
  }

  return result
}

function isIdbCacheModule(sf: ts.SourceFile): boolean {
  let usesIdb = false
  let writesIdb = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && (node.moduleSpecifier.text === "idb-keyval" || node.moduleSpecifier.text === "@/lib/query-cache-store")
    ) {
      usesIdb = true
    }
    if (ts.isIdentifier(node) && node.text === "indexedDB") usesIdb = true
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "put"
    ) {
      writesIdb = true
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return usesIdb && writesIdb
}

interface IdbIsolationReport {
  hasAccountResetListener: boolean
  hasEmptyChannelFallback: boolean
  putTransactions: Array<{
    enclosingFunction: string
    hasAccountClaim: boolean
    hasChannelFence: boolean
    hasChannelGuard: boolean
  }>
  readPaths: Array<{
    enclosingFunction: string
    hasAccountClaim: boolean
    hasChannelFence: boolean
  }>
}

function analyzeIdbCacheModule(sf: ts.SourceFile, fileRel: string | null): IdbIsolationReport {
  const moduleSummary = summarizeNode(sf)
  const putTransactions: IdbIsolationReport["putTransactions"] = []
  const readPaths: IdbIsolationReport["readPaths"] = []

  const enclosingFunctionName = (node: ts.Node): string => {
    let cur: ts.Node | undefined = node.parent
    while (cur) {
      if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text
      if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text
      cur = cur.parent
    }
    return "<module>"
  }

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "cacheTransaction"
      && node.arguments.length >= 2
      && ts.isStringLiteral(node.arguments[0]!)
    ) {
      const mode = node.arguments[0]!.text
      const callback = node.arguments[1]!
      const cbSummary = summarizeNode(callback)
      const fnName = enclosingFunctionName(node)
      const fnBody = collectFunctionBodies(sf).get(fnName)
      const txCalls = expandTransitiveCalls(sf, fileRel, callback)
      const fnCalls = fnBody ? expandTransitiveCalls(sf, fileRel, fnBody) : txCalls

      const hasAccountClaim = txCalls.has("readPersistedAccountClaim")
      const hasChannelFence = txCalls.has("channelFenceKey") && txCalls.has("isPersistedChannelFences")
      const hasChannelGuard =
        (fnCalls.has("attachmentChannelIdFromUrl") || txCalls.has("attachmentChannelIdFromUrl"))
        && !moduleSummary.hasEmptyChannelFallback

      if (cbSummary.hasPut) {
        putTransactions.push({
          enclosingFunction: fnName,
          hasAccountClaim,
          hasChannelFence,
          hasChannelGuard,
        })
      } else if (mode === "readonly") {
        readPaths.push({
          enclosingFunction: fnName,
          hasAccountClaim,
          hasChannelFence,
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return {
    hasAccountResetListener: moduleSummary.calls.has("registerAccountStorageResetListener"),
    hasEmptyChannelFallback: moduleSummary.hasEmptyChannelFallback,
    putTransactions,
    readPaths,
  }
}

function collectViolations(fileLabel: string, report: IdbIsolationReport): string[] {
  const violations: string[] = []
  if (!report.hasAccountResetListener) {
    violations.push(`${fileLabel}: missing registerAccountStorageResetListener(...)`)
  }
  if (report.hasEmptyChannelFallback) {
    violations.push(`${fileLabel}: forbidden empty-channel fallback (attachmentChannelIdFromUrl(...) ?? "")`)
  }
  if (report.putTransactions.length === 0) {
    violations.push(`${fileLabel}: expected at least one cacheTransaction(..., put) write path`)
  }
  for (const tx of report.putTransactions) {
    if (!tx.hasAccountClaim) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write transaction missing readPersistedAccountClaim`)
    }
    if (!tx.hasChannelFence) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write transaction missing channelFenceKey + isPersistedChannelFences`)
    }
    if (!tx.hasChannelGuard) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write transaction missing non-empty channelId guard`)
    }
  }
  for (const read of report.readPaths) {
    if (!read.hasAccountClaim) {
      violations.push(`${fileLabel}:${read.enclosingFunction}: readonly transaction missing readPersistedAccountClaim`)
    }
    if (!read.hasChannelFence) {
      violations.push(`${fileLabel}:${read.enclosingFunction}: readonly transaction missing channelFenceKey + isPersistedChannelFences`)
    }
  }
  return violations
}

describe("IndexedDB account isolation contract", () => {
  it("enforces account claim, channel fence, non-empty channelId guard, and storage reset listener on every IDB cache module", () => {
    const libFiles = walkProductionTs(path.join(SRC_ROOT, "lib"))
    const idbCacheModules = libFiles.filter(
      (fileRel) => !CORE_PERSISTER_INFRA.has(fileRel) && isIdbCacheModule(parseTs(fileRel)),
    )

    expect(idbCacheModules).toEqual(
      expect.arrayContaining([
        "lib/community/media/genui-source-cache.ts",
        "lib/community/media/html-preview-height-cache.ts",
        "lib/community/media/video-preview-cache.ts",
      ]),
    )

    const violations: string[] = []
    for (const fileRel of idbCacheModules) {
      violations.push(...collectViolations(fileRel, analyzeIdbCacheModule(parseTs(fileRel), fileRel)))
    }
    expect(violations).toEqual([])
  })

  it("rejects synthetic IDB caches missing claim, fence, non-empty channelId guard, or reset listener", () => {
    const broken = parseTsFixture(`
      import { cacheTransaction } from "@/lib/query-cache-store"
      import { attachmentChannelIdFromUrl } from "./preview-cache-utils"
      function keyFor(accountId: string, url: string) {
        const channel = attachmentChannelIdFromUrl(url) ?? ""
        return accountId + ":" + channel
      }
      export async function saveBroken(accountId: string, url: string) {
        return cacheTransaction("readwrite", async (store) => {
          store.put({ v: 1 }, keyFor(accountId, url))
          return true
        })
      }
    `, "broken-cache.ts")
    const brokenViolations = collectViolations("broken-cache.ts", analyzeIdbCacheModule(broken, null))
    expect(brokenViolations.some((v) => v.includes("registerAccountStorageResetListener"))).toBe(true)
    expect(brokenViolations.some((v) => v.includes("empty-channel fallback"))).toBe(true)
    expect(brokenViolations.some((v) => v.includes("readPersistedAccountClaim"))).toBe(true)
    expect(brokenViolations.some((v) => v.includes("channelFenceKey"))).toBe(true)

    const compliant = parseTsFixture(`
      import { promisifyRequest } from "idb-keyval"
      import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
      import { channelFenceKey, isPersistedChannelFences, readPersistedAccountClaim } from "@/lib/persisted-account-identity"
      import { cacheTransaction } from "@/lib/query-cache-store"
      import { attachmentChannelIdFromUrl } from "./preview-cache-utils"
      registerAccountStorageResetListener(() => {})
      export async function saveSafe(accountId: string, url: string) {
        const channelId = attachmentChannelIdFromUrl(url)
        if (!channelId) return false
        return cacheTransaction("readwrite", async (store) => {
          const claim = await readPersistedAccountClaim(store)
          if (!claim || claim.id !== accountId) return false
          const fences = await promisifyRequest(store.get(channelFenceKey(accountId)))
          if (!isPersistedChannelFences(fences) || fences.get(channelId)?.deleted) return false
          store.put({ v: 1, channelId }, accountId + ":" + channelId)
          return true
        })
      }
    `, "safe-cache.ts")
    expect(collectViolations("safe-cache.ts", analyzeIdbCacheModule(compliant, null))).toEqual([])
  })
})
