import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const SCAN_ROOTS = [path.join(WEB_ROOT, "src"), path.join(WEB_ROOT, "blog/src")] as const
const FULLSCREEN_MODAL_PATH = path.join(WEB_ROOT, "src/components/community/messages/markdown/message-block-fullscreen-modal.tsx")

const SKIP_DIRS = new Set(["test", "__tests__", "tests", "node_modules", ".next", ".open-next"])
const SKIP_FILE_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/
const CSS_COMMENT_OR_STRING_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)/g
const CSS_STRING_RE = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g
const VAR_READ_RE = /\bvar\(\s*(--[a-zA-Z0-9_-]+)(?=\s*[,)])/g
const TW_VAR_READ_RE = /(?:^|[\s"'`:/!])[a-zA-Z0-9_-]+-\((?:[a-z-]+:)?(--[a-zA-Z0-9_-]+)(?=[,)])/g
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

type ScanInput = {
  cssFiles: ReadonlyArray<{ file: string; source: string }>
  tsFiles: ReadonlyArray<{ file: string; source: string }>
}

type ScopedConst = {
  expr?: ts.Expression
  destructuredFrom?: { source: ts.Expression; prop: string }
  exported: boolean
}

function listProjectFiles() {
  const cssFiles: string[] = []
  const tsFiles: string[] = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full) }
      else if (e.name.endsWith(".css")) cssFiles.push(full)
      else if (/\.(?:ts|tsx)$/.test(e.name) && !SKIP_FILE_RE.test(e.name)) tsFiles.push(full)
    }
  }
  for (const root of SCAN_ROOTS) walk(root)
  return { cssFiles: cssFiles.sort(cmp), tsFiles: tsFiles.sort(cmp) }
}

const relFromWeb = (p: string) => path.relative(WEB_ROOT, p).replaceAll("\\", "/")
const stripCssComments = (css: string) => css.replace(CSS_COMMENT_OR_STRING_RE, (m) => (m.startsWith("/*") ? " " : m))
const stripQuotedStrings = (v: string) => v.replace(CSS_STRING_RE, " ")
const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

function skipQuoted(s: string, start: number): number {
  let i = start + 1
  while (i < s.length) if (s[i] === "\\" && i + 1 < s.length) i += 2; else if (s[i++] === s[start]) break
  return i
}

function findClose(s: string, start: number, open: string, close: string): number {
  let depth = 1
  for (let i = start + 1; i < s.length; i += 1) {
    if (s[i] === '"' || s[i] === "'") i = skipQuoted(s, i) - 1
    else if (s[i] === open) depth += 1
    else if (s[i] === close && --depth === 0) return i + 1
  }
  return s.length
}

function scanTopLevel(s: string, start: number, onTop: (i: number, ch: string) => boolean | void): number {
  for (let i = start; i < s.length; ) {
    const ch = s[i]!
    if (ch === '"' || ch === "'") { i = skipQuoted(s, i); continue }
    if (ch === "(" || ch === "[") { i = findClose(s, i, ch, ch === "(" ? ")" : "]"); continue }
    if (onTop(i, ch) === true) return i
    i += 1
  }
  return s.length
}

function splitTopLevel(input: string, sep: string): string[] {
  const out: string[] = []
  let start = 0
  scanTopLevel(input, 0, (i, ch) => {
    if (ch !== sep) return
    const part = input.slice(start, i).trim()
    if (part) out.push(part)
    start = i + 1
  })
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function parseCssDecls(block: string): Array<{ prop: string; value: string }> {
  const out: Array<{ prop: string; value: string }> = []
  for (const item of splitTopLevel(block, ";")) {
    const idx = item.indexOf(":")
    if (idx === -1) continue
    const prop = item.slice(0, idx).trim()
    const value = item.slice(idx + 1).replace(/\s*!important\s*$/i, "").trim()
    if (prop) out.push({ prop: prop.startsWith("--") ? prop : prop.toLowerCase(), value })
  }
  return out
}

function parseCssFile(cssText: string) {
  const nonInheritingProps: string[] = []
  const keyframeProps = new Map<string, Set<string>>()
  const rules: Array<{ selectors: string[]; declarations: Array<{ prop: string; value: string }> }> = []

  const walk = (body: string, parents: string[]) => {
    let declBuf = ""
    const flush = () => {
      if (declBuf.trim() && parents.length > 0) {
        const declarations = parseCssDecls(declBuf)
        if (declarations.length > 0) rules.push({ selectors: parents, declarations })
      }
      declBuf = ""
    }
    for (let i = 0; i < body.length; ) {
      while (i < body.length && /\s/.test(body[i]!)) i += 1
      if (i >= body.length) break
      const endIdx = scanTopLevel(body, i, (_idx, ch) => ch === "{" || ch === ";")
      const seg = body.slice(i, endIdx).trim()
      if (endIdx >= body.length || body[endIdx] === ";") {
        if (seg && !seg.startsWith("@")) declBuf += `${seg};`
        i = endIdx + 1
        continue
      }
      flush()
      const blockEnd = findClose(body, endIdx, "{", "}")
      const blockBody = body.slice(endIdx + 1, blockEnd - 1)
      i = blockEnd
      if (!seg) continue
      if (seg.startsWith("@")) {
        const propMatch = /^@property\s+(--[a-zA-Z0-9_-]+)/i.exec(seg)
        if (propMatch) {
          if (parseCssDecls(blockBody).findLast((d) => d.prop === "inherits")?.value.toLowerCase() === "false") {
            nonInheritingProps.push(propMatch[1]!)
          }
          continue
        }
        const kfMatch = /^@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(seg)
        if (kfMatch) {
          const name = kfMatch[1]!.replace(/^["']|["']$/g, "")
          const props = keyframeProps.get(name) ?? new Set<string>()
          for (let pos = 0; pos < blockBody.length; ) {
            const open = blockBody.indexOf("{", pos)
            if (open === -1) break
            const close = findClose(blockBody, open, "{", "}")
            for (const d of parseCssDecls(blockBody.slice(open + 1, close - 1))) if (d.prop.startsWith("--")) props.add(d.prop)
            pos = close
          }
          keyframeProps.set(name, props)
          continue
        }
        const utilMatch = /^@utility\s+([a-zA-Z0-9_-]+)/i.exec(seg)
        if (utilMatch) walk(blockBody, [`.${utilMatch[1]!}`])
        else if (!/^@font-face\b/i.test(seg)) walk(blockBody, parents)
        continue
      }
      const raw = splitTopLevel(seg, ",")
      const next = parents.length === 0 ? raw : parents.flatMap((ps) => raw.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`)))
      walk(blockBody, next)
    }
    flush()
  }

  walk(stripCssComments(cssText), [])
  return { nonInheritingProps, keyframeProps, rules }
}

function getSubjectTag(selector: string): "html" | "body" | null {
  let lastSplit = -1
  scanTopLevel(selector, 0, (i, ch) => { if (/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~") lastSplit = i })
  const subject = selector.slice(lastSplit + 1).trim().toLowerCase()
  if (!subject || subject.includes("::") || /:(?:before|after|first-line|first-letter)\b/.test(subject)) return null
  if (/^(?:html|:root)(?:$|[.#:[])/.test(subject)) return "html"
  return /^body(?:$|[.#:[])/.test(subject) ? "body" : null
}

function extractCssVarReads(text: string, nonInheriting: ReadonlySet<string>): string[] {
  const seen = new Set<string>()
  for (const re of [VAR_READ_RE, TW_VAR_READ_RE]) {
    for (const m of text.matchAll(re)) if (nonInheriting.has(m[1]!)) seen.add(m[1]!)
  }
  return [...seen]
}

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)
    || ts.isTypeAssertionExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression
  return cur
}

const isNullishExpr = (expr: ts.Expression) => {
  const u = unwrap(expr)
  return u.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(u) && u.text === "undefined") || ts.isVoidExpression(u)
}

const bindingHasName = (binding: ts.BindingName, name: string): boolean =>
  ts.isIdentifier(binding)
    ? binding.text === name
    : binding.elements.some((el) => ts.isBindingElement(el) && bindingHasName(el.name, name))

function findScopedConst(fromNode: ts.Node, name: string): ScopedConst | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingHasName(p.name, name))) return undefined
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur) && !ts.isCaseClause(cur) && !ts.isDefaultClause(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      const exported = Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return isConst && decl.initializer ? { expr: unwrap(decl.initializer), exported } : undefined
        }
        if (ts.isObjectBindingPattern(decl.name)) {
          const el = decl.name.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === name)
          if (!el) continue
          if (!isConst || !decl.initializer) return undefined
          const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : name
          return { destructuredFrom: { source: unwrap(decl.initializer), prop }, exported }
        }
      }
    }
  }
  return undefined
}

function resolveStaticStrings(expr: ts.Expression, fromNode: ts.Node, depth = 0): string[] | null {
  if (depth > 4) return null
  const u = unwrap(expr)
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return [u.text]
  if (ts.isArrayLiteralExpression(u)) {
    const out: string[] = []
    for (const el of u.elements) {
      if (ts.isSpreadElement(el) || ts.isOmittedExpression(el)) return null
      const inner = resolveStaticStrings(el, el, depth + 1)
      if (!inner) return null
      out.push(...inner)
    }
    return out
  }
  if (!ts.isIdentifier(u)) return null
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && decl.name.text === u.text) return resolveStaticStrings(cur.expression, cur, depth + 1)
    }
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur))
      && cur.parameters[0] && ts.isIdentifier(cur.parameters[0].name) && cur.parameters[0].name.text === u.text
      && cur.parent && ts.isCallExpression(cur.parent) && ts.isPropertyAccessExpression(cur.parent.expression)
      && (cur.parent.expression.name.text === "forEach" || cur.parent.expression.name.text === "map")
    ) {
      return resolveStaticStrings(cur.parent.expression.expression, cur.parent, depth + 1)
    }
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingHasName(p.name, u.text))) return null
  }
  const bound = findScopedConst(fromNode, u.text)?.expr
  return bound ? resolveStaticStrings(bound, bound, depth + 1) : null
}

function resolvePropKey(name: ts.PropertyName, fromNode: ts.Node): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (!ts.isComputedPropertyName(name)) return undefined
  const resolved = resolveStaticStrings(name.expression, fromNode)
  return resolved?.length === 1 ? resolved[0] : undefined
}

const isCssNamespace = (expr: ts.Expression) => {
  const u = unwrap(expr)
  return (ts.isIdentifier(u) && u.text === "CSS") || (ts.isPropertyAccessExpression(u) && u.name.text === "CSS")
}

function isRegisterPropertyCall(call: ts.CallExpression): boolean {
  const callee = unwrap(call.expression)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "registerProperty") return isCssNamespace(callee.expression)
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
    && callee.argumentExpression.text === "registerProperty") return isCssNamespace(callee.expression)
  if (!ts.isIdentifier(callee)) return false
  const bound = findScopedConst(call, callee.text)
  if (bound?.destructuredFrom) return bound.destructuredFrom.prop === "registerProperty" && isCssNamespace(bound.destructuredFrom.source)
  return Boolean(
    bound?.expr && ts.isPropertyAccessExpression(bound.expr)
    && bound.expr.name.text === "registerProperty" && isCssNamespace(bound.expr.expression),
  )
}

function isBodyStyleSetProperty(call: ts.CallExpression): boolean {
  const callee = unwrap(call.expression)
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "setProperty") return false
  const styleObj = unwrap(callee.expression)
  if (!ts.isPropertyAccessExpression(styleObj) || styleObj.name.text !== "style") return false
  const target = unwrap(styleObj.expression)
  return ts.isPropertyAccessExpression(target) && target.name.text === "body"
}

function styleExprSetsProp(expr: ts.Expression, prop: string, fromNode: ts.Node, depth = 0): boolean {
  if (depth > 4) return false
  const u = unwrap(expr)
  if (ts.isObjectLiteralExpression(u)) {
    let sets = false
    for (const p of u.properties) {
      if (ts.isSpreadAssignment(p) && styleExprSetsProp(p.expression, prop, p, depth + 1)) sets = true
      else if (ts.isPropertyAssignment(p) && resolvePropKey(p.name, p) === prop) sets = !isNullishExpr(p.initializer)
    }
    return sets
  }
  if (ts.isConditionalExpression(u)) {
    const tNull = isNullishExpr(u.whenTrue)
    const fNull = isNullishExpr(u.whenFalse)
    const tSets = !tNull && styleExprSetsProp(u.whenTrue, prop, u.whenTrue, depth + 1)
    const fSets = !fNull && styleExprSetsProp(u.whenFalse, prop, u.whenFalse, depth + 1)
    return (tSets || fSets) && (tSets || tNull) && (fSets || fNull)
  }
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return styleExprSetsProp(u.right, prop, u.right, depth + 1)
  }
  if (ts.isIdentifier(u)) {
    const bound = findScopedConst(fromNode, u.text)?.expr
    return bound ? styleExprSetsProp(bound, prop, bound, depth + 1) : false
  }
  return false
}

function collectNodeLiterals(node: ts.Node, checked: Set<ts.Node> | null, out: string[] = [], depth = 0): string[] {
  if (depth > 3) return out
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    checked?.add(node)
    out.push(node.text)
  } else if (ts.isTemplateExpression(node)) {
    checked?.add(node.head)
    out.push(node.head.text)
    for (const span of node.templateSpans) {
      collectNodeLiterals(span.expression, checked, out, depth)
      checked?.add(span.literal)
      out.push(span.literal.text)
    }
  } else if (ts.isIdentifier(node)) {
    const bound = findScopedConst(node, node.text)
    if (bound?.expr) collectNodeLiterals(bound.expr, bound.exported ? null : checked, out, depth + 1)
  } else {
    ts.forEachChild(node, (child) => {
      collectNodeLiterals(child, checked, out, depth)
    })
  }
  return out
}

function auditNonInheritingCssProperties(input: ScanInput) {
  const nonInheritingProps = new Set<string>()
  const bodyDirectWriters = new Set<string>()
  const violations: string[] = []
  const sfCache = new Map<string, ts.SourceFile>()
  const getSf = (file: string, source: string) => {
    let sf = sfCache.get(file)
    if (!sf) {
      sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
      sfCache.set(file, sf)
    }
    return sf
  }

  const parsedCss = input.cssFiles.map(({ file, source }) => {
    const parsed = parseCssFile(source)
    for (const prop of parsed.nonInheritingProps) nonInheritingProps.add(prop)
    return { file, parsed }
  })

  for (const { file, source } of input.tsFiles) {
    if (!source.includes("registerProperty") && !source.includes("setProperty")) continue
    const sf = getSf(file, source)
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isRegisterPropertyCall(node)) {
        const arg0 = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
        const desc = arg0 && ts.isIdentifier(arg0) ? findScopedConst(node, arg0.text)?.expr : arg0
        if (!desc || !ts.isObjectLiteralExpression(desc)) {
          violations.push(`${file}:${lineOf(sf, node)} dynamic CSS.registerProperty() descriptor cannot be statically verified`)
        } else {
          const props = new Map<string, ts.Expression>()
          let hasSpread = false
          for (const p of desc.properties) {
            if (ts.isSpreadAssignment(p)) hasSpread = true
            else if (ts.isShorthandPropertyAssignment(p)) props.set(p.name.text, p.name)
            else if (ts.isPropertyAssignment(p)) { const k = resolvePropKey(p.name, p); if (k) props.set(k, p.initializer) }
          }
          const rawInh = props.get("inherits")
          const unwrappedInh = rawInh ? unwrap(rawInh) : undefined
          const inhNode = unwrappedInh && ts.isIdentifier(unwrappedInh) ? findScopedConst(node, unwrappedInh.text)?.expr : unwrappedInh
          if (hasSpread || inhNode?.kind !== ts.SyntaxKind.TrueKeyword) {
            const names = props.get("name") ? resolveStaticStrings(props.get("name")!, node) : null
            if (!names?.length || names.some((n) => !n.startsWith("--"))) {
              violations.push(`${file}:${lineOf(sf, node)} non-inheriting CSS.registerProperty() has unresolvable name`)
            } else {
              for (const n of names) nonInheritingProps.add(n)
            }
          }
        }
      } else if (ts.isCallExpression(node) && isBodyStyleSetProperty(node) && node.arguments[0]) {
        for (const n of resolveStaticStrings(node.arguments[0], node) ?? []) if (n.startsWith("--")) bodyDirectWriters.add(n)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  let checkedCssReads = 0
  let checkedJsxReads = 0
  if (nonInheritingProps.size === 0) return { nonInheritingProps, checkedCssReads, checkedJsxReads, violations }

  for (const { file, parsed } of parsedCss) {
    for (const rule of parsed.rules) {
      const localDeclared = new Set(
        rule.declarations
          .filter((d) => d.prop.startsWith("--") && !extractCssVarReads(stripQuotedStrings(d.value), nonInheritingProps).includes(d.prop))
          .map((d) => d.prop),
      )
      const animatedProps = new Set<string>()
      for (const d of rule.declarations) {
        if (d.prop !== "animation" && d.prop !== "animation-name") continue
        for (const token of stripQuotedStrings(d.value).split(/[\s,]+/)) {
          for (const p of parsed.keyframeProps.get(token) ?? []) animatedProps.add(p)
        }
      }
      for (const d of rule.declarations) {
        for (const prop of extractCssVarReads(stripQuotedStrings(d.value), nonInheritingProps)) {
          checkedCssReads += 1
          if (localDeclared.has(prop) || animatedProps.has(prop)) continue
          const allDirect = rule.selectors.every((sel) => {
            const tag = getSubjectTag(sel)
            return tag === "html" || (tag === "body" && bodyDirectWriters.has(prop))
          })
          if (!allDirect) {
            violations.push(`${file} :: ${rule.selectors.join(", ")} reads non-inheriting ${prop} without same-element declaration or @keyframes`)
          }
        }
      }
    }
  }

  const propList = [...nonInheritingProps]
  for (const { file, source } of input.tsFiles) {
    if (!propList.some((p) => source.includes(p))) continue
    const sf = getSf(file, source)
    const checkedLiterals = new Set<ts.Node>()

    const visitJsx = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name) || !attr.initializer) continue
          const attrName = attr.name.text
          const isClass = attrName === "className" || attrName.endsWith("ClassName")
          const isStyle = attrName === "style" || attrName.endsWith("Style")
          if (!isClass && !isStyle) continue

          const reads = new Set(collectNodeLiterals(attr.initializer, checkedLiterals).flatMap((l) => extractCssVarReads(l, nonInheritingProps)))
          if (reads.size === 0) continue

          const pairedName = isStyle ? attrName : attrName === "className" ? "style" : `${attrName.slice(0, -"ClassName".length)}Style`
          const pairedAttr = node.attributes.properties.find(
            (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === pairedName,
          )
          const pairedExpr = pairedAttr?.initializer && ts.isJsxExpression(pairedAttr.initializer)
            ? pairedAttr.initializer.expression
            : undefined

          for (const prop of reads) {
            checkedJsxReads += 1
            if (!pairedExpr || !styleExprSetsProp(pairedExpr, prop, pairedAttr!)) {
              violations.push(
                `${file}:${lineOf(sf, attr)} <${node.tagName.getText(sf)}> reads non-inheriting ${prop} in ${attrName} without same-element ${pairedName} binding`,
              )
            }
          }
        }
      }
      ts.forEachChild(node, visitJsx)
    }
    visitJsx(sf)

    const visitUnguarded = (node: ts.Node) => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)
        || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && !checkedLiterals.has(node)) {
        for (const prop of extractCssVarReads(node.text, nonInheritingProps)) {
          violations.push(`${file}:${lineOf(sf, node)} reads non-inheriting ${prop} outside a style-paired JSX element`)
        }
      }
      ts.forEachChild(node, visitUnguarded)
    }
    visitUnguarded(sf)
  }

  return { nonInheritingProps, checkedCssReads, checkedJsxReads, violations }
}

describe("Non-inheriting CSS custom property static contract", () => {
  it("discovers every @property / CSS.registerProperty(inherits: false) in web and verifies every CSS & JSX consumer sets it on the same element", () => {
    const { cssFiles, tsFiles } = listProjectFiles()
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)
    expect(tsFiles.length).toBeGreaterThanOrEqual(200)

    const report = auditNonInheritingCssProperties({
      cssFiles: cssFiles.map((f) => ({ file: relFromWeb(f), source: readFileSync(f, "utf8") })),
      tsFiles: tsFiles.map((f) => ({ file: relFromWeb(f), source: readFileSync(f, "utf8") })),
    })

    expect([...report.nonInheritingProps].sort(cmp)).toEqual([
      "--app-edge-fade-color",
      "--drawer-frontmost-height",
      "--drawer-height",
      "--inbox-preview-fade-edge",
      "--nested-drawers",
    ])
    expect(report.violations).toEqual([])
    expect(report.nonInheritingProps.has("--stagger-delay")).toBe(false)
    expect(report.checkedCssReads).toBeGreaterThanOrEqual(4)
    expect(report.checkedJsxReads).toBeGreaterThanOrEqual(7)
  })

  it("catches dropped portal overlayStyle, ancestor-only style, mismatched style props, shadowed params, exported constants, descendant CSS rules, and dynamic registrations", () => {
    const modalSource = readFileSync(FULLSCREEN_MODAL_PATH, "utf8")
    const overlayStyleRe = /\s*overlayStyle=\{edgeStyle\}\n/
    expect(overlayStyleRe.test(modalSource)).toBe(true)

    const modalRegression = auditNonInheritingCssProperties({
      cssFiles: [],
      tsFiles: [
        { file: "src/theme.ts", source: 'CSS.registerProperty({ name: "--app-edge-fade-color", syntax: "*", inherits: false })' },
        { file: "src/modal.tsx", source: modalSource.replace(overlayStyleRe, "\n") },
      ],
    })
    expect(modalRegression.violations).toEqual([
      expect.stringContaining("<DialogContent> reads non-inheriting --app-edge-fade-color in overlayClassName without same-element overlayStyle binding"),
    ])

    const bad = auditNonInheritingCssProperties({
      cssFiles: [{
        file: "src/bad.css",
        source: [
          '@property --portal-bg { syntax: "<color>"; inherits: false; initial-value: transparent; }',
          "@keyframes other { from { --other: 0; } to { --other: 1; } }",
          ".descendant { background: var(--portal-bg, #fff); }",
          "body .child { background: var(--edge-var); }",
          "body::before { background: var(--edge-var); }",
          "html, .leaked { background: var(--edge-var); }",
          ".wrong-anim { animation: other 1s; color: var(--portal-bg); }",
          ".self-cycle { --portal-bg: var(--portal-bg); }",
        ].join("\n"),
      }],
      tsFiles: [{
        file: "src/bad.tsx",
        source: [
          'const VARS = ["--edge-var"] as const',
          'for (const name of VARS) CSS.registerProperty({ name, syntax: "*", inherits: false })',
          'doc.body.style.setProperty("--edge-var", "#000")',
          'export function registerDynamic(x: string) { CSS.registerProperty({ name: x, syntax: "*", inherits: false }) }',
          'const outerStyle = { "--edge-var": "#111" } as React.CSSProperties',
          'export const EXPORTED_CLS = "from-(--portal-bg)"',
          "export function BadComponents({ c, outerStyle }: { c?: string; outerStyle?: React.CSSProperties }) {",
          '  const s = c ? ({ "--edge-var": c } as React.CSSProperties) : undefined',
          "  return (",
          "    <div style={s}>",
          '      <div className="bg-(--edge-var,var(--app-bg))" />',
          '      <DialogContent style={s} overlayClassName="bg-(--edge-var)" />',
          '      <div style={{ backgroundColor: "var(--portal-bg)" }} />',
          '      <div style={outerStyle} className="bg-(--edge-var)" />',
          '      <div style={{ "--portal-bg": "#000" } as React.CSSProperties} className={EXPORTED_CLS} />',
          "    </div>",
          "  )",
          "}",
        ].join("\n"),
      }],
    })
    expect(bad.violations).toEqual([
      "src/bad.tsx:4 non-inheriting CSS.registerProperty() has unresolvable name",
      "src/bad.css :: .descendant reads non-inheriting --portal-bg without same-element declaration or @keyframes",
      "src/bad.css :: body .child reads non-inheriting --edge-var without same-element declaration or @keyframes",
      "src/bad.css :: body::before reads non-inheriting --edge-var without same-element declaration or @keyframes",
      "src/bad.css :: html, .leaked reads non-inheriting --edge-var without same-element declaration or @keyframes",
      "src/bad.css :: .wrong-anim reads non-inheriting --portal-bg without same-element declaration or @keyframes",
      "src/bad.css :: .self-cycle reads non-inheriting --portal-bg without same-element declaration or @keyframes",
      "src/bad.tsx:11 <div> reads non-inheriting --edge-var in className without same-element style binding",
      "src/bad.tsx:12 <DialogContent> reads non-inheriting --edge-var in overlayClassName without same-element overlayStyle binding",
      "src/bad.tsx:13 <div> reads non-inheriting --portal-bg in style without same-element style binding",
      "src/bad.tsx:14 <div> reads non-inheriting --edge-var in className without same-element style binding",
      "src/bad.tsx:6 reads non-inheriting --portal-bg outside a style-paired JSX element",
    ])

    const good = auditNonInheritingCssProperties({
      cssFiles: [{
        file: "src/good.css",
        source: [
          "/* @property --commented { inherits: false; } */",
          '@property --inherited-ok { syntax: "<color>"; inherits: true; initial-value: red; }',
          '@property --anim-var { syntax: "<percentage>"; inherits: false; initial-value: 0%; }',
          "@keyframes sweep { from { --anim-var: 0%; } to { --anim-var: 100%; } }",
          ".uses-inherited { color: var(--inherited-ok); }",
          ".self-decl { --anim-var: 50%; mask-image: linear-gradient(transparent var(--anim-var), black); }",
          ".self-anim { animation: sweep 1s linear; mask-image: linear-gradient(transparent var(--anim-var), black); }",
          '.literal-str::before { content: "var(--anim-var)"; }',
          "html[data-page] { background: var(--body-var, #fff); }",
          "html[data-shell] body { background: var(--body-var, #fff); }",
        ].join("\n"),
      }],
      tsFiles: [{
        file: "src/good.tsx",
        source: [
          'CSS.registerProperty({ name: "--body-var", syntax: "*", inherits: false })',
          'CSS.registerProperty({ name: "--inherited-js", syntax: "*", inherits: true })',
          'doc.body.style.setProperty("--body-var", "#111")',
          "export function Good({ c }: { c?: string }) {",
          '  const s = c ? ({ "--body-var": c } as React.CSSProperties) : undefined',
          '  const cls = "bg-(--body-var,var(--app-bg))"',
          "  return (",
          "    <>",
          "      <div style={s} className={cls} />",
          '      <DialogContent overlayStyle={{ ...s, opacity: 1 }} overlayClassName="bg-(--body-var)" />',
          '      <div style={{ "--anim-var": "10%", opacity: "var(--anim-var)" } as React.CSSProperties} />',
          '      <div className="bg-(--inherited-js)" />',
          "    </>",
          "  )",
          "}",
        ].join("\n"),
      }],
    })
    expect(good.violations).toEqual([])
  })
})
