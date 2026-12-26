import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

const sdkDir = path.resolve(import.meta.dirname, "..")
const distDir = path.join(sdkDir, "dist")
const pkg = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"))
const devExports = pkg.exports ?? {}
const publishExports = pkg.publishConfig?.exports ?? {}
const toPosix = (filePath) => filePath.replace(/\\/g, "/")
const srcDirPosix = `${toPosix(path.join(sdkDir, "src"))}/`
const sharedSrcDirPosix = `${toPosix(path.resolve(sdkDir, "../shared/src"))}/`

function collectEntries() {
  const publicEntries = []
  for (const [subpath, target] of Object.entries(publishExports)) {
    const jsPath = typeof target === "string" ? target : target?.import
    if (!jsPath || !jsPath.startsWith("./dist/") || !jsPath.endsWith(".js")) {
      throw new Error(`Invalid publishConfig.exports entry for "${subpath}": ${JSON.stringify(target)}`)
    }
    const devTarget = devExports[subpath]
    const devPath = typeof devTarget === "string" ? devTarget : devTarget?.import
    if (!devPath || !devPath.startsWith("./src/") || !devPath.endsWith(".ts")) {
      throw new Error(`Missing matching src export for "${subpath}": ${JSON.stringify(devTarget)}`)
    }
    const srcRel = devPath.slice(2)
    const srcAbs = path.join(sdkDir, srcRel)
    if (!existsSync(srcAbs)) throw new Error(`Missing source file for export "${subpath}": ${srcAbs}`)
    publicEntries.push({ subpath, srcRel, srcAbsPosix: toPosix(srcAbs) })
  }
  if (!publicEntries.length) throw new Error("publishConfig.exports is empty")

  const internalFiles = []
  for (const [subpath, target] of Object.entries(devExports)) {
    if (subpath in publishExports) continue
    const devPath = typeof target === "string" ? target : target?.import
    if (devPath?.startsWith("./src/") && devPath.endsWith(".ts")) {
      internalFiles.push({
        subpath,
        srcAbsPosix: toPosix(path.join(sdkDir, devPath.slice(2))),
        stem: devPath.slice("./src/".length, -".ts".length),
      })
    }
  }
  return { publicEntries, internalFiles }
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

function buildJs(entries) {
  execFileSync(
    "bun",
    [
      "build",
      ...entries.map((entry) => entry.srcRel),
      "--outdir",
      "dist",
      "--root",
      "src",
      "--target",
      "browser",
      "--format",
      "esm",
      "--splitting",
      "--packages",
      "bundle",
    ],
    { cwd: sdkDir, stdio: "inherit" },
  )
}

function isSharedSymbol(sym) {
  const decls = sym?.declarations
  if (!decls?.length) return false
  return decls.some((d) => toPosix(d.getSourceFile().fileName).startsWith(sharedSrcDirPosix))
}

function resolveAliased(checker, sym) {
  return sym && (sym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(sym) : sym
}

function buildDeclarations(internalFiles) {
  const configPath = path.join(sdkDir, "tsconfig.build.json")
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"))
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, sdkDir)
  const internalSet = new Set(internalFiles.map((f) => f.srcAbsPosix))
  const fileNames = parsed.fileNames.filter((file) => !internalSet.has(toPosix(file)))
  const program = ts.createProgram(fileNames, parsed.options)
  const emitResult = program.emit(undefined, undefined, undefined, true)
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics)
  if (diagnostics.length) {
    const msg = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n")
    throw new Error(`TypeScript declaration emit failed:\n${msg}`)
  }

  const checker = program.getTypeChecker()
  const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias
  const sharedByExportedName = new Map()

  const registerSharedSymbol = (exportedName, rawSym, location) => {
    const target = resolveAliased(checker, rawSym)
    if (!target || !isSharedSymbol(target)) return
    const existing = sharedByExportedName.get(exportedName)
    if (existing && existing.sym !== target) {
      throw new Error(`Conflicting @alook/shared symbol name "${exportedName}"`)
    }
    if (!existing) sharedByExportedName.set(exportedName, { sym: target, location })
  }

  for (const sf of program.getSourceFiles()) {
    if (!toPosix(sf.fileName).startsWith(srcDirPosix)) continue
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (!stmt.moduleSpecifier.text.startsWith("@alook/shared")) continue
        const bindings = stmt.importClause?.namedBindings
        if (!bindings || !ts.isNamedImports(bindings)) continue
        for (const el of bindings.elements) {
          registerSharedSymbol((el.propertyName ?? el.name).text, checker.getSymbolAtLocation(el.name), el.name)
        }
      } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (!stmt.moduleSpecifier.text.startsWith("@alook/shared")) continue
        if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) continue
        for (const el of stmt.exportClause.elements) {
          const imported = (el.propertyName ?? el.name).text
          registerSharedSymbol(imported, checker.getSymbolAtLocation(el.name), el.name)
        }
      }
    }
  }

  const rewriteRelSpecifier = (spec) => {
    if (spec === ".") return "./index.js"
    if (spec === "..") return "../index.js"
    return spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec) ? `${spec}.js` : null
  }

  const neededNames = new Set()
  const dtsFiles = walkFiles(distDir).filter((file) => file.endsWith(".d.ts"))

  for (const dtsFile of dtsFiles) {
    const original = readFileSync(dtsFile, "utf8")
    const sf = ts.createSourceFile(dtsFile, original, ts.ScriptTarget.ESNext, true)
    const edits = []
    const relToShared = toPosix(path.relative(path.dirname(dtsFile), path.join(distDir, "shared-types.js")))
    const sharedSpecifier = relToShared.startsWith(".") ? relToShared : `./${relToShared}`

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (spec.startsWith("@alook/shared")) {
          const bindings = node.importClause?.namedBindings
          if (!bindings || !ts.isNamedImports(bindings)) {
            throw new Error(`Unsupported @alook/shared import in ${dtsFile}: ${node.getText(sf)}`)
          }
          const specs = bindings.elements.map((el) => {
            const imported = (el.propertyName ?? el.name).text
            neededNames.add(imported)
            return el.propertyName ? `${imported} as ${el.name.text}` : imported
          })
          edits.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            text: `import type { ${specs.join(", ")} } from "${sharedSpecifier}";`,
          })
          return
        }
        const rewritten = rewriteRelSpecifier(spec)
        if (rewritten) {
          edits.push({
            start: node.moduleSpecifier.getStart(sf),
            end: node.moduleSpecifier.getEnd(),
            text: `"${rewritten}"`,
          })
        }
        return
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (spec.startsWith("@alook/shared")) {
          if (!node.exportClause || !ts.isNamedExports(node.exportClause)) {
            throw new Error(`Unsupported @alook/shared re-export in ${dtsFile}: ${node.getText(sf)}`)
          }
          const specs = node.exportClause.elements.map((el) => {
            const imported = (el.propertyName ?? el.name).text
            neededNames.add(imported)
            return el.propertyName ? `${imported} as ${el.name.text}` : imported
          })
          edits.push({
            start: node.getStart(sf),
            end: node.getEnd(),
            text: `export type { ${specs.join(", ")} } from "${sharedSpecifier}";`,
          })
          return
        }
        const rewritten = rewriteRelSpecifier(spec)
        if (rewritten) {
          edits.push({
            start: node.moduleSpecifier.getStart(sf),
            end: node.moduleSpecifier.getEnd(),
            text: `"${rewritten}"`,
          })
        }
        return
      }
      if (
        ts.isImportTypeNode(node)
        && ts.isLiteralTypeNode(node.argument)
        && ts.isStringLiteral(node.argument.literal)
      ) {
        const spec = node.argument.literal.text
        if (spec.startsWith("@alook/shared")) {
          if (node.qualifier && ts.isIdentifier(node.qualifier)) neededNames.add(node.qualifier.text)
          edits.push({
            start: node.argument.literal.getStart(sf),
            end: node.argument.literal.getEnd(),
            text: `"${sharedSpecifier}"`,
          })
        } else {
          const rewritten = rewriteRelSpecifier(spec)
          if (rewritten) {
            edits.push({
              start: node.argument.literal.getStart(sf),
              end: node.argument.literal.getEnd(),
              text: `"${rewritten}"`,
            })
          }
        }
      }
      ts.forEachChild(node, visit)
    }

    visit(sf)
    if (edits.length) {
      let next = original
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        next = `${next.slice(0, edit.start)}${edit.text}${next.slice(edit.end)}`
      }
      writeFileSync(dtsFile, next, "utf8")
    }
  }

  if (!neededNames.size) return

  const emittedByName = new Map()
  const emittedSymByName = new Map()
  const visitedTypes = new Set()
  const queue = []

  const enqueue = (name, sym, location) => {
    const existing = emittedSymByName.get(name)
    if (existing && existing !== sym) {
      throw new Error(`Conflicting transitive @alook/shared type name "${name}"`)
    }
    if (existing) return
    emittedSymByName.set(name, sym)
    queue.push({ name, sym, location })
  }

  const collectTransitiveTypes = (type, location) => {
    if (!type || visitedTypes.has(type)) return
    visitedTypes.add(type)
    const declTypeMask = ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum
    for (const candidate of [type.aliasSymbol, type.symbol]) {
      const target = resolveAliased(checker, candidate)
      if (target && isSharedSymbol(target) && (target.flags & declTypeMask)) {
        enqueue(target.name, target, target.declarations?.[0] ?? location)
      }
    }
    if (type.isUnionOrIntersection?.()) {
      for (const part of type.types) collectTransitiveTypes(part, location)
    }
    if (type.aliasTypeArguments) {
      for (const arg of type.aliasTypeArguments) collectTransitiveTypes(arg, location)
    }
    if (type.flags & ts.TypeFlags.Object) {
      for (const arg of checker.getTypeArguments(type)) collectTransitiveTypes(arg, location)
      const isExternalLib = Boolean(
        type.symbol?.declarations?.some((d) => toPosix(d.getSourceFile().fileName).includes("/node_modules/")),
      )
      if (!isExternalLib) {
        for (const prop of checker.getPropertiesOfType(type)) {
          collectTransitiveTypes(checker.getTypeOfSymbolAtLocation(prop, location), location)
        }
        for (const info of checker.getIndexInfosOfType(type)) {
          collectTransitiveTypes(info.type, location)
        }
        const sigs = [
          ...checker.getSignaturesOfType(type, ts.SignatureKind.Call),
          ...checker.getSignaturesOfType(type, ts.SignatureKind.Construct),
        ]
        for (const sig of sigs) {
          for (const param of sig.parameters) {
            collectTransitiveTypes(checker.getTypeOfSymbolAtLocation(param, location), location)
          }
          collectTransitiveTypes(sig.getReturnType(), location)
        }
      }
    }
  }

  const formatTypeParams = (decl) => {
    if (!decl || !("typeParameters" in decl) || !decl.typeParameters?.length) return ""
    const sf = decl.getSourceFile()
    return `<${decl.typeParameters.map((tp) => tp.getText(sf)).join(", ")}>`
  }

  const formatObjectType = (type, location) => {
    const members = []
    for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Call)) {
      members.push(checker.signatureToString(sig, location, typeFlags))
    }
    for (const sig of checker.getSignaturesOfType(type, ts.SignatureKind.Construct)) {
      members.push(`new ${checker.signatureToString(sig, location, typeFlags)}`)
    }
    for (const prop of checker.getPropertiesOfType(type)) {
      const propType = checker.getTypeOfSymbolAtLocation(prop, location)
      const opt = prop.flags & ts.SymbolFlags.Optional ? "?" : ""
      const decl = prop.valueDeclaration ?? prop.declarations?.[0]
      const readonly = decl && ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Readonly ? "readonly " : ""
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(prop.name) ? prop.name : JSON.stringify(prop.name)
      members.push(`${readonly}${key}${opt}: ${checker.typeToString(propType, undefined, typeFlags)}`)
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      const keyType = checker.typeToString(info.keyType, undefined, typeFlags)
      const valType = checker.typeToString(info.type, undefined, typeFlags)
      members.push(`${info.isReadonly ? "readonly " : ""}[key: ${keyType}]: ${valType}`)
    }
    return `{ ${members.join("; ")} }`
  }

  for (const name of neededNames) {
    const entry = sharedByExportedName.get(name)
    if (!entry) throw new Error(`Missing resolved @alook/shared symbol for "${name}"`)
    enqueue(name, entry.sym, entry.location)
  }

  while (queue.length) {
    const { name, sym, location } = queue.shift()
    const decl = sym.declarations?.[0] ?? location
    const typeParams = formatTypeParams(decl)
    const declaredType = sym.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum)
      ? checker.getDeclaredTypeOfSymbol(sym)
      : checker.getTypeOfSymbolAtLocation(sym, location)
    collectTransitiveTypes(declaredType, decl)
    const body = sym.flags & ts.SymbolFlags.Interface
      ? formatObjectType(declaredType, decl)
      : checker.typeToString(declaredType, undefined, typeFlags)
    if (body.includes("import(") || body.includes("@alook/shared") || /\bZod[A-Z]/.test(body)) {
      throw new Error(`Non-standalone type emitted for "${name}": ${body.slice(0, 160)}`)
    }
    emittedByName.set(name, `export type ${name}${typeParams} = ${body};`)
  }

  const lines = ["// Auto-generated standalone type declarations.", ""]
  for (const name of [...emittedByName.keys()].sort()) lines.push(emittedByName.get(name))
  writeFileSync(path.join(distDir, "shared-types.d.ts"), `${lines.join("\n")}\n`, "utf8")
}

function verifyDistClean(internalFiles) {
  const internalStems = internalFiles.map((f) => f.stem)
  for (const file of walkFiles(distDir)) {
    const rel = toPosix(path.relative(distDir, file))
    for (const stem of internalStems) {
      if (rel.includes(stem)) throw new Error(`Internal module leaked into dist: ${rel}`)
    }
    const text = readFileSync(file, "utf8")
    if (text.includes("@alook/shared")) throw new Error(`@alook/shared reference leaked into dist/${rel}`)
    if (rel.endsWith(".js") && /from\s+["']node:/.test(text)) {
      throw new Error(`Node built-in import leaked into dual-runtime dist/${rel}`)
    }
  }
}

const { publicEntries, internalFiles } = collectEntries()
if (
  process.env.ALOOK_SDK_SKIP_PREPACK === "1"
  && existsSync(path.join(distDir, "index.js"))
  && existsSync(path.join(sdkDir, "LICENSE"))
) {
  process.exit(0)
}
rmSync(distDir, { recursive: true, force: true })
buildJs(publicEntries)
buildDeclarations(internalFiles)
verifyDistClean(internalFiles)
copyFileSync(path.resolve(sdkDir, "../../LICENSE"), path.join(sdkDir, "LICENSE"))
console.log(`Built @alook/sdk (${publicEntries.length} public entrypoints) into dist/`)
