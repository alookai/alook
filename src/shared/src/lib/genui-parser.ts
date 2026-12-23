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
const DISALLOWED_LOOP_TYPES = new Set(["WhileStatement", "ForStatement", "ForOfStatement", "ForInStatement", "DoWhileStatement"])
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
  const trimmed = source.trim()
  if (!trimmed || source.includes("\0")) throw new GenUiParseError("GenUI source must be non-empty UTF-8 text")
  let ast: AstNode
  try {
    ast = JsxParser.parse(trimmed, { ecmaVersion: "latest", sourceType: "module", locations: true, allowReturnOutsideFunction: true }) as unknown as AstNode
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

export type GenUiValidationResult = { ok: true; program: ParsedGenUiProgram } | { ok: false; error: string; hint?: string }

export function validateGenUiSource(source: string): GenUiValidationResult {
  const bytes = new TextEncoder().encode(source).byteLength
  if (bytes > MAX_GENUI_BYTES) return { ok: false, error: `GenUI source is ${bytes} bytes (max ${MAX_GENUI_BYTES} bytes)` }
  let program: ParsedGenUiProgram
  try { program = parseGenUiSource(source) } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }

  const localComponents = new Set<string>()
  for (const stmt of program.statements) {
    if (stmt.type === "FunctionDeclaration" && (stmt.id as AstNode)?.name) localComponents.add(String((stmt.id as AstNode).name))
    else if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations as AstNode[]) collectDeclaredNames(decl.id as AstNode, localComponents)
    }
  }

  let failure: { error: string; hint?: string } | null = null
  const fmtLoc = (node: AstNode) => (node.loc?.start ? ` (line ${node.loc.start.line}, col ${node.loc.start.column + 1})` : "")
  const fail = (error: string, hint?: string) => { failure = { error, hint }; return true }

  visitAst([...program.statements, program.rootExpr], (ast) => {
    if (DISALLOWED_LOOP_TYPES.has(ast.type)) {
      return fail(`Disallowed loop ${ast.type}${fmtLoc(ast)}`, "Use .map()/.filter()/.reduce() instead of imperative loops")
    }
    if (ast.type === "Literal" && (ast.regex || ast.bigint || typeof ast.value === "bigint" || ast.value instanceof RegExp)) {
      const kind = ast.regex || ast.value instanceof RegExp ? "RegExp" : "BigInt"
      return fail(`Disallowed ${kind} literal${fmtLoc(ast)}`, "Use plain strings/numbers and string methods instead of RegExp or BigInt literals")
    }
    if (ast.type === "AssignmentExpression" || ast.type === "UpdateExpression") {
      return fail(`Disallowed mutable ${ast.type}${fmtLoc(ast)}`, "Use useState setters (e.g. setCount(v => v + 1)) instead of mutating variables")
    }
    if (ast.type !== "JSXElement") return false

    const opening = ast.openingElement as AstNode
    const tag = jsxTagName(opening.name as AstNode)
    if (BLOCKED_SVG_TAGS.has(tag)) return fail(`Disallowed SVG element <${tag}>${fmtLoc(opening)}`, "Use declarative SVG shapes without foreignObject, script, image, use, or external links")
    if (tag && !KNOWN_GENUI_TAGS.has(tag) && !localComponents.has(tag)) {
      return fail(`Unknown GenUI component <${tag}>${fmtLoc(opening)}`, "Use documented Alook GenUI components, safe HTML/SVG tags, or declare a local function component")
    }
    const isSvg = SAFE_SVG_TAGS.has(tag)
    for (const attr of (opening.attributes as AstNode[]) ?? []) {
      if (attr.type !== "JSXAttribute") continue
      const name = jsxAttrName(attr.name as AstNode)
      if (isSvg) {
        if (name === "href" || name === "xlinkHref" || name === "xlink:href" || /^on[A-Za-z]/.test(name)) {
          return fail(`Disallowed SVG attribute "${name}" on <${tag}>${fmtLoc(attr)}`, "SVG elements in GenUI are declarative only (no href or event handlers)")
        }
        const attrVal = attr.value as AstNode | null
        if (attrVal?.type === "Literal" && typeof attrVal.value === "string" && !isSafeSvgAttrValue(attrVal.value)) {
          return fail(`Disallowed external URL in SVG "${name}" on <${tag}>${fmtLoc(attr)}`, "SVG url(...) references may only target local #id definitions")
        }
      } else if (name === "onChange" && visitAst(attr.value, (n) => {
        if (n.type !== "MemberExpression" || n.computed) return false
        const prop = (n.property as AstNode)?.name
        const obj = n.object as AstNode
        return (prop === "value" || prop === "checked") && obj?.type === "MemberExpression" && !obj.computed && (obj.property as AstNode)?.name === "target"
      })) {
        return fail(`Invalid DOM event access (e.target.value/checked) in onChange${fmtLoc(attr)}`, "GenUI onChange receives the next value directly (not a DOM event): use onChange={setX} or onChange={(v) => ...}")
      }
    }
    return false
  })

  const failed = failure as { error: string; hint?: string } | null
  return failed ? { ok: false, ...failed } : { ok: true, program }
}
