import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export const MUTATION_HTTP_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const
export type MutationHttpMethod = (typeof MUTATION_HTTP_METHODS)[number] | "ALL"

const MUTATION_METHOD_SET = new Set<string>([...MUTATION_HTTP_METHODS, "ALL"])
const HONO_MUTATION_CALL_METHODS: Readonly<Record<string, MutationHttpMethod>> = {
  post: "POST",
  put: "PUT",
  patch: "PATCH",
  delete: "DELETE",
  all: "ALL",
}

const DB_MODULE_REPO_PATHS = new Set<string>([
  "src/web/src/lib/db.ts",
  "src/api/src/services/db.ts",
  "src/api/src/services/index.ts",
])
const WEB_SRC_REPO_PREFIX = "src/web/src/"
const API_ROUTES_REPO_PREFIX = "src/api/src/routes/"
const TEST_OR_DECL_RE = /\.(?:test|spec)\.tsx?$|\.d\.ts$/

export interface MutationReadSessionSite {
  key: string
  routeFile: string
  method: MutationHttpMethod
  sourceFile: string
  via: string
}

export interface GetPrimarySessionSite {
  key: string
  routeFile: string
  method: "GET"
  sourceFile: string
  via: string
}

interface ParsedModuleInfo {
  repoPath: string
  sourceFile: ts.SourceFile
  getDbAliases: Set<string>
  getPrimaryDbAliases: Set<string>
  dbNamespaceAliases: Set<string>
  localDeclarations: Map<string, ts.Node>
  exportedDeclarations: Map<string, ts.Node>
  reexportedSymbols: Map<string, { targetRepoPath: string; exportedName: string }>
  importedServerSymbols: Map<string, { targetRepoPath: string; importedName: string }>
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/")
}

function listNextRouteFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) return listNextRouteFiles(fullPath)
    return entry.isFile() && entry.name === "route.ts" ? [fullPath] : []
  })
}

function listHonoRouteFiles(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) return listHonoRouteFiles(fullPath)
    if (!entry.isFile() || !entry.name.endsWith(".ts") || TEST_OR_DECL_RE.test(entry.name)) return []
    return [fullPath]
  })
}

function isExported(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
  return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false
}

function resolveImportToRepoPath(
  importerRepoPath: string,
  specifier: string,
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): string | null {
  let candidateBase: string | null = null
  if (specifier === "@alook/api/services") {
    return "src/api/src/services/index.ts"
  }
  if (specifier.startsWith("@/")) {
    candidateBase = `${WEB_SRC_REPO_PREFIX}${specifier.slice(2)}`
  } else if (specifier.startsWith(".")) {
    const importerDir = dirname(resolve(root, importerRepoPath))
    candidateBase = toPosixPath(relative(root, resolve(importerDir, specifier)))
  } else {
    return null
  }

  const candidates = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.tsx`,
  ]
  for (const candidate of candidates) {
    if (virtualFiles && Object.hasOwn(virtualFiles, candidate)) return candidate
    if (!virtualFiles && existsSync(resolve(root, candidate))) return candidate
  }
  if (candidateBase === "src/web/src/lib/db" || candidateBase === "src/web/src/lib/db.ts") {
    return "src/web/src/lib/db.ts"
  }
  if (candidateBase === "src/api/src/services/db" || candidateBase === "src/api/src/services/db.ts") {
    return "src/api/src/services/db.ts"
  }
  return null
}

// Verified read-only post-commit WS broadcast helpers that intentionally keep
// `getDb()` (`first-unconstrained`) so fire-and-forget recipient lookups stay
// off the primary D1 instance. Zero D1 writes; guarded by contract test.
export const READ_ONLY_BROADCAST_SERVER_HELPERS = new Set<string>([
  "src/web/src/lib/community/server/fanout.server.ts",
])

function isServerHelperRepoPath(repoPath: string): boolean {
  if (READ_ONLY_BROADCAST_SERVER_HELPERS.has(repoPath)) return false
  if (repoPath.startsWith("src/web/src/lib/community/") && repoPath.endsWith(".server.ts")) {
    return true
  }
  if (
    (repoPath.startsWith("src/api/src/services/")
      || repoPath.startsWith("src/api/src/middleware/")
      || repoPath.startsWith(API_ROUTES_REPO_PREFIX))
    && repoPath.endsWith(".ts")
    && !TEST_OR_DECL_RE.test(repoPath)
  ) {
    return true
  }
  return false
}

function parseModule(
  repoPath: string,
  sourceText: string,
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): ParsedModuleInfo {
  const sourceFile = ts.createSourceFile(repoPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const getDbAliases = new Set<string>()
  const getPrimaryDbAliases = new Set<string>()
  const dbNamespaceAliases = new Set<string>()
  const localDeclarations = new Map<string, ts.Node>()
  const exportedDeclarations = new Map<string, ts.Node>()
  const reexportedSymbols = new Map<string, { targetRepoPath: string; exportedName: string }>()
  const importedServerSymbols = new Map<string, { targetRepoPath: string; importedName: string }>()
  const exportDeclarations: ts.ExportDeclaration[] = []

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause
      if (!clause || clause.isTypeOnly) continue
      const targetRepoPath = resolveImportToRepoPath(
        repoPath,
        statement.moduleSpecifier.text,
        root,
        virtualFiles,
      )
      if (!targetRepoPath) continue

      const isDbModule = DB_MODULE_REPO_PATHS.has(targetRepoPath)
      const isServerHelper = isServerHelperRepoPath(targetRepoPath)

      if (clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly) continue
            const importedName = (element.propertyName ?? element.name).text
            if (isDbModule && importedName === "getDb") {
              getDbAliases.add(element.name.text)
            } else if (isDbModule && importedName === "getPrimaryDb") {
              getPrimaryDbAliases.add(element.name.text)
            } else if (isServerHelper) {
              importedServerSymbols.set(element.name.text, { targetRepoPath, importedName })
            }
          }
        } else if (isDbModule && ts.isNamespaceImport(clause.namedBindings)) {
          dbNamespaceAliases.add(clause.namedBindings.name.text)
        }
      }
      continue
    }

    if (ts.isFunctionDeclaration(statement) && statement.name) {
      localDeclarations.set(statement.name.text, statement)
      if (isExported(statement)) {
        exportedDeclarations.set(statement.name.text, statement)
      }
      continue
    }

    if (ts.isVariableStatement(statement)) {
      const exported = isExported(statement)
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          localDeclarations.set(declaration.name.text, declaration)
          if (exported) {
            exportedDeclarations.set(declaration.name.text, declaration)
          }
        }
      }
      continue
    }

    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly) {
      exportDeclarations.push(statement)
    }
  }

  for (const statement of exportDeclarations) {
    if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) continue
    if (!statement.moduleSpecifier) {
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue
        const localName = (element.propertyName ?? element.name).text
        const exportedName = element.name.text
        const localNode = localDeclarations.get(localName)
        if (localNode) {
          exportedDeclarations.set(exportedName, localNode)
        }
      }
    } else if (ts.isStringLiteral(statement.moduleSpecifier)) {
      const targetRepoPath = resolveImportToRepoPath(
        repoPath,
        statement.moduleSpecifier.text,
        root,
        virtualFiles,
      )
      if (!targetRepoPath) continue
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue
        const targetExportName = (element.propertyName ?? element.name).text
        const exportedName = element.name.text
        reexportedSymbols.set(exportedName, { targetRepoPath, exportedName: targetExportName })
      }
    }
  }

  return {
    repoPath,
    sourceFile,
    getDbAliases,
    getPrimaryDbAliases,
    dbNamespaceAliases,
    localDeclarations,
    exportedDeclarations,
    reexportedSymbols,
    importedServerSymbols,
  }
}

function isFirstUnconstrainedCall(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) return false
  if (node.expression.name.text !== "withSession") return false
  if (node.arguments.length === 0) return true
  const firstArg = node.arguments[0]
  return Boolean(firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) && firstArg.text === "first-unconstrained")
}

function isFirstPrimaryCall(node: ts.CallExpression): boolean {
  if (!ts.isPropertyAccessExpression(node.expression)) return false
  if (node.expression.name.text !== "withSession") return false
  const firstArg = node.arguments[0]
  return Boolean(firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) && firstArg.text === "first-primary")
}

function isGetDbCall(node: ts.CallExpression, mod: ParsedModuleInfo): boolean {
  if (ts.isIdentifier(node.expression) && mod.getDbAliases.has(node.expression.text)) {
    return true
  }
  if (
    ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && mod.dbNamespaceAliases.has(node.expression.expression.text)
    && node.expression.name.text === "getDb"
  ) {
    return true
  }
  return false
}

function isGetPrimaryDbCall(node: ts.CallExpression, mod: ParsedModuleInfo): boolean {
  if (ts.isIdentifier(node.expression) && mod.getPrimaryDbAliases.has(node.expression.text)) {
    return true
  }
  if (
    ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && mod.dbNamespaceAliases.has(node.expression.expression.text)
    && node.expression.name.text === "getPrimaryDb"
  ) {
    return true
  }
  return false
}

function isNonExecutableIdentifier(node: ts.Identifier): boolean {
  const parent = node.parent
  if (!parent) return false
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true
  if (ts.isParameter(parent) && parent.name === node) return true
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return true
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return true
  if (ts.isExportSpecifier(parent)) return true
  return false
}

function extractStaticString(node: ts.Expression | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return null
}

function extractHonoOnMutationMethods(node: ts.Expression | undefined): MutationHttpMethod[] {
  if (!node) return []
  const single = extractStaticString(node)
  if (single) {
    const upper = single.toUpperCase()
    return MUTATION_METHOD_SET.has(upper) ? [upper as MutationHttpMethod] : []
  }
  if (ts.isArrayLiteralExpression(node)) {
    const methods: MutationHttpMethod[] = []
    for (const element of node.elements) {
      if (!ts.isExpression(element)) continue
      const text = extractStaticString(element)
      if (!text) continue
      const upper = text.toUpperCase()
      if (MUTATION_METHOD_SET.has(upper) && !methods.includes(upper as MutationHttpMethod)) {
        methods.push(upper as MutationHttpMethod)
      }
    }
    return methods
  }
  return []
}

interface MutationEntryPoint {
  key: string
  method: MutationHttpMethod
  mod: ParsedModuleInfo
  nodes: ts.Node[]
  symbolName: string
}

function collectHonoMutationEntryPoints(routeFile: string, mod: ParsedModuleInfo): MutationEntryPoint[] {
  const entries: MutationEntryPoint[] = []

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const calleeName = node.expression.name.text
      const directMethod = HONO_MUTATION_CALL_METHODS[calleeName]
      if (directMethod) {
        const staticPath = extractStaticString(node.arguments[0])
        const handlerArgs = staticPath !== null ? node.arguments.slice(1) : [...node.arguments]
        if (handlerArgs.length > 0) {
          entries.push({
            key: staticPath ? `${routeFile}:${directMethod}:${staticPath}` : `${routeFile}:${directMethod}`,
            method: directMethod,
            mod,
            nodes: handlerArgs,
            symbolName: staticPath ? `.${calleeName}("${staticPath}")` : `.${calleeName}()`,
          })
        }
      } else if (calleeName === "on" && node.arguments.length >= 3) {
        const methods = extractHonoOnMutationMethods(node.arguments[0])
        const staticPath = extractStaticString(node.arguments[1])
        const handlerArgs = node.arguments.slice(2)
        for (const method of methods) {
          entries.push({
            key: staticPath ? `${routeFile}:${method}:${staticPath}` : `${routeFile}:${method}`,
            method,
            mod,
            nodes: handlerArgs,
            symbolName: staticPath ? `.on("${method}", "${staticPath}")` : `.on("${method}")`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(mod.sourceFile)
  return entries
}

export function scanMutationReadSessionSites(
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): MutationReadSessionSite[] {
  const moduleCache = new Map<string, ParsedModuleInfo | null>()

  function loadModule(repoPath: string): ParsedModuleInfo | null {
    if (moduleCache.has(repoPath)) return moduleCache.get(repoPath) ?? null
    let sourceText: string | undefined
    if (virtualFiles) {
      sourceText = virtualFiles[repoPath]
    } else {
      const fullPath = resolve(root, repoPath)
      if (existsSync(fullPath)) sourceText = readFileSync(fullPath, "utf8")
    }
    if (sourceText === undefined) {
      moduleCache.set(repoPath, null)
      return null
    }
    const parsed = parseModule(repoPath, sourceText, root, virtualFiles)
    moduleCache.set(repoPath, parsed)
    return parsed
  }

  const nextRouteRepoPaths = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith("src/web/src/app/api/") && file.endsWith("/route.ts"))
        .sort()
    : listNextRouteFiles(resolve(root, "src/web/src/app/api"))
        .map((fullPath) => toPosixPath(relative(root, fullPath)))
        .sort()

  const honoRouteRepoPaths = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith(API_ROUTES_REPO_PREFIX) && file.endsWith(".ts") && !TEST_OR_DECL_RE.test(file))
        .sort()
    : listHonoRouteFiles(resolve(root, API_ROUTES_REPO_PREFIX))
        .map((fullPath) => toPosixPath(relative(root, fullPath)))
        .sort()

  const sitesByKey = new Map<string, MutationReadSessionSite>()

  const resolveExportTarget = (
    mod: ParsedModuleInfo,
    exportName: string,
    seen = new Set<string>(),
  ): { mod: ParsedModuleInfo; node: ts.Node; symbolName: string } | null => {
    const key = `${mod.repoPath}:${exportName}`
    if (seen.has(key)) return null
    seen.add(key)

    const localNode = mod.exportedDeclarations.get(exportName)
    if (localNode) return { mod, node: localNode, symbolName: exportName }

    const reexport = mod.reexportedSymbols.get(exportName)
    if (!reexport) return null
    const targetMod = loadModule(reexport.targetRepoPath)
    if (!targetMod) return null
    return resolveExportTarget(targetMod, reexport.exportedName, seen)
  }

  const inspectEntryPoint = (routeFile: string, entry: MutationEntryPoint) => {
    const visitedNodes = new Set<string>()
    let match: { sourceFile: string; via: string } | null = null

    const inspectNode = (mod: ParsedModuleInfo, node: ts.Node, symbolName: string) => {
      const visitKey = `${mod.repoPath}:${symbolName}:${node.pos}`
      if (visitedNodes.has(visitKey) || match) return
      visitedNodes.add(visitKey)

      const walk = (current: ts.Node) => {
        if (match) return
        if (ts.isTypeNode(current) || ts.isTypeAliasDeclaration(current) || ts.isInterfaceDeclaration(current)) {
          return
        }

        if (ts.isCallExpression(current)) {
          if (isGetDbCall(current, mod)) {
            match = { sourceFile: mod.repoPath, via: `${symbolName} -> getDb()` }
            return
          }
          if (isFirstUnconstrainedCall(current)) {
            match = { sourceFile: mod.repoPath, via: `${symbolName} -> withSession("first-unconstrained")` }
            return
          }
        }

        if (ts.isIdentifier(current) && !isNonExecutableIdentifier(current)) {
          const name = current.text
          const localTarget = mod.localDeclarations.get(name)
          if (localTarget && localTarget !== node) {
            inspectNode(mod, localTarget, name)
            if (match) return
          }
          const importedServer = mod.importedServerSymbols.get(name)
          if (importedServer) {
            const targetMod = loadModule(importedServer.targetRepoPath)
            const resolved = targetMod ? resolveExportTarget(targetMod, importedServer.importedName) : null
            if (resolved) {
              inspectNode(resolved.mod, resolved.node, resolved.symbolName)
              if (match) return
            }
          }
        }

        ts.forEachChild(current, walk)
      }

      walk(node)
    }

    for (const node of entry.nodes) {
      inspectNode(entry.mod, node, entry.symbolName)
      if (match) break
    }

    if (match && !sitesByKey.has(entry.key)) {
      const found = match as { sourceFile: string; via: string }
      sitesByKey.set(entry.key, {
        key: entry.key,
        routeFile,
        method: entry.method,
        sourceFile: found.sourceFile,
        via: found.via,
      })
    }
  }

  for (const routeFile of nextRouteRepoPaths) {
    const routeModule = loadModule(routeFile)
    if (!routeModule) continue
    for (const method of MUTATION_HTTP_METHODS) {
      const target = resolveExportTarget(routeModule, method)
      if (target) {
        inspectEntryPoint(routeFile, {
          key: `${routeFile}:${method}`,
          method,
          mod: target.mod,
          nodes: [target.node],
          symbolName: target.symbolName,
        })
      }
    }
  }

  for (const routeFile of honoRouteRepoPaths) {
    const routeModule = loadModule(routeFile)
    if (!routeModule) continue
    for (const entry of collectHonoMutationEntryPoints(routeFile, routeModule)) {
      inspectEntryPoint(routeFile, entry)
    }
  }

  return [...sitesByKey.values()].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
}

function collectHonoGetEntryPoints(routeFile: string, mod: ParsedModuleInfo): Array<{
  key: string
  mod: ParsedModuleInfo
  nodes: ts.Node[]
  symbolName: string
}> {
  const entries: Array<{ key: string; mod: ParsedModuleInfo; nodes: ts.Node[]; symbolName: string }> = []
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const calleeName = node.expression.name.text
      if (calleeName === "get") {
        // Only treat `.get("/route", ...handlers)` as a Hono route registration;
        // skip `R2Bucket.get(key, opts)`, `Map.get(key)`, `Headers.get(name)`, etc.
        const staticPath = extractStaticString(node.arguments[0])
        if (staticPath !== null && staticPath.startsWith("/") && node.arguments.length >= 2) {
          entries.push({
            key: `${routeFile}:GET:${staticPath}`,
            mod,
            nodes: node.arguments.slice(1),
            symbolName: `.get("${staticPath}")`,
          })
        }
      } else if (calleeName === "on" && node.arguments.length >= 3) {
        const methodArg = node.arguments[0]
        const single = extractStaticString(methodArg)?.toUpperCase()
        const hasGet =
          single === "GET"
          || (ts.isArrayLiteralExpression(methodArg)
            && methodArg.elements.some((el) => ts.isExpression(el) && extractStaticString(el)?.toUpperCase() === "GET"))
        if (hasGet) {
          const staticPath = extractStaticString(node.arguments[1])
          entries.push({
            key: staticPath ? `${routeFile}:GET:${staticPath}` : `${routeFile}:GET`,
            mod,
            nodes: node.arguments.slice(2),
            symbolName: staticPath ? `.on("GET", "${staticPath}")` : `.on("GET")`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(mod.sourceFile)
  return entries
}

// Auth middleware intentionally uses `getPrimaryDb()` for live session/bot
// revocation checks on every request (matching `src/web/src/lib/middleware/auth.ts`).
const PRIMARY_AUTH_MIDDLEWARE_FILES = new Set<string>([
  "src/api/src/middleware/auth.ts",
])

export function scanGetPrimarySessionSites(
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): GetPrimarySessionSite[] {
  const moduleCache = new Map<string, ParsedModuleInfo | null>()

  function loadModule(repoPath: string): ParsedModuleInfo | null {
    if (moduleCache.has(repoPath)) return moduleCache.get(repoPath) ?? null
    let sourceText: string | undefined
    if (virtualFiles) {
      sourceText = virtualFiles[repoPath]
    } else {
      const fullPath = resolve(root, repoPath)
      if (existsSync(fullPath)) sourceText = readFileSync(fullPath, "utf8")
    }
    if (sourceText === undefined) {
      moduleCache.set(repoPath, null)
      return null
    }
    const parsed = parseModule(repoPath, sourceText, root, virtualFiles)
    moduleCache.set(repoPath, parsed)
    return parsed
  }

  const nextRouteRepoPaths = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith("src/web/src/app/api/") && file.endsWith("/route.ts"))
        .sort()
    : listNextRouteFiles(resolve(root, "src/web/src/app/api"))
        .map((fullPath) => toPosixPath(relative(root, fullPath)))
        .sort()

  const honoRouteRepoPaths = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith(API_ROUTES_REPO_PREFIX) && file.endsWith(".ts") && !TEST_OR_DECL_RE.test(file))
        .sort()
    : listHonoRouteFiles(resolve(root, API_ROUTES_REPO_PREFIX))
        .map((fullPath) => toPosixPath(relative(root, fullPath)))
        .sort()

  const sitesByKey = new Map<string, GetPrimarySessionSite>()

  const resolveExportTarget = (
    mod: ParsedModuleInfo,
    exportName: string,
    seen = new Set<string>(),
  ): { mod: ParsedModuleInfo; node: ts.Node; symbolName: string } | null => {
    const key = `${mod.repoPath}:${exportName}`
    if (seen.has(key)) return null
    seen.add(key)

    const localNode = mod.exportedDeclarations.get(exportName)
    if (localNode) return { mod, node: localNode, symbolName: exportName }

    const reexport = mod.reexportedSymbols.get(exportName)
    if (!reexport) return null
    const targetMod = loadModule(reexport.targetRepoPath)
    if (!targetMod) return null
    return resolveExportTarget(targetMod, reexport.exportedName, seen)
  }

  const inspectEntryPoint = (
    routeFile: string,
    entry: { key: string; mod: ParsedModuleInfo; nodes: ts.Node[]; symbolName: string },
  ) => {
    const visitedNodes = new Set<string>()
    let match: { sourceFile: string; via: string } | null = null

    const inspectNode = (mod: ParsedModuleInfo, node: ts.Node, symbolName: string) => {
      const visitKey = `${mod.repoPath}:${symbolName}:${node.pos}`
      if (visitedNodes.has(visitKey) || match) return
      visitedNodes.add(visitKey)

      const walk = (current: ts.Node) => {
        if (match) return
        if (ts.isTypeNode(current) || ts.isTypeAliasDeclaration(current) || ts.isInterfaceDeclaration(current)) {
          return
        }

        if (ts.isCallExpression(current)) {
          if (isGetPrimaryDbCall(current, mod)) {
            match = { sourceFile: mod.repoPath, via: `${symbolName} -> getPrimaryDb()` }
            return
          }
          if (isFirstPrimaryCall(current)) {
            match = { sourceFile: mod.repoPath, via: `${symbolName} -> withSession("first-primary")` }
            return
          }
        }

        if (ts.isIdentifier(current) && !isNonExecutableIdentifier(current)) {
          const name = current.text
          const localTarget = mod.localDeclarations.get(name)
          if (localTarget && localTarget !== node) {
            inspectNode(mod, localTarget, name)
            if (match) return
          }
          const importedServer = mod.importedServerSymbols.get(name)
          if (importedServer && !PRIMARY_AUTH_MIDDLEWARE_FILES.has(importedServer.targetRepoPath)) {
            const targetMod = loadModule(importedServer.targetRepoPath)
            const resolved = targetMod ? resolveExportTarget(targetMod, importedServer.importedName) : null
            if (resolved) {
              inspectNode(resolved.mod, resolved.node, resolved.symbolName)
              if (match) return
            }
          }
        }

        ts.forEachChild(current, walk)
      }

      walk(node)
    }

    for (const node of entry.nodes) {
      inspectNode(entry.mod, node, entry.symbolName)
      if (match) break
    }

    if (match && !sitesByKey.has(entry.key)) {
      const found = match as { sourceFile: string; via: string }
      sitesByKey.set(entry.key, {
        key: entry.key,
        routeFile,
        method: "GET",
        sourceFile: found.sourceFile,
        via: found.via,
      })
    }
  }

  for (const routeFile of nextRouteRepoPaths) {
    const routeModule = loadModule(routeFile)
    if (!routeModule) continue
    const target = resolveExportTarget(routeModule, "GET")
    if (target) {
      inspectEntryPoint(routeFile, {
        key: `${routeFile}:GET`,
        mod: target.mod,
        nodes: [target.node],
        symbolName: target.symbolName,
      })
    }
  }

  for (const routeFile of honoRouteRepoPaths) {
    const routeModule = loadModule(routeFile)
    if (!routeModule) continue
    for (const entry of collectHonoGetEntryPoints(routeFile, routeModule)) {
      inspectEntryPoint(routeFile, entry)
    }
  }

  return [...sitesByKey.values()].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
}
