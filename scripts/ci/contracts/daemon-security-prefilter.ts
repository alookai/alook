function isIdentChar(code: number): boolean {
  return (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
}

function skipWsAndComments(source: string, start: number): number {
  let i = start
  const len = source.length
  while (i < len) {
    const ch = source.charCodeAt(i)
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      i += 1
    } else if (ch === 47 && i + 1 < len) {
      const next = source.charCodeAt(i + 1)
      if (next === 47) {
        const nl = source.indexOf("\n", i + 2)
        i = nl === -1 ? len : nl + 1
      } else if (next === 42) {
        const end = source.indexOf("*/", i + 2)
        i = end === -1 ? len : end + 2
      } else {
        break
      }
    } else {
      break
    }
  }
  return i
}

function quotedLiteralHasBackslash(source: string, quoteIdx: number): boolean {
  if (quoteIdx >= source.length) return false
  const quote = source.charCodeAt(quoteIdx)
  if (quote !== 34 && quote !== 39 && quote !== 96) return false
  for (let i = quoteIdx + 1; i < source.length; i += 1) {
    const ch = source.charCodeAt(i)
    if (ch === 92) return true
    if (ch === quote) return false
    if (quote !== 96 && (ch === 10 || ch === 13)) return false
  }
  return false
}

function isKeywordAt(source: string, idx: number, kwLen: number): boolean {
  if (idx > 0 && isIdentChar(source.charCodeAt(idx - 1))) return false
  const end = idx + kwLen
  return end >= source.length || !isIdentChar(source.charCodeAt(end))
}

function scanImportClauseForUnicodeEscape(source: string, start: number): { found: boolean; nextPos: number } {
  const len = source.length
  let i = start
  while (i < len) {
    i = skipWsAndComments(source, i)
    if (i >= len) break
    const ch = source.charCodeAt(i)
    if (ch === 59 || ch === 34 || ch === 39 || ch === 96) break
    if (ch === 102 && source.startsWith("from", i) && isKeywordAt(source, i, 4)) break
    if (ch === 92 && i + 1 < len && source.charCodeAt(i + 1) === 117) {
      return { found: true, nextPos: i + 2 }
    }
    i += 1
  }
  return { found: false, nextPos: i }
}

function hasEscapedModuleSpecifierOrImportIdent(source: string, checkImportIdent: boolean): boolean {
  const len = source.length
  for (const kw of ["from", "require", "import"] as const) {
    let pos = 0
    while (pos < len) {
      const idx = source.indexOf(kw, pos)
      if (idx === -1) break
      pos = idx + kw.length
      if (!isKeywordAt(source, idx, kw.length)) continue
      const after = skipWsAndComments(source, pos)
      pos = Math.max(pos, after)
      if (after >= len) break
      if (kw === "from") {
        if (quotedLiteralHasBackslash(source, after)) return true
      } else if (kw === "require") {
        if (source.charCodeAt(after) === 40) {
          const arg = skipWsAndComments(source, after + 1)
          pos = Math.max(pos, arg)
          if (quotedLiteralHasBackslash(source, arg)) return true
        }
      } else {
        const ch = source.charCodeAt(after)
        if (ch === 40) {
          const arg = skipWsAndComments(source, after + 1)
          pos = Math.max(pos, arg)
          if (quotedLiteralHasBackslash(source, arg)) return true
        } else if (quotedLiteralHasBackslash(source, after)) {
          return true
        } else if (checkImportIdent) {
          const scan = scanImportClauseForUnicodeEscape(source, after)
          pos = Math.max(pos, scan.nextPos)
          if (scan.found) return true
        }
      }
    }
  }
  return false
}

export function mayContainUserRunnerSpawn(source: string, workerOnly = false): boolean {
  if (workerOnly) {
    if (!/\bnew\b/.test(source)) return false
    return source.includes("worker_threads") || hasEscapedModuleSpecifierOrImportIdent(source, false)
  }
  return source.includes("child_process")
    || source.includes("worker_threads")
    || source.includes("spawnAgentProcess")
    || hasEscapedModuleSpecifierOrImportIdent(source, true)
}
