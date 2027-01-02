import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, relative, resolve } from "node:path"
import {
  compareCodePoint,
  DEFAULT_SCAN_SKIP_DIRS,
  GUARDED_PRODUCTION_ROOTS,
  isInGuardedRoot,
} from "./ast-scan-helpers"

export { GUARDED_PRODUCTION_ROOTS }

export const MAX_PRODUCTION_FILE_LINES = 1_000

export interface FileLineLimitRatchet {
  schemaVersion: number
  policy: string
  maxLines: number
  maxLinesByFile: Record<string, number>
}

export interface FileLineLimitReport {
  scannedFileCount: number
  overLimitFiles: Record<string, number>
  violations: string[]
}

const SKIPPED_DIRS = new Set(
  [...DEFAULT_SCAN_SKIP_DIRS, ".cache"].filter((dir) => dir !== "gen" && dir !== "target"),
)

const SKIPPED_PATH_PREFIXES = [
  "src/desktop/src-tauri/gen/",
  "src/desktop/src-tauri/target/",
  "src/web/public/community-shell/",
  "src/web/public/sw.js",
] as const

const INCLUDED_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|rs)$/
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/
const TEST_FILE_RE = /\.(?:test|spec|harness)\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/
const ALWAYS_TEST_DIR_RE = /(?:^|\/)(?:__tests__|test-fixtures|test-utils|fixtures)(?:\/|$)/
const PACKAGE_TEST_ROOT_RE = /^(?:tests\/|src\/[^/]+\/(?:src\/)?tests?\/)/

function isRustStandaloneTestFile(normalized: string, base: string): boolean {
  return (
    normalized.startsWith("tests/")
    || normalized.includes("/tests/")
    || base === "tests.rs"
    || base.endsWith("_test.rs")
    || base.endsWith("_tests.rs")
  )
}

function isSkippedPath(relPath: string): boolean {
  if (SKIPPED_PATH_PREFIXES.some((prefix) => relPath === prefix || relPath.startsWith(prefix))) {
    return true
  }
  const segments = relPath.split("/")
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SKIPPED_DIRS.has(segments[i]!)) return true
  }
  return false
}

export function isGuardedProductionSourceFile(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/")
  if (!isInGuardedRoot(normalized)) return false
  if (isSkippedPath(normalized)) return false
  const base = basename(normalized)
  if (!INCLUDED_EXT_RE.test(base)) return false
  if (DECLARATION_FILE_RE.test(base)) return false
  if (TEST_FILE_RE.test(normalized)) return false
  if (base.endsWith(".rs") && isRustStandaloneTestFile(normalized, base)) return false
  if (ALWAYS_TEST_DIR_RE.test(normalized)) return false
  if (PACKAGE_TEST_ROOT_RE.test(normalized)) return false
  return true
}

export function countSourceLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.replace(/\r\n?/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  return trimmed.length === 0 ? 0 : trimmed.split("\n").length
}

interface RustToken {
  text: string
  startLine: number
  endLine: number
}

const RUST_BLOCK_DECLARATION_KEYWORDS = new Set([
  "enum", "fn", "impl", "macro_rules", "mod", "struct", "trait", "union",
])

const RUST_SEMICOLON_DECLARATION_KEYWORDS = new Set([
  "let", "static", "type", "use",
])

function isRustIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
}

function isRustIdentContinue(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return isRustIdentStart(ch) || (code >= 48 && code <= 57)
}

function matchRustRawString(src: string, start: number): { prefixLen: number; hashes: number } | null {
  let j = start
  const first = src[j]
  if ((first === "b" || first === "c") && src[j + 1] === "r") j += 2
  else if (first === "r") j += 1
  else return null
  let hashes = 0
  while (src[j] === "#") {
    hashes += 1
    j += 1
  }
  if (src[j] !== '"') return null
  return { prefixLen: j - start + 1, hashes }
}

function lexRustTokens(src: string): RustToken[] {
  const tokens: RustToken[] = []
  const n = src.length
  let i = 0
  let line = 1

  while (i < n) {
    const ch = src[i]!
    if (ch === "\n") {
      line += 1
      i += 1
      continue
    }
    if (ch === " " || ch === "\t") {
      i += 1
      continue
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2
      while (i < n && src[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && src[i + 1] === "*") {
      let depth = 1
      i += 2
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1
          i += 2
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1
          i += 2
        } else {
          if (src[i] === "\n") line += 1
          i += 1
        }
      }
      continue
    }
    const raw = matchRustRawString(src, i)
    if (raw) {
      const startLine = line
      i += raw.prefixLen
      while (i < n) {
        if (src[i] === '"') {
          let matched = 0
          while (matched < raw.hashes && src[i + 1 + matched] === "#") matched += 1
          if (matched === raw.hashes) {
            i += 1 + raw.hashes
            break
          }
        }
        if (src[i] === "\n") line += 1
        i += 1
      }
      tokens.push({ text: "LIT", startLine, endLine: line })
      continue
    }
    if (ch === '"' || ((ch === "b" || ch === "c") && src[i + 1] === '"')) {
      const startLine = line
      i += ch === '"' ? 1 : 2
      while (i < n) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") line += 1
          i += 2
        } else if (src[i] === '"') {
          i += 1
          break
        } else {
          if (src[i] === "\n") line += 1
          i += 1
        }
      }
      tokens.push({ text: "LIT", startLine, endLine: line })
      continue
    }
    if (ch === "b" && src[i + 1] === "'") {
      const startLine = line
      i += 2
      while (i < n) {
        if (src[i] === "\\") {
          if (src[i + 1] === "\n") line += 1
          i += 2
        } else if (src[i] === "'") {
          i += 1
          break
        } else {
          if (src[i] === "\n") line += 1
          i += 1
        }
      }
      tokens.push({ text: "LIT", startLine, endLine: line })
      continue
    }
    if (ch === "'") {
      const startLine = line
      if (src[i + 1] === "\\") {
        i += 2
        if (i < n) {
          if (src[i] === "\n") line += 1
          i += 1
        }
        while (i < n && src[i] !== "'" && src[i] !== "\n") i += 1
        if (src[i] === "'") i += 1
      } else {
        const cp = src.codePointAt(i + 1)
        const charLen = cp !== undefined && cp > 0xffff ? 2 : 1
        if (cp !== undefined && src[i + 1] !== "'" && src[i + 1] !== "\n" && src[i + 1 + charLen] === "'") {
          i += 2 + charLen
        } else {
          i += 1
          while (i < n && isRustIdentContinue(src[i]!)) i += 1
        }
      }
      tokens.push({ text: "LIT", startLine, endLine: line })
      continue
    }
    if (isRustIdentStart(ch)) {
      const start = i
      i += 1
      while (i < n && isRustIdentContinue(src[i]!)) i += 1
      tokens.push({ text: src.slice(start, i), startLine: line, endLine: line })
      continue
    }
    tokens.push({ text: ch, startLine: line, endLine: line })
    i += 1
  }

  return tokens
}

function findMatchingBracket(tokens: readonly RustToken[], openIdx: number): number {
  let depth = 0
  for (let j = openIdx; j < tokens.length; j += 1) {
    const t = tokens[j]!.text
    if (t === "[") depth += 1
    else if (t === "]") {
      depth -= 1
      if (depth === 0) return j
    }
  }
  return -1
}

function evalCfgPredicate(tokens: readonly RustToken[], start: number, end: number): boolean | null {
  let pos = start

  const skipBalancedParens = (): void => {
    if (pos >= end || tokens[pos]!.text !== "(") return
    let depth = 0
    while (pos < end) {
      const t = tokens[pos]!.text
      pos += 1
      if (t === "(") depth += 1
      else if (t === ")") {
        depth -= 1
        if (depth === 0) return
      }
    }
  }

  const parseExpr = (): boolean | null => {
    if (pos >= end) return null
    const name = tokens[pos]!.text
    pos += 1

    if (pos < end && tokens[pos]!.text === "(") {
      if (name === "not") {
        pos += 1
        const inner = parseExpr()
        if (pos < end && tokens[pos]!.text === ")") pos += 1
        return inner === null ? null : !inner
      }
      if (name === "all" || name === "any") {
        pos += 1
        const isAll = name === "all"
        let result: boolean | null = isAll ? true : false
        while (pos < end && tokens[pos]!.text !== ")") {
          const arg = parseExpr()
          if (isAll) {
            if (arg === false || result === false) result = false
            else if (arg === null || result === null) result = null
          } else {
            if (arg === true || result === true) result = true
            else if (arg === null || result === null) result = null
          }
          if (pos < end && tokens[pos]!.text === ",") pos += 1
        }
        if (pos < end && tokens[pos]!.text === ")") pos += 1
        return result
      }
      skipBalancedParens()
      return null
    }

    if (pos < end && tokens[pos]!.text === "=") {
      pos += 2
      return null
    }

    return name === "test" ? false : null
  }

  const value = parseExpr()
  return pos === end ? value : null
}

function isTestOnlyCfgAttribute(tokens: readonly RustToken[], start: number, end: number): boolean {
  if (end - start < 4) return false
  if (tokens[start]!.text !== "cfg" || tokens[start + 1]!.text !== "(") return false
  if (tokens[end - 1]!.text !== ")") return false
  return evalCfgPredicate(tokens, start + 2, end - 1) === false
}

function classifyRustItem(
  tokens: readonly RustToken[],
  start: number,
): { isDeclaration: boolean; needsSemicolon: boolean } {
  let k = start
  if (k < tokens.length && tokens[k]!.text === "pub") {
    k += 1
    if (k < tokens.length && tokens[k]!.text === "(") {
      let depth = 0
      while (k < tokens.length) {
        const t = tokens[k]!.text
        k += 1
        if (t === "(") depth += 1
        else if (t === ")") {
          depth -= 1
          if (depth === 0) break
        }
      }
    }
  }
  if (k < tokens.length && tokens[k]!.text === "default") k += 1
  while (k < tokens.length && (tokens[k]!.text === "async" || tokens[k]!.text === "unsafe")) {
    k += 1
  }
  if (k >= tokens.length) return { isDeclaration: false, needsSemicolon: false }
  const kw = tokens[k]!.text
  if (kw === "const") {
    const next = tokens[k + 1]?.text
    const isConstFn = next === "fn" || next === "unsafe" || next === "extern"
    return { isDeclaration: true, needsSemicolon: !isConstFn }
  }
  if (kw === "extern") {
    return { isDeclaration: true, needsSemicolon: tokens[k + 1]?.text === "crate" }
  }
  if (RUST_SEMICOLON_DECLARATION_KEYWORDS.has(kw)) {
    return { isDeclaration: true, needsSemicolon: true }
  }
  return {
    isDeclaration: RUST_BLOCK_DECLARATION_KEYWORDS.has(kw),
    needsSemicolon: false,
  }
}

export function countRustProductionLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.replace(/\r\n?/g, "\n")
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  if (trimmed.length === 0) return 0

  const totalLines = trimmed.split("\n").length
  const tokens = lexRustTokens(trimmed)
  const excluded = new Uint8Array(totalLines + 1)
  const markExcluded = (startLine: number, endLine: number): void => {
    const clampedEnd = Math.min(endLine, totalLines)
    for (let ln = Math.max(1, startLine); ln <= clampedEnd; ln += 1) {
      excluded[ln] = 1
    }
  }

  let i = 0
  let enclosingBraces = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (
      tok.text === "#"
      && tokens[i + 1]?.text === "!"
      && tokens[i + 2]?.text === "["
    ) {
      const endBracket = findMatchingBracket(tokens, i + 2)
      if (endBracket === -1) break
      if (enclosingBraces === 0 && isTestOnlyCfgAttribute(tokens, i + 3, endBracket)) {
        return 0
      }
      i = endBracket + 1
      continue
    }

    if (tok.text === "#" && tokens[i + 1]?.text === "[") {
      const attrStartLine = tok.startLine
      let hasTestOnlyCfg = false
      let unterminatedAttr = false
      let j = i
      while (j < tokens.length && tokens[j]!.text === "#" && tokens[j + 1]?.text === "[") {
        const endBracket = findMatchingBracket(tokens, j + 1)
        if (endBracket === -1) {
          unterminatedAttr = true
          break
        }
        if (isTestOnlyCfgAttribute(tokens, j + 2, endBracket)) {
          hasTestOnlyCfg = true
        }
        j = endBracket + 1
      }

      if (unterminatedAttr) break
      if (!hasTestOnlyCfg) {
        i = j
        continue
      }

      const item = classifyRustItem(tokens, j)
      const allowCommaStop = enclosingBraces > 0 && !item.isDeclaration
      let k = j
      let braceDepth = 0
      let parenDepth = 0
      let bracketDepth = 0
      let endLine = tokens[Math.max(i, j - 1)]!.endLine

      while (k < tokens.length) {
        const cur = tokens[k]!
        const t = cur.text
        if (t === "{") {
          braceDepth += 1
        } else if (t === "}") {
          if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
            endLine = tokens[Math.max(i, k - 1)]!.endLine
            break
          }
          braceDepth -= 1
          if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !item.needsSemicolon) {
            endLine = cur.endLine
            k += 1
            break
          }
        } else if (t === "(") {
          parenDepth += 1
        } else if (t === ")") {
          if (parenDepth > 0) parenDepth -= 1
        } else if (t === "[") {
          bracketDepth += 1
        } else if (t === "]") {
          if (bracketDepth > 0) bracketDepth -= 1
        } else if (
          (t === ";" || (allowCommaStop && t === ","))
          && braceDepth === 0
          && parenDepth === 0
          && bracketDepth === 0
        ) {
          endLine = cur.endLine
          k += 1
          break
        }
        endLine = cur.endLine
        k += 1
      }

      markExcluded(attrStartLine, endLine)
      i = k
      continue
    }

    if (tok.text === "{") enclosingBraces += 1
    else if (tok.text === "}" && enclosingBraces > 0) enclosingBraces -= 1
    i += 1
  }

  let prodLines = 0
  for (let ln = 1; ln <= totalLines; ln += 1) {
    if (excluded[ln] === 0) prodLines += 1
  }
  return prodLines
}

function collectProductionFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = resolve(directory, entry.name)
    const relPath = relative(root, fullPath).replaceAll("\\", "/")
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      if (SKIPPED_PATH_PREFIXES.some((prefix) => `${relPath}/`.startsWith(prefix))) continue
      collectProductionFiles(root, fullPath, out)
      continue
    }
    if (!entry.isFile()) {
      if (!entry.isSymbolicLink()) continue
      const targetStat = statSync(fullPath, { throwIfNoEntry: false })
      if (!targetStat?.isFile()) continue
    }
    if (!isGuardedProductionSourceFile(relPath)) continue
    out.push(relPath)
  }
  return out
}

export function scanProductionFileLineCounts(
  root: string,
  lineCountsOverride?: Readonly<Record<string, number>>,
): Map<string, number> {
  const counts = new Map<string, number>()
  if (lineCountsOverride) {
    for (const [rawPath, lines] of Object.entries(lineCountsOverride).sort(([a], [b]) => compareCodePoint(a, b))) {
      const relPath = rawPath.replaceAll("\\", "/")
      if (!isGuardedProductionSourceFile(relPath)) continue
      counts.set(relPath, lines)
    }
    return counts
  }

  const files: string[] = []
  for (const guardedRoot of GUARDED_PRODUCTION_ROOTS) {
    collectProductionFiles(root, resolve(root, guardedRoot), files)
  }
  files.sort(compareCodePoint)
  for (const relPath of files) {
    const content = readFileSync(resolve(root, relPath), "utf8")
    const lines = relPath.endsWith(".rs")
      ? countRustProductionLines(content)
      : countSourceLines(content)
    counts.set(relPath, lines)
  }
  return counts
}

export function validateFileLineLimits(
  root: string,
  ratchet: FileLineLimitRatchet,
  options?: {
    lineCountsOverride?: Readonly<Record<string, number>>
  },
): FileLineLimitReport {
  const maxLines = ratchet.maxLines
  const lineCounts = scanProductionFileLineCounts(root, options?.lineCountsOverride)
  const overLimitFiles: Record<string, number> = {}
  const violations: string[] = []

  if (!Number.isInteger(maxLines) || maxLines !== MAX_PRODUCTION_FILE_LINES) {
    violations.push(
      `Invalid ratchet maxLines: expected ${MAX_PRODUCTION_FILE_LINES}, received ${String(maxLines)}.`,
    )
  }

  const effectiveLimit =
    Number.isInteger(maxLines) && maxLines > 0 ? maxLines : MAX_PRODUCTION_FILE_LINES

  const ratchetKeys = Object.keys(ratchet.maxLinesByFile)
  const sortedRatchetKeys = [...ratchetKeys].sort(compareCodePoint)
  if (JSON.stringify(ratchetKeys) !== JSON.stringify(sortedRatchetKeys)) {
    violations.push("file-line-limit-ratchet.json keys must remain sorted lexicographically.")
  }

  for (const [relPath, actual] of lineCounts.entries()) {
    if (actual <= effectiveLimit) continue
    overLimitFiles[relPath] = actual
    const allowed = ratchet.maxLinesByFile[relPath]
    if (allowed === undefined) {
      violations.push(
        `Production file "${relPath}" has ${actual} lines (limit ${effectiveLimit}). Split it into cohesive modules instead of adding it to file-line-limit-ratchet.json.`,
      )
    } else if (actual > allowed) {
      violations.push(
        `Ratcheted file "${relPath}" grew beyond its cap: actual=${actual}, allowed=${allowed}. Reduce or split it instead of raising the cap.`,
      )
    }
  }

  for (const [relPath, allowed] of Object.entries(ratchet.maxLinesByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (!Number.isInteger(allowed) || allowed <= effectiveLimit) {
      violations.push(
        `Invalid ratchet cap for "${relPath}": expected integer > ${effectiveLimit}, received ${String(allowed)}.`,
      )
      continue
    }
    const actual = lineCounts.get(relPath)
    if (actual === undefined) {
      violations.push(`Stale ratchet entry "${relPath}": file does not exist in guarded production roots.`)
      continue
    }
    if (actual <= effectiveLimit) {
      violations.push(
        `Stale ratchet entry "${relPath}": file is now ${actual} lines (<= ${effectiveLimit}); remove it from file-line-limit-ratchet.json.`,
      )
      continue
    }
    if (actual < allowed) {
      violations.push(
        `Ratchet cap for "${relPath}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in file-line-limit-ratchet.json.`,
      )
    }
  }

  return {
    scannedFileCount: lineCounts.size,
    overLimitFiles,
    violations,
  }
}
