import { KNOWN_GENUI_TAGS, jsxTagName, type AstNode, type ParsedGenUiProgram } from "@alook/shared/genui-parser"
import type { SurfaceState } from "./state"

export const DEFAULT_MAX_STEPS = 50_000
export const DEFAULT_MAX_DEPTH = 32
export const MAX_STRING_OUTPUT = 65_536
export const MAX_ARRAY_OUTPUT = 10_000
export const MAX_FLAT_DEPTH = 8
export const MAX_SET_SIZE = 1_000
export const MAX_RENDER_NODES = 2_000

const GENUI_ELEMENT_SYMBOL = Symbol("genui.element")
const GENUI_SET_SYMBOL = Symbol("genui.set")
const CHAIN_SHORT_CIRCUIT = Symbol("genui.chain.shortcircuit")
const sendReplyCallables = new WeakSet<(...args: unknown[]) => unknown>()
const callableAstMap = new WeakMap<(...args: unknown[]) => unknown, { body: AstNode; env: Env }>()
const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])
const SAFE_ARRAY_METHODS = new Set([
  "map", "filter", "reduce", "find", "findIndex", "some", "every",
  "includes", "indexOf", "lastIndexOf", "slice", "concat", "join", "flat", "flatMap",
  "at", "toReversed", "toSorted", "sort", "reverse",
])
const SAFE_STRING_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "slice", "substring",
  "split", "replace", "replaceAll", "includes", "startsWith", "endsWith", "indexOf",
  "lastIndexOf", "padStart", "padEnd", "repeat", "charAt", "at",
])
const SAFE_NUMBER_METHODS = new Set(["toFixed", "toLocaleString", "toString"])

export interface GenUiElementNode {
  readonly [GENUI_ELEMENT_SYMBOL]: true
  readonly tag: string
  readonly props: Record<string, unknown>
  readonly children: unknown[]
  readonly sendReplyButton?: boolean
}

export interface GenUiHostCapabilities {
  sendReply: (text: string) => void
  copy: (text: string) => void
  toast: (message: string, tone?: "info" | "success" | "warning" | "error") => void
}

export class GenUiRuntimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "GenUiRuntimeError"
  }
}

interface SafeSetWrapper {
  readonly [GENUI_SET_SYMBOL]: true
  readonly size: number
  has: (v: unknown) => boolean
  values: () => unknown[]
  toArray: () => unknown[]
}
interface Env { values: Map<string, unknown>; parent: Env | null }
interface Budget {
  steps: number
  maxSteps: number
  depth: number
  maxDepth: number
  inUserEvent: boolean
  allowSendReply: boolean
}
interface EvalCtx { env: Env; budget: Budget; budgetRef: { current: Budget } }
class ReturnSignal { constructor(readonly value: unknown) {} }

const createEnv = (parent: Env | null): Env => ({ values: new Map(), parent })
const withEnv = (ctx: EvalCtx, env: Env): EvalCtx => ({ env, budget: ctx.budget, budgetRef: ctx.budgetRef })
const isSafeSet = (v: unknown): v is SafeSetWrapper => typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[GENUI_SET_SYMBOL] === true
export const isGenUiElement = (v: unknown): v is GenUiElementNode => typeof v === "object" && v !== null && (v as Record<symbol, unknown>)[GENUI_ELEMENT_SYMBOL] === true

function envGet(env: Env, name: string): unknown {
  for (let cur: Env | null = env; cur; cur = cur.parent) {
    if (cur.values.has(name)) return cur.values.get(name)
  }
  return undefined
}

function assertSafeKey(key: PropertyKey): string {
  const str = String(key)
  if (FORBIDDEN_KEYS.has(str)) throw new GenUiRuntimeError(`Access to forbidden property "${str}" is blocked`)
  return str
}

function checkStrLen(len: number): void {
  if (len > MAX_STRING_OUTPUT) throw new GenUiRuntimeError(`String output exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`)
}

function checkArrLen(len: number): void {
  if (len > MAX_ARRAY_OUTPUT) throw new GenUiRuntimeError(`Array size exceeds ${MAX_ARRAY_OUTPUT.toLocaleString()} elements`)
}

function step(budget: Budget): void {
  budget.steps += 1
  if (budget.steps > budget.maxSteps) throw new GenUiRuntimeError(`Execution step limit exceeded (${budget.maxSteps.toLocaleString()} steps)`)
}

function safeEntries(value: unknown): Array<[string, unknown]> {
  return value && typeof value === "object"
    ? Object.entries(value as Record<string, unknown>).filter(([k]) => !FORBIDDEN_KEYS.has(k))
    : []
}

function assignSafeProps(target: Record<string, unknown>, source: unknown, exclude?: Set<string>): void {
  for (const [k, v] of safeEntries(source)) {
    if (!exclude?.has(k)) target[k] = v
  }
}

function toBoundedList(input: unknown, budget: Budget): unknown[] {
  if (isSafeSet(input)) return input.toArray()
  if (typeof input === "string") {
    const out: unknown[] = []
    for (const ch of input) {
      step(budget)
      out.push(ch)
      checkArrLen(out.length)
    }
    return out
  }
  if (Array.isArray(input)) {
    checkArrLen(input.length)
    return [...input]
  }
  if (typeof input === "object" && input !== null && "length" in input) {
    const len = Math.max(0, Math.floor(Number((input as { length: unknown }).length) || 0))
    if (len > MAX_ARRAY_OUTPUT) throw new GenUiRuntimeError(`Array.from length exceeds ${MAX_ARRAY_OUTPUT.toLocaleString()}`)
    const out: unknown[] = []
    for (let i = 0; i < len; i += 1) {
      step(budget)
      out.push((input as Record<number, unknown>)[i])
    }
    return out
  }
  return []
}

function sanitizeJson(value: unknown, budget: Budget, depth = 0): unknown {
  step(budget)
  if (depth > DEFAULT_MAX_DEPTH) throw new GenUiRuntimeError(`Maximum call depth exceeded (${DEFAULT_MAX_DEPTH})`)
  if (Array.isArray(value)) { checkArrLen(value.length); return value.map((item) => sanitizeJson(item, budget, depth + 1)) }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of safeEntries(value)) out[k] = sanitizeJson(v, budget, depth + 1)
    return out
  }
  return value
}

function safeToString(value: unknown, budget: Budget, depth = 0): string {
  step(budget)
  if (typeof value === "string") { checkStrLen(value.length); return value }
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) {
    if (depth >= DEFAULT_MAX_DEPTH) throw new GenUiRuntimeError(`Maximum call depth exceeded (${DEFAULT_MAX_DEPTH})`)
    return safeArrayJoin(value, ",", budget, depth + 1)
  }
  return "[object Object]"
}

function safeArrayJoin(target: unknown[], sepArg: unknown, budget: Budget, depth = 0): string {
  const sep = sepArg === undefined ? "," : safeToString(sepArg, budget, depth)
  let total = 0
  const parts: string[] = []
  for (let i = 0; i < target.length; i += 1) {
    step(budget)
    const item = target[i]
    const piece = item === null || item === undefined ? "" : safeToString(item, budget, depth)
    total += piece.length + (i > 0 ? sep.length : 0)
    checkStrLen(total)
    parts.push(piece)
  }
  return parts.join(sep)
}

function safeArrayFlat(target: unknown[], rawDepth: unknown, budget: Budget): unknown[] {
  const maxDepth = Math.max(0, Math.min(MAX_FLAT_DEPTH, Math.floor(Number(rawDepth ?? 1) || 0)))
  const out: unknown[] = []
  const stack: Array<{ arr: unknown[]; idx: number; depth: number }> = [{ arr: target, idx: 0, depth: 0 }]
  while (stack.length > 0) {
    const top = stack[stack.length - 1]!
    if (top.idx >= top.arr.length) { stack.pop(); continue }
    step(budget)
    const item = top.arr[top.idx++]
    if (Array.isArray(item) && top.depth < maxDepth) stack.push({ arr: item, idx: 0, depth: top.depth + 1 })
    else { out.push(item); checkArrLen(out.length) }
  }
  return out
}

function safeArrayFlatMap(target: unknown[], cb: unknown, budget: Budget): unknown[] {
  if (typeof cb !== "function") throw new GenUiRuntimeError("Array.flatMap callback must be a function")
  const mapped: unknown[] = []
  for (let i = 0; i < target.length; i += 1) {
    step(budget)
    mapped.push((cb as (v: unknown, idx: number, arr: unknown[]) => unknown)(target[i], i, target))
    checkArrLen(mapped.length)
  }
  return safeArrayFlat(mapped, 1, budget)
}

function safeArrayConcat(target: unknown[], args: unknown[], budget: Budget): unknown[] {
  let total = target.length
  for (const arg of args) {
    step(budget)
    total += Array.isArray(arg) ? arg.length : 1
    checkArrLen(total)
  }
  return target.concat(...args)
}

function safeStringReplace(target: string, search: unknown, replacement: unknown, all: boolean, budget: Budget): string {
  step(budget)
  if (typeof search !== "string" || typeof replacement !== "string") {
    throw new GenUiRuntimeError(`String.${all ? "replaceAll" : "replace"} requires string search and replacement`)
  }
  const parts: string[] = []
  let total = 0
  const push = (piece: string) => {
    total += piece.length
    checkStrLen(total)
    parts.push(piece)
  }
  if (search === "") {
    checkStrLen(all ? target.length + (target.length + 1) * replacement.length : target.length + replacement.length)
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
    if (idx === -1) { push(target.slice(pos)); break }
    push(target.slice(pos, idx))
    push(replacement)
    pos = idx + search.length
    if (!all) { push(target.slice(pos)); break }
  }
  return parts.join("")
}

function safeJsonStringify(value: unknown, budget: Budget): string {
  const chunks: string[] = []
  const seen = new Set<object>()
  let total = 0
  const emit = (piece: string) => {
    total += piece.length
    checkStrLen(total)
    chunks.push(piece)
  }

  function serialize(val: unknown, depth: number): boolean {
    step(budget)
    if (depth > DEFAULT_MAX_DEPTH) throw new GenUiRuntimeError(`Maximum call depth exceeded (${DEFAULT_MAX_DEPTH})`)
    if (val === null) { emit("null"); return true }
    if (typeof val === "boolean") { emit(val ? "true" : "false"); return true }
    if (typeof val === "number") { emit(Number.isFinite(val) ? String(val) : "null"); return true }
    if (typeof val === "string") { checkStrLen(val.length); emit(JSON.stringify(val)); return true }
    if (typeof val !== "object") return false
    if (seen.has(val)) throw new GenUiRuntimeError("Converting circular structure to JSON")
    seen.add(val)
    try {
      if (Array.isArray(val)) {
        emit("[")
        for (let i = 0; i < val.length; i += 1) {
          if (i > 0) emit(",")
          if (!serialize(val[i], depth + 1)) emit("null")
        }
        emit("]")
        return true
      }
      const entries = safeEntries(val).filter(([, v]) => v !== undefined && typeof v !== "function" && typeof v !== "symbol")
      emit("{")
      for (let i = 0; i < entries.length; i += 1) {
        const [k, v] = entries[i]!
        if (i > 0) emit(",")
        emit(JSON.stringify(k))
        emit(":")
        serialize(v, depth + 1)
      }
      emit("}")
      return true
    } finally {
      seen.delete(val)
    }
  }
  return serialize(value, 0) ? chunks.join("") : ""
}

function createSafeSet(iterable: unknown, budget: Budget): SafeSetWrapper {
  const items = new Set<unknown>()
  for (const item of toBoundedList(iterable, budget)) {
    items.add(item)
    if (items.size > MAX_SET_SIZE) throw new GenUiRuntimeError(`Set size exceeds ${MAX_SET_SIZE.toLocaleString()} entries`)
  }
  return Object.freeze({
    [GENUI_SET_SYMBOL]: true as const,
    size: items.size,
    has: (v: unknown) => items.has(v),
    values: () => Array.from(items),
    toArray: () => Array.from(items),
  })
}

function normalizeJsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/)
  if (lines.length === 1) return raw
  let out = ""
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!
    if (i !== 0) line = line.replace(/^[ \t]+/, "")
    if (i !== lines.length - 1) line = line.replace(/[ \t]+$/, "")
    if (line) out = out ? `${out} ${line}` : line
  }
  return out
}

const UNARY_OPS: Record<string, (a: unknown) => unknown> = { "!": (a) => !a, "-": (a) => -(a as number), "+": (a) => +(a as number), typeof: (a) => typeof a }
const BINARY_OPS: Record<string, (l: unknown, r: unknown) => unknown> = {
  "-": (l, r) => (l as number) - (r as number), "*": (l, r) => (l as number) * (r as number),
  "/": (l, r) => (l as number) / (r as number), "%": (l, r) => (l as number) % (r as number),
  "**": (l, r) => (l as number) ** (r as number), "===": (l, r) => l === r, "!==": (l, r) => l !== r,
  "==": (l, r) => l == r, "!=": (l, r) => l != r, "<": (l, r) => (l as number) < (r as number),
  "<=": (l, r) => (l as number) <= (r as number), ">": (l, r) => (l as number) > (r as number),
  ">=": (l, r) => (l as number) >= (r as number),
  in: (l, r) => r !== null && typeof r === "object" && Object.prototype.hasOwnProperty.call(r, assertSafeKey(l as PropertyKey)),
}

function createSafeBuiltins(capabilities: GenUiHostCapabilities, budgetRef: { current: Budget }): Env {
  const root = createEnv(null)
  const gate = <T extends unknown[]>(name: string, fn: (...args: T) => void, requireButton = false) => (...args: T) => {
    if (!budgetRef.current.inUserEvent) throw new GenUiRuntimeError(`alook.${name}() can only be called from user event handlers`)
    if (requireButton && !budgetRef.current.allowSendReply) throw new GenUiRuntimeError(`alook.${name}() can only be called from a <Button onClick> handler`)
    fn(...args)
  }

  const SafeArray = Object.assign(
    (...args: unknown[]) => {
      if (args.length === 1 && typeof args[0] === "number") {
        const len = Math.floor(args[0])
        if (!Number.isFinite(len) || len < 0 || len > MAX_ARRAY_OUTPUT) throw new GenUiRuntimeError(`Array length must be 0..${MAX_ARRAY_OUTPUT.toLocaleString()}`)
        return new Array(len).fill(undefined)
      }
      checkArrLen(args.length)
      return [...args]
    },
    {
      isArray: Array.isArray,
      from: (input: unknown, mapFn?: (v: unknown, i: number) => unknown) => {
        const items = toBoundedList(input, budgetRef.current)
        return mapFn ? items.map(mapFn) : items
      },
    },
  )

  const sendReplyFn = gate(
    "sendReply",
    (text: unknown) => capabilities.sendReply(safeToString(text ?? "", budgetRef.current)),
    true,
  )
  sendReplyCallables.add(sendReplyFn)
  const alookApi = Object.freeze({
    sendReply: sendReplyFn,
    copy: gate("copy", (text: unknown) => capabilities.copy(safeToString(text ?? "", budgetRef.current))),
    toast: gate("toast", (message: unknown, tone?: unknown) => {
      const normalizedTone = tone === "success" || tone === "warning" || tone === "error" ? tone : "info"
      capabilities.toast(safeToString(message ?? "", budgetRef.current), normalizedTone)
    }),
  })

  const builtins: Record<string, unknown> = {
    undefined,
    NaN: Number.NaN,
    Infinity: Number.POSITIVE_INFINITY,
    Math: Object.freeze({
      abs: Math.abs, ceil: Math.ceil, floor: Math.floor, round: Math.round, max: Math.max, min: Math.min,
      pow: Math.pow, sqrt: Math.sqrt, trunc: Math.trunc, sign: Math.sign, log: Math.log, log10: Math.log10,
      sin: Math.sin, cos: Math.cos, PI: Math.PI, E: Math.E,
    }),
    Number: Object.assign((v: unknown) => Number(v), {
      isFinite: Number.isFinite, isNaN: Number.isNaN, isInteger: Number.isInteger,
      parseFloat: Number.parseFloat, parseInt: Number.parseInt,
    }),
    String: (v: unknown) => safeToString(v, budgetRef.current),
    Boolean: (v: unknown) => Boolean(v),
    Array: SafeArray,
    Set: (iterable?: unknown) => createSafeSet(iterable, budgetRef.current),
    Object: Object.freeze({
      keys: (o: unknown) => safeEntries(o).map(([k]) => k),
      values: (o: unknown) => safeEntries(o).map(([, v]) => v),
      entries: safeEntries,
      fromEntries: (pairs: unknown) => {
        const out: Record<string, unknown> = {}
        if (Array.isArray(pairs)) {
          checkArrLen(pairs.length)
          for (const p of pairs) if (Array.isArray(p) && p.length >= 2) out[assertSafeKey(p[0])] = p[1]
        }
        return out
      },
    }),
    JSON: Object.freeze({
      stringify: (v: unknown) => safeJsonStringify(v, budgetRef.current),
      parse: (raw: unknown) => sanitizeJson(JSON.parse(safeToString(raw, budgetRef.current)), budgetRef.current),
    }),
    Intl: Object.freeze({
      NumberFormat: (locales?: string | string[], opts?: Intl.NumberFormatOptions) => {
        const nf = new Intl.NumberFormat(locales, opts)
        return Object.freeze({ format: (n: number) => nf.format(n) })
      },
    }),
    parseInt, parseFloat, isNaN: Number.isNaN, isFinite: Number.isFinite,
    alook: alookApi,
  }
  for (const [k, v] of Object.entries(builtins)) root.values.set(k, v)
  return root
}

function bindPattern(pattern: AstNode, value: unknown, ctx: EvalCtx): void {
  step(ctx.budget)
  if (pattern.type === "Identifier") { ctx.env.values.set(String(pattern.name), value); return }
  if (pattern.type === "AssignmentPattern") {
    bindPattern(pattern.left as AstNode, value === undefined ? evalExpr(pattern.right as AstNode, ctx) : value, ctx)
    return
  }
  if (pattern.type === "ArrayPattern") {
    const arr = Array.isArray(value) ? value : []
    const els = (pattern.elements as Array<AstNode | null>) ?? []
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i]
      if (!el) continue
      if (el.type === "RestElement") { bindPattern(el.argument as AstNode, arr.slice(i), ctx); break }
      bindPattern(el, arr[i], ctx)
    }
    return
  }
  if (pattern.type === "ObjectPattern") {
    const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>
    const consumed = new Set<string>()
    for (const prop of (pattern.properties as AstNode[]) ?? []) {
      if (prop.type === "RestElement") {
        const rest: Record<string, unknown> = {}
        assignSafeProps(rest, obj, consumed)
        bindPattern(prop.argument as AstNode, rest, ctx)
        break
      }
      const key = prop.computed
        ? assertSafeKey(evalExpr(prop.key as AstNode, ctx) as PropertyKey)
        : assertSafeKey(((prop.key as AstNode).name ?? (prop.key as AstNode).value) as string)
      consumed.add(key)
      bindPattern(prop.value as AstNode, Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined, ctx)
    }
    return
  }
  throw new GenUiRuntimeError(`Unsupported destructuring pattern: ${pattern.type}`)
}

function createCallable(fnNode: AstNode, closureEnv: Env, budgetRef: { current: Budget }): (...args: unknown[]) => unknown {
  const params = (fnNode.params as AstNode[]) ?? []
  const body = fnNode.body as AstNode
  const fn = (...args: unknown[]): unknown => {
    const budget = budgetRef.current
    if (budget.depth >= budget.maxDepth) throw new GenUiRuntimeError(`Maximum call depth exceeded (${budget.maxDepth})`)
    budget.depth += 1
    try {
      const callCtx: EvalCtx = { env: createEnv(closureEnv), budget, budgetRef }
      for (let i = 0; i < params.length; i += 1) {
        const p = params[i]!
        if (p.type === "RestElement") { bindPattern(p.argument as AstNode, args.slice(i), callCtx); break }
        bindPattern(p, args[i], callCtx)
      }
      if (body.type === "BlockStatement") {
        const res = evalBlock(body.body as AstNode[], callCtx)
        return res instanceof ReturnSignal ? res.value : undefined
      }
      return evalExpr(body, callCtx)
    } finally {
      budget.depth -= 1
    }
  }
  callableAstMap.set(fn, { body, env: closureEnv })
  return fn
}

function staticMemberKey(prop: AstNode | undefined, computed: boolean): string | null {
  if (!prop) return null
  if (!computed && prop.type === "Identifier") return String(prop.name)
  if (computed && prop.type === "Literal" && (typeof prop.value === "string" || typeof prop.value === "number")) {
    return String(prop.value)
  }
  return null
}

function resolveStaticMemberTarget(node: AstNode | undefined, env: Env): unknown {
  if (!node) return undefined
  if (node.type === "Identifier") return envGet(env, String(node.name))
  if (node.type === "MemberExpression") {
    const parent = resolveStaticMemberTarget(node.object as AstNode | undefined, env)
    const key = staticMemberKey(node.property as AstNode | undefined, Boolean(node.computed))
    if (key && !FORBIDDEN_KEYS.has(key) && parent && typeof parent === "object" && Object.hasOwn(parent, key)) {
      return (parent as Record<string, unknown>)[key]
    }
  }
  return undefined
}

function bindStaticPattern(pattern: AstNode | undefined, value: unknown, env: Env): void {
  if (!pattern || value === undefined) return
  if (pattern.type === "Identifier") {
    env.values.set(String(pattern.name), value)
    return
  }
  if (pattern.type === "ObjectPattern" && value && typeof value === "object") {
    for (const prop of (pattern.properties as AstNode[]) ?? []) {
      if (prop.type !== "Property") continue
      const key = staticMemberKey(prop.key as AstNode | undefined, Boolean(prop.computed))
      if (!key || FORBIDDEN_KEYS.has(key) || !Object.hasOwn(value, key)) continue
      bindStaticPattern(prop.value as AstNode | undefined, (value as Record<string, unknown>)[key], env)
    }
  }
}

function astUsesSendReply(node: unknown, env: Env, seen: Set<(...args: unknown[]) => unknown>): boolean {
  if (!node || typeof node !== "object") return false
  if (Array.isArray(node)) return node.some((item) => astUsesSendReply(item, env, seen))
  const ast = node as AstNode
  if (ast.type === "BlockStatement") {
    const blockEnv = createEnv(env)
    for (const stmt of (ast.body as AstNode[]) ?? []) {
      if (stmt.type === "VariableDeclaration") {
        for (const decl of (stmt.declarations as AstNode[]) ?? []) {
          const init = decl.init as AstNode | undefined
          if (astUsesSendReply(init, blockEnv, seen)) return true
          bindStaticPattern(decl.id as AstNode | undefined, resolveStaticMemberTarget(init, blockEnv), blockEnv)
        }
        continue
      }
      if (astUsesSendReply(stmt, blockEnv, seen)) return true
    }
    return false
  }
  if (ast.type === "MemberExpression") {
    const resolved = resolveStaticMemberTarget(ast, env)
    if (typeof resolved === "function" && callableUsesSendReply(resolved as (...args: unknown[]) => unknown, seen)) {
      return true
    }
    const obj = ast.object as AstNode | undefined
    const prop = ast.property as AstNode | undefined
    return astUsesSendReply(obj, env, seen) || (Boolean(ast.computed) && astUsesSendReply(prop, env, seen))
  }
  if (ast.type === "Identifier") {
    const val = envGet(env, String(ast.name))
    return typeof val === "function" && callableUsesSendReply(val as (...args: unknown[]) => unknown, seen)
  }
  for (const [k, v] of Object.entries(ast)) {
    if (k === "loc" || k === "start" || k === "end" || k === "type") continue
    if (ast.type === "Property" && k === "key" && !ast.computed) continue
    if (astUsesSendReply(v, env, seen)) return true
  }
  return false
}

function callableUsesSendReply(
  fn: (...args: unknown[]) => unknown,
  seen = new Set<(...args: unknown[]) => unknown>(),
): boolean {
  if (sendReplyCallables.has(fn)) return true
  if (seen.has(fn)) return false
  seen.add(fn)
  const meta = callableAstMap.get(fn)
  return meta ? astUsesSendReply(meta.body, meta.env, seen) : false
}

function wrapProtoCall(proto: object, target: unknown, key: string, budget: Budget): (...args: unknown[]) => unknown {
  const fn = (proto as Record<string, (...a: unknown[]) => unknown>)[key]!
  return (...args: unknown[]) => {
    step(budget)
    const res = fn.apply(target, args)
    if (typeof res === "string") checkStrLen(res.length)
    else if (Array.isArray(res)) checkArrLen(res.length)
    return res
  }
}

function readMember(target: unknown, key: string, budget: Budget): unknown {
  assertSafeKey(key)
  if (target === null || target === undefined) throw new GenUiRuntimeError(`Cannot read property "${key}" of ${String(target)}`)
  if (Array.isArray(target)) {
    if (key === "length") return target.length
    if (SAFE_ARRAY_METHODS.has(key)) {
      if (key === "sort") return (cmp?: (a: unknown, b: unknown) => number) => { step(budget); return [...target].sort(cmp) }
      if (key === "reverse") return () => { step(budget); return [...target].reverse() }
      if (key === "join") return (sep?: unknown) => safeArrayJoin(target, sep, budget)
      if (key === "flat") return (depth?: unknown) => safeArrayFlat(target, depth, budget)
      if (key === "flatMap") return (cb: unknown) => safeArrayFlatMap(target, cb, budget)
      if (key === "concat") return (...args: unknown[]) => safeArrayConcat(target, args, budget)
      return wrapProtoCall(Array.prototype, target, key, budget)
    }
    const idx = Number(key)
    return Number.isInteger(idx) && idx >= 0 && idx < target.length ? target[idx] : undefined
  }
  if (typeof target === "string") {
    if (key === "length") return target.length
    if (SAFE_STRING_METHODS.has(key)) {
      if (key === "replace" || key === "replaceAll") return (s: unknown, r: unknown) => safeStringReplace(target, s, r, key === "replaceAll", budget)
      if (key === "repeat") {
        return (count: unknown) => {
          step(budget)
          const n = Math.floor(Number(count) || 0)
          if (n < 0 || !Number.isFinite(n) || target.length * n > MAX_STRING_OUTPUT) {
            throw new GenUiRuntimeError(`String.repeat output exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`)
          }
          return target.repeat(n)
        }
      }
      if (key === "padStart" || key === "padEnd") {
        return (maxLen: unknown, fill?: unknown) => {
          step(budget)
          const len = Number(maxLen) || 0
          if (len > MAX_STRING_OUTPUT) throw new GenUiRuntimeError(`String.${key} length exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`)
          const pad = fill === undefined ? undefined : safeToString(fill, budget)
          return key === "padStart" ? target.padStart(len, pad) : target.padEnd(len, pad)
        }
      }
      return wrapProtoCall(String.prototype, target, key, budget)
    }
    const idx = Number(key)
    return Number.isInteger(idx) && idx >= 0 && idx < target.length ? target[idx] : undefined
  }
  if (typeof target === "number" && SAFE_NUMBER_METHODS.has(key)) return wrapProtoCall(Number.prototype, target, key, budget)
  return (typeof target === "object" || typeof target === "function") && Object.prototype.hasOwnProperty.call(target, key)
    ? (target as Record<string, unknown>)[key]
    : undefined
}

function evalList(nodes: Array<AstNode | null>, ctx: EvalCtx): unknown[] {
  const out: unknown[] = []
  for (const el of nodes) {
    if (!el) out.push(undefined)
    else if (el.type === "SpreadElement") out.push(...toBoundedList(evalExpr(el.argument as AstNode, ctx), ctx.budget))
    else out.push(evalExpr(el, ctx))
    checkArrLen(out.length)
  }
  return out
}

function evalBlock(stmts: AstNode[], ctx: EvalCtx): unknown {
  for (const stmt of stmts) {
    const res = evalStmt(stmt, ctx)
    if (res instanceof ReturnSignal) return res
  }
  return undefined
}

function evalStmt(stmt: AstNode, ctx: EvalCtx): unknown {
  step(ctx.budget)
  switch (stmt.type) {
    case "EmptyStatement": return undefined
    case "BlockStatement": return evalBlock(stmt.body as AstNode[], withEnv(ctx, createEnv(ctx.env)))
    case "VariableDeclaration":
      for (const decl of stmt.declarations as AstNode[]) {
        bindPattern(decl.id as AstNode, decl.init ? evalExpr(decl.init as AstNode, ctx) : undefined, ctx)
      }
      return undefined
    case "FunctionDeclaration":
      if ((stmt.id as AstNode)?.name) ctx.env.values.set(String((stmt.id as AstNode).name), createCallable(stmt, ctx.env, ctx.budgetRef))
      return undefined
    case "ExpressionStatement": evalExpr(stmt.expression as AstNode, ctx); return undefined
    case "ReturnStatement": return new ReturnSignal(stmt.argument ? evalExpr(stmt.argument as AstNode, ctx) : undefined)
    case "IfStatement":
      return evalExpr(stmt.test as AstNode, ctx)
        ? evalStmt(stmt.consequent as AstNode, ctx)
        : stmt.alternate ? evalStmt(stmt.alternate as AstNode, ctx) : undefined
    default:
      throw new GenUiRuntimeError(`Unsupported statement: ${stmt.type} (use .map()/.filter()/.reduce() and useState instead of loops/mutations)`)
  }
}

function evalExpr(node: AstNode, ctx: EvalCtx): unknown {
  step(ctx.budget)
  switch (node.type) {
    case "Literal":
      if (node.regex || node.bigint || typeof node.value === "bigint" || node.value instanceof RegExp) {
        throw new GenUiRuntimeError(`Disallowed ${node.regex || node.value instanceof RegExp ? "RegExp" : "BigInt"} literal`)
      }
      return node.value
    case "Identifier": return envGet(ctx.env, String(node.name))
    case "TemplateLiteral": {
      const quasis = node.quasis as AstNode[], exprs = node.expressions as AstNode[]
      let out = ""
      for (let i = 0; i < quasis.length; i += 1) {
        out += String(((quasis[i]!.value as { cooked?: string }).cooked) ?? "")
        if (i < exprs.length) {
          const val = evalExpr(exprs[i]!, ctx)
          out += val === null || val === undefined ? "" : safeToString(val, ctx.budget)
        }
        checkStrLen(out.length)
      }
      return out
    }
    case "ArrayExpression": return evalList(node.elements as Array<AstNode | null>, ctx)
    case "ObjectExpression": {
      const out: Record<string, unknown> = {}
      for (const prop of node.properties as AstNode[]) {
        if (prop.type === "SpreadElement") assignSafeProps(out, evalExpr(prop.argument as AstNode, ctx))
        else {
          const kNode = prop.key as AstNode
          const key = prop.computed ? assertSafeKey(evalExpr(kNode, ctx) as PropertyKey) : assertSafeKey(kNode.type === "Identifier" ? String(kNode.name) : String(kNode.value))
          out[key] = evalExpr(prop.value as AstNode, ctx)
        }
      }
      return out
    }
    case "UnaryExpression": {
      const fn = UNARY_OPS[String(node.operator)]
      if (!fn) throw new GenUiRuntimeError(`Unsupported unary operator: ${String(node.operator)}`)
      return fn(evalExpr(node.argument as AstNode, ctx))
    }
    case "BinaryExpression": {
      const op = String(node.operator), l = evalExpr(node.left as AstNode, ctx), r = evalExpr(node.right as AstNode, ctx)
      if (op === "+") {
        if (typeof l === "string" || typeof r === "string" || (typeof l === "object" && l !== null) || (typeof r === "object" && r !== null)) {
          const out = safeToString(l, ctx.budget) + safeToString(r, ctx.budget)
          checkStrLen(out.length)
          return out
        }
        return (l as number) + (r as number)
      }
      const fn = BINARY_OPS[op]
      if (!fn) throw new GenUiRuntimeError(`Unsupported binary operator: ${op}`)
      return fn(l, r)
    }
    case "LogicalExpression": {
      const op = String(node.operator), l = evalExpr(node.left as AstNode, ctx)
      if (op === "&&") return l ? evalExpr(node.right as AstNode, ctx) : l
      if (op === "||") return l ? l : evalExpr(node.right as AstNode, ctx)
      if (op === "??") return l !== null && l !== undefined ? l : evalExpr(node.right as AstNode, ctx)
      throw new GenUiRuntimeError(`Unsupported logical operator: ${op}`)
    }
    case "ConditionalExpression":
      return evalExpr(node.test as AstNode, ctx) ? evalExpr(node.consequent as AstNode, ctx) : evalExpr(node.alternate as AstNode, ctx)
    case "ChainExpression": {
      const res = evalExpr(node.expression as AstNode, ctx)
      return res === CHAIN_SHORT_CIRCUIT ? undefined : res
    }
    case "MemberExpression": {
      const obj = evalExpr(node.object as AstNode, ctx)
      if (obj === CHAIN_SHORT_CIRCUIT || ((obj === null || obj === undefined) && node.optional)) return CHAIN_SHORT_CIRCUIT
      const pNode = node.property as AstNode
      return readMember(obj, node.computed ? assertSafeKey(evalExpr(pNode, ctx) as PropertyKey) : assertSafeKey(String(pNode.name)), ctx.budget)
    }
    case "CallExpression": {
      const callee = evalExpr(node.callee as AstNode, ctx)
      if (callee === CHAIN_SHORT_CIRCUIT || ((callee === null || callee === undefined) && node.optional)) return CHAIN_SHORT_CIRCUIT
      if (typeof callee !== "function") throw new GenUiRuntimeError("Attempted to call a non-function value")
      return (callee as (...a: unknown[]) => unknown)(...evalList(node.arguments as AstNode[], ctx))
    }
    case "NewExpression": {
      const callee = evalExpr(node.callee as AstNode, ctx)
      const intlObj = envGet(ctx.env, "Intl") as { NumberFormat?: unknown } | undefined
      if (callee !== intlObj?.NumberFormat && callee !== envGet(ctx.env, "Set")) {
        throw new GenUiRuntimeError("`new` is only permitted for Set and Intl.NumberFormat")
      }
      return (callee as (...a: unknown[]) => unknown)(...(node.arguments as AstNode[]).map((a) => evalExpr(a, ctx)))
    }
    case "ArrowFunctionExpression": return createCallable(node, ctx.env, ctx.budgetRef)
    case "JSXElement": {
      const opening = node.openingElement as AstNode, tag = jsxTagName(opening.name as AstNode)
      const props: Record<string, unknown> = {}
      for (const attr of (opening.attributes as AstNode[]) ?? []) {
        if (attr.type === "JSXSpreadAttribute") assignSafeProps(props, evalExpr(attr.argument as AstNode, ctx))
        else if (attr.type === "JSXAttribute") {
          const attrName = assertSafeKey(String((attr.name as AstNode).name)), attrVal = attr.value as AstNode | null
          props[attrName] = !attrVal ? true : attrVal.type === "Literal" ? attrVal.value : attrVal.type === "JSXExpressionContainer" ? evalExpr(attrVal.expression as AstNode, ctx) : undefined
        }
      }
      const children = evalJsxChildren((node.children as AstNode[]) ?? [], ctx)
      if (!KNOWN_GENUI_TAGS.has(tag)) {
        const localFn = envGet(ctx.env, tag)
        if (typeof localFn === "function") {
          const childProp = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
          return (localFn as (p: Record<string, unknown>) => unknown)(childProp !== undefined ? { ...props, children: childProp } : props)
        }
      }
      return { [GENUI_ELEMENT_SYMBOL]: true, tag, props, children } satisfies GenUiElementNode
    }
    case "JSXFragment":
      return { [GENUI_ELEMENT_SYMBOL]: true, tag: "Fragment", props: {}, children: evalJsxChildren((node.children as AstNode[]) ?? [], ctx) } satisfies GenUiElementNode
    default:
      throw new GenUiRuntimeError(`Unsupported expression: ${node.type}`)
  }
}

function evalJsxChildren(nodes: AstNode[], ctx: EvalCtx): unknown[] {
  const out: unknown[] = []
  for (const child of nodes) {
    if (child.type === "JSXText") { const t = normalizeJsxText(String(child.value ?? "")); if (t) out.push(t) }
    else if (child.type === "JSXExpressionContainer") {
      const expr = child.expression as AstNode
      if (expr.type !== "JSXEmptyExpression") out.push(evalExpr(expr, ctx))
    } else out.push(evalExpr(child, ctx))
  }
  return out
}

function wrapEventHandlers(node: unknown, ctx: EvalCtx, nodes: { count: number }, onEventError: (err: Error) => void): unknown {
  step(ctx.budget)
  nodes.count += 1
  if (nodes.count > MAX_RENDER_NODES) throw new GenUiRuntimeError(`Rendered node count exceeds ${MAX_RENDER_NODES.toLocaleString()}`)
  if (Array.isArray(node)) return node.map((item) => wrapEventHandlers(item, ctx, nodes, onEventError))
  if (!isGenUiElement(node)) return node
  const wrappedProps: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node.props)) {
    const allowSendReply = node.tag === "Button" && k === "onClick"
    wrappedProps[k] = typeof v === "function" && /^on[A-Z]/.test(k)
      ? (...args: unknown[]) => {
          const prev = ctx.budgetRef.current
          ctx.budgetRef.current = { steps: 0, maxSteps: ctx.budget.maxSteps, depth: 0, maxDepth: ctx.budget.maxDepth, inUserEvent: true, allowSendReply }
          try { return (v as (...a: unknown[]) => unknown)(...args) }
          catch (err) { onEventError(err instanceof Error ? err : new Error(String(err))); return undefined }
          finally { ctx.budgetRef.current = prev }
        }
      : v
  }
  const sendReplyButton = node.tag === "Button"
    && typeof node.props.onClick === "function"
    && callableUsesSendReply(node.props.onClick as (...args: unknown[]) => unknown)
  return {
    [GENUI_ELEMENT_SYMBOL]: true,
    tag: node.tag,
    props: wrappedProps,
    children: node.children.map((c) => wrapEventHandlers(c, ctx, nodes, onEventError)),
    ...(sendReplyButton ? { sendReplyButton: true } : {}),
  } satisfies GenUiElementNode
}

export function evaluateGenUiProgram(
  program: ParsedGenUiProgram,
  state: SurfaceState,
  capabilities: GenUiHostCapabilities,
  options?: { maxSteps?: number; maxDepth?: number; onEventError?: (err: Error) => void },
): unknown {
  const renderBudget: Budget = {
    steps: 0, maxSteps: options?.maxSteps ?? DEFAULT_MAX_STEPS,
    depth: 0, maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
    inUserEvent: false, allowSendReply: false,
  }
  const budgetRef = { current: renderBudget }
  const ctx: EvalCtx = { env: createEnv(createSafeBuiltins(capabilities, budgetRef)), budget: renderBudget, budgetRef }

  for (const stmt of program.statements) if (stmt.type === "FunctionDeclaration") evalStmt(stmt, ctx)
  for (const stmt of program.statements) {
    if (stmt.type === "FunctionDeclaration") continue
    const stateDecl = program.stateDecls.get(stmt)
    if (!stateDecl) { evalStmt(stmt, ctx); continue }
    const currentValue = state.values.has(stateDecl.stateName)
      ? state.get(stateDecl.stateName)
      : (() => {
          const rawInit = stateDecl.initExpr ? evalExpr(stateDecl.initExpr, ctx) : undefined
          return state.init(stateDecl.stateName, typeof rawInit === "function" ? (rawInit as () => unknown)() : rawInit)
        })()
    ctx.env.values.set(stateDecl.stateName, currentValue)
    if (stateDecl.setterName) {
      const key = stateDecl.stateName
      ctx.env.values.set(stateDecl.setterName, (next: unknown) => {
        if (!budgetRef.current.inUserEvent) throw new GenUiRuntimeError(`State setter "${stateDecl.setterName}" can only be called from user event handlers`)
        state.set(key, next)
      })
    }
  }
  return wrapEventHandlers(evalExpr(program.rootExpr, ctx), ctx, { count: 0 }, options?.onEventError ?? (() => {}))
}
