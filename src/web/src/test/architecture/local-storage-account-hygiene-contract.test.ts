import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  ACCOUNT_SCOPED_PREFIXES,
  LOCAL_STORAGE_OWNER_KEY,
} from "@/lib/community/account-local-storage"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

// Device-global keys intentionally retained across logout/account switches.
// Every entry must be non-private or strictly scoped/drained without leaking cross-account data.
const DEVICE_GLOBAL_KEYS = new Set<string>([
  "community:desktopSidePaneWidth:v1",
  "react-resizable-panels:community-shell",
  "alook:qc:invalidation",
  "alook-text-scale",
  "alook:mobile-push-pending-unregister:v1",
  "alook:native-system-notification:conversation-dismissals",
  "alook:first-human-message-pending",
])

// Shared localStorage writer helpers whose call sites are audited individually across src/web/src/**.
const SHARED_LOCAL_STORAGE_WRITER_HELPERS: Readonly<Record<string, string>> = {
  "lib/community/navigation/navigation-memory.ts": "writeNavigationMemory",
  "lib/community/work/work-unread-storage.ts": "writeRawWorkStorage",
}

// Thin Storage adapter callbacks forwarding localStorage.setItem to a fixed, audited key.
const KNOWN_STORAGE_ADAPTER_KEYS: Readonly<Record<string, string>> = {
  "components/community/shell/community-shell-layout.tsx": "react-resizable-panels:community-shell",
  "hooks/community/use-native-system-notifications.ts": "alook:native-system-notification:conversation-dismissals",
}

const REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS = [
  "DmRouteSlot",
  "ServerSidebarSlot",
  "DesktopChatPane",
  "FocusedTabSubscriptions",
  "CommunityModuleRoute",
] as const

const parsedFileCache = new Map<string, ts.SourceFile>()

function parseTs(relativeFile: string): ts.SourceFile {
  const cached = parsedFileCache.get(relativeFile)
  if (cached) return cached
  const fullPath = path.join(SRC_ROOT, relativeFile)
  const kind = relativeFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fullPath, readFileSync(fullPath, "utf8"), ts.ScriptTarget.Latest, true, kind)
  parsedFileCache.set(relativeFile, sf)
  return sf
}

function walkProductionTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "test-fixtures" || entry.name === "__tests__") continue
      walkProductionTs(full, out)
      continue
    }
    if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))
      && !entry.name.includes(".test.")
      && !entry.name.includes(".spec.")
      && !entry.name.includes(".stories.")
      && !entry.name.endsWith(".d.ts")
    ) {
      out.push(path.relative(SRC_ROOT, full).replaceAll("\\", "/"))
    }
  }
  return out.sort()
}

function resolveRelativeModule(importerRel: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith("@/")) base = path.join(SRC_ROOT, specifier.slice(2))
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(path.join(SRC_ROOT, importerRel)), specifier)
  else return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(candidate) && candidate.startsWith(SRC_ROOT)) {
      return path.relative(SRC_ROOT, candidate).replaceAll("\\", "/")
    }
  }
  return null
}

function isLocalStorageReceiver(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === "localStorage"
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "localStorage") {
    return ts.isIdentifier(expr.expression) && (expr.expression.text === "window" || expr.expression.text === "globalThis")
  }
  return false
}

function fileReferencesLocalStorage(sf: ts.SourceFile): boolean {
  let found = false
  function visit(node: ts.Node): void {
    if (found) return
    if (ts.isIdentifier(node) && node.text === "localStorage") {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function isStorageSetItemCall(call: ts.CallExpression, sf: ts.SourceFile): boolean {
  if (!ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "setItem") return false
  const recv = call.expression.expression
  if (isLocalStorageReceiver(recv)) return true
  if (ts.isIdentifier(recv) && recv.text === "storage") {
    return fileReferencesLocalStorage(sf) || sf.fileName.endsWith("forum-tag-selection.ts")
  }
  return false
}

function findEnclosingBlockOrFile(node: ts.Node): ts.Node[] {
  const scopes: ts.Node[] = []
  let current: ts.Node | undefined = ts.isSourceFile(node) ? node : node.parent
  while (current) {
    if (ts.isBlock(current) || ts.isSourceFile(current)) scopes.push(current)
    current = current.parent
  }
  return scopes
}

function findConstInitInScopes(name: string, fromNode: ts.Node): { init: ts.Expression; destructuredProp?: string; sf: ts.SourceFile } | null {
  const sf = fromNode.getSourceFile()
  for (const scope of findEnclosingBlockOrFile(fromNode)) {
    const statements = ts.isSourceFile(scope) ? scope.statements : (scope as ts.Block).statements
    for (const stmt of statements) {
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
          return { init: decl.initializer, sf }
        }
        if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
          for (const el of decl.name.elements) {
            if (ts.isIdentifier(el.name) && el.name.text === name) {
              const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              return { init: decl.initializer, destructuredProp: prop, sf }
            }
          }
        }
      }
    }
  }
  return null
}

function findImportSource(sf: ts.SourceFile, localName: string): { specifier: string; importedName: string } | null {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const el of bindings.elements) {
      if (el.name.text === localName) {
        return { specifier: stmt.moduleSpecifier.text, importedName: (el.propertyName ?? el.name).text }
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
        if (
          ts.isIdentifier(decl.name)
          && decl.name.text === fnName
          && decl.initializer
          && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          return decl.initializer.body
        }
      }
    }
  }
  return null
}

function findEnclosingFunctionParam(name: string, fromNode: ts.Node): { fnName: string; paramIndex: number; sf: ts.SourceFile } | null {
  let current: ts.Node | undefined = fromNode.parent
  while (current) {
    if (ts.isFunctionDeclaration(current) && current.name) {
      const idx = current.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === name)
      if (idx >= 0) return { fnName: current.name.text, paramIndex: idx, sf: current.getSourceFile() }
    }
    current = current.parent
  }
  return null
}

function collectSameFileCallArgs(sf: ts.SourceFile, fnName: string, argIndex: number): ts.Expression[] {
  const args: ts.Expression[] = []
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === fnName) {
      const arg = node.arguments[argIndex]
      if (arg) args.push(arg)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return args
}

function resolvePrefixExpr(
  expr: ts.Expression,
  relativeFile: string,
  depth = 0,
): string | null {
  if (depth > 8) return null
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return resolvePrefixExpr(expr.expression, relativeFile, depth + 1)
  }
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text
  }
  if (ts.isTemplateExpression(expr)) {
    let prefix = expr.head.text
    for (const span of expr.templateSpans) {
      const resolvedSpan = resolvePrefixExpr(span.expression, relativeFile, depth + 1)
      if (resolvedSpan === null) break
      prefix += resolvedSpan + span.literal.text
    }
    return prefix.length > 0 ? prefix : null
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolvePrefixExpr(expr.left, relativeFile, depth + 1)
    if (!left) return null
    const right = resolvePrefixExpr(expr.right, relativeFile, depth + 1)
    return right ? left + right : left
  }
  if (ts.isIdentifier(expr)) {
    const local = findConstInitInScopes(expr.text, expr)
    if (local) {
      if (local.destructuredProp && ts.isCallExpression(local.init) && ts.isIdentifier(local.init.expression)) {
        const body = findFunctionBody(local.sf, local.init.expression.text)
        if (body && ts.isBlock(body)) {
          for (const stmt of body.statements) {
            if (!ts.isVariableStatement(stmt)) continue
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === local.destructuredProp && decl.initializer) {
                return resolvePrefixExpr(decl.initializer, relativeFile, depth + 1)
              }
            }
          }
        }
      }
      return resolvePrefixExpr(local.init, relativeFile, depth + 1)
    }
    const imp = findImportSource(expr.getSourceFile(), expr.text)
    if (imp) {
      const targetRel = resolveRelativeModule(relativeFile, imp.specifier)
      if (targetRel) {
        const targetSf = parseTs(targetRel)
        const targetDecl = findConstInitInScopes(imp.importedName, targetSf)
        if (targetDecl) return resolvePrefixExpr(targetDecl.init, targetRel, depth + 1)
      }
    }
    const param = findEnclosingFunctionParam(expr.text, expr)
    if (param) {
      const callArgs = collectSameFileCallArgs(param.sf, param.fnName, param.paramIndex)
      if (callArgs.length > 0) {
        const resolved = callArgs.map((arg) => resolvePrefixExpr(arg, relativeFile, depth + 1))
        if (resolved.every((r): r is string => r !== null && isAllowedLocalStorageKeyOrPrefix(r))) {
          return resolved[0]!
        }
      }
    }
    return null
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) {
    const sf = expr.getSourceFile()
    let targetRel = relativeFile
    let body = findFunctionBody(sf, expr.expression.text)
    if (!body) {
      const imp = findImportSource(sf, expr.expression.text)
      if (imp) {
        const resolved = resolveRelativeModule(relativeFile, imp.specifier)
        if (resolved) {
          targetRel = resolved
          body = findFunctionBody(parseTs(resolved), imp.importedName)
        }
      }
    }
    if (!body) return null
    if (!ts.isBlock(body)) return resolvePrefixExpr(body, targetRel, depth + 1)
    for (const stmt of body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression) {
        return resolvePrefixExpr(stmt.expression, targetRel, depth + 1)
      }
    }
  }
  return null
}

function isAllowedLocalStorageKeyOrPrefix(resolvedKey: string): boolean {
  if (resolvedKey === LOCAL_STORAGE_OWNER_KEY) return true
  if (DEVICE_GLOBAL_KEYS.has(resolvedKey)) return true
  return ACCOUNT_SCOPED_PREFIXES.some((prefix) => resolvedKey.startsWith(prefix))
}

function auditLocalStorageSourceFile(sf: ts.SourceFile, relativeFile: string): string[] {
  const violations: string[] = []
  const sharedHelperName = SHARED_LOCAL_STORAGE_WRITER_HELPERS[relativeFile]
  const adapterKey = KNOWN_STORAGE_ADAPTER_KEYS[relativeFile]

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const isDirectSetItem = isStorageSetItemCall(node, sf)
      const isSharedWriterCall = ts.isIdentifier(node.expression)
        && (node.expression.text === "writeNavigationMemory" || node.expression.text === "writeRawWorkStorage")

      if (isDirectSetItem || isSharedWriterCall) {
        const keyArg = node.arguments[0]
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        if (isDirectSetItem && sharedHelperName) {
          // Helper itself delegates to callers; callers are audited via isSharedWriterCall.
        } else if (isDirectSetItem && adapterKey && keyArg && ts.isIdentifier(keyArg)) {
          if (!isAllowedLocalStorageKeyOrPrefix(adapterKey)) {
            violations.push(`${relativeFile}:${line + 1} adapter key "${adapterKey}" is not in ACCOUNT_SCOPED_PREFIXES or DEVICE_GLOBAL_KEYS`)
          }
        } else {
          const resolved = keyArg ? resolvePrefixExpr(keyArg, relativeFile) : null
          if (!resolved) {
            violations.push(`${relativeFile}:${line + 1} unresolved localStorage key "${keyArg?.getText(sf) ?? ""}"`)
          } else if (!isAllowedLocalStorageKeyOrPrefix(resolved)) {
            violations.push(`${relativeFile}:${line + 1} uncovered localStorage key "${resolved}" (add to ACCOUNT_SCOPED_PREFIXES or justify in DEVICE_GLOBAL_KEYS)`)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function exprReferencesProfileCurrentUserId(node: ts.Node): boolean {
  if (
    ts.isPropertyAccessExpression(node)
    && node.name.text === "id"
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "currentUser"
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === "profile"
  ) {
    return true
  }
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && exprReferencesProfileCurrentUserId(child)) found = true
  })
  return found
}

function auditShellFrameAccountKeys(sf: ts.SourceFile): string[] {
  const violations: string[] = []
  const shellFn = sf.statements.find(
    (stmt): stmt is ts.FunctionDeclaration => ts.isFunctionDeclaration(stmt) && stmt.name?.text === "ShellFrameView",
  )
  if (!shellFn?.body) return ["Missing ShellFrameView function declaration"]

  const seenSlots = new Set<string>()
  const requiredSet = new Set<string>(REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS)

  function visit(node: ts.Node): void {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = ts.isIdentifier(node.tagName) ? node.tagName.text : null
      if (tagName && requiredSet.has(tagName)) {
        seenSlots.add(tagName)
        const keyAttr = node.attributes.properties.find(
          (prop): prop is ts.JsxAttribute => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === "key",
        )
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        if (!keyAttr?.initializer) {
          violations.push(`<${tagName}> at line ${line + 1} is missing an account-scoped key prop`)
        } else if (!ts.isJsxExpression(keyAttr.initializer) || !keyAttr.initializer.expression || !exprReferencesProfileCurrentUserId(keyAttr.initializer.expression)) {
          violations.push(`<${tagName}> at line ${line + 1} key prop must reference profile.currentUser.id`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(shellFn.body)

  for (const slot of REQUIRED_SHELL_ACCOUNT_KEYED_SLOTS) {
    if (!seenSlots.has(slot)) {
      violations.push(`Expected stateful slot <${slot}> inside ShellFrameView`)
    }
  }
  return violations
}

describe("localStorage account-hygiene static AST contract", () => {
  it("ensures every production localStorage write across src/web/src/** is covered by ACCOUNT_SCOPED_PREFIXES or DEVICE_GLOBAL_KEYS", () => {
    const violations: string[] = []
    for (const file of walkProductionTs(SRC_ROOT)) {
      violations.push(...auditLocalStorageSourceFile(parseTs(file), file))
    }
    expect(violations).toEqual([])
  })

  it("rejects uncovered static, const-prefix, and dynamic localStorage.setItem keys in negative fixtures", () => {
    const bad = ts.createSourceFile(
      "fixture.ts",
      [
        'const SECRET_PREFIX = "alook:private-channel-note:"',
        'localStorage.setItem("alook:uncovered-key", "1")',
        'window.localStorage.setItem(`${SECRET_PREFIX}${channelId}`, "1")',
        'localStorage.setItem(unknownDynamicKey, "1")',
      ].join("\n"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    expect(auditLocalStorageSourceFile(bad, "fixture.ts")).toEqual([
      'fixture.ts:2 uncovered localStorage key "alook:uncovered-key" (add to ACCOUNT_SCOPED_PREFIXES or justify in DEVICE_GLOBAL_KEYS)',
      'fixture.ts:3 uncovered localStorage key "alook:private-channel-note:" (add to ACCOUNT_SCOPED_PREFIXES or justify in DEVICE_GLOBAL_KEYS)',
      'fixture.ts:4 unresolved localStorage key "unknownDynamicKey"',
    ])

    const good = ts.createSourceFile(
      "fixture.ts",
      [
        'const PREFIX = "alook:forum-tag:"',
        'localStorage.setItem(`${PREFIX}${channelId}`, "bugs")',
        'window.localStorage.setItem("alook-text-scale", "large")',
      ].join("\n"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    expect(auditLocalStorageSourceFile(good, "fixture.ts")).toEqual([])
  })
})

describe("ShellFrameView cross-account key static AST contract", () => {
  it("requires all five stateful account slots in ShellFrameView to key on profile.currentUser.id", () => {
    const sf = parseTs("components/community/shell/shell-frame-view.tsx")
    expect(auditShellFrameAccountKeys(sf)).toEqual([])
  })

  it("rejects missing or non-account-scoped keys on ShellFrameView slots in negative fixtures", () => {
    const bad = ts.createSourceFile(
      "shell-frame-view.tsx",
      `export function ShellFrameView({ profile, serverId, mainModule }: any) {
        return (
          <>
            <DmRouteSlot />
            <ServerSidebarSlot key={serverId} />
            <DesktopChatPane key="static" />
            <FocusedTabSubscriptions key={profile.currentUser.id} />
            <CommunityModuleRoute key={\`\${profile.currentUser.id}/\${mainModule}\`} />
          </>
        )
      }`,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    )
    expect(auditShellFrameAccountKeys(bad)).toEqual([
      "<DmRouteSlot> at line 4 is missing an account-scoped key prop",
      "<ServerSidebarSlot> at line 5 key prop must reference profile.currentUser.id",
      "<DesktopChatPane> at line 6 key prop must reference profile.currentUser.id",
    ])
  })
})
