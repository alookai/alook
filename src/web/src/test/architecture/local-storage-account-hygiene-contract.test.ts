import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  ACCOUNT_SCOPED_PREFIXES,
  LOCAL_STORAGE_EXEMPTIONS,
  LOCAL_STORAGE_OWNER_KEY,
  type LocalStorageExemption,
  type LocalStorageExemptionKind,
} from "@/lib/community/account-local-storage"
import {
  SRC_ROOT,
  collectReturnExprs,
  findConstInit,
  parseTs,
  parseTsFixture,
  readSource,
  resolveRelativeModule,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

const EXEMPT_LOCAL_STORAGE_KEYS = new Set<string>(LOCAL_STORAGE_EXEMPTIONS.map((entry) => entry.key))
const VALID_EXEMPTION_KINDS = new Set<LocalStorageExemptionKind>(["device-global", "pre-auth-cleared"])

const SHARED_WRITER_SPECS = [
  { file: "lib/community/navigation/navigation-memory.ts", fn: "writeNavigationMemory", expectedSites: 1 },
] as const

const STORAGE_ADAPTER_SPECS = [
  { file: "components/community/shell/community-shell-layout.tsx", symbol: "communityLayoutStorage", key: "react-resizable-panels:community-shell", expectedSites: 1 },
  { file: "hooks/community/use-native-system-notifications.ts", symbol: "createNativeSystemNotificationConversationDismissalQueue", key: "alook:native-system-notification:conversation-dismissals", expectedSites: 2 },
] as const

const SHARED_WRITER_EXPORTS = new Map<string, string>(SHARED_WRITER_SPECS.map((s) => [s.fn, s.file]))
const ALWAYS_AUDIT_LOCAL_STORAGE_FILES = new Set<string>([
  ...SHARED_WRITER_SPECS.map((s) => s.file),
  ...STORAGE_ADAPTER_SPECS.map((s) => s.file),
])
const LOCAL_STORAGE_PREFILTER_TOKENS = Array.from(new Set<string>([
  "localStorage",
  ...SHARED_WRITER_SPECS.flatMap((s) => {
    const stem = s.file.replace(/\.[cm]?[jt]sx?$/, "")
    const baseStem = stem.split("/").at(-1)
    return baseStem ? [s.fn, stem, baseStem] : [s.fn, stem]
  }),
  ...STORAGE_ADAPTER_SPECS.map((s) => s.symbol),
]))

function shouldAuditLocalStorageFile(relFile: string, source: string): boolean {
  if (ALWAYS_AUDIT_LOCAL_STORAGE_FILES.has(relFile) || relFile.endsWith("forum-tag-selection.ts")) return true
  return LOCAL_STORAGE_PREFILTER_TOKENS.some((token) => source.includes(token))
}
const REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS = [
  "DmSidebarSlot",
  "DmRouteSlot",
  "ServerSidebarSlot",
  "DesktopChatPane",
  "FocusedTabSubscriptions",
  "CommunityModuleRoute",
] as const

const isDirectLocalStorage = (expr: ts.Expression): boolean => {
  const e = unwrapTsExpression(expr)
  if (ts.isIdentifier(e)) return e.text === "localStorage"
  return ts.isPropertyAccessExpression(e)
    && e.name.text === "localStorage"
    && ts.isIdentifier(e.expression)
    && (e.expression.text === "window" || e.expression.text === "globalThis")
}

const isAllowedKeyOrPrefix = (key: string): boolean =>
  key === LOCAL_STORAGE_OWNER_KEY || EXEMPT_LOCAL_STORAGE_KEYS.has(key) || ACCOUNT_SCOPED_PREFIXES.some((p) => key.startsWith(p))

function findImportSource(sf: ts.SourceFile, localName: string): { specifier: string; importedName: string } | null {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.name.text === localName) return { specifier: stmt.moduleSpecifier.text, importedName: (el.propertyName ?? el.name).text }
      }
    }
  }
  return null
}

function findFunctionBody(sf: ts.SourceFile, fnName: string): ts.ConciseBody | null {
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === fnName && stmt.body) return stmt.body
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === fnName && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          return decl.initializer.body
        }
      }
    }
  }
  return null
}

function collectLocalStorageTargets(sf: ts.SourceFile): { getters: Set<string>; aliases: Set<string> } {
  const getters = new Set<string>()
  const aliases = new Set<string>(sf.fileName.endsWith("forum-tag-selection.ts") ? ["storage"] : [])
  const refsDirectLs = (node: ts.Node): boolean => {
    let hit = false
    const walk = (n: ts.Node): void => {
      if (hit) return
      if (ts.isExpression(n) && isDirectLocalStorage(n)) { hit = true; return }
      ts.forEachChild(n, walk)
    }
    walk(node)
    return hit
  }

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body && collectReturnExprs(stmt.body).some(refsDirectLs)) getters.add(stmt.name.text)
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && collectReturnExprs(d.initializer.body).some(refsDirectLs)) {
          getters.add(d.name.text)
        }
      }
    }
  }

  const isLsExpr = (expr: ts.Expression): boolean => {
    const e = unwrapTsExpression(expr)
    return isDirectLocalStorage(e)
      || (ts.isIdentifier(e) && aliases.has(e.text))
      || (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && getters.has(e.expression.text))
      || (ts.isConditionalExpression(e) && (isLsExpr(e.whenTrue) || isLsExpr(e.whenFalse)))
  }

  for (let changed = true; changed; ) {
    changed = false
    const scan = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isLsExpr(n.initializer) && !aliases.has(n.name.text)) {
        aliases.add(n.name.text); changed = true
      }
      ts.forEachChild(n, scan)
    }
    scan(sf)
  }
  return { getters, aliases }
}

const isLocalStorageTarget = (expr: ts.Expression, ctx: { getters: Set<string>; aliases: Set<string> }): boolean => {
  const e = unwrapTsExpression(expr)
  return isDirectLocalStorage(e)
    || (ts.isIdentifier(e) && ctx.aliases.has(e.text))
    || (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && ctx.getters.has(e.expression.text))
}

function resolvePrefixCandidates(expr: ts.Expression, relFile: string, depth = 0): Array<string | null> {
  if (depth > 8) return [null]
  const e = unwrapTsExpression(expr)
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text]
  if (ts.isConditionalExpression(e)) {
    return [...resolvePrefixCandidates(e.whenTrue, relFile, depth + 1), ...resolvePrefixCandidates(e.whenFalse, relFile, depth + 1)]
  }
  if (ts.isTemplateExpression(e)) {
    let prefixes = [e.head.text]
    for (const span of e.templateSpans) {
      const vals = resolvePrefixCandidates(span.expression, relFile, depth + 1)
      if (vals.some((v) => v === null)) break
      prefixes = prefixes.flatMap((p) => vals.map((v) => p + v! + span.literal.text))
    }
    return prefixes.map((p) => p || null)
  }
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const lefts = resolvePrefixCandidates(e.left, relFile, depth + 1)
    if (lefts.some((v) => !v)) return [null]
    const rights = resolvePrefixCandidates(e.right, relFile, depth + 1)
    return rights.some((v) => v === null) ? lefts : lefts.flatMap((l) => rights.map((r) => l! + r!))
  }
  if (ts.isIdentifier(e)) {
    const local = findConstInit(e.text, e)
    if (local) {
      if (local.destructuredProp && ts.isCallExpression(local.init) && ts.isIdentifier(local.init.expression)) {
        const body = findFunctionBody(local.sf, local.init.expression.text)
        const propInit = body && ts.isBlock(body)
          ? body.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations)
            .find((d) => ts.isIdentifier(d.name) && d.name.text === local.destructuredProp)?.initializer
          : undefined
        if (propInit) return resolvePrefixCandidates(propInit, relFile, depth + 1)
      }
      return resolvePrefixCandidates(local.init, relFile, depth + 1)
    }
    const imp = findImportSource(e.getSourceFile(), e.text)
    const targetRel = imp ? resolveRelativeModule(relFile, imp.specifier) : null
    if (imp && targetRel) {
      const decl = findConstInit(imp.importedName, parseTs(targetRel))
      if (decl) return resolvePrefixCandidates(decl.init, targetRel, depth + 1)
    }
    for (let cur: ts.Node | undefined = e.parent; cur; cur = cur.parent) {
      if (!ts.isFunctionDeclaration(cur) || !cur.name) continue
      const idx = cur.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === e.text)
      if (idx < 0) continue
      const callArgs: ts.Expression[] = []
      const fnName = cur.name.text
      const findCalls = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === fnName && n.arguments[idx]) callArgs.push(n.arguments[idx]!)
        ts.forEachChild(n, findCalls)
      }
      findCalls(cur.getSourceFile())
      return callArgs.length > 0 ? callArgs.flatMap((arg) => resolvePrefixCandidates(arg, relFile, depth + 1)) : [null]
    }
    return [null]
  }
  if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
    const sf = e.getSourceFile()
    let targetRel = relFile
    let body = findFunctionBody(sf, e.expression.text)
    if (!body) {
      const imp = findImportSource(sf, e.expression.text)
      const resolved = imp ? resolveRelativeModule(relFile, imp.specifier) : null
      if (imp && resolved) { targetRel = resolved; body = findFunctionBody(parseTs(resolved), imp.importedName) }
    }
    const returns = body ? collectReturnExprs(body) : []
    return returns.length > 0 ? returns.flatMap((ret) => resolvePrefixCandidates(ret, targetRel, depth + 1)) : [null]
  }
  return [null]
}

function isInsideNamedSymbol(node: ts.Node, symbol: string): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if ((ts.isFunctionDeclaration(cur) && cur.name?.text === symbol)
      || (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && cur.name.text === symbol)
      || (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && cur.expression.text === symbol)) return true
  }
  return false
}

function collectSharedWriterImports(sf: ts.SourceFile): { localFns: Set<string>; namespaces: Map<string, Set<string>> } {
  const localFns = new Set<string>([...SHARED_WRITER_EXPORTS.keys()].filter((fn) => Boolean(findFunctionBody(sf, fn))))
  const namespaces = new Map<string, Set<string>>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) if (SHARED_WRITER_EXPORTS.has((el.propertyName ?? el.name).text)) localFns.add(el.name.text)
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      const matched = new Set<string>()
      for (const [fn, targetFile] of SHARED_WRITER_EXPORTS) {
        const stem = targetFile.replace(/\.ts$/, "")
        if (stmt.moduleSpecifier.text.endsWith(stem) || stmt.moduleSpecifier.text.endsWith(stem.split("/").at(-1)!)) matched.add(fn)
      }
      if (matched.size > 0) namespaces.set(bindings.name.text, matched)
    }
  }
  return { localFns, namespaces }
}

function auditLocalStorageSourceFile(
  sf: ts.SourceFile,
  relFile: string,
  counts: { shared: Map<string, number>; adapters: Map<string, number> } = { shared: new Map(), adapters: new Map() },
): string[] {
  const violations: string[] = []
  const lsCtx = collectLocalStorageTargets(sf)
  const writers = collectSharedWriterImports(sf)
  const sharedSpec = SHARED_WRITER_SPECS.find((s) => s.file === relFile)
  const adapterSpec = STORAGE_ADAPTER_SPECS.find((s) => s.file === relFile)

  const checkKey = (node: ts.Node, keyExpr: ts.Expression | string | undefined, rawText: string) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    const candidates = typeof keyExpr === "string" ? [keyExpr] : keyExpr ? resolvePrefixCandidates(keyExpr, relFile) : [null]
    for (const key of candidates) {
      if (!key) violations.push(`${relFile}:${line} unresolved localStorage key "${rawText}"`)
      else if (!isAllowedKeyOrPrefix(key)) violations.push(`${relFile}:${line} uncovered localStorage key "${key}"`)
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isLsSetItem =
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "setItem" && isLocalStorageTarget(node.expression.expression, lsCtx))
        || (ts.isElementAccessExpression(node.expression) && isLocalStorageTarget(node.expression.expression, lsCtx)
          && resolvePrefixCandidates(node.expression.argumentExpression, relFile).every((m) => m === "setItem"))
      const isSharedWriterCall =
        (ts.isIdentifier(node.expression) && writers.localFns.has(node.expression.text))
        || (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)
          && Boolean(writers.namespaces.get(node.expression.expression.text)?.has(node.expression.name.text)))

      if (isLsSetItem) {
        if (sharedSpec && isInsideNamedSymbol(node, sharedSpec.fn)) {
          counts.shared.set(`${relFile}#${sharedSpec.fn}`, (counts.shared.get(`${relFile}#${sharedSpec.fn}`) ?? 0) + 1)
        } else if (adapterSpec && isInsideNamedSymbol(node, adapterSpec.symbol) && node.arguments[0] && ts.isIdentifier(node.arguments[0])) {
          counts.adapters.set(`${relFile}#${adapterSpec.symbol}`, (counts.adapters.get(`${relFile}#${adapterSpec.symbol}`) ?? 0) + 1)
          checkKey(node, adapterSpec.key, adapterSpec.key)
        } else {
          checkKey(node, node.arguments[0], node.arguments[0]?.getText(sf) ?? "")
        }
      } else if (isSharedWriterCall) {
        checkKey(node, node.arguments[0], node.arguments[0]?.getText(sf) ?? "")
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (ts.isElementAccessExpression(node.left) && isLocalStorageTarget(node.left.expression, lsCtx)) {
        checkKey(node, node.left.argumentExpression, node.left.argumentExpression.getText(sf))
      } else if (ts.isPropertyAccessExpression(node.left) && isLocalStorageTarget(node.left.expression, lsCtx)) {
        checkKey(node, node.left.name.text, node.left.name.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function exprReferencesProfileCurrentUserId(node: ts.Node): boolean {
  if (
    ts.isPropertyAccessExpression(node) && node.name.text === "id"
    && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "currentUser"
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "profile"
  ) return true
  let found = false
  ts.forEachChild(node, (child) => { if (!found && exprReferencesProfileCurrentUserId(child)) found = true })
  return found
}

function auditShellFrameAccountKeys(sf: ts.SourceFile): string[] {
  const shellFn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === "ShellFrameView")
  if (!shellFn?.body) return ["Missing ShellFrameView function declaration"]

  const violations: string[] = []
  const seen = new Set<string>()
  const required = new Set<string>(REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS)
  const siblingKeys = new Map<ts.Node, Map<string, string>>()

  const nearestJsxParent = (node: ts.Node): ts.Node => {
    for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
      if (ts.isJsxElement(cur) || ts.isJsxFragment(cur)) return cur
    }
    return shellFn.body!
  }

  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : null
      if (tag && required.has(tag)) {
        seen.add(tag)
        const keyAttr = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === "key")
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        if (!keyAttr?.initializer) violations.push(`<${tag}> at line ${line} is missing an account-scoped key prop`)
        else if (!ts.isJsxExpression(keyAttr.initializer) || !keyAttr.initializer.expression || !exprReferencesProfileCurrentUserId(keyAttr.initializer.expression)) {
          violations.push(`<${tag}> at line ${line} key prop must reference profile.currentUser.id`)
        } else {
          const parent = nearestJsxParent(ts.isJsxOpeningElement(node) ? node.parent : node)
          const keyText = keyAttr.initializer.expression.getText(sf).replace(/\s+/g, "")
          let used = siblingKeys.get(parent)
          if (!used) { used = new Map(); siblingKeys.set(parent, used) }
          const prevTag = used.get(keyText)
          if (prevTag) violations.push(`<${tag}> at line ${line} duplicates sibling <${prevTag}> key (${keyText})`)
          else used.set(keyText, tag)
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(shellFn.body)
  for (const slot of REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS) if (!seen.has(slot)) violations.push(`Expected stateful slot <${slot}> inside ShellFrameView`)
  return violations
}

describe("localStorage account-hygiene static AST contract", () => {
  it("validates LOCAL_STORAGE_EXEMPTIONS SSOT entries have valid kinds, non-empty reasons, and no duplicates or prefix overlaps", () => {
    const seen = new Set<string>()
    for (const entry of LOCAL_STORAGE_EXEMPTIONS as readonly LocalStorageExemption[]) {
      expect(entry.key.trim().length).toBeGreaterThan(0)
      expect(VALID_EXEMPTION_KINDS.has(entry.kind)).toBe(true)
      expect(entry.reason.trim().length).toBeGreaterThan(0)
      expect(seen.has(entry.key), `Duplicate exemption key: ${entry.key}`).toBe(false)
      seen.add(entry.key)
      expect(entry.key).not.toBe(LOCAL_STORAGE_OWNER_KEY)
      expect(
        ACCOUNT_SCOPED_PREFIXES.some((prefix) => entry.key.startsWith(prefix)),
        `${entry.key} overlaps ACCOUNT_SCOPED_PREFIXES`,
      ).toBe(false)
    }
  })

  it("ensures every production localStorage write across src/web/src/** is covered with exact adapter/helper site counts", () => {
    const counts = { shared: new Map<string, number>(), adapters: new Map<string, number>() }
    const violations = walkProductionTs(SRC_ROOT)
      .filter((file) => shouldAuditLocalStorageFile(file, readSource(file)))
      .flatMap((file) => auditLocalStorageSourceFile(parseTs(file), file, counts))
    expect(violations).toEqual([])
    for (const s of SHARED_WRITER_SPECS) expect(counts.shared.get(`${s.file}#${s.fn}`)).toBe(s.expectedSites)
    for (const a of STORAGE_ADAPTER_SPECS) expect(counts.adapters.get(`${a.file}#${a.symbol}`)).toBe(a.expectedSites)
  })

  it("rejects aliases, getters, bracket/index/property writes, multi-branch returns, aliased/namespace writers, and un-exempted sites", () => {
    const bad = parseTsFixture([
      'import { writeNavigationMemory as writeNav } from "@/lib/community/navigation/navigation-memory"',
      'import * as navMemory from "@/lib/community/navigation/navigation-memory"',
      'const SECRET_PREFIX = "alook:private-note:"',
      'function getStorage() { return window.localStorage }',
      'function pickKey(ok: boolean) { if (ok) return "alook:forum-tag:ch1"; return "alook:leaked-branch" }',
      'const ls = window.localStorage',
      'localStorage.setItem("alook:uncovered", "1")',
      'ls.setItem(`${SECRET_PREFIX}${id}`, "1")',
      'getStorage()?.setItem(pickKey(flag), "1")',
      'localStorage["setItem"]("alook:bracket-call", "1")',
      'localStorage["alook:index-assign"] = "1"',
      'window.localStorage.leakedProp = "1"',
      'writeNav("alook:aliased-writer", "1")',
      'navMemory.writeNavigationMemory("alook:namespace-writer", "1")',
      'localStorage.setItem(unknownDynamicKey, "1")',
    ].join("\n"))
    expect(auditLocalStorageSourceFile(bad, "fixture.ts")).toEqual([
      'fixture.ts:7 uncovered localStorage key "alook:uncovered"',
      'fixture.ts:8 uncovered localStorage key "alook:private-note:"',
      'fixture.ts:9 uncovered localStorage key "alook:leaked-branch"',
      'fixture.ts:10 uncovered localStorage key "alook:bracket-call"',
      'fixture.ts:11 uncovered localStorage key "alook:index-assign"',
      'fixture.ts:12 uncovered localStorage key "leakedProp"',
      'fixture.ts:13 uncovered localStorage key "alook:aliased-writer"',
      'fixture.ts:14 uncovered localStorage key "alook:namespace-writer"',
      'fixture.ts:15 unresolved localStorage key "unknownDynamicKey"',
    ])

    expect(auditLocalStorageSourceFile(parseTsFixture('localStorage.setItem("alook:rogue-in-layout", "1")'), "components/community/shell/community-shell-layout.tsx")).toEqual([
      'components/community/shell/community-shell-layout.tsx:1 uncovered localStorage key "alook:rogue-in-layout"',
    ])

    const good = parseTsFixture([
      'const PREFIX = "alook:forum-tag:"',
      'localStorage.setItem(`${PREFIX}${channelId}`, "bugs")',
      'window.localStorage.setItem("alook-text-scale", "large")',
    ].join("\n"))
    expect(auditLocalStorageSourceFile(good, "fixture.ts")).toEqual([])
  })
})

describe("ShellFrameView cross-account key static AST contract", () => {
  it("requires all six stateful account slots in ShellFrameView to key on profile.currentUser.id", () => {
    expect(auditShellFrameAccountKeys(parseTs("components/community/shell/shell-frame-view.tsx"))).toEqual([])
  })

  it("rejects missing or non-account-scoped keys on ShellFrameView slots in negative fixtures", () => {
    const bad = parseTsFixture(`export function ShellFrameView({ profile, serverId, mainModule }: any) {
      return (
        <>
          <DmSidebarSlot />
          <DmRouteSlot />
          <ServerSidebarSlot key={serverId} />
          <DesktopChatPane key="static" />
          <FocusedTabSubscriptions key={profile.currentUser.id} />
          <CommunityModuleRoute key={\`\${profile.currentUser.id}/\${mainModule}\`} />
        </>
      )
    }`, "shell-frame-view.tsx")
    expect(auditShellFrameAccountKeys(bad)).toEqual([
      "<DmSidebarSlot> at line 4 is missing an account-scoped key prop",
      "<DmRouteSlot> at line 5 is missing an account-scoped key prop",
      "<ServerSidebarSlot> at line 6 key prop must reference profile.currentUser.id",
      "<DesktopChatPane> at line 7 key prop must reference profile.currentUser.id",
    ])

    const duplicateSiblings = parseTsFixture(`export function ShellFrameView({ profile, mainModule }: any) {
      return (
        <div>
          <DmSidebarSlot key={profile.currentUser.id} />
          {true && <ServerSidebarSlot key={profile.currentUser.id} />}
          <DmRouteSlot key={\`dm:\${profile.currentUser.id}\`} />
          <DesktopChatPane key={\`pane:\${profile.currentUser.id}\`} />
          <FocusedTabSubscriptions key={\`sub:\${profile.currentUser.id}\`} />
          <CommunityModuleRoute key={\`\${profile.currentUser.id}/\${mainModule}\`} />
        </div>
      )
    }`, "shell-frame-view.tsx")
    expect(auditShellFrameAccountKeys(duplicateSiblings)).toEqual([
      "<ServerSidebarSlot> at line 5 duplicates sibling <DmSidebarSlot> key (profile.currentUser.id)",
    ])
  })
})
