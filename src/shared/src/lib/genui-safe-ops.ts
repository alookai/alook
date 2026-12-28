import { FORBIDDEN_GENUI_KEYS } from "./genui-parser"
import { GenUiRuntimeError } from "./genui-preflight"

export const DEFAULT_MAX_STEPS = 50_000
export const DEFAULT_MAX_DEPTH = 32
export const MAX_STRING_OUTPUT = 65_536
export const MAX_ARRAY_OUTPUT = 10_000
export const MAX_FLAT_DEPTH = 8
export const MAX_SET_SIZE = 1_000
export const MAX_RENDER_NODES = 2_000

export interface Budget {
  steps: number
  maxSteps: number
  depth: number
  maxDepth: number
  inUserEvent: boolean
  allowSendReply: boolean
}

export function assertSafeKey(key: PropertyKey): string {
  const str = String(key)
  if (FORBIDDEN_GENUI_KEYS.has(str)) {
    throw new GenUiRuntimeError(`Access to forbidden property "${str}" is blocked`)
  }
  return str
}

export function checkStrLen(len: number): void {
  if (len > MAX_STRING_OUTPUT) {
    throw new GenUiRuntimeError(
      `String output exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`,
    )
  }
}

export function checkArrLen(len: number): void {
  if (len > MAX_ARRAY_OUTPUT) {
    throw new GenUiRuntimeError(
      `Array size exceeds ${MAX_ARRAY_OUTPUT.toLocaleString()} elements`,
    )
  }
}

export function step(budget: Budget): void {
  budget.steps += 1
  if (budget.steps > budget.maxSteps) {
    throw new GenUiRuntimeError(
      `Execution step limit exceeded (${budget.maxSteps.toLocaleString()} steps)`,
    )
  }
}

export function safeArrayFlat(
  target: unknown[],
  rawDepth: unknown,
  budget: Budget,
): unknown[] {
  const maxDepth = Math.max(0, Math.min(MAX_FLAT_DEPTH, Math.floor(Number(rawDepth ?? 1) || 0)))
  const out: unknown[] = []
  const stack: Array<{ arr: unknown[]; idx: number; depth: number }> = [
    { arr: target, idx: 0, depth: 0 },
  ]
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    if (top.idx >= top.arr.length) {
      stack.pop()
      continue
    }
    step(budget)
    const item = top.arr[top.idx++]
    if (Array.isArray(item) && top.depth < maxDepth) {
      stack.push({ arr: item, idx: 0, depth: top.depth + 1 })
    } else {
      out.push(item)
      checkArrLen(out.length)
    }
  }
  return out
}

export function safeArrayFlatMap(
  target: unknown[],
  cb: unknown,
  budget: Budget,
): unknown[] {
  if (typeof cb !== "function") {
    throw new GenUiRuntimeError("Array.flatMap callback must be a function")
  }
  const mapped: unknown[] = []
  for (let i = 0; i < target.length; i += 1) {
    step(budget)
    mapped.push((cb as (v: unknown, idx: number, arr: unknown[]) => unknown)(target[i], i, target))
    checkArrLen(mapped.length)
  }
  return safeArrayFlat(mapped, 1, budget)
}

export function safeArrayConcat(
  target: unknown[],
  args: unknown[],
  budget: Budget,
): unknown[] {
  let total = target.length
  for (const arg of args) {
    step(budget)
    total += Array.isArray(arg) ? arg.length : 1
    checkArrLen(total)
  }
  return target.concat(...args)
}

export function safeStringReplace(
  target: string,
  search: unknown,
  replacement: unknown,
  all: boolean,
  budget: Budget,
): string {
  step(budget)
  if (typeof search !== "string" || typeof replacement !== "string") {
    throw new GenUiRuntimeError(
      `String.${all ? "replaceAll" : "replace"} requires string search and replacement`,
    )
  }
  const parts: string[] = []
  let total = 0
  const push = (piece: string) => {
    total += piece.length
    checkStrLen(total)
    parts.push(piece)
  }
  if (search === "") {
    const projected = all
      ? target.length + (target.length + 1) * replacement.length
      : target.length + replacement.length
    checkStrLen(projected)
    if (!all) return replacement + target
    push(replacement)
    for (let i = 0; i < target.length; i += 1) {
      step(budget)
      push(target[i]!)
      push(replacement)
    }
    return parts.join("")
  }
  let pos = 0
  while (true) {
    step(budget)
    const idx = target.indexOf(search, pos)
    if (idx === -1) {
      push(target.slice(pos))
      break
    }
    push(target.slice(pos, idx))
    push(replacement)
    pos = idx + search.length
    if (!all) {
      push(target.slice(pos))
      break
    }
  }
  return parts.join("")
}

function trimHorizontal(line: string, trimStart: boolean, trimEnd: boolean): string {
  let lo = 0
  let hi = line.length
  if (trimStart) while (lo < hi && (line[lo] === " " || line[lo] === "\t")) lo += 1
  if (trimEnd) while (hi > lo && (line[hi - 1] === " " || line[hi - 1] === "\t")) hi -= 1
  return line.slice(lo, hi)
}

export function normalizeJsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/)
  if (lines.length === 1) return raw
  let out = ""
  for (let i = 0; i < lines.length; i += 1) {
    const line = trimHorizontal(lines[i]!, i !== 0, i !== lines.length - 1)
    if (line) out = out ? `${out} ${line}` : line
  }
  return out
}
