import { Parser } from "acorn"
import jsx from "acorn-jsx"
import { MAX_GENUI_BYTES } from "./genui-preview"

export interface AstNode {
  type: string
  start?: number
  end?: number
  loc?: { start: { line: number; column: number } }
  [key: string]: unknown
}

export interface GenUiStateDecl {
  stateName: string
  setterName: string | null
  initExpr: AstNode | null
}

export interface ParsedGenUiProgram {
  statements: AstNode[]
  stateDecls: Map<AstNode, GenUiStateDecl>
  rootExpr: AstNode
}

export class GenUiParseError extends Error {
  readonly line?: number
  readonly column?: number

  constructor(message: string, loc?: { line: number; column: number }) {
    super(loc ? `${message} (line ${loc.line}, col ${loc.column + 1})` : message)
    this.name = "GenUiParseError"
    this.line = loc?.line
    this.column = loc?.column
  }
}

export function fmtGenUiLoc(node: AstNode): string {
  return node.loc?.start
    ? ` (line ${node.loc.start.line}, col ${node.loc.start.column + 1})`
    : ""
}

export const SAFE_SVG_TAGS: ReadonlySet<string> = new Set([
  "svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
  "text", "tspan", "defs", "linearGradient", "stop", "marker",
])
const BLOCKED_SVG_TAGS = new Set(["foreignObject", "script", "style", "image", "use", "animate", "set", "a", "feImage"])
export const SAFE_SVG_ATTRS: ReadonlySet<string> = new Set([
  "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry",
  "d", "points", "fill", "fillOpacity", "fillRule", "clipRule",
  "stroke", "strokeWidth", "strokeDasharray", "strokeDashoffset",
  "strokeLinecap", "strokeLinejoin", "strokeOpacity", "opacity", "transform",
  "textAnchor", "dominantBaseline", "fontSize", "fontWeight", "fontFamily", "letterSpacing",
  "id", "offset", "stopColor", "stopOpacity", "gradientUnits",
  "markerWidth", "markerHeight", "refX", "refY", "orient", "preserveAspectRatio",
  "role", "aria-label",
])
export const KNOWN_GENUI_TAGS: ReadonlySet<string> = new Set([
  "Fragment", "Column", "Row", "Grid", "Card", "Separator",
  "Heading", "Text", "Badge", "Stat", "Progress", "Alert", "Code", "Details",
  "Table", "TableRow", "TableCell", "BarChart",
  "Button", "Slider", "Switch", "Checkbox", "SegmentedControl", "Tabs", "Tab", "Select", "Input",
  "div", "section", "span", "p", "strong", "em", "ul", "ol", "li", "code", "hr", "br",
  ...SAFE_SVG_TAGS,
])
export const FORBIDDEN_GENUI_KEYS: ReadonlySet<string> = new Set([
  "__proto__", "prototype", "constructor",
])
export const NON_NEG_INT_KEY_RE = /^(?:0|[1-9]\d*)$/
export const SAFE_UNARY_OPS: ReadonlySet<string> = new Set(["!", "-", "+", "typeof"])
export const SAFE_BINARY_OPS: ReadonlySet<string> = new Set([
  "+", "-", "*", "/", "%", "**", "===", "!==", "==", "!=", "<", "<=", ">", ">=", "in",
])
export const SAFE_ARRAY_METHODS: ReadonlySet<string> = new Set([
  "map", "filter", "reduce", "find", "findIndex", "some", "every",
  "includes", "indexOf", "lastIndexOf", "slice", "concat", "join", "flat", "flatMap",
  "at", "toReversed", "toSorted", "sort", "reverse",
])
export const SAFE_STRING_METHODS: ReadonlySet<string> = new Set([
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "slice", "substring",
  "split", "replace", "replaceAll", "includes", "startsWith", "endsWith", "indexOf",
  "lastIndexOf", "padStart", "padEnd", "repeat", "charAt", "at",
])
export const SAFE_NUMBER_METHODS: ReadonlySet<string> = new Set([
  "toFixed", "toLocaleString", "toString",
])
const SAFE_BUILTIN_MEMBERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "Math",
    new Set([
      "abs", "ceil", "floor", "round", "max", "min", "pow", "sqrt",
      "trunc", "sign", "log", "log10", "sin", "cos", "PI", "E",
    ]),
  ],
  ["Number", new Set(["isFinite", "isNaN", "isInteger", "parseFloat", "parseInt"])],
  ["String", new Set()],
  ["Boolean", new Set()],
  ["Array", new Set(["isArray", "from"])],
  ["Set", new Set()],
  ["Object", new Set(["keys", "values", "entries", "fromEntries"])],
  ["JSON", new Set(["stringify", "parse"])],
  ["Intl", new Set(["NumberFormat"])],
  ["alook", new Set(["sendReply", "copy", "toast"])],
])
const GENUI_BUILTIN_NAMES: ReadonlySet<string> = new Set([
  "undefined", "NaN", "Infinity", "parseInt", "parseFloat", "isNaN", "isFinite",
  ...SAFE_BUILTIN_MEMBERS.keys(),
])
export const SANDBOX_ALLOWLIST_HINT =
  "Use only GenUI sandbox-allowed String/Array/Number methods and safe built-ins "
  + "(Math, Number, String, Boolean, Array, Set, Object.keys/values/entries/fromEntries, "
  + "JSON, Intl.NumberFormat)."
const DISALLOWED_LOOP_TYPES = new Set([
  "WhileStatement", "ForStatement", "ForOfStatement", "ForInStatement", "DoWhileStatement",
])
const LOCAL_SVG_ID_RE = /^['"]?#[A-Za-z_][A-Za-z0-9_.:-]*['"]?$/
const UNSAFE_SVG_VALUE_RE = /\\|\/\/|(?:javascript|data|https?):|(?:image-set|cross-fade)\s*\(/i
const JsxParser = Parser.extend(jsx())

export function isSafeSvgAttrValue(value: string): boolean {
  if (UNSAFE_SVG_VALUE_RE.test(value)) return false
  const lower = value.toLowerCase()
  for (let pos = 0; pos < lower.length;) {
    const idx = lower.indexOf("url", pos)
    if (idx === -1) break
    let open = idx + 3
    while (open < lower.length && /\s/.test(lower[open]!)) open += 1
    if (lower[open] === "(") {
      const close = value.indexOf(")", open + 1)
      if (close === -1 || !LOCAL_SVG_ID_RE.test(value.slice(open + 1, close).trim())) return false
      pos = close + 1
      continue
    }
    pos = idx + 3
  }
  return true
}

function isUseStateCall(node: AstNode | null | undefined): node is AstNode {
  if (node?.type !== "CallExpression") return false
  const callee = node.callee as AstNode | undefined
  return callee?.type === "Identifier"
    ? callee.name === "useState"
    : callee?.type === "MemberExpression" && !callee.computed
      && (callee.object as AstNode)?.name === "React" && (callee.property as AstNode)?.name === "useState"
}

function extractUseStateDecl(stmt: AstNode): GenUiStateDecl | null {
  if (stmt.type !== "VariableDeclaration") return null
  const decl = (stmt.declarations as AstNode[])?.length === 1 ? (stmt.declarations as AstNode[])[0] : null
  const init = decl?.init as AstNode | null | undefined
  if (!decl || !isUseStateCall(init)) return null
  const id = decl.id as AstNode
  if (id.type !== "ArrayPattern") throw new GenUiParseError("useState must destructure [value, setValue]", id.loc?.start)
  const [first, second] = id.elements as Array<AstNode | null>
  if (first?.type !== "Identifier") throw new GenUiParseError("useState first binding must be an identifier", id.loc?.start)
  if (second && second.type !== "Identifier") throw new GenUiParseError("useState setter binding must be an identifier", second.loc?.start)
  return { stateName: String(first.name), setterName: second ? String(second.name) : null, initExpr: ((init.arguments as AstNode[]) ?? [])[0] ?? null }
}

function unwrapBody(body: AstNode[]): { statements: AstNode[]; rootExpr: AstNode } {
  const statements: AstNode[] = []
  let rootExpr: AstNode | null = null
  for (let i = 0; i < body.length; i += 1) {
    const stmt = body[i]!
    if (stmt.type === "ImportDeclaration" || stmt.type === "EmptyStatement") continue
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration as AstNode
      if ((decl.body as AstNode)?.type === "BlockStatement") {
        const inner = unwrapBody((decl.body as AstNode).body as AstNode[])
        return { statements: [...statements, ...inner.statements], rootExpr: inner.rootExpr }
      }
      rootExpr = decl.type === "ArrowFunctionExpression" ? (decl.body as AstNode) : decl
      continue
    }
    if (stmt.type === "ReturnStatement") {
      if (!stmt.argument) throw new GenUiParseError("Return statement must return a JSX element", stmt.loc?.start)
      rootExpr = stmt.argument as AstNode
      break
    }
    if (stmt.type === "ExpressionStatement") {
      const expr = stmt.expression as AstNode
      if (i === body.length - 1 || expr.type === "JSXElement" || expr.type === "JSXFragment") {
        rootExpr = expr
        if (i === body.length - 1) break
        continue
      }
    }
    if (stmt.type === "VariableDeclaration" || stmt.type === "FunctionDeclaration") {
      statements.push(stmt)
      continue
    }
    throw new GenUiParseError(`Unsupported top-level statement: ${stmt.type}`, stmt.loc?.start)
  }
  if (!rootExpr) throw new GenUiParseError("GenUI source must end with a JSX element or fragment")
  return { statements, rootExpr }
}

export function parseGenUiSource(source: string): ParsedGenUiProgram {
  if (!source.trim() || source.includes("\0")) {
    throw new GenUiParseError("GenUI source must be non-empty UTF-8 text")
  }
  let ast: AstNode
  try {
    ast = JsxParser.parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      locations: true,
      allowReturnOutsideFunction: true,
    }) as unknown as AstNode
  } catch (error) {
    const err = error as Error & { loc?: { line: number; column: number } }
    throw new GenUiParseError((err.message || "Invalid JSX syntax").replace(/\s*\(\d+:\d+\)$/, ""), err.loc)
  }
  const { statements, rootExpr } = unwrapBody((ast.body as AstNode[]) ?? [])
  const stateDecls = new Map<AstNode, GenUiStateDecl>()
  for (const stmt of statements) {
    const stateDecl = extractUseStateDecl(stmt)
    if (stateDecl) stateDecls.set(stmt, stateDecl)
  }
  return { statements, stateDecls, rootExpr }
}

export function jsxTagName(node: AstNode): string {
  if (node.type === "JSXIdentifier") return String(node.name)
  if (node.type === "JSXMemberExpression") return `${jsxTagName(node.object as AstNode)}.${jsxTagName(node.property as AstNode)}`
  return ""
}

function jsxAttrName(node: AstNode): string {
  if (node.type === "JSXIdentifier") return String(node.name)
  return node.type === "JSXNamespacedName" ? `${String((node.namespace as AstNode)?.name ?? "")}:${String((node.name as AstNode)?.name ?? "")}` : ""
}

function collectDeclaredNames(pattern: AstNode, names: Set<string>): void {
  if (pattern.type === "Identifier") names.add(String(pattern.name))
  else if (pattern.type === "AssignmentPattern") collectDeclaredNames(pattern.left as AstNode, names)
  else if (pattern.type === "ArrayPattern") {
    for (const el of (pattern.elements as Array<AstNode | null>) ?? []) {
      if (el) collectDeclaredNames(el.type === "RestElement" ? (el.argument as AstNode) : el, names)
    }
  } else if (pattern.type === "ObjectPattern") {
    for (const prop of (pattern.properties as AstNode[]) ?? []) {
      collectDeclaredNames(prop.type === "RestElement" ? (prop.argument as AstNode) : (prop.value as AstNode), names)
    }
  }
}

function visitAst(node: unknown, onNode: (ast: AstNode) => boolean): boolean {
  if (!node || typeof node !== "object") return false
  if (Array.isArray(node)) return node.some((item) => visitAst(item, onNode))
  const ast = node as AstNode
  if (onNode(ast)) return true
  for (const [k, v] of Object.entries(ast)) {
    if (k !== "loc" && k !== "start" && k !== "end" && k !== "type" && visitAst(v, onNode)) return true
  }
  return false
}

function collectBlockDeclaredNames(stmts: AstNode[], names: Set<string>): void {
  for (const stmt of stmts) {
    if (stmt.type === "FunctionDeclaration" && (stmt.id as AstNode)?.name) {
      names.add(String((stmt.id as AstNode).name))
    } else if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations as AstNode[]) {
        collectDeclaredNames(decl.id as AstNode, names)
      }
    }
  }
}

function staticKey(keyNode: AstNode, computed: boolean): string | null {
  if (!computed) {
    return keyNode.type === "Identifier" ? String(keyNode.name) : String(keyNode.value)
  }
  if (keyNode.type === "Literal" && typeof keyNode.value === "string") return keyNode.value
  if (keyNode.type === "TemplateLiteral" && (keyNode.expressions as AstNode[]).length === 0) {
    return String(((keyNode.quasis as AstNode[])[0]!.value as { cooked: string }).cooked)
  }
  return null
}

function isAllowedNewCallee(callee: AstNode, locals: ReadonlySet<string>): boolean {
  if (callee.type === "Identifier") return !locals.has("Set") && callee.name === "Set"
  return (
    callee.type === "MemberExpression"
    && !callee.computed
    && (callee.object as AstNode).type === "Identifier"
    && (callee.object as AstNode).name === "Intl"
    && !locals.has("Intl")
    && (callee.property as AstNode).type === "Identifier"
    && (callee.property as AstNode).name === "NumberFormat"
  )
}

export type GenUiValidationResult =
  | { ok: true; program: ParsedGenUiProgram }
  | { ok: false; error: string; hint?: string }

export function validateGenUiSource(source: string): GenUiValidationResult {
  const bytes = new TextEncoder().encode(source).byteLength
  if (bytes > MAX_GENUI_BYTES) {
    return { ok: false, error: `GenUI source is ${bytes} bytes (max ${MAX_GENUI_BYTES} bytes)` }
  }
  let program: ParsedGenUiProgram
  try {
    program = parseGenUiSource(source)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  let failure: { error: string; hint?: string } | null = null
  const fail = (error: string, hint?: string): true => {
    failure = { error, hint }
    return true
  }
  const isBound = (name: string, locals: ReadonlySet<string>): boolean =>
    locals.has(name) || GENUI_BUILTIN_NAMES.has(name)
  const checkForbiddenKey = (key: string | null, node: AstNode): boolean =>
    key !== null && FORBIDDEN_GENUI_KEYS.has(key)
      ? fail(
          `Access to forbidden property "${key}" is blocked${fmtGenUiLoc(node)}`,
          "Avoid prototype or constructor property access in GenUI cards",
        )
      : false

  function walkPattern(pat: AstNode, locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean {
    if (pat.type === "AssignmentPattern") {
      return walkPattern(pat.left as AstNode, locals, nonBtnEvt)
        || walkExpr(pat.right as AstNode, locals, nonBtnEvt)
    }
    if (pat.type === "ArrayPattern") {
      return (pat.elements as Array<AstNode | null>).some((el) =>
        el !== null
        && walkPattern(el.type === "RestElement" ? (el.argument as AstNode) : el, locals, nonBtnEvt),
      )
    }
    if (pat.type === "ObjectPattern") {
      return (pat.properties as AstNode[]).some((prop) => {
        if (prop.type === "RestElement") {
          return walkPattern(prop.argument as AstNode, locals, nonBtnEvt)
        }
        return checkForbiddenKey(staticKey(prop.key as AstNode, Boolean(prop.computed)), prop)
          || (prop.computed && walkExpr(prop.key as AstNode, locals, nonBtnEvt))
          || walkPattern(prop.value as AstNode, locals, nonBtnEvt)
      })
    }
    return false
  }

  function walkFn(fn: AstNode, locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean {
    if (fn.async || fn.generator) {
      return fail(
        `Unsupported ${fn.async ? "async" : "generator"} function${fmtGenUiLoc(fn)}`,
        "Use synchronous plain functions and arrow functions in GenUI cards",
      )
    }
    const inner = new Set(locals)
    const id = fn.id as AstNode | null | undefined
    if (id?.name) inner.add(String(id.name))
    const params = (fn.params as AstNode[]).map((p) =>
      p.type === "RestElement" ? (p.argument as AstNode) : p,
    )
    for (const p of params) collectDeclaredNames(p, inner)
    if (params.some((p) => walkPattern(p, inner, nonBtnEvt))) return true
    const body = fn.body as AstNode
    return body.type === "BlockStatement"
      ? walkStmt(body, inner, nonBtnEvt)
      : walkExpr(body, inner, nonBtnEvt)
  }

  function walkStmt(stmt: AstNode, locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean {
    if (DISALLOWED_LOOP_TYPES.has(stmt.type)) {
      return fail(
        `Disallowed loop ${stmt.type}${fmtGenUiLoc(stmt)}`,
        "Use .map()/.filter()/.reduce() instead of imperative loops",
      )
    }
    switch (stmt.type) {
      case "EmptyStatement":
        return false
      case "BlockStatement": {
        const body = stmt.body as AstNode[]
        const inner = new Set(locals)
        collectBlockDeclaredNames(body, inner)
        return body.some((s) => walkStmt(s, inner, nonBtnEvt))
      }
      case "VariableDeclaration":
        return (stmt.declarations as AstNode[]).some(
          (d) =>
            walkPattern(d.id as AstNode, locals, nonBtnEvt)
            || (d.init ? walkExpr(d.init as AstNode, locals, nonBtnEvt) : false),
        )
      case "FunctionDeclaration":
        return walkFn(stmt, locals, nonBtnEvt)
      case "ExpressionStatement":
        return walkExpr(stmt.expression as AstNode, locals, nonBtnEvt)
      case "ReturnStatement":
        return stmt.argument ? walkExpr(stmt.argument as AstNode, locals, nonBtnEvt) : false
      case "IfStatement":
        return walkExpr(stmt.test as AstNode, locals, nonBtnEvt)
          || walkStmt(stmt.consequent as AstNode, locals, nonBtnEvt)
          || (stmt.alternate ? walkStmt(stmt.alternate as AstNode, locals, nonBtnEvt) : false)
      default:
        return fail(
          `Unsupported statement ${stmt.type}${fmtGenUiLoc(stmt)}`,
          "Use const/function declarations, if/else, and functional array methods in GenUI cards",
        )
    }
  }

  function checkCallMember(
    call: AstNode,
    callee: AstNode,
    locals: ReadonlySet<string>,
    nonBtnEvt: boolean,
  ): boolean {
    const prop = staticKey(callee.property as AstNode, Boolean(callee.computed))
    if (prop === null) return false
    const obj = callee.object as AstNode
    const loc = fmtGenUiLoc(call)
    if (obj.type === "Identifier" && !locals.has(String(obj.name))) {
      const objName = String(obj.name)
      if (nonBtnEvt && objName === "alook" && prop === "sendReply") {
        return fail(
          `alook.sendReply() can only be called from a <Button onClick> handler${loc}`,
          "Move alook.sendReply() into a <Button onClick> handler.",
        )
      }
      const allowed = SAFE_BUILTIN_MEMBERS.get(objName)
      if (allowed && !allowed.has(prop)) {
        return fail(`${objName}.${prop}() is not allowed in the GenUI sandbox${loc}`, SANDBOX_ALLOWLIST_HINT)
      }
    }
    const isIndexOrLen = prop === "length" || NON_NEG_INT_KEY_RE.test(prop)
    if ((obj.type === "Literal" && typeof obj.value === "string") || obj.type === "TemplateLiteral") {
      if (!isIndexOrLen && !SAFE_STRING_METHODS.has(prop)) {
        return fail(`String.${prop}() is not allowed in the GenUI sandbox${loc}`, SANDBOX_ALLOWLIST_HINT)
      }
    } else if (obj.type === "ArrayExpression") {
      if (!isIndexOrLen && !SAFE_ARRAY_METHODS.has(prop)) {
        return fail(`Array.${prop}() is not allowed in the GenUI sandbox${loc}`, SANDBOX_ALLOWLIST_HINT)
      }
    } else if (obj.type === "Literal" && typeof obj.value === "number" && !SAFE_NUMBER_METHODS.has(prop)) {
      return fail(`Number.${prop}() is not allowed in the GenUI sandbox${loc}`, SANDBOX_ALLOWLIST_HINT)
    }
    return false
  }

  const walkKids = (nodes: AstNode[], locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean =>
    nodes.some((c) => {
      if (c.type === "JSXText") return false
      if (c.type === "JSXExpressionContainer") {
        const expr = c.expression as AstNode
        return expr.type !== "JSXEmptyExpression" && walkExpr(expr, locals, nonBtnEvt)
      }
      return walkExpr(c, locals, nonBtnEvt)
    })

  function walkJsx(ast: AstNode, locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean {
    const opening = ast.openingElement as AstNode
    const tag = jsxTagName(opening.name as AstNode)
    if (BLOCKED_SVG_TAGS.has(tag)) {
      return fail(
        `Disallowed SVG element <${tag}>${fmtGenUiLoc(opening)}`,
        "Use declarative SVG shapes without foreignObject, script, image, use, or external links",
      )
    }
    if (tag && !KNOWN_GENUI_TAGS.has(tag) && !locals.has(tag)) {
      return fail(
        `Unknown GenUI component <${tag}>${fmtGenUiLoc(opening)}`,
        "Use documented Alook GenUI components, safe HTML/SVG tags, or declare a local function component",
      )
    }
    const isSvg = SAFE_SVG_TAGS.has(tag)
    const isKnownNonSvg = KNOWN_GENUI_TAGS.has(tag) && !isSvg
    for (const attr of opening.attributes as AstNode[]) {
      if (attr.type === "JSXSpreadAttribute") {
        if (walkExpr(attr.argument as AstNode, locals, nonBtnEvt)) return true
        continue
      }
      const name = jsxAttrName(attr.name as AstNode)
      if (checkForbiddenKey(name, attr)) return true
      const attrVal = attr.value as AstNode | null
      if (isSvg) {
        if (name === "href" || name === "xlinkHref" || name === "xlink:href" || /^on[A-Za-z]/.test(name)) {
          return fail(
            `Disallowed SVG attribute "${name}" on <${tag}>${fmtGenUiLoc(attr)}`,
            "SVG elements in GenUI are declarative only (no href or event handlers)",
          )
        }
        if (attrVal?.type === "Literal" && typeof attrVal.value === "string" && !isSafeSvgAttrValue(attrVal.value)) {
          return fail(
            `Disallowed external URL in SVG "${name}" on <${tag}>${fmtGenUiLoc(attr)}`,
            "SVG url(...) references may only target local #id definitions",
          )
        }
      } else if (name === "onChange" && visitAst(attrVal, (n) => {
        if (n.type !== "MemberExpression" || n.computed) return false
        const prop = (n.property as AstNode)?.name
        const obj = n.object as AstNode
        return (prop === "value" || prop === "checked")
          && obj?.type === "MemberExpression" && !obj.computed && (obj.property as AstNode)?.name === "target"
      })) {
        return fail(
          `Invalid DOM event access (e.target.value/checked) in onChange${fmtGenUiLoc(attr)}`,
          "GenUI onChange receives the next value directly (not a DOM event): "
            + "use onChange={setX} or onChange={(v) => ...}",
        )
      }
      if (attrVal?.type === "JSXExpressionContainer") {
        const expr = attrVal.expression as AstNode
        const nextNonBtn = nonBtnEvt
          || (isKnownNonSvg && /^on[A-Z]/.test(name) && !(tag === "Button" && name === "onClick"))
        if (expr.type !== "JSXEmptyExpression" && walkExpr(expr, locals, nextNonBtn)) return true
      }
    }
    return walkKids(ast.children as AstNode[], locals, nonBtnEvt)
  }

  const walkArgs = (args: Array<AstNode | null>, locals: ReadonlySet<string>, nonBtnEvt: boolean) =>
    args.some(
      (el) =>
        el !== null
        && walkExpr(el.type === "SpreadElement" ? (el.argument as AstNode) : el, locals, nonBtnEvt),
    )

  function walkExpr(node: AstNode, locals: ReadonlySet<string>, nonBtnEvt: boolean): boolean {
    switch (node.type) {
      case "Literal":
        if (node.regex || node.bigint) {
          const kind = node.regex ? "RegExp" : "BigInt"
          return fail(
            `Disallowed ${kind} literal${fmtGenUiLoc(node)}`,
            "Use plain strings/numbers and string methods instead of RegExp or BigInt literals",
          )
        }
        return false
      case "Identifier":
        return false
      case "TemplateLiteral":
        return (node.expressions as AstNode[]).some((e) => walkExpr(e, locals, nonBtnEvt))
      case "ArrayExpression":
        return walkArgs(node.elements as Array<AstNode | null>, locals, nonBtnEvt)
      case "ObjectExpression":
        return (node.properties as AstNode[]).some((p) =>
          p.type === "SpreadElement"
            ? walkExpr(p.argument as AstNode, locals, nonBtnEvt)
            : checkForbiddenKey(staticKey(p.key as AstNode, Boolean(p.computed)), p)
              || (p.computed && walkExpr(p.key as AstNode, locals, nonBtnEvt))
              || walkExpr(p.value as AstNode, locals, nonBtnEvt),
        )
      case "UnaryExpression": {
        const op = String(node.operator)
        if (!SAFE_UNARY_OPS.has(op)) {
          return fail(
            `Unsupported unary operator "${op}"${fmtGenUiLoc(node)}`,
            "Use supported operators (!, -, +, typeof) in GenUI cards",
          )
        }
        return walkExpr(node.argument as AstNode, locals, nonBtnEvt)
      }
      case "BinaryExpression": {
        const op = String(node.operator)
        if (!SAFE_BINARY_OPS.has(op)) {
          return fail(
            `Unsupported binary operator "${op}"${fmtGenUiLoc(node)}`,
            "Use supported arithmetic/comparison operators instead of bitwise or instanceof operators",
          )
        }
        return walkExpr(node.left as AstNode, locals, nonBtnEvt)
          || walkExpr(node.right as AstNode, locals, nonBtnEvt)
      }
      case "LogicalExpression":
        return walkExpr(node.left as AstNode, locals, nonBtnEvt)
          || walkExpr(node.right as AstNode, locals, nonBtnEvt)
      case "ConditionalExpression":
        return walkExpr(node.test as AstNode, locals, nonBtnEvt)
          || walkExpr(node.consequent as AstNode, locals, nonBtnEvt)
          || walkExpr(node.alternate as AstNode, locals, nonBtnEvt)
      case "ChainExpression":
        return walkExpr(node.expression as AstNode, locals, nonBtnEvt)
      case "MemberExpression": {
        if (checkForbiddenKey(staticKey(node.property as AstNode, Boolean(node.computed)), node)) {
          return true
        }
        const obj = node.object as AstNode
        if (!node.optional && obj.type === "Identifier" && !isBound(String(obj.name), locals)) {
          return fail(
            `"${String(obj.name)}" is not defined or allowed in the GenUI sandbox${fmtGenUiLoc(node)}`,
            SANDBOX_ALLOWLIST_HINT,
          )
        }
        return walkExpr(obj, locals, nonBtnEvt)
          || (node.computed ? walkExpr(node.property as AstNode, locals, nonBtnEvt) : false)
      }
      case "CallExpression": {
        const callee = node.callee as AstNode
        if (callee.type === "Identifier" && !isBound(String(callee.name), locals)) {
          return fail(
            `"${String(callee.name)}" is not defined or allowed in the GenUI sandbox${fmtGenUiLoc(node)}`,
            SANDBOX_ALLOWLIST_HINT,
          )
        }
        if (callee.type === "MemberExpression" && checkCallMember(node, callee, locals, nonBtnEvt)) {
          return true
        }
        return walkExpr(callee, locals, nonBtnEvt)
          || walkArgs(node.arguments as AstNode[], locals, nonBtnEvt)
      }
      case "NewExpression":
        if (!isAllowedNewCallee(node.callee as AstNode, locals)) {
          return fail(
            `\`new\` is only permitted for Set and Intl.NumberFormat${fmtGenUiLoc(node)}`,
            SANDBOX_ALLOWLIST_HINT,
          )
        }
        return walkArgs(node.arguments as AstNode[], locals, nonBtnEvt)
      case "ArrowFunctionExpression":
        return walkFn(node, locals, nonBtnEvt)
      case "JSXElement":
        return walkJsx(node, locals, nonBtnEvt)
      case "JSXFragment":
        return walkKids(node.children as AstNode[], locals, nonBtnEvt)
      case "AssignmentExpression":
      case "UpdateExpression":
        return fail(
          `Disallowed mutable ${node.type}${fmtGenUiLoc(node)}`,
          "Use useState setters (e.g. setCount(v => v + 1)) instead of mutating variables",
        )
      default:
        return fail(
          `Unsupported expression ${node.type}${fmtGenUiLoc(node)}`,
          "Use arrow functions and plain functional expressions in GenUI cards",
        )
    }
  }

  const topLocals = new Set<string>()
  collectBlockDeclaredNames(program.statements, topLocals)
  for (const stmt of program.statements) {
    const stateDecl = program.stateDecls.get(stmt)
    const stopped = stateDecl
      ? (stateDecl.initExpr ? walkExpr(stateDecl.initExpr, topLocals, false) : false)
      : walkStmt(stmt, topLocals, false)
    if (stopped) break
  }
  if (!failure) walkExpr(program.rootExpr, topLocals, false)

  const failed = failure as { error: string; hint?: string } | null
  return failed ? { ok: false, ...failed } : { ok: true, program }
}
