import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { findConstInit, parseTs, parseTsFixture, resolveRelativeModule, SRC_ROOT, unwrapTsExpression, walkProductionTs } from "./ts-scan-utils"

const CORE_PERSISTER_INFRA = new Set([
  "lib/query-cache-store.ts",
  "lib/persisted-account-identity.ts",
  "lib/persisted-account-store.ts",
  "lib/query-persister.ts",
  "lib/application-query-persister.ts",
  "lib/legacy-chat-persistence.ts",
  "lib/community/media/preview-cache-utils.ts",
])

const DEDICATED_MEDIA_CACHE_INFRA = new Set([
  "lib/media-cache/index.ts",
  "lib/owner-auth/device-auth.ts",
  "lib/community/account-local-storage.ts",
])

const IDB_KEYVAL_WRITES = new Set(["set", "setMany", "update"])
const IDB_KEYVAL_READS = new Set(["get", "getMany", "entries", "values", "keys"])
const STORE_WRITE_METHODS = new Set(["put", "add"])
const STORE_READ_METHODS = new Set(["get", "getAll", "openCursor", "openKeyCursor"])

interface CallSummary {
  calls: Set<string>
  hasStoreWrite: boolean
  hasStoreRead: boolean
  hasEmptyChannelFallback: boolean
}

function isAttachmentChannelCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpression(expr)
  return (
    ts.isCallExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && unwrapped.expression.text === "attachmentChannelIdFromUrl"
  )
}

function isEmptyStringLiteral(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpression(expr)
  return (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) && unwrapped.text === ""
}

function collectChannelVarNames(root: ts.Node): Set<string> {
  const vars = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (isAttachmentChannelCall(node.initializer)) {
        vars.add(node.name.text)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return vars
}

function summarizeNode(node: ts.Node, channelVars = collectChannelVarNames(node)): CallSummary {
  const calls = new Set<string>()
  let hasStoreWrite = false
  let hasStoreRead = false
  let hasEmptyChannelFallback = false

  const isChannelExpr = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapTsExpression(expr)
    return isAttachmentChannelCall(unwrapped) || (ts.isIdentifier(unwrapped) && channelVars.has(unwrapped.text))
  }

  const visit = (current: ts.Node): void => {
    if (ts.isCallExpression(current)) {
      if (ts.isIdentifier(current.expression)) {
        calls.add(current.expression.text)
      } else if (ts.isPropertyAccessExpression(current.expression)) {
        const name = current.expression.name.text
        calls.add(name)
        if (STORE_WRITE_METHODS.has(name)) hasStoreWrite = true
        if (STORE_READ_METHODS.has(name)) hasStoreRead = true
      }
    }
    if (
      ts.isBinaryExpression(current)
      && (
        current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || current.operatorToken.kind === ts.SyntaxKind.BarBarToken
      )
      && isEmptyStringLiteral(current.right)
      && isChannelExpr(current.left)
    ) {
      hasEmptyChannelFallback = true
    }
    if (
      ts.isConditionalExpression(current)
      && isChannelExpr(current.condition)
      && isEmptyStringLiteral(current.whenFalse)
    ) {
      hasEmptyChannelFallback = true
    }
    ts.forEachChild(current, visit)
  }

  visit(node)
  return { calls, hasStoreWrite, hasStoreRead, hasEmptyChannelFallback }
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

function collectIdbKeyvalLocalAliases(sf: ts.SourceFile): { writes: Set<string>; reads: Set<string> } {
  const writes = new Set<string>()
  const reads = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (stmt.moduleSpecifier.text !== "idb-keyval") continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      const exported = el.propertyName ? el.propertyName.text : el.name.text
      if (IDB_KEYVAL_WRITES.has(exported)) writes.add(el.name.text)
      if (IDB_KEYVAL_READS.has(exported)) reads.add(el.name.text)
    }
  }
  return { writes, reads }
}

function resolveCallbackNode(sf: ts.SourceFile, callback: ts.Expression): ts.Node {
  const unwrapped = unwrapTsExpression(callback)
  if (!ts.isIdentifier(unwrapped)) return unwrapped
  const localFns = collectFunctionBodies(sf)
  return findConstInit(unwrapped.text, unwrapped)?.init ?? localFns.get(unwrapped.text) ?? unwrapped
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
  const keyval = collectIdbKeyvalLocalAliases(sf)
  let usesIdb = false
  let accessesIdbData = false

  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && ts.isStringLiteral(node.moduleSpecifier)
      && (node.moduleSpecifier.text === "idb-keyval" || node.moduleSpecifier.text === "@/lib/query-cache-store")
    ) {
      usesIdb = true
    }
    if (ts.isIdentifier(node) && (node.text === "indexedDB" || node.text === "openKeyValueDb")) {
      usesIdb = true
      accessesIdbData = true
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        const name = node.expression.text
        if (name === "cacheTransaction" || name === "openKeyValueDb" || keyval.writes.has(name) || keyval.reads.has(name)) {
          usesIdb = true
          accessesIdbData = true
        }
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const name = node.expression.name.text
        if (STORE_WRITE_METHODS.has(name) || STORE_READ_METHODS.has(name)) {
          accessesIdbData = true
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return usesIdb && accessesIdbData
}

interface IdbIsolationReport {
  hasAccountResetListener: boolean
  hasEmptyChannelFallback: boolean
  writeOperations: Array<{
    enclosingFunction: string
    hasAccountClaim: boolean
    hasChannelFence: boolean
    hasChannelGuard: boolean
  }>
  readOperations: Array<{
    enclosingFunction: string
    hasAccountClaim: boolean
    hasChannelFence: boolean
  }>
}

function analyzeIdbCacheModule(sf: ts.SourceFile, fileRel: string | null): IdbIsolationReport {
  const channelVars = collectChannelVarNames(sf)
  const moduleSummary = summarizeNode(sf, channelVars)
  const keyval = collectIdbKeyvalLocalAliases(sf)
  const localFns = collectFunctionBodies(sf)
  const writeOperations: IdbIsolationReport["writeOperations"] = []
  const readOperations: IdbIsolationReport["readOperations"] = []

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
      const resolvedCb = resolveCallbackNode(sf, node.arguments[1]!)
      const cbSummary = summarizeNode(resolvedCb, channelVars)
      const fnName = enclosingFunctionName(node)
      const fnBody = localFns.get(fnName)
      const txCalls = expandTransitiveCalls(sf, fileRel, resolvedCb)
      const fnCalls = fnBody ? expandTransitiveCalls(sf, fileRel, fnBody) : txCalls

      const hasAccountClaim = txCalls.has("readPersistedAccountClaim")
      const hasChannelFence = txCalls.has("channelFenceKey") && txCalls.has("isPersistedChannelFences")
      const hasChannelGuard =
        (fnCalls.has("attachmentChannelIdFromUrl") || txCalls.has("attachmentChannelIdFromUrl"))
        && !moduleSummary.hasEmptyChannelFallback

      if (cbSummary.hasStoreWrite) {
        writeOperations.push({
          enclosingFunction: fnName,
          hasAccountClaim,
          hasChannelFence,
          hasChannelGuard,
        })
      } else if (mode === "readonly" || cbSummary.hasStoreRead) {
        readOperations.push({
          enclosingFunction: fnName,
          hasAccountClaim,
          hasChannelFence,
        })
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && (keyval.writes.has(node.expression.text) || keyval.reads.has(node.expression.text))
    ) {
      const fnName = enclosingFunctionName(node)
      const fnBody = localFns.get(fnName)
      const fnCalls = fnBody ? expandTransitiveCalls(sf, fileRel, fnBody) : new Set<string>()
      const hasAccountClaim = fnCalls.has("readPersistedAccountClaim")
      const hasChannelFence = fnCalls.has("channelFenceKey") && fnCalls.has("isPersistedChannelFences")
      if (keyval.writes.has(node.expression.text)) {
        writeOperations.push({
          enclosingFunction: fnName,
          hasAccountClaim,
          hasChannelFence,
          hasChannelGuard: fnCalls.has("attachmentChannelIdFromUrl") && !moduleSummary.hasEmptyChannelFallback,
        })
      } else {
        readOperations.push({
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
    writeOperations,
    readOperations,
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
  if (report.writeOperations.length === 0 && report.readOperations.length === 0) {
    violations.push(`${fileLabel}: IDB module has uninspected storage access outside cacheTransaction`)
  }
  for (const tx of report.writeOperations) {
    if (!tx.hasAccountClaim) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write operation missing readPersistedAccountClaim`)
    }
    if (!tx.hasChannelFence) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write operation missing channelFenceKey + isPersistedChannelFences`)
    }
    if (!tx.hasChannelGuard) {
      violations.push(`${fileLabel}:${tx.enclosingFunction}: write operation missing non-empty channelId guard`)
    }
  }
  for (const read of report.readOperations) {
    if (!read.hasAccountClaim) {
      violations.push(`${fileLabel}:${read.enclosingFunction}: read operation missing readPersistedAccountClaim`)
    }
    if (!read.hasChannelFence) {
      violations.push(`${fileLabel}:${read.enclosingFunction}: read operation missing channelFenceKey + isPersistedChannelFences`)
    }
  }
  return violations
}

describe("IndexedDB account isolation contract", () => {
  it("enforces account claim, channel fence, non-empty channelId guard, and storage reset listener on every IDB cache module", () => {
    const libFiles = walkProductionTs(path.join(SRC_ROOT, "lib"))
    const idbCacheModules = libFiles.filter(
      (fileRel) =>
        !CORE_PERSISTER_INFRA.has(fileRel)
        && !DEDICATED_MEDIA_CACHE_INFRA.has(fileRel)
        && isIdbCacheModule(parseTs(fileRel)),
    )

    expect(idbCacheModules).toEqual(
      expect.arrayContaining([
        "lib/community/media/attachment-channel-preview-cache.ts",
        "lib/community/media/video-preview-cache.ts",
      ]),
    )
    for (const delegatedRel of [
      "lib/community/media/genui-source-cache.ts",
      "lib/community/media/html-preview-height-cache.ts",
      "lib/community/media/html-preview-source-cache.ts",
    ]) {
      const delegatedSf = parseTs(delegatedRel)
      expect(isIdbCacheModule(delegatedSf)).toBe(false)
      expect(summarizeNode(delegatedSf).calls.has("createAttachmentChannelPreviewCache")).toBe(true)
    }

    const violations: string[] = []
    for (const fileRel of idbCacheModules) {
      violations.push(...collectViolations(fileRel, analyzeIdbCacheModule(parseTs(fileRel), fileRel)))
    }
    expect(violations).toEqual([])
  })

  it("rejects synthetic IDB caches across put/add/idb-keyval writes, named callbacks, variable-indirected empty channels, and broken readonly warmups", () => {
    const brokenWrite = parseTsFixture(`
      import { cacheTransaction } from "@/lib/query-cache-store"
      import { attachmentChannelIdFromUrl } from "./preview-cache-utils"
      function keyFor(accountId: string, url: string) {
        const ch = attachmentChannelIdFromUrl(url)
        const seg = ch ?? ""
        return accountId + ":" + seg
      }
      function writeRow(store: IDBObjectStore) {
        store.add({ v: 1 }, keyFor("a", "/x"))
      }
      export async function saveBroken() {
        return cacheTransaction("readwrite", writeRow)
      }
    `, "broken-write-cache.ts")
    expect(isIdbCacheModule(brokenWrite)).toBe(true)
    const writeViolations = collectViolations("broken-write-cache.ts", analyzeIdbCacheModule(brokenWrite, null))
    expect(writeViolations.some((v) => v.includes("registerAccountStorageResetListener"))).toBe(true)
    expect(writeViolations.some((v) => v.includes("empty-channel fallback"))).toBe(true)
    expect(writeViolations.some((v) => v.includes("readPersistedAccountClaim"))).toBe(true)
    expect(writeViolations.some((v) => v.includes("channelFenceKey"))).toBe(true)

    const brokenKeyval = parseTsFixture(`
      import { set } from "idb-keyval"
      export async function writeDirect(key: string, val: unknown) {
        await set(key, val)
      }
    `, "broken-keyval.ts")
    expect(isIdbCacheModule(brokenKeyval)).toBe(true)
    const keyvalViolations = collectViolations("broken-keyval.ts", analyzeIdbCacheModule(brokenKeyval, null))
    expect(keyvalViolations.some((v) => v.includes("write operation missing readPersistedAccountClaim"))).toBe(true)

    const brokenReadonlyWarmup = parseTsFixture(`
      import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
      import { cacheTransaction } from "@/lib/query-cache-store"
      registerAccountStorageResetListener(() => {})
      export async function warmBroken(accountId: string) {
        const run = async (store: IDBObjectStore) => {
          store.openCursor()
          return accountId
        }
        return cacheTransaction("readonly", run)
      }
    `, "broken-warmup.ts")
    expect(isIdbCacheModule(brokenReadonlyWarmup)).toBe(true)
    const warmViolations = collectViolations("broken-warmup.ts", analyzeIdbCacheModule(brokenReadonlyWarmup, null))
    expect(warmViolations.some((v) => v.includes("read operation missing readPersistedAccountClaim"))).toBe(true)
    expect(warmViolations.some((v) => v.includes("read operation missing channelFenceKey"))).toBe(true)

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

  it(
    "enforces dedicated alook-media-cache-v1 isolation from business DBs and account lifecycle auto-clear wiring",
    () => {
    const storeSf = parseTs("lib/media-cache/index.ts")
    const persisterSf = parseTs("lib/query-persister.ts")

    const collectImports = (sf: ts.SourceFile): string[] => {
      const specs: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specs.push(node.moduleSpecifier.text)
        } else if (
          ts.isCallExpression(node)
          && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length === 1
          && ts.isStringLiteral(node.arguments[0]!)
        ) {
          specs.push(node.arguments[0]!.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      return specs
    }

    const collectStringLiterals = (sf: ts.SourceFile): Set<string> => {
      const strings = new Set<string>()
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          strings.add(node.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      return strings
    }

    const storeImports = collectImports(storeSf)
    expect(storeImports).not.toContain("@/lib/query-cache-store")
    expect(storeImports).not.toContain("idb-keyval")
    expect(summarizeNode(storeSf).calls.has("cacheTransaction")).toBe(false)
    expect(summarizeNode(storeSf).calls.has("deleteObjectStore")).toBe(true)

    const storeStrings = collectStringLiterals(storeSf)
    expect(storeStrings.has("alook-media-cache-v1")).toBe(true)
    expect(storeStrings.has("keyval-store")).toBe(false)
    expect(collectFunctionBodies(storeSf).has("entryKey")).toBe(true)

    // Temporary files clearAllPersistedCaches must never wipe the dedicated media cache DB
    expect(collectImports(persisterSf)).not.toContain("@/lib/media-cache")

    // Every account sign-out, switch, deletion, and auth-retirement entry point must wire media-cache cleanup
    const requiredLifecycleFiles = [
      "hooks/community/use-account-sign-out.ts",
      "components/community/settings/account-deletion-flow.tsx",
      "lib/auth-client.ts",
      "app/c/query-provider.tsx",
      "lib/community/account-cache-lifecycle.ts",
      "lib/community/account-local-storage.ts",
      "lib/application-owner-core.tsx",
    ]
    for (const rel of requiredLifecycleFiles) {
      const sf = parseTs(rel)
      const imports = collectImports(sf)
      const calls = summarizeNode(sf).calls
      expect(imports, `${rel} must import @/lib/media-cache`).toContain("@/lib/media-cache")
      expect(
        calls.has("clearAll") || calls.has("clearAccount"),
        `${rel} must clear mediaCache on account retirement`,
      ).toBe(true)
    }
  })

  it("enforces dedicated alook-owner-device-auth isolation and cold-tab account switch cleanup", async () => {
    const deviceAuthSf = parseTs("lib/owner-auth/device-auth.ts")
    const authClientSf = parseTs("lib/auth-client.ts")
    const accountStorageSf = parseTs("lib/community/account-local-storage.ts")

    const collectImports = (sf: ts.SourceFile): string[] => {
      const specs: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          specs.push(node.moduleSpecifier.text)
        } else if (
          ts.isCallExpression(node)
          && node.expression.kind === ts.SyntaxKind.ImportKeyword
          && node.arguments.length === 1
          && ts.isStringLiteral(node.arguments[0]!)
        ) {
          specs.push(node.arguments[0]!.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      return specs
    }

    const collectStringLiterals = (sf: ts.SourceFile): Set<string> => {
      const strings = new Set<string>()
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          strings.add(node.text)
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
      return strings
    }

    const deviceImports = collectImports(deviceAuthSf)
    expect(deviceImports).not.toContain("@/lib/query-cache-store")
    expect(deviceImports).not.toContain("idb-keyval")
    const summary = summarizeNode(deviceAuthSf)
    expect(summary.calls.has("cacheTransaction")).toBe(false)
    expect(summary.calls.has("registerAccountStorageResetListener")).toBe(true)
    expect(summary.calls.has("clear")).toBe(true)

    const deviceStrings = collectStringLiterals(deviceAuthSf)
    expect(deviceStrings.has("alook-owner-device-auth")).toBe(true)
    expect(deviceStrings.has("keyval-store")).toBe(false)

    expect(collectImports(authClientSf)).toContain("@/lib/owner-auth/device-auth")
    expect(summarizeNode(authClientSf).calls.has("clearAllStoredDeviceAuth")).toBe(true)

    // Cold-tab account switch clears alook-owner-device-auth directly without statically importing device-auth.ts!
    expect(collectImports(accountStorageSf)).not.toContain("@/lib/owner-auth/device-auth")
    expect(collectStringLiterals(accountStorageSf).has("alook-owner-device-auth")).toBe(true)
    expect(summarizeNode(accountStorageSf).calls.has("deleteDatabase")).toBe(true)

    const deletedDbs: string[] = []
    const prevIdb = globalThis.indexedDB
    const prevWindow = globalThis.window
    const prevStorage = globalThis.localStorage
    const fakeStore = new Map<string, string>()
    const fakeLocalStorage = {
      get length() { return fakeStore.size },
      key: (i: number) => [...fakeStore.keys()][i] ?? null,
      getItem: (k: string) => fakeStore.get(k) ?? null,
      setItem: (k: string, v: string) => { fakeStore.set(k, v) },
      removeItem: (k: string) => { fakeStore.delete(k) },
    }
    try {
      Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true })
      Object.defineProperty(globalThis, "localStorage", { value: fakeLocalStorage, configurable: true })
      Object.defineProperty(globalThis, "indexedDB", {
        value: { deleteDatabase: (name: string) => { deletedDbs.push(name) } },
        configurable: true,
      })
      const { clearAccountLocalStorage } = await import("@/lib/community/account-local-storage")
      clearAccountLocalStorage("u_alice")
      expect(deletedDbs).toContain("alook-owner-device-auth")
    } finally {
      Object.defineProperty(globalThis, "indexedDB", { value: prevIdb, configurable: true })
      Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true })
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true })
    }
  })
})
