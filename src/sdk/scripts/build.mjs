import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

const sdkDir = path.resolve(import.meta.dirname, "..")
const distDir = path.join(sdkDir, "dist")
const pkg = JSON.parse(readFileSync(path.join(sdkDir, "package.json"), "utf8"))
const publishExports = pkg.publishConfig?.exports ?? {}

function collectPublicEntries() {
  const entries = []
  for (const [subpath, target] of Object.entries(publishExports)) {
    const jsPath = typeof target === "string" ? target : target?.import
    if (!jsPath || !jsPath.startsWith("./dist/") || !jsPath.endsWith(".js")) {
      throw new Error(`Invalid publishConfig.exports entry for "${subpath}": ${JSON.stringify(target)}`)
    }
    const stem = jsPath.slice("./dist/".length, -".js".length)
    const srcPath = path.join(sdkDir, "src", `${stem}.ts`)
    if (!existsSync(srcPath)) throw new Error(`Missing source file for export "${subpath}": ${srcPath}`)
    entries.push({ subpath, stem, srcRel: `src/${stem}.ts` })
  }
  if (!entries.length) throw new Error("publishConfig.exports is empty")
  return entries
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
  const bunBin = process.env.ALOOK_TASK_BUN || "bun"
  execFileSync(
    bunBin,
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

function buildDeclarations() {
  const configPath = path.join(sdkDir, "tsconfig.build.json")
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error) throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"))
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, sdkDir)
  const program = ts.createProgram(parsed.fileNames, parsed.options)
  const emitResult = program.emit(undefined, undefined, undefined, true)
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics)
  if (diagnostics.length) {
    const msg = diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n")
    throw new Error(`TypeScript declaration emit failed:\n${msg}`)
  }

  const checker = program.getTypeChecker()
  const typeFlags = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias
  const sharedSymbols = new Map()
  const sharedDeclsByName = new Map()
  const sharedSrcDir = path.resolve(sdkDir, "../shared/src")

  const formatObjectType = (type, location) => {
    const members = []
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

  const resolveSymbolTypeString = (sym, location) => {
    const target = sym && (sym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(sym) : sym
    if (!target) return null
    if (target.flags & ts.SymbolFlags.Interface) {
      return formatObjectType(checker.getDeclaredTypeOfSymbol(target), location)
    }
    const isTypeSymbol = Boolean(target.flags & (ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Enum))
    const type = isTypeSymbol
      ? checker.getDeclaredTypeOfSymbol(target)
      : checker.getTypeOfSymbolAtLocation(target, location)
    return checker.typeToString(type, undefined, typeFlags)
  }

  for (const sf of program.getSourceFiles()) {
    if (sf.fileName.startsWith(sharedSrcDir)) {
      const collectDecls = (node) => {
        if (
          (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node))
          && node.name
        ) {
          const sym = checker.getSymbolAtLocation(node.name)
          if (sym && !sharedDeclsByName.has(node.name.text)) {
            sharedDeclsByName.set(node.name.text, { sym, node: node.name })
          }
        }
        ts.forEachChild(node, collectDecls)
      }
      collectDecls(sf)
      continue
    }
    if (!sf.fileName.startsWith(path.join(sdkDir, "src"))) continue
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
      if (!stmt.moduleSpecifier.text.startsWith("@alook/shared")) continue
      const bindings = stmt.importClause?.namedBindings
      if (!bindings || !ts.isNamedImports(bindings)) continue
      for (const el of bindings.elements) {
        const exportedName = (el.propertyName ?? el.name).text
        if (sharedSymbols.has(exportedName)) continue
        const sym = checker.getSymbolAtLocation(el.name)
        const str = resolveSymbolTypeString(sym, el.name)
        if (str) sharedSymbols.set(exportedName, str)
      }
    }
  }

  const neededSharedTypes = new Set()
  const dtsFiles = walkFiles(distDir).filter((file) => file.endsWith(".d.ts"))
  const rewriteRelSpecifier = (spec) => {
    if (spec === ".") return "./index.js"
    if (spec === "..") return "../index.js"
    return spec.startsWith(".") && !/\.[cm]?[jt]s$/.test(spec) ? `${spec}.js` : null
  }

  for (const dtsFile of dtsFiles) {
    const original = readFileSync(dtsFile, "utf8")
    const sf = ts.createSourceFile(dtsFile, original, ts.ScriptTarget.ESNext, true)
    const edits = []
    const relToShared = path.relative(path.dirname(dtsFile), path.join(distDir, "shared-types.js")).replace(/\\/g, "/")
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
            neededSharedTypes.add(imported)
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
        const rewritten = rewriteRelSpecifier(node.moduleSpecifier.text)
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
          if (node.qualifier && ts.isIdentifier(node.qualifier)) {
            neededSharedTypes.add(node.qualifier.text)
          }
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

  if (neededSharedTypes.size) {
    const emitted = new Map()
    const queue = [...neededSharedTypes]
    while (queue.length) {
      const name = queue.shift()
      if (emitted.has(name)) continue
      let def = sharedSymbols.get(name)
      if (!def && sharedDeclsByName.has(name)) {
        const entry = sharedDeclsByName.get(name)
        def = resolveSymbolTypeString(entry.sym, entry.node)
      }
      if (!def) throw new Error(`Missing resolved @alook/shared type definition for "${name}"`)
      if (def.includes("import(") || def.includes("@alook/shared") || /\bZod[A-Z]/.test(def)) {
        throw new Error(`Non-standalone type emitted for "${name}": ${def.slice(0, 160)}`)
      }
      emitted.set(name, def)
      const parsedDef = ts.createSourceFile("def.d.ts", `type _T = ${def};`, ts.ScriptTarget.ESNext, true)
      const collectRefs = (node) => {
        if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
          const ref = node.typeName.text
          if (!emitted.has(ref) && (sharedSymbols.has(ref) || sharedDeclsByName.has(ref))) queue.push(ref)
        }
        ts.forEachChild(node, collectRefs)
      }
      collectRefs(parsedDef)
    }

    const lines = ["// Auto-generated standalone type declarations.", ""]
    for (const name of [...emitted.keys()].sort()) {
      lines.push(`export type ${name} = ${emitted.get(name)};`)
    }
    writeFileSync(path.join(distDir, "shared-types.d.ts"), `${lines.join("\n")}\n`, "utf8")
  }
}

function verifyDistClean() {
  for (const file of walkFiles(distDir)) {
    const rel = path.relative(distDir, file).replace(/\\/g, "/")
    if (rel.includes("internal-web-ws")) throw new Error(`Internal module leaked into dist: ${rel}`)
    const text = readFileSync(file, "utf8")
    if (text.includes("@alook/shared")) throw new Error(`@alook/shared reference leaked into dist/${rel}`)
    if (rel.endsWith(".js") && /from\s+["']node:/.test(text)) {
      throw new Error(`Node built-in import leaked into dual-runtime dist/${rel}`)
    }
  }
}

const entries = collectPublicEntries()
rmSync(distDir, { recursive: true, force: true })
buildJs(entries)
buildDeclarations()
verifyDistClean()
copyFileSync(path.resolve(sdkDir, "../../LICENSE"), path.join(sdkDir, "LICENSE"))
console.log(`Built @alook/sdk (${entries.length} public entrypoints) into dist/`)
