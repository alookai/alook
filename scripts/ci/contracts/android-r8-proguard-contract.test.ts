import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const IGNORED_DIRS = new Set(["build", ".gradle", "node_modules", "generated"])

const REFLECTION_ANNOTATIONS = new Set([
  "JsonIgnoreProperties",
  "JsonProperty",
  "JsonInclude",
  "JsonCreator",
  "JsonAlias",
  "JsonNaming",
  "JsonTypeInfo",
  "JsonSubTypes",
  "JsonAutoDetect",
  "JsonDeserialize",
  "JsonSerialize",
  "JsonValue",
  "JsonRootName",
  "SerializedName",
  "JsonAdapter",
  "Serializable",
])

const KEEP_ANNOTATIONS = new Set(["Keep", "androidx.annotation.Keep"])
const INVOKE_ARG_ANNOTATIONS = new Set(["InvokeArg", "app.tauri.annotation.InvokeArg"])

const CLASS_TARGET_METHODS = [
  "readValue",
  "treeToValue",
  "convertValue",
  "readerFor",
  "writerFor",
  "constructType",
  "fromJson",
] as const

const VALUE_WRITE_METHODS = [
  "writeValue",
  "writeValueAsString",
  "writeValueAsBytes",
  "valueToTree",
  "writeJson",
  "toJson",
] as const

type Visibility = "public" | "internal" | "private"

interface DeclaredModel {
  name: string
  fqcn: string
  pkg: string
  file: string
  visibility: Visibility
  annotations: string[]
  referencedTypes: string[]
  hasPropertyAnnotation: boolean
}

interface ProguardKeepRule {
  file: string
  requiresPublic: boolean
  classPattern: string
  keepsAllMembers: boolean
  raw: string
}

interface ModuleAuditResult {
  discoveredModels: DeclaredModel[]
  violations: string[]
}

function isIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  )
}

function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r"
}

/** Single-pass O(n) comment stripper preserving string literals and line count. */
function stripKotlinJavaComments(source: string): string {
  const out: string[] = []
  let i = 0
  const n = source.length
  while (i < n) {
    const ch = source[i]!
    const next = i + 1 < n ? source[i + 1]! : ""
    if (ch === '"' && next === '"' && i + 2 < n && source[i + 2] === '"') {
      out.push('"""')
      i += 3
      while (i < n) {
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          out.push('"""')
          i += 3
          break
        }
        out.push(source[i]!)
        i += 1
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      out.push(quote)
      i += 1
      while (i < n) {
        const cur = source[i]!
        out.push(cur)
        i += 1
        if (cur === "\\" && i < n) {
          out.push(source[i]!)
          i += 1
          continue
        }
        if (cur === quote) break
      }
      continue
    }
    if (ch === "/" && next === "/") {
      i += 2
      while (i < n && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < n) {
        if (source[i] === "*" && i + 1 < n && source[i + 1] === "/") {
          i += 2
          break
        }
        if (source[i] === "\n") out.push("\n")
        i += 1
      }
      continue
    }
    out.push(ch)
    i += 1
  }
  return out.join("")
}

/** Single-pass O(n) balanced delimiter extractor skipping quoted strings. */
function extractBalancedBlock(
  text: string,
  openIndex: number,
  openChar: string,
  closeChar: string,
): { content: string; endIndex: number } | null {
  if (openIndex < 0 || openIndex >= text.length || text[openIndex] !== openChar) return null
  let depth = 0
  let i = openIndex
  const n = text.length
  while (i < n) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      i += 1
      while (i < n) {
        const cur = text[i]!
        i += 1
        if (cur === "\\" && i < n) {
          i += 1
          continue
        }
        if (cur === quote) break
      }
      continue
    }
    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) {
        return { content: text.slice(openIndex + 1, i), endIndex: i }
      }
    }
    i += 1
  }
  return null
}

function findNamedBlock(text: string, blockName: string): string | null {
  let pos = 0
  while (pos < text.length) {
    const idx = text.indexOf(blockName, pos)
    if (idx === -1) return null
    const before = idx > 0 ? text[idx - 1]! : " "
    if (isIdentChar(before)) {
      pos = idx + blockName.length
      continue
    }
    let cursor = idx + blockName.length
    while (cursor < text.length && isSpace(text[cursor]!)) cursor += 1
    if (text[cursor] === "{") {
      const block = extractBalancedBlock(text, cursor, "{", "}")
      return block ? block.content : null
    }
    pos = idx + blockName.length
  }
  return null
}

function findCallArgs(text: string, callName: string): string[] {
  const results: string[] = []
  let pos = 0
  while (pos < text.length) {
    const idx = text.indexOf(callName, pos)
    if (idx === -1) break
    const before = idx > 0 ? text[idx - 1]! : " "
    if (isIdentChar(before)) {
      pos = idx + callName.length
      continue
    }
    let cursor = idx + callName.length
    while (cursor < text.length && isSpace(text[cursor]!)) cursor += 1
    if (text[cursor] === "(") {
      const block = extractBalancedBlock(text, cursor, "(", ")")
      if (block) {
        results.push(block.content)
        pos = block.endIndex + 1
        continue
      }
    }
    pos = idx + callName.length
  }
  return results
}

function extractStringLiterals(text: string): string[] {
  const literals: string[] = []
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      i += 1
      const start = i
      while (i < n && text[i] !== quote) {
        if (text[i] === "\\" && i + 1 < n) {
          i += 2
          continue
        }
        i += 1
      }
      literals.push(text.slice(start, i))
      i += 1
      continue
    }
    i += 1
  }
  return literals
}

function parseConsumerProguardFiles(gradleSource: string): {
  defaultConfigFiles: string[]
  hasBuildTypesProguardFiles: boolean
} {
  const stripped = stripKotlinJavaComments(gradleSource)
  const defaultConfigBlock = findNamedBlock(stripped, "defaultConfig") ?? ""
  const defaultConfigFiles: string[] = []
  for (const args of findCallArgs(defaultConfigBlock, "consumerProguardFiles")) {
    defaultConfigFiles.push(...extractStringLiterals(args))
  }
  for (const args of findCallArgs(defaultConfigBlock, "consumerProguardFile")) {
    defaultConfigFiles.push(...extractStringLiterals(args))
  }
  const buildTypesBlock = findNamedBlock(stripped, "buildTypes") ?? ""
  const hasBuildTypesProguardFiles =
    findCallArgs(buildTypesBlock, "proguardFiles").length > 0 ||
    findCallArgs(buildTypesBlock, "proguardFile").length > 0
  return { defaultConfigFiles, hasBuildTypesProguardFiles }
}

function stripProguardComments(source: string): string {
  return source
    .split(/\r?\n/)
    .map((line) => {
      const hashIdx = line.indexOf("#")
      return hashIdx === -1 ? line : line.slice(0, hashIdx)
    })
    .join("\n")
}

function parseProguardKeepRules(source: string, fileLabel: string): ProguardKeepRule[] {
  const clean = stripProguardComments(source)
  const rules: ProguardKeepRule[] = []
  let pos = 0
  while (pos < clean.length) {
    const idx = clean.indexOf("-keep", pos)
    if (idx === -1) break
    const afterKeep = clean.slice(idx + 5)
    let directiveEnd = idx + 5
    while (directiveEnd < clean.length && !isSpace(clean[directiveEnd]!) && clean[directiveEnd] !== "{") {
      directiveEnd += 1
    }
    const directive = clean.slice(idx, directiveEnd)
    const isFullKeep = directive === "-keep" || directive.startsWith("-keep,")
    const disallowsObfuscationOrShrinking =
      !directive.includes("allowshrinking") && !directive.includes("allowobfuscation")
    const nextOptionIdx = clean.indexOf("\n-", directiveEnd)
    const braceIdx = clean.indexOf("{", directiveEnd)
    const hasBodyBeforeNext = braceIdx !== -1 && (nextOptionIdx === -1 || braceIdx < nextOptionIdx)
    let header = ""
    let body = ""
    let ruleEnd = nextOptionIdx === -1 ? clean.length : nextOptionIdx
    if (hasBodyBeforeNext) {
      header = clean.slice(directiveEnd, braceIdx)
      const block = extractBalancedBlock(clean, braceIdx, "{", "}")
      if (block) {
        body = block.content
        ruleEnd = block.endIndex + 1
      }
    } else {
      header = clean.slice(directiveEnd, ruleEnd)
    }
    if (isFullKeep && disallowsObfuscationOrShrinking && !afterKeep.startsWith("attributes")) {
      const tokens = header.trim().split(/\s+/).filter(Boolean)
      const classKwIdx = tokens.findIndex((tok) => tok === "class" || tok === "interface" || tok === "enum")
      if (classKwIdx !== -1 && classKwIdx + 1 < tokens.length) {
        const prefixTokens = tokens.slice(0, classKwIdx)
        const requiresPublic = prefixTokens.includes("public")
        const classPattern = tokens[classKwIdx + 1]!.replace(/,+$/, "")
        const normalizedBody = body.replace(/\s+/g, " ").trim()
        const keepsAllMembers =
          normalizedBody === "*;" ||
          normalizedBody.includes("*;") ||
          (normalizedBody.includes("<init>") &&
            normalizedBody.includes("<fields>") &&
            normalizedBody.includes("<methods>"))
        rules.push({
          file: fileLabel,
          requiresPublic,
          classPattern,
          keepsAllMembers,
          raw: clean.slice(idx, ruleEnd).trim(),
        })
      }
    }
    pos = Math.max(ruleEnd, idx + 5)
  }
  return rules
}

function classPatternMatchesFqcn(pattern: string, fqcn: string): boolean {
  if (pattern === fqcn) return true
  if (pattern === "**" || pattern === "*") return true
  if (pattern.endsWith(".**")) {
    const prefix = pattern.slice(0, -2)
    return fqcn.startsWith(prefix)
  }
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1)
    if (!fqcn.startsWith(prefix)) return false
    return !fqcn.slice(prefix.length).includes(".")
  }
  return false
}

function ruleCoversModel(rule: ProguardKeepRule, model: DeclaredModel): boolean {
  if (!rule.keepsAllMembers) return false
  if (model.visibility === "private" && rule.requiresPublic) return false
  return classPatternMatchesFqcn(rule.classPattern, model.fqcn)
}

function collectKotlinJavaFiles(rootDir: string, acc: string[] = []): string[] {
  if (!existsSync(rootDir)) return acc
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const full = resolve(rootDir, entry.name)
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue
      collectKotlinJavaFiles(full, acc)
    } else if (entry.isFile() && (entry.name.endsWith(".kt") || entry.name.endsWith(".java"))) {
      acc.push(full)
    }
  }
  return acc
}

function parsePackageName(stripped: string): string {
  const match = /^\s*package\s+([A-Za-z0-9_.]+)/m.exec(stripped)
  return match ? match[1]! : ""
}

function extractTypeIdentifiers(typeSource: string): string[] {
  const ids: string[] = []
  let i = 0
  const n = typeSource.length
  while (i < n) {
    if (isIdentChar(typeSource[i]!)) {
      const start = i
      while (i < n && isIdentChar(typeSource[i]!)) i += 1
      const word = typeSource.slice(start, i)
      const first = word.charCodeAt(0)
      if (first >= 65 && first <= 90) ids.push(word)
      continue
    }
    i += 1
  }
  return ids
}

function extractPropertyTypesAndAnnotations(section: string): {
  referencedTypes: string[]
  hasPropertyAnnotation: boolean
} {
  const referencedTypes = new Set<string>()
  let hasPropertyAnnotation = false
  for (const ann of REFLECTION_ANNOTATIONS) {
    if (section.includes(`@${ann}`)) hasPropertyAnnotation = true
  }
  const kotlinPropRe = /\b(?:val|var)\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*([^=,\n){]+)/g
  for (const match of section.matchAll(kotlinPropRe)) {
    for (const id of extractTypeIdentifiers(match[1]!)) {
      referencedTypes.add(id)
    }
  }
  const javaFieldRe =
    /\b(?:private|public|protected)\s+(?:final\s+)?([A-Z][A-Za-z0-9_<>,?]*)\s+[a-z_][A-Za-z0-9_]*\s*[;=]/g
  for (const match of section.matchAll(javaFieldRe)) {
    for (const id of extractTypeIdentifiers(match[1]!)) {
      referencedTypes.add(id)
    }
  }
  return { referencedTypes: Array.from(referencedTypes), hasPropertyAnnotation }
}

const CLASS_MODIFIERS = new Set([
  "data",
  "sealed",
  "enum",
  "open",
  "abstract",
  "final",
  "inner",
  "value",
])

function parseClassHeader(rest: string): { visibility: Visibility; name: string } | null {
  const tokens = rest.split(/\s+/).filter(Boolean)
  let idx = 0
  let visibility: Visibility = "public"
  const first = tokens[idx]
  if (first === "private" || first === "internal" || first === "public" || first === "protected") {
    visibility = first === "private" ? "private" : first === "internal" ? "internal" : "public"
    idx += 1
  }
  while (idx < tokens.length && CLASS_MODIFIERS.has(tokens[idx]!)) idx += 1
  if (tokens[idx] !== "class" && tokens[idx] !== "object") return null
  idx += 1
  const rawName = tokens[idx] ?? ""
  let end = 0
  while (end < rawName.length && isIdentChar(rawName[end]!)) end += 1
  const name = rawName.slice(0, end)
  if (name.length === 0 || name.charCodeAt(0) < 65 || name.charCodeAt(0) > 90) return null
  return { visibility, name }
}

/** Parse top-level and nested class/object declarations with annotations and visibility. */
function parseDeclaredModels(stripped: string, relFile: string): DeclaredModel[] {
  const pkg = parsePackageName(stripped)
  const models: DeclaredModel[] = []
  const lines = stripped.split("\n")
  let pendingAnnotations: string[] = []
  let lineOffset = 0
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx]!
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      lineOffset += line.length + 1
      continue
    }
    const lineAnnotations: string[] = []
    let pos = 0
    while (pos < trimmed.length) {
      if (trimmed[pos] !== "@") break
      pos += 1
      const nameStart = pos
      while (pos < trimmed.length && (isIdentChar(trimmed[pos]!) || trimmed[pos] === ".")) pos += 1
      const annName = trimmed.slice(nameStart, pos)
      if (annName) lineAnnotations.push(annName)
      while (pos < trimmed.length && isSpace(trimmed[pos]!)) pos += 1
      if (trimmed[pos] === "(") {
        const block = extractBalancedBlock(trimmed, pos, "(", ")")
        pos = block ? block.endIndex + 1 : trimmed.length
      }
      while (pos < trimmed.length && isSpace(trimmed[pos]!)) pos += 1
    }
    const rest = trimmed.slice(pos)
    const declMatch = parseClassHeader(rest)
    if (declMatch) {
      const { visibility, name } = declMatch
      const annotations = [...pendingAnnotations, ...lineAnnotations]
      pendingAnnotations = []
      const namePosInLine = line.indexOf(name)
      const searchStart = lineOffset + Math.max(0, namePosInLine) + name.length
      let cursor = searchStart
      while (cursor < stripped.length && isSpace(stripped[cursor]!)) cursor += 1
      let ctorContent = ""
      if (stripped[cursor] === "(") {
        const ctorBlock = extractBalancedBlock(stripped, cursor, "(", ")")
        if (ctorBlock) {
          ctorContent = ctorBlock.content
          cursor = ctorBlock.endIndex + 1
        }
      }
      let bodyContent = ""
      while (cursor < stripped.length && stripped[cursor] !== "{" && stripped[cursor] !== "\n") {
        cursor += 1
      }
      if (stripped[cursor] === "{") {
        const bodyBlock = extractBalancedBlock(stripped, cursor, "{", "}")
        if (bodyBlock) bodyContent = bodyBlock.content
      }
      const ctorProps = extractPropertyTypesAndAnnotations(ctorContent)
      const bodyProps = extractPropertyTypesAndAnnotations(bodyContent)
      const referencedTypes = Array.from(new Set([...ctorProps.referencedTypes, ...bodyProps.referencedTypes]))
      const fqcn = pkg ? `${pkg}.${name}` : name
      models.push({
        name,
        fqcn,
        pkg,
        file: relFile,
        visibility,
        annotations,
        referencedTypes,
        hasPropertyAnnotation: ctorProps.hasPropertyAnnotation || bodyProps.hasPropertyAnnotation,
      })
    } else if (rest.length === 0 && lineAnnotations.length > 0) {
      pendingAnnotations.push(...lineAnnotations)
    } else if (!rest.startsWith("import ") && !rest.startsWith("package ")) {
      pendingAnnotations = []
    }
    lineOffset += line.length + 1
  }
  return models
}

function collectTypedBindings(stripped: string, knownModelNames: Set<string>): Map<string, string> {
  const bindings = new Map<string, string>()
  const paramOrValRe = /\b([a-z_][A-Za-z0-9_]*)\s*:\s*([A-Z][A-Za-z0-9_]*)/g
  for (const match of stripped.matchAll(paramOrValRe)) {
    const varName = match[1]!
    const typeName = match[2]!
    if (knownModelNames.has(typeName)) bindings.set(varName, typeName)
  }
  const ctorAssignRe = /\b(?:val|var)\s+([a-z_][A-Za-z0-9_]*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(/g
  for (const match of stripped.matchAll(ctorAssignRe)) {
    const varName = match[1]!
    const typeName = match[2]!
    if (knownModelNames.has(typeName)) bindings.set(varName, typeName)
  }
  return bindings
}

function discoverDirectReflectedNames(
  stripped: string,
  fileModels: DeclaredModel[],
  knownModelNames: Set<string>,
): Set<string> {
  const reflected = new Set<string>()
  for (const model of fileModels) {
    const hasClassAnn = model.annotations.some((ann) => {
      const simple = ann.includes(".") ? ann.slice(ann.lastIndexOf(".") + 1) : ann
      return REFLECTION_ANNOTATIONS.has(simple)
    })
    if (hasClassAnn || model.hasPropertyAnnotation) {
      reflected.add(model.name)
    }
  }
  for (const method of CLASS_TARGET_METHODS) {
    for (const args of findCallArgs(stripped, method)) {
      const kotlinClsRe = /\b([A-Z][A-Za-z0-9_]*)::class\.java\b/g
      for (const match of args.matchAll(kotlinClsRe)) {
        if (knownModelNames.has(match[1]!)) reflected.add(match[1]!)
      }
      const javaClsRe = /\b([A-Z][A-Za-z0-9_]*)\.class\b/g
      for (const match of args.matchAll(javaClsRe)) {
        if (knownModelNames.has(match[1]!)) reflected.add(match[1]!)
      }
    }
  }
  const bindings = collectTypedBindings(stripped, knownModelNames)
  for (const method of VALUE_WRITE_METHODS) {
    for (const args of findCallArgs(stripped, method)) {
      const parts = args.split(",").map((part) => part.trim())
      for (const part of parts) {
        const directCtor = /^([A-Z][A-Za-z0-9_]*)\s*\(/.exec(part)
        if (directCtor && knownModelNames.has(directCtor[1]!)) {
          reflected.add(directCtor[1]!)
        }
        const identMatch = /^([a-z_][A-Za-z0-9_]*)$/.exec(part)
        if (identMatch) {
          const boundType = bindings.get(identMatch[1]!)
          if (boundType) reflected.add(boundType)
        }
      }
    }
  }
  return reflected
}

function hasAnnotation(model: DeclaredModel, names: Set<string>): boolean {
  return model.annotations.some((ann) => {
    const simple = ann.includes(".") ? ann.slice(ann.lastIndexOf(".") + 1) : ann
    return names.has(ann) || names.has(simple)
  })
}

function auditAndroidModule(params: {
  moduleName: string
  srcMainDir: string
  keepRules: ProguardKeepRule[]
  baseDir: string
}): ModuleAuditResult {
  const files = collectKotlinJavaFiles(params.srcMainDir)
  const allModels: DeclaredModel[] = []
  const fileContents = new Map<string, { stripped: string; models: DeclaredModel[] }>()

  for (const file of files) {
    const relFile = relative(params.baseDir, file).replaceAll("\\", "/")
    const stripped = stripKotlinJavaComments(readFileSync(file, "utf8"))
    const models = parseDeclaredModels(stripped, relFile)
    allModels.push(...models)
    fileContents.set(relFile, { stripped, models })
  }

  const bySimpleName = new Map<string, DeclaredModel[]>()
  for (const model of allModels) {
    const list = bySimpleName.get(model.name) ?? []
    list.push(model)
    bySimpleName.set(model.name, list)
  }
  const knownModelNames = new Set(bySimpleName.keys())

  const reflectedFqcn = new Set<string>()
  const queue: DeclaredModel[] = []
  const enqueue = (model: DeclaredModel) => {
    if (reflectedFqcn.has(model.fqcn)) return
    reflectedFqcn.add(model.fqcn)
    queue.push(model)
  }

  for (const { stripped, models } of fileContents.values()) {
    const directNames = discoverDirectReflectedNames(stripped, models, knownModelNames)
    for (const name of directNames) {
      for (const candidate of bySimpleName.get(name) ?? []) {
        enqueue(candidate)
      }
    }
  }

  // Transitive closure over nested field/property types of reflected models.
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const refType of current.referencedTypes) {
      for (const candidate of bySimpleName.get(refType) ?? []) {
        enqueue(candidate)
      }
    }
  }

  const violations: string[] = []
  const discoveredModels = allModels
    .filter((model) => reflectedFqcn.has(model.fqcn))
    .sort((a, b) => a.fqcn.localeCompare(b.fqcn))

  for (const model of discoveredModels) {
    if (hasAnnotation(model, KEEP_ANNOTATIONS)) continue
    const matchingRule = params.keepRules.find((rule) => ruleCoversModel(rule, model))
    if (!matchingRule) {
      const publicMismatch =
        model.visibility === "private" &&
        params.keepRules.some(
          (rule) =>
            rule.requiresPublic &&
            rule.keepsAllMembers &&
            classPatternMatchesFqcn(rule.classPattern, model.fqcn),
        )
      if (publicMismatch) {
        violations.push(
          `[${params.moduleName}] Kotlin private class ${model.fqcn} (${model.file}) is only matched by ` +
            "`-keep public class`; omit `public` so package-private JVM bytecode is kept under R8 fullMode.",
        )
      } else {
        violations.push(
          `[${params.moduleName}] Reflected model ${model.fqcn} (${model.file}) has no active R8 keep rule.`,
        )
      }
    }
  }

  // Guard Tauri @InvokeArg visibility (tauri-android consumer-rules.pro uses `-keep @InvokeArg public class *`).
  for (const model of allModels) {
    if (!hasAnnotation(model, INVOKE_ARG_ANNOTATIONS)) continue
    if (model.visibility === "private") {
      violations.push(
        `[${params.moduleName}] @InvokeArg class ${model.fqcn} (${model.file}) is private; ` +
          "tauri-android consumer-rules.pro only keeps `public class` @InvokeArg types.",
      )
    }
    for (const refType of model.referencedTypes) {
      for (const nested of bySimpleName.get(refType) ?? []) {
        if (hasAnnotation(nested, KEEP_ANNOTATIONS)) continue
        if (hasAnnotation(nested, INVOKE_ARG_ANNOTATIONS) && nested.visibility !== "private") continue
        if (!params.keepRules.some((rule) => ruleCoversModel(rule, nested))) {
          violations.push(
            `[${params.moduleName}] @InvokeArg ${model.fqcn} references unkept nested model ${nested.fqcn}.`,
          )
        }
      }
    }
  }

  return { discoveredModels, violations }
}

function auditAndroidWorkspace(workspaceRoot: string): {
  appChecked: boolean
  pluginsChecked: string[]
  discoveredModels: DeclaredModel[]
  violations: string[]
} {
  const violations: string[] = []
  const discoveredModels: DeclaredModel[] = []
  const androidAppDir = resolve(workspaceRoot, "src/desktop/src-tauri/gen/android/app")
  const appGradlePath = resolve(androidAppDir, "build.gradle.kts")
  const appProguardPath = resolve(androidAppDir, "proguard-rules.pro")
  const appKeepRules: ProguardKeepRule[] = []

  if (!existsSync(appGradlePath)) {
    violations.push("Missing src/desktop/src-tauri/gen/android/app/build.gradle.kts")
  } else {
    const appGradle = stripKotlinJavaComments(readFileSync(appGradlePath, "utf8"))
    const buildTypesBlock = findNamedBlock(appGradle, "buildTypes") ?? ""
    const releaseBlock =
      findNamedBlock(buildTypesBlock, 'getByName("release")') ?? findNamedBlock(buildTypesBlock, "release") ?? ""
    if (!/\bisMinifyEnabled\s*=\s*true\b/.test(releaseBlock)) {
      violations.push("app/build.gradle.kts release buildType must set isMinifyEnabled = true")
    }
    const proguardCalls = findCallArgs(releaseBlock, "proguardFiles")
    const loadsWildcardPro = proguardCalls.some(
      (args) => args.includes("**/*.pro") || args.includes("proguard-rules.pro"),
    )
    const loadsDefaultOptimize = proguardCalls.some((args) => args.includes("proguard-android-optimize.txt"))
    if (!loadsWildcardPro || !loadsDefaultOptimize) {
      violations.push(
        "app/build.gradle.kts release proguardFiles must include **/*.pro (or proguard-rules.pro) " +
          "and proguard-android-optimize.txt",
      )
    }
  }

  if (!existsSync(appProguardPath)) {
    violations.push("Missing src/desktop/src-tauri/gen/android/app/proguard-rules.pro")
  } else {
    appKeepRules.push(
      ...parseProguardKeepRules(
        readFileSync(appProguardPath, "utf8"),
        relative(workspaceRoot, appProguardPath).replaceAll("\\", "/"),
      ),
    )
  }

  const appAudit = auditAndroidModule({
    moduleName: "gen/android/app",
    srcMainDir: resolve(androidAppDir, "src/main"),
    keepRules: appKeepRules,
    baseDir: workspaceRoot,
  })
  discoveredModels.push(...appAudit.discoveredModels)
  violations.push(...appAudit.violations)

  const pluginsRoot = resolve(workspaceRoot, "src/desktop/src-tauri/plugins")
  const pluginsChecked: string[] = []
  if (existsSync(pluginsRoot)) {
    for (const entry of readdirSync(pluginsRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue
      const pluginAndroidDir = resolve(pluginsRoot, entry.name, "android")
      const pluginGradlePath = resolve(pluginAndroidDir, "build.gradle.kts")
      if (!existsSync(pluginGradlePath)) continue
      pluginsChecked.push(entry.name)

      const gradleText = readFileSync(pluginGradlePath, "utf8")
      const { defaultConfigFiles, hasBuildTypesProguardFiles } = parseConsumerProguardFiles(gradleText)
      if (defaultConfigFiles.length === 0) {
        violations.push(
          `[plugins/${entry.name}] build.gradle.kts must declare defaultConfig { consumerProguardFiles(...) } ` +
            (hasBuildTypesProguardFiles
              ? "(buildTypes proguardFiles does not export consumer rules to :app)."
              : "so R8 merges plugin keep rules into :app."),
        )
      }

      const proFilesOnDisk = readdirSync(pluginAndroidDir)
        .filter((name) => name.endsWith(".pro"))
        .sort()
      for (const proFile of proFilesOnDisk) {
        if (!defaultConfigFiles.includes(proFile)) {
          violations.push(
            `[plugins/${entry.name}] ${proFile} exists on disk but is not listed in ` +
              "defaultConfig { consumerProguardFiles(...) }.",
          )
        }
      }

      const pluginKeepRules: ProguardKeepRule[] = [...appKeepRules]
      for (const refFile of defaultConfigFiles) {
        const fullRef = resolve(pluginAndroidDir, refFile)
        if (!existsSync(fullRef)) {
          violations.push(
            `[plugins/${entry.name}] consumerProguardFiles references missing file: ${refFile}`,
          )
          continue
        }
        pluginKeepRules.push(
          ...parseProguardKeepRules(
            readFileSync(fullRef, "utf8"),
            relative(workspaceRoot, fullRef).replaceAll("\\", "/"),
          ),
        )
      }

      const pluginAudit = auditAndroidModule({
        moduleName: `plugins/${entry.name}`,
        srcMainDir: resolve(pluginAndroidDir, "src/main"),
        keepRules: pluginKeepRules,
        baseDir: workspaceRoot,
      })
      discoveredModels.push(...pluginAudit.discoveredModels)
      violations.push(...pluginAudit.violations)
    }
  }

  return { appChecked: existsSync(appGradlePath), pluginsChecked, discoveredModels, violations }
}

const tempRoots: string[] = []

function createFixtureWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "alook-r8-contract-"))
  tempRoots.push(root)
  const defaultAppGradle = `
android {
    buildTypes {
        getByName("release") {
            isMinifyEnabled = true
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
}
`
  const baseFiles: Record<string, string> = {
    "src/desktop/src-tauri/gen/android/app/build.gradle.kts": defaultAppGradle,
    "src/desktop/src-tauri/gen/android/app/proguard-rules.pro": "-keepattributes SourceFile,LineNumberTable\n",
    ...files,
  }
  for (const [relPath, content] of Object.entries(baseFiles)) {
    const fullPath = resolve(root, relPath)
    mkdirSync(resolve(fullPath, ".."), { recursive: true })
    writeFileSync(fullPath, content, "utf8")
  }
  return root
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe("Android Release R8 ProGuard keep-rule contract", () => {
  it("wires consumerProguardFiles and keeps every reflected + nested Android model across app and plugins", () => {
    const result = auditAndroidWorkspace(REPO_ROOT)
    expect(result.appChecked).toBe(true)
    expect(result.pluginsChecked).toEqual(expect.arrayContaining(["file-save", "mobile-push"]))
    expect(result.discoveredModels.map((model) => model.fqcn)).toEqual(
      expect.arrayContaining([
        "ai.alook.plugin.filesave.StagedShareFileEntry",
        "ai.alook.plugin.filesave.StagedShareManifest",
        "ai.alook.plugin.mobilepush.DirectReplySignMeta",
        "ai.alook.plugin.mobilepush.OwnerDeviceAuthPublic",
        "ai.alook.plugin.mobilepush.OwnerDeviceAuthSecretRecord",
      ]),
    )
    expect(result.violations).toEqual([])
  })

  it("rejects unkept internal and private reflected models", () => {
    const root = createFixtureWorkspace({
      "src/desktop/src-tauri/plugins/sample/android/build.gradle.kts": `
android {
    defaultConfig {
        consumerProguardFiles("proguard-rules.pro")
    }
}
`,
      "src/desktop/src-tauri/plugins/sample/android/proguard-rules.pro": "# empty\n",
      "src/desktop/src-tauri/plugins/sample/android/src/main/java/ai/alook/sample/Models.kt": `
package ai.alook.sample
import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.fasterxml.jackson.databind.ObjectMapper

@JsonIgnoreProperties(ignoreUnknown = true)
internal data class PublicPayload(val id: String = "")

private data class SecretPayload(val key: String = "")

class Store {
    private val mapper = ObjectMapper()
    fun load(raw: String) = mapper.readValue(raw, SecretPayload::class.java)
}
`,
    })

    const result = auditAndroidWorkspace(root)
    expect(result.discoveredModels.map((m) => m.fqcn)).toEqual([
      "ai.alook.sample.PublicPayload",
      "ai.alook.sample.SecretPayload",
    ])
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("ai.alook.sample.PublicPayload"),
        expect.stringContaining("ai.alook.sample.SecretPayload"),
      ]),
    )
  })

  it("rejects -keep public class when matching a Kotlin private data class", () => {
    const root = createFixtureWorkspace({
      "src/desktop/src-tauri/plugins/sample/android/build.gradle.kts": `
android {
    defaultConfig {
        consumerProguardFiles("proguard-rules.pro")
    }
}
`,
      "src/desktop/src-tauri/plugins/sample/android/proguard-rules.pro":
        "-keep public class ai.alook.sample.PrivateRecord { *; }\n",
      "src/desktop/src-tauri/plugins/sample/android/src/main/java/ai/alook/sample/Store.kt": `
package ai.alook.sample
import com.fasterxml.jackson.annotation.JsonIgnoreProperties

@JsonIgnoreProperties(ignoreUnknown = true)
private data class PrivateRecord(val seed: String = "")
`,
    })

    const result = auditAndroidWorkspace(root)
    expect(result.violations).toEqual([
      expect.stringContaining("Kotlin private class ai.alook.sample.PrivateRecord"),
    ])
  })

  it("rejects missing consumerProguardFiles wiring and buildTypes proguardFiles substitutes", () => {
    const root = createFixtureWorkspace({
      "src/desktop/src-tauri/plugins/sample/android/build.gradle.kts": `
android {
    defaultConfig {
        minSdk = 24
    }
    buildTypes {
        release {
            proguardFiles("proguard-rules.pro")
        }
    }
}
`,
      "src/desktop/src-tauri/plugins/sample/android/proguard-rules.pro":
        "-keep class ai.alook.sample.Payload { *; }\n",
      "src/desktop/src-tauri/plugins/sample/android/src/main/java/ai/alook/sample/Store.kt": `
package ai.alook.sample
import com.fasterxml.jackson.annotation.JsonProperty

internal data class Payload(@JsonProperty("id") val id: String = "")
`,
    })

    const result = auditAndroidWorkspace(root)
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("buildTypes proguardFiles does not export consumer rules"),
        expect.stringContaining("proguard-rules.pro exists on disk"),
        expect.stringContaining("ai.alook.sample.Payload"),
      ]),
    )
  })

  it("rejects unkept transitive nested model field types and unannotated writeValueAsBytes POJOs", () => {
    const root = createFixtureWorkspace({
      "src/desktop/src-tauri/plugins/sample/android/build.gradle.kts": `
android {
    defaultConfig {
        consumerProguardFiles("proguard-rules.pro")
    }
}
`,
      "src/desktop/src-tauri/plugins/sample/android/proguard-rules.pro":
        "-keep class ai.alook.sample.OuterEnvelope { *; }\n",
      "src/desktop/src-tauri/plugins/sample/android/src/main/java/ai/alook/sample/Store.kt": `
package ai.alook.sample
import com.fasterxml.jackson.databind.ObjectMapper

internal data class NestedItem(val title: String = "")
internal data class OuterEnvelope(val items: List<NestedItem> = emptyList())

class Writer {
    private val mapper = ObjectMapper()
    fun encode(): ByteArray {
        val env = OuterEnvelope()
        return mapper.writeValueAsBytes(env)
    }
}
`,
    })

    const result = auditAndroidWorkspace(root)
    expect(result.discoveredModels.map((m) => m.fqcn)).toEqual([
      "ai.alook.sample.NestedItem",
      "ai.alook.sample.OuterEnvelope",
    ])
    expect(result.violations).toEqual([
      expect.stringContaining("ai.alook.sample.NestedItem"),
    ])
  })

  it("rejects private @InvokeArg classes and accepts non-public -keep class on private data classes", () => {
    const root = createFixtureWorkspace({
      "src/desktop/src-tauri/plugins/sample/android/build.gradle.kts": `
android {
    defaultConfig {
        consumerProguardFiles("proguard-rules.pro")
    }
}
`,
      "src/desktop/src-tauri/plugins/sample/android/proguard-rules.pro":
        "-keep class ai.alook.sample.PrivateRecord { *; }\n",
      "src/desktop/src-tauri/plugins/sample/android/src/main/java/ai/alook/sample/Plugin.kt": `
package ai.alook.sample
import app.tauri.annotation.InvokeArg
import com.fasterxml.jackson.annotation.JsonIgnoreProperties

@JsonIgnoreProperties(ignoreUnknown = true)
private data class PrivateRecord(val seed: String = "")

@InvokeArg
private class BadArgs {
    var id: String = ""
}
`,
    })

    const result = auditAndroidWorkspace(root)
    expect(result.violations).toEqual([
      expect.stringContaining("@InvokeArg class ai.alook.sample.BadArgs"),
    ])
  })
})
