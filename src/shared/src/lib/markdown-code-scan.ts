export function isHorizontalSpace(code: number): boolean {
  return code === 32 || code === 9
}

export function skipLeadingIndent(content: string, start: number, limit = content.length): number {
  let p = start
  while (p < limit && isHorizontalSpace(content.charCodeAt(p))) p += 1
  return p
}

export function getCodeFenceOpenerAt(
  text: string,
  indent: number,
  lineEnd: number,
): { charCode: number; len: number } | null {
  if (indent >= lineEnd) return null
  const ch = text.charCodeAt(indent)
  if (ch !== 96 && ch !== 126) return null
  let len = 0
  while (indent + len < lineEnd && text.charCodeAt(indent + len) === ch) len += 1
  if (len < 3) return null
  if (ch === 96) {
    const extraBacktick = text.indexOf("`", indent + len)
    if (extraBacktick !== -1 && extraBacktick < lineEnd) return null
  }
  return { charCode: ch, len }
}

export function getCodeFenceOpener(line: string, indent: number): { charCode: number; len: number } | null {
  return getCodeFenceOpenerAt(line, indent, line.length)
}

export function findCodeFenceEnd(text: string, lineStart: number, fenceChar: number, fenceLen: number): number {
  const n = text.length
  let pos = text.indexOf("\n", lineStart)
  if (pos === -1) return n
  pos += 1
  while (pos < n) {
    const nextNl = text.indexOf("\n", pos)
    const lineEnd = nextNl === -1 ? n : nextNl
    const indent = skipLeadingIndent(text, pos, lineEnd)
    if (indent - pos <= 3 && indent < lineEnd && text.charCodeAt(indent) === fenceChar) {
      let run = 0
      while (indent + run < lineEnd && text.charCodeAt(indent + run) === fenceChar) run += 1
      if (run >= fenceLen) {
        let rest = indent + run
        while (rest < lineEnd && isHorizontalSpace(text.charCodeAt(rest))) rest += 1
        if (rest === lineEnd || (rest === lineEnd - 1 && text.charCodeAt(rest) === 13)) {
          return nextNl === -1 ? n : nextNl + 1
        }
      }
    }
    if (nextNl === -1) return n
    pos = nextNl + 1
  }
  return n
}

export function collectTopLevelFencedCodeBlock(
  lines: readonly string[],
  startIdx: number,
  fenceChar: number,
  fenceLen: number,
  bodyLines?: string[],
): number {
  let idx = startIdx
  while (idx < lines.length) {
    const cur = lines[idx]!
    const p = skipLeadingIndent(cur, 0, cur.length)
    let run = 0
    while (p + run < cur.length && cur.charCodeAt(p + run) === fenceChar) run += 1
    if (run >= fenceLen && skipLeadingIndent(cur, p + run, cur.length) === cur.length) {
      return idx + 1
    }
    bodyLines?.push(cur)
    idx += 1
  }
  return idx
}

export interface BacktickScanState {
  indexedFrom: number
  runsByLen: Map<number, number[]> | null
  cursors: Map<number, number> | null
}

export function createBacktickScanState(): BacktickScanState {
  return { indexedFrom: -1, runsByLen: null, cursors: null }
}

function indexBacktickRuns(line: string, from: number, state: BacktickScanState): void {
  const runsByLen = new Map<number, number[]>()
  let pos = line.indexOf("`", from)
  while (pos !== -1) {
    let run = 1
    while (pos + run < line.length && line.charCodeAt(pos + run) === 96) run += 1
    let ends = runsByLen.get(run)
    if (!ends) {
      ends = []
      runsByLen.set(run, ends)
    }
    ends.push(pos + run)
    pos = line.indexOf("`", pos + run)
  }
  state.indexedFrom = from
  state.runsByLen = runsByLen
  state.cursors = new Map()
}

function lookupIndexedBacktickClose(
  state: BacktickScanState,
  searchStart: number,
  targetRun: number,
): number {
  const ends = state.runsByLen!.get(targetRun)
  if (!ends) return -1
  let cursor = state.cursors!.get(targetRun) ?? 0
  if (cursor > 0 && ends[cursor - 1]! - targetRun >= searchStart) cursor = 0
  while (cursor < ends.length && ends[cursor]! - targetRun < searchStart) cursor += 1
  state.cursors!.set(targetRun, cursor)
  return cursor < ends.length ? ends[cursor]! : -1
}

export function findMatchingBacktickClose(
  line: string,
  searchStart: number,
  targetRun: number,
  state?: BacktickScanState,
): number {
  if (state?.runsByLen && searchStart >= state.indexedFrom) {
    return lookupIndexedBacktickClose(state, searchStart, targetRun)
  }
  let j = line.indexOf("`", searchStart)
  let hops = 0
  while (j !== -1) {
    let run = 1
    while (j + run < line.length && line.charCodeAt(j + run) === 96) run += 1
    if (run === targetRun) return j + run
    j += run
    hops += 1
    if (state && hops >= 8) {
      indexBacktickRuns(line, searchStart, state)
      return lookupIndexedBacktickClose(state, j, targetRun)
    }
    j = line.indexOf("`", j)
  }
  if (state) {
    if (hops === 0) {
      state.indexedFrom = searchStart
      state.runsByLen = new Map()
      state.cursors = new Map()
    } else {
      indexBacktickRuns(line, searchStart, state)
    }
  }
  return -1
}
