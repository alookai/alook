import { KNOWN_GENUI_TAGS, jsxTagName, type AstNode, type ParsedGenUiProgram } from "@alook/shared/genui-parser"
import type { SurfaceState } from "./state"

export const DEFAULT_MAX_STEPS = 50_000
export const DEFAULT_MAX_DEPTH = 32
export const MAX_STRING_OUTPUT = 65_536
export const MAX_ARRAY_OUTPUT = 10_000
export const MAX_FLAT_DEPTH = 8
export const MAX_SET_SIZE = 1_000

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"])
const SAFE_ARRAY_METHODS = new Set([
  "map", "filter", "reduce", "reduceRight", "find", "findIndex", "some", "every",
  "includes", "indexOf", "lastIndexOf", "slice", "concat", "join", "flat", "flatMap",
  "at", "toReversed", "toSorted", "sort", "reverse",
])
const SAFE_STRING_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "slice", "substring",
  "split", "replace", "replaceAll", "includes", "startsWith", "endsWith", "indexOf",
  "lastIndexOf", "padStart", "padEnd", "repeat", "charAt", "at",
])
const SAFE_NUMBER_METHODS = new Set(["toFixed", "toLocaleString", "toPrecision", "toString"])

export interface GenUiElementNode {
  readonly $$genui: true
  readonly tag: string
  readonly props: Record<string, unknown>
  readonly children: unknown[]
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
  readonly $$genuiSet: true
  readonly size: number
  has: (v: unknown) => boolean
  values: () => unknown[]
  toArray: () => unknown[]
}

interface Env { values: Map<string, unknown>; parent: Env | null }
interface Budget { steps: number; maxSteps: number; depth: number; maxDepth: number; inUserEvent: boolean }
class ReturnSignal { constructor(readonly value: unknown) {} }

const createEnv = (parent: Env | null): Env => ({ values: new Map(), parent })
const isSafeSet = (v: unknown): v is SafeSetWrapper => typeof v === "object" && v !== null && (v as { $$genuiSet?: unknown }).$$genuiSet === true
export const isGenUiElement = (v: unknown): v is GenUiElementNode => typeof v === "object" && v !== null && (v as { $$genui?: unknown }).$$genui === true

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

function assertStringLimit(str: string): string {
  if (str.length > MAX_STRING_OUTPUT) throw new GenUiRuntimeError(`String output exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`)
  return str
}

function assertArrayLimit<T>(arr: T[]): T[] {
  if (arr.length > MAX_ARRAY_OUTPUT) throw new GenUiRuntimeError(`Array size exceeds ${MAX_ARRAY_OUTPUT.toLocaleString()} elements`)
  return arr
}

function safeEntries(value: unknown): Array<[string, unknown]> {
  if (!value || typeof value !== "object") return []
  return Object.entries(value as Record<string, unknown>).filter(([k]) => !FORBIDDEN_KEYS.has(k))
}

function assignSafeProps(target: Record<string, unknown>, source: unknown, exclude?: Set<string>): void {
  for (const [k, v] of safeEntries(source)) {
    if (!exclude?.has(k)) target[k] = v
  }
}

function sanitizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return assertArrayLimit(value.map(sanitizeJson))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of safeEntries(value)) out[k] = sanitizeJson(v)
    return out
  }
  return value
}

function step(budget: Budget): void {
  budget.steps += 1
  if (budget.steps > budget.maxSteps) {
    throw new GenUiRuntimeError(`Execution step limit exceeded (${budget.maxSteps.toLocaleString()} steps)`)
  }
}

function createSafeSet(iterable?: unknown): SafeSetWrapper {
  const items = new Set<unknown>()
  const source = Array.isArray(iterable)
    ? iterable
    : isSafeSet(iterable)
      ? iterable.toArray()
      : typeof iterable === "string"
        ? Array.from(iterable)
        : []
  for (const item of source) {
    items.add(item)
    if (items.size > MAX_SET_SIZE) throw new GenUiRuntimeError(`Set size exceeds ${MAX_SET_SIZE.toLocaleString()} entries`)
  }
  return Object.freeze({
    $$genuiSet: true as const,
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

const spreadValues = (v: unknown): unknown[] => (Array.isArray(v) ? v : isSafeSet(v) ? v.toArray() : [])

const UNARY_OPS: Record<string, (a: unknown) => unknown> = {
  "!": (a) => !a,
  "-": (a) => -(a as number),
  "+": (a) => +(a as number),
  "~": (a) => ~(a as number),
  typeof: (a) => typeof a,
  void: () => undefined,
}

const BINARY_OPS: Record<string, (l: unknown, r: unknown) => unknown> = {
  "+": (l, r) => {
    const res = (l as number) + (r as number)
    return typeof res === "string" ? assertStringLimit(res) : res
  },
  "-": (l, r) => (l as number) - (r as number),
  "*": (l, r) => (l as number) * (r as number),
  "/": (l, r) => (l as number) / (r as number),
  "%": (l, r) => (l as number) % (r as number),
  "**": (l, r) => (l as number) ** (r as number),
  "===": (l, r) => l === r,
  "!==": (l, r) => l !== r,
  "==": (l, r) => l == r,
  "!=": (l, r) => l != r,
  "<": (l, r) => (l as number) < (r as number),
  "<=": (l, r) => (l as number) <= (r as number),
  ">": (l, r) => (l as number) > (r as number),
  ">=": (l, r) => (l as number) >= (r as number),
  in: (l, r) => r !== null && typeof r === "object" && Object.prototype.hasOwnProperty.call(r, assertSafeKey(l as PropertyKey)),
}

function createSafeBuiltins(capabilities: GenUiHostCapabilities, budgetRef: { current: Budget }): Env {
  const root = createEnv(null)
  const gate = <T extends unknown[]>(name: string, fn: (...args: T) => void) => (...args: T) => {
    if (!budgetRef.current.inUserEvent) {
      throw new GenUiRuntimeError(`alook.${name}() can only be called from user event handlers`)
    }
    fn(...args)
  }

  const SafeArray = Object.assign(
    (...args: unknown[]) => {
      if (args.length === 1 && typeof args[0] === "number") {
        const len = Math.floor(args[0])
        if (!Number.isFinite(len) || len < 0 || len > MAX_ARRAY_OUTPUT) {
          throw new GenUiRuntimeError(`Array length must be 0..${MAX_ARRAY_OUTPUT.toLocaleString()}`)
        }
        return new Array(len).fill(undefined)
      }
      return assertArrayLimit([...args])
    },
    {
      isArray: Array.isArray,
      from: (input: unknown, mapFn?: (v: unknown, i: number) => unknown) => {
        if (isSafeSet(input)) {
          const items = input.toArray()
          return mapFn ? items.map(mapFn) : items
        }
        if (typeof input === "object" && input !== null && "length" in input) {
          const len = Math.max(0, Math.floor(Number((input as { length: unknown }).length) || 0))
          if (len > MAX_ARRAY_OUTPUT) throw new GenUiRuntimeError(`Array.from length exceeds ${MAX_ARRAY_OUTPUT.toLocaleString()}`)
          const out: unknown[] = []
          for (let i = 0; i < len; i += 1) {
            step(budgetRef.current)
            const item = (input as Record<number, unknown>)[i]
            out.push(mapFn ? mapFn(item, i) : item)
          }
          return out
        }
        const arr = assertArrayLimit(Array.isArray(input) ? input : [])
        return mapFn ? arr.map(mapFn) : [...arr]
      },
    },
  )

  const entries: Array<[string, unknown]> = [
    ["undefined", undefined],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["Math", Object.freeze({
      abs: Math.abs, ceil: Math.ceil, floor: Math.floor, round: Math.round,
      max: Math.max, min: Math.min, pow: Math.pow, sqrt: Math.sqrt,
      trunc: Math.trunc, sign: Math.sign, log: Math.log, log10: Math.log10,
      sin: Math.sin, cos: Math.cos, PI: Math.PI, E: Math.E,
    })],
    ["Number", Object.assign((v: unknown) => Number(v), {
      isFinite: Number.isFinite, isNaN: Number.isNaN, isInteger: Number.isInteger,
      parseFloat: Number.parseFloat, parseInt: Number.parseInt,
    })],
    ["String", (v: unknown) => assertStringLimit(String(v))],
    ["Boolean", (v: unknown) => Boolean(v)],
    ["Array", SafeArray],
    ["Set", createSafeSet],
    ["Object", Object.freeze({
      keys: (o: unknown) => safeEntries(o).map(([k]) => k),
      values: (o: unknown) => safeEntries(o).map(([, v]) => v),
      entries: safeEntries,
      fromEntries: (pairs: unknown) => {
        const out: Record<string, unknown> = {}
        if (Array.isArray(pairs)) {
          for (const p of assertArrayLimit(pairs)) {
            if (Array.isArray(p) && p.length >= 2) out[assertSafeKey(p[0])] = p[1]
          }
        }
        return out
      },
    })],
    ["JSON", Object.freeze({
      stringify: (v: unknown, _r?: unknown, space?: string | number) => assertStringLimit(JSON.stringify(v, null, space) ?? ""),
      parse: (raw: unknown) => sanitizeJson(JSON.parse(assertStringLimit(String(raw)))),
    })],
    ["Intl", Object.freeze({
      NumberFormat: (locales?: string | string[], opts?: Intl.NumberFormatOptions) => {
        const nf = new Intl.NumberFormat(locales, opts)
        return Object.freeze({ format: (n: number) => nf.format(n) })
      },
    })],
    ["parseInt", parseInt],
    ["parseFloat", parseFloat],
    ["isNaN", Number.isNaN],
    ["isFinite", Number.isFinite],
    ["encodeURIComponent", (v: unknown) => assertStringLimit(encodeURIComponent(String(v)))],
    ["decodeURIComponent", (v: unknown) => assertStringLimit(decodeURIComponent(String(v)))],
    ["alook", Object.freeze({
      sendReply: gate("sendReply", (text: unknown) => capabilities.sendReply(String(text ?? ""))),
      copy: gate("copy", (text: unknown) => capabilities.copy(String(text ?? ""))),
      toast: gate("toast", (message: unknown, tone?: unknown) => {
        capabilities.toast(String(message ?? ""), tone === "success" || tone === "warning" || tone === "error" ? tone : "info")
      }),
    })],
  ]
  for (const [k, v] of entries) root.values.set(k, v)
  return root
}

function bindPattern(pattern: AstNode, value: unknown, env: Env, budget: Budget, budgetRef: { current: Budget }): void {
  step(budget)
  if (pattern.type === "Identifier") {
    env.values.set(String(pattern.name), value)
    return
  }
  if (pattern.type === "AssignmentPattern") {
    const resolved = value === undefined ? evalExpr(pattern.right as AstNode, env, budget, budgetRef) : value
    bindPattern(pattern.left as AstNode, resolved, env, budget, budgetRef)
    return
  }
  if (pattern.type === "ArrayPattern") {
    const arr = Array.isArray(value) ? value : []
    const els = (pattern.elements as Array<AstNode | null>) ?? []
    for (let i = 0; i < els.length; i += 1) {
      const el = els[i]
      if (!el) continue
      if (el.type === "RestElement") {
        bindPattern(el.argument as AstNode, arr.slice(i), env, budget, budgetRef)
        break
      }
      bindPattern(el, arr[i], env, budget, budgetRef)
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
        bindPattern(prop.argument as AstNode, rest, env, budget, budgetRef)
        break
      }
      const key = prop.computed
        ? assertSafeKey(evalExpr(prop.key as AstNode, env, budget, budgetRef) as PropertyKey)
        : assertSafeKey(((prop.key as AstNode).name ?? (prop.key as AstNode).value) as string)
      consumed.add(key)
      bindPattern(prop.value as AstNode, Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined, env, budget, budgetRef)
    }
    return
  }
  throw new GenUiRuntimeError(`Unsupported destructuring pattern: ${pattern.type}`)
}

function createCallable(fnNode: AstNode, closureEnv: Env, budgetRef: { current: Budget }): (...args: unknown[]) => unknown {
  const params = (fnNode.params as AstNode[]) ?? []
  const body = fnNode.body as AstNode
  return (...args: unknown[]): unknown => {
    const budget = budgetRef.current
    if (budget.depth >= budget.maxDepth) throw new GenUiRuntimeError(`Maximum call depth exceeded (${budget.maxDepth})`)
    budget.depth += 1
    try {
      const localEnv = createEnv(closureEnv)
      for (let i = 0; i < params.length; i += 1) {
        const p = params[i]!
        if (p.type === "RestElement") {
          bindPattern(p.argument as AstNode, args.slice(i), localEnv, budget, budgetRef)
          break
        }
        bindPattern(p, args[i], localEnv, budget, budgetRef)
      }
      if (body.type === "BlockStatement") {
        const res = evalBlock(body.body as AstNode[], localEnv, budget, budgetRef)
        return res instanceof ReturnSignal ? res.value : undefined
      }
      return evalExpr(body, localEnv, budget, budgetRef)
    } finally {
      budget.depth -= 1
    }
  }
}

function wrapProtoCall(
  proto: object,
  target: unknown,
  key: string,
  budget: Budget,
): (...args: unknown[]) => unknown {
  const fn = (proto as Record<string, (...a: unknown[]) => unknown>)[key]!
  return (...args: unknown[]) => {
    step(budget)
    const res = fn.apply(target, args)
    if (typeof res === "string") return assertStringLimit(res)
    if (Array.isArray(res)) return assertArrayLimit(res)
    return res
  }
}

function readMember(target: unknown, key: string, budget: Budget): unknown {
  assertSafeKey(key)
  if (target === null || target === undefined) {
    throw new GenUiRuntimeError(`Cannot read property "${key}" of ${String(target)}`)
  }
  if (Array.isArray(target)) {
    if (key === "length") return target.length
    if (SAFE_ARRAY_METHODS.has(key)) {
      if (key === "sort") return (cmp?: (a: unknown, b: unknown) => number) => { step(budget); return [...target].sort(cmp) }
      if (key === "reverse") return () => { step(budget); return [...target].reverse() }
      if (key === "join") return (sep?: unknown) => { step(budget); return assertStringLimit(target.join(sep === undefined ? "," : String(sep))) }
      if (key === "flat") return (depth = 1) => { step(budget); return assertArrayLimit(target.flat(Math.max(0, Math.min(MAX_FLAT_DEPTH, Number(depth) || 0)))) }
      return wrapProtoCall(Array.prototype, target, key, budget)
    }
    const idx = Number(key)
    return Number.isInteger(idx) && idx >= 0 && idx < target.length ? target[idx] : undefined
  }
  if (typeof target === "string") {
    if (key === "length") return target.length
    if (SAFE_STRING_METHODS.has(key)) {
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
          if (len > MAX_STRING_OUTPUT) {
            throw new GenUiRuntimeError(`String.${key} length exceeds ${MAX_STRING_OUTPUT.toLocaleString()} characters`)
          }
          const pad = fill === undefined ? undefined : String(fill)
          return key === "padStart" ? target.padStart(len, pad) : target.padEnd(len, pad)
        }
      }
      return wrapProtoCall(String.prototype, target, key, budget)
    }
    const idx = Number(key)
    return Number.isInteger(idx) && idx >= 0 && idx < target.length ? target[idx] : undefined
  }
  if (typeof target === "number" && SAFE_NUMBER_METHODS.has(key)) {
    return wrapProtoCall(Number.prototype, target, key, budget)
  }
  return (typeof target === "object" || typeof target === "function") && Object.prototype.hasOwnProperty.call(target, key)
    ? (target as Record<string, unknown>)[key]
    : undefined
}

function evalList(nodes: Array<AstNode | null>, env: Env, budget: Budget, budgetRef: { current: Budget }): unknown[] {
  const out: unknown[] = []
  for (const el of nodes) {
    if (!el) out.push(undefined)
    else if (el.type === "SpreadElement") out.push(...spreadValues(evalExpr(el.argument as AstNode, env, budget, budgetRef)))
    else out.push(evalExpr(el, env, budget, budgetRef))
    assertArrayLimit(out)
  }
  return out
}

function evalBlock(stmts: AstNode[], env: Env, budget: Budget, budgetRef: { current: Budget }): unknown {
  for (const stmt of stmts) {
    const res = evalStmt(stmt, env, budget, budgetRef)
    if (res instanceof ReturnSignal) return res
  }
  return undefined
}

function evalStmt(stmt: AstNode, env: Env, budget: Budget, budgetRef: { current: Budget }): unknown {
  step(budget)
  switch (stmt.type) {
    case "EmptyStatement": return undefined
    case "BlockStatement": return evalBlock(stmt.body as AstNode[], createEnv(env), budget, budgetRef)
    case "VariableDeclaration":
      for (const decl of stmt.declarations as AstNode[]) {
        bindPattern(decl.id as AstNode, decl.init ? evalExpr(decl.init as AstNode, env, budget, budgetRef) : undefined, env, budget, budgetRef)
      }
      return undefined
    case "FunctionDeclaration":
      if ((stmt.id as AstNode)?.name) env.values.set(String((stmt.id as AstNode).name), createCallable(stmt, env, budgetRef))
      return undefined
    case "ExpressionStatement": evalExpr(stmt.expression as AstNode, env, budget, budgetRef); return undefined
    case "ReturnStatement": return new ReturnSignal(stmt.argument ? evalExpr(stmt.argument as AstNode, env, budget, budgetRef) : undefined)
    case "IfStatement":
      if (evalExpr(stmt.test as AstNode, env, budget, budgetRef)) return evalStmt(stmt.consequent as AstNode, env, budget, budgetRef)
      return stmt.alternate ? evalStmt(stmt.alternate as AstNode, env, budget, budgetRef) : undefined
    default:
      throw new GenUiRuntimeError(`Unsupported statement: ${stmt.type} (use .map()/.filter()/.reduce() and useState instead of loops/mutations)`)
  }
}

function evalExpr(node: AstNode, env: Env, budget: Budget, budgetRef: { current: Budget }): unknown {
  step(budget)
  switch (node.type) {
    case "Literal": return node.value
    case "Identifier": return envGet(env, String(node.name))
    case "TemplateLiteral": {
      const quasis = node.quasis as AstNode[]
      const exprs = node.expressions as AstNode[]
      let out = ""
      for (let i = 0; i < quasis.length; i += 1) {
        out += String(((quasis[i]!.value as { cooked?: string }).cooked) ?? "")
        if (i < exprs.length) out += String(evalExpr(exprs[i]!, env, budget, budgetRef) ?? "")
        assertStringLimit(out)
      }
      return out
    }
    case "ArrayExpression":
      return evalList(node.elements as Array<AstNode | null>, env, budget, budgetRef)
    case "ObjectExpression": {
      const out: Record<string, unknown> = {}
      for (const prop of node.properties as AstNode[]) {
        if (prop.type === "SpreadElement") {
          assignSafeProps(out, evalExpr(prop.argument as AstNode, env, budget, budgetRef))
        } else {
          const kNode = prop.key as AstNode
          const key = prop.computed
            ? assertSafeKey(evalExpr(kNode, env, budget, budgetRef) as PropertyKey)
            : assertSafeKey(kNode.type === "Identifier" ? String(kNode.name) : String(kNode.value))
          out[key] = evalExpr(prop.value as AstNode, env, budget, budgetRef)
        }
      }
      return out
    }
    case "UnaryExpression": {
      const fn = UNARY_OPS[String(node.operator)]
      if (!fn) throw new GenUiRuntimeError(`Unsupported unary operator: ${String(node.operator)}`)
      return fn(evalExpr(node.argument as AstNode, env, budget, budgetRef))
    }
    case "BinaryExpression": {
      const fn = BINARY_OPS[String(node.operator)]
      if (!fn) throw new GenUiRuntimeError(`Unsupported binary operator: ${String(node.operator)}`)
      return fn(evalExpr(node.left as AstNode, env, budget, budgetRef), evalExpr(node.right as AstNode, env, budget, budgetRef))
    }
    case "LogicalExpression": {
      const op = String(node.operator)
      const l = evalExpr(node.left as AstNode, env, budget, budgetRef)
      if (op === "&&") return l ? evalExpr(node.right as AstNode, env, budget, budgetRef) : l
      if (op === "||") return l ? l : evalExpr(node.right as AstNode, env, budget, budgetRef)
      if (op === "??") return l !== null && l !== undefined ? l : evalExpr(node.right as AstNode, env, budget, budgetRef)
      throw new GenUiRuntimeError(`Unsupported logical operator: ${op}`)
    }
    case "ConditionalExpression":
      return evalExpr(node.test as AstNode, env, budget, budgetRef)
        ? evalExpr(node.consequent as AstNode, env, budget, budgetRef)
        : evalExpr(node.alternate as AstNode, env, budget, budgetRef)
    case "ChainExpression": return evalExpr(node.expression as AstNode, env, budget, budgetRef)
    case "MemberExpression": {
      const obj = evalExpr(node.object as AstNode, env, budget, budgetRef)
      if ((obj === null || obj === undefined) && node.optional) return undefined
      const pNode = node.property as AstNode
      const key = node.computed
        ? assertSafeKey(evalExpr(pNode, env, budget, budgetRef) as PropertyKey)
        : assertSafeKey(String(pNode.name))
      return readMember(obj, key, budget)
    }
    case "CallExpression": {
      const callee = evalExpr(node.callee as AstNode, env, budget, budgetRef)
      if ((callee === null || callee === undefined) && node.optional) return undefined
      if (typeof callee !== "function") throw new GenUiRuntimeError("Attempted to call a non-function value")
      return (callee as (...a: unknown[]) => unknown)(...evalList(node.arguments as AstNode[], env, budget, budgetRef))
    }
    case "NewExpression": {
      const callee = evalExpr(node.callee as AstNode, env, budget, budgetRef)
      const intlObj = envGet(env, "Intl") as { NumberFormat?: unknown } | undefined
      if (callee !== intlObj?.NumberFormat && callee !== envGet(env, "Set")) {
        throw new GenUiRuntimeError("`new` is only permitted for Set and Intl.NumberFormat")
      }
      return (callee as (...a: unknown[]) => unknown)(...(node.arguments as AstNode[]).map((a) => evalExpr(a, env, budget, budgetRef)))
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression": return createCallable(node, env, budgetRef)
    case "JSXElement": {
      const opening = node.openingElement as AstNode
      const tag = jsxTagName(opening.name as AstNode)
      const props: Record<string, unknown> = {}
      for (const attr of (opening.attributes as AstNode[]) ?? []) {
        if (attr.type === "JSXSpreadAttribute") {
          assignSafeProps(props, evalExpr(attr.argument as AstNode, env, budget, budgetRef))
        } else if (attr.type === "JSXAttribute") {
          const attrName = assertSafeKey(String((attr.name as AstNode).name))
          const attrVal = attr.value as AstNode | null
          props[attrName] = !attrVal
            ? true
            : attrVal.type === "Literal"
              ? attrVal.value
              : attrVal.type === "JSXExpressionContainer"
                ? evalExpr(attrVal.expression as AstNode, env, budget, budgetRef)
                : undefined
        }
      }
      const children = evalJsxChildren((node.children as AstNode[]) ?? [], env, budget, budgetRef)
      if (!KNOWN_GENUI_TAGS.has(tag)) {
        const localFn = envGet(env, tag)
        if (typeof localFn === "function") {
          const childProp = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
          return (localFn as (p: Record<string, unknown>) => unknown)(childProp !== undefined ? { ...props, children: childProp } : props)
        }
      }
      return { $$genui: true, tag, props, children } satisfies GenUiElementNode
    }
    case "JSXFragment":
      return { $$genui: true, tag: "Fragment", props: {}, children: evalJsxChildren((node.children as AstNode[]) ?? [], env, budget, budgetRef) } satisfies GenUiElementNode
    default:
      throw new GenUiRuntimeError(`Unsupported expression: ${node.type}`)
  }
}

function evalJsxChildren(nodes: AstNode[], env: Env, budget: Budget, budgetRef: { current: Budget }): unknown[] {
  const out: unknown[] = []
  for (const child of nodes) {
    if (child.type === "JSXText") {
      const text = normalizeJsxText(String(child.value ?? ""))
      if (text) out.push(text)
    } else if (child.type === "JSXExpressionContainer") {
      const expr = child.expression as AstNode
      if (expr.type !== "JSXEmptyExpression") out.push(evalExpr(expr, env, budget, budgetRef))
    } else {
      out.push(evalExpr(child, env, budget, budgetRef))
    }
  }
  return out
}

function wrapEventHandlers(node: unknown, budgetRef: { current: Budget }, maxSteps: number, maxDepth: number, onEventError: (err: Error) => void): unknown {
  if (Array.isArray(node)) return node.map((item) => wrapEventHandlers(item, budgetRef, maxSteps, maxDepth, onEventError))
  if (!isGenUiElement(node)) return node
  const wrappedProps: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node.props)) {
    wrappedProps[k] = typeof v === "function" && /^on[A-Z]/.test(k)
      ? (...args: unknown[]) => {
          const prev = budgetRef.current
          budgetRef.current = { steps: 0, maxSteps, depth: 0, maxDepth, inUserEvent: true }
          try {
            return (v as (...a: unknown[]) => unknown)(...args)
          } catch (err) {
            onEventError(err instanceof Error ? err : new Error(String(err)))
            return undefined
          } finally {
            budgetRef.current = prev
          }
        }
      : v
  }
  return {
    $$genui: true,
    tag: node.tag,
    props: wrappedProps,
    children: node.children.map((c) => wrapEventHandlers(c, budgetRef, maxSteps, maxDepth, onEventError)),
  } satisfies GenUiElementNode
}

export function evaluateGenUiProgram(
  program: ParsedGenUiProgram,
  state: SurfaceState,
  capabilities: GenUiHostCapabilities,
  options?: { maxSteps?: number; maxDepth?: number; onEventError?: (err: Error) => void },
): unknown {
  const maxSteps = options?.maxSteps ?? DEFAULT_MAX_STEPS
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH
  const onEventError = options?.onEventError ?? (() => {})
  const renderBudget: Budget = { steps: 0, maxSteps, depth: 0, maxDepth, inUserEvent: false }
  const budgetRef = { current: renderBudget }
  const localEnv = createEnv(createSafeBuiltins(capabilities, budgetRef))

  for (const stmt of program.statements) {
    if (stmt.type === "FunctionDeclaration") evalStmt(stmt, localEnv, renderBudget, budgetRef)
  }
  for (const stmt of program.statements) {
    if (stmt.type === "FunctionDeclaration") continue
    const stateDecl = program.stateDecls.get(stmt)
    if (stateDecl) {
      const currentValue = state.values.has(stateDecl.stateName)
        ? state.get(stateDecl.stateName)
        : (() => {
            const rawInit = stateDecl.initExpr ? evalExpr(stateDecl.initExpr, localEnv, renderBudget, budgetRef) : undefined
            return state.init(stateDecl.stateName, typeof rawInit === "function" ? (rawInit as () => unknown)() : rawInit)
          })()
      localEnv.values.set(stateDecl.stateName, currentValue)
      if (stateDecl.setterName) {
        const key = stateDecl.stateName
        localEnv.values.set(stateDecl.setterName, (next: unknown) => {
          if (!budgetRef.current.inUserEvent) {
            throw new GenUiRuntimeError(`State setter "${stateDecl.setterName}" can only be called from user event handlers`)
          }
          state.set(key, next)
        })
      }
    } else {
      evalStmt(stmt, localEnv, renderBudget, budgetRef)
    }
  }
  return wrapEventHandlers(evalExpr(program.rootExpr, localEnv, renderBudget, budgetRef), budgetRef, maxSteps, maxDepth, onEventError)
}
