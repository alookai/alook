import {
  fmtGenUiLoc,
  NON_NEG_INT_KEY_RE,
  SANDBOX_ALLOWLIST_HINT,
  validateGenUiSource,
  type AstNode,
  type ParsedGenUiProgram,
} from "./genui-parser"

export class GenUiRuntimeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "GenUiRuntimeError"
  }
}

export class GenUiSurfaceState {
  readonly values = new Map<string, unknown>()
  private readonly listeners = new Set<() => void>()
  mountCount = 0

  init(key: string, initialValue: unknown): unknown {
    if (!this.values.has(key)) this.values.set(key, initialValue)
    return this.values.get(key)
  }

  get(key: string): unknown {
    return this.values.get(key)
  }

  set(key: string, next: unknown): void {
    const prev = this.values.get(key)
    const resolved = typeof next === "function"
      ? (next as (current: unknown) => unknown)(prev)
      : next
    if (Object.is(prev, resolved) && this.values.has(key)) return
    this.values.set(key, resolved)
    for (const listener of this.listeners) listener()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}

export function nullMemberError(
  memberNode: AstNode,
  target: null | undefined,
  key: string,
  isDeclared: boolean,
): GenUiRuntimeError {
  const objNode = memberNode.object as AstNode
  const missingGlobal = target === undefined && objNode.type === "Identifier" && !isDeclared
    ? ` ("${String(objNode.name)}" is not defined or allowed in the GenUI sandbox)`
    : ""
  return new GenUiRuntimeError(
    `Cannot read property "${key}" of ${String(target)}${missingGlobal}${fmtGenUiLoc(memberNode)}`,
  )
}

export function memberCallError(
  callNode: AstNode,
  calleeNode: AstNode,
  obj: unknown,
  key: string,
  callee: unknown,
  builtinNames: ReadonlyMap<unknown, string>,
): GenUiRuntimeError {
  const loc = fmtGenUiLoc(callNode)
  if (callee === undefined) {
    const builtinName = builtinNames.get(obj)
    if (builtinName) {
      return new GenUiRuntimeError(
        `${builtinName}.${key}() is not allowed in the GenUI sandbox${loc}`,
      )
    }
    if (!NON_NEG_INT_KEY_RE.test(key)) {
      if (typeof obj === "string") {
        return new GenUiRuntimeError(`String.${key}() is not allowed in the GenUI sandbox${loc}`)
      }
      if (Array.isArray(obj)) {
        return new GenUiRuntimeError(`Array.${key}() is not allowed in the GenUI sandbox${loc}`)
      }
      if (typeof obj === "number") {
        return new GenUiRuntimeError(`Number.${key}() is not allowed in the GenUI sandbox${loc}`)
      }
    }
  }
  const objNode = calleeNode.object as AstNode
  const targetName = objNode.type === "Identifier" ? `${String(objNode.name)}.${key}` : key
  return new GenUiRuntimeError(`Attempted to call a non-function value "${targetName}"${loc}`)
}

export function directCallError(
  callNode: AstNode,
  calleeNode: AstNode,
  isDeclared: boolean,
): GenUiRuntimeError {
  const loc = fmtGenUiLoc(callNode)
  if (calleeNode.type === "Identifier") {
    const name = String(calleeNode.name)
    if (!isDeclared) {
      return new GenUiRuntimeError(
        `"${name}" is not defined or allowed in the GenUI sandbox${loc}`,
      )
    }
    return new GenUiRuntimeError(`Attempted to call a non-function value "${name}"${loc}`)
  }
  return new GenUiRuntimeError(`Attempted to call a non-function value${loc}`)
}

function runtimeErrorHint(message: string): string {
  if (
    message.includes("not allowed in the GenUI sandbox")
    || message.includes("not defined or allowed")
  ) {
    return SANDBOX_ALLOWLIST_HINT
  }
  if (message.includes("only be called from user event handlers")) {
    return "Move alook.* and useState setter calls inside event handlers like onClick or onChange."
  }
  return "Fix the GenUI sandbox runtime error above and retry sending with --ui."
}

export type GenUiPreflightResult =
  | { ok: true; program: ParsedGenUiProgram }
  | { ok: false; error: string; hint?: string }

export function runGenUiPreflight(
  source: string,
  evaluate: (program: ParsedGenUiProgram, state: GenUiSurfaceState) => unknown,
  isElement: (value: unknown) => boolean,
): GenUiPreflightResult {
  const staticCheck = validateGenUiSource(source)
  if (!staticCheck.ok) return staticCheck
  let tree: unknown
  try {
    tree = evaluate(staticCheck.program, new GenUiSurfaceState())
  } catch (err) {
    const message = (err as Error).message
    return {
      ok: false,
      error: `GenUI sandbox runtime error: ${message}`,
      hint: runtimeErrorHint(message),
    }
  }
  const hasEl = (v: unknown): boolean => isElement(v) || (Array.isArray(v) && v.some(hasEl))
  if (!hasEl(tree)) {
    return {
      ok: false,
      error: "GenUI card root did not render a GenUI element",
      hint: "Return a GenUI JSX element or fragment (e.g. <Card>...</Card>) from the card root.",
    }
  }
  return staticCheck
}
