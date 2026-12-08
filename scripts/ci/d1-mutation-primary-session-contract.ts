import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export const MUTATION_HTTP_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const
export type MutationHttpMethod = (typeof MUTATION_HTTP_METHODS)[number]

const DB_MODULE_REPO_PATH = "src/web/src/lib/db.ts"
const WEB_SRC_REPO_PREFIX = "src/web/src/"

export interface MutationReadSessionSite {
  key: string
  routeFile: string
  method: MutationHttpMethod
  sourceFile: string
  via: string
}

interface ParsedModuleInfo {
  repoPath: string
  sourceFile: ts.SourceFile
  getDbAliases: Set<string>
  dbNamespaceAliases: Set<string>
  localDeclarations: Map<string, ts.Node>
  exportedDeclarations: Map<string, ts.Node>
  reexportedSymbols: Map<string, { targetRepoPath: string; exportedName: string }>
  importedServerSymbols: Map<string, { targetRepoPath: string; importedName: string }>
}

function toPosixPath(filePath: string): string {
  return filePath.split(sep).join("/")
}

function listRouteFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) return listRouteFiles(fullPath)
    return entry.isFile() && entry.name === "route.ts" ? [fullPath] : []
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
  if (candidateBase === "src/web/src/lib/db" || candidateBase === DB_MODULE_REPO_PATH) {
    return DB_MODULE_REPO_PATH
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
  return (
    repoPath.startsWith("src/web/src/lib/community/")
    && repoPath.endsWith(".server.ts")
    && !READ_ONLY_BROADCAST_SERVER_HELPERS.has(repoPath)
  )
}

function parseModule(
  repoPath: string,
  sourceText: string,
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): ParsedModuleInfo {
  const sourceFile = ts.createSourceFile(repoPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const getDbAliases = new Set<string>()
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

      if (targetRepoPath === DB_MODULE_REPO_PATH && clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            if (element.isTypeOnly) continue
            const importedName = (element.propertyName ?? element.name).text
            if (importedName === "getDb") {
              getDbAliases.add(element.name.text)
            }
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          dbNamespaceAliases.add(clause.namedBindings.name.text)
        }
      } else if (isServerHelperRepoPath(targetRepoPath) && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const element of clause.namedBindings.elements) {
          if (element.isTypeOnly) continue
          const importedName = (element.propertyName ?? element.name).text
          importedServerSymbols.set(element.name.text, { targetRepoPath, importedName })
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

  const routeRepoPaths = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith("src/web/src/app/api/") && file.endsWith("/route.ts"))
        .sort()
    : listRouteFiles(resolve(root, "src/web/src/app/api"))
        .map((fullPath) => toPosixPath(relative(root, fullPath)))
        .sort()

  const sites: MutationReadSessionSite[] = []

  for (const routeFile of routeRepoPaths) {
    const routeModule = loadModule(routeFile)
    if (!routeModule) continue

    const mutationEntryPoints: Array<{ method: MutationHttpMethod; mod: ParsedModuleInfo; node: ts.Node; symbolName: string }> = []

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

    for (const method of MUTATION_HTTP_METHODS) {
      const target = resolveExportTarget(routeModule, method)
      if (target) {
        mutationEntryPoints.push({ method, ...target })
      }
    }

    for (const entry of mutationEntryPoints) {
      const { method } = entry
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

      inspectNode(entry.mod, entry.node, entry.symbolName)

      if (match) {
        const found = match as { sourceFile: string; via: string }
        sites.push({
          key: `${routeFile}:${method}`,
          routeFile,
          method,
          sourceFile: found.sourceFile,
          via: found.via,
        })
      }
    }
  }

  return sites.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
}
