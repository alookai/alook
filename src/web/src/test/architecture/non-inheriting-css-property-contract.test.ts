import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  type CssDeclaration,
  findClose,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
  stripQuotedStrings,
} from "./css-scan-utils"

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const SCAN_ROOTS = [path.join(WEB_ROOT, "src"), path.join(WEB_ROOT, "blog/src")] as const
const THEME_SYNC_PATH = path.join(WEB_ROOT, "src/components/theme/theme-color-sync.tsx")
const FULLSCREEN_MODAL_PATH = path.join(WEB_ROOT, "src/components/community/messages/markdown/message-block-fullscreen-modal.tsx")

const SKIP_DIR_RE = /(?:^|\/)(?:test|__tests__|tests|node_modules|\.next|\.open-next)(?:\/|$)/
const SKIP_FILE_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/
const VAR_READ_RE = /\bvar\(\s*(--[a-zA-Z0-9_-]+)(?=\s*[,)])/g
const TW_VAR_READ_RE = /(?:^|[\s"'`:/!])[a-zA-Z0-9_-]+-\((?:[a-z-]+:)?(--[a-zA-Z0-9_-]+)(?=\s*[,)])/g

type FileEntry = { file: string; source: string }
type ScanInput = { cssFiles: ReadonlyArray<FileEntry>; tsFiles: ReadonlyArray<FileEntry> }
type ScopedConst = { decl: ts.VariableDeclaration; expr: ts.Expression; exported: boolean }

const relFromWeb = (p: string) => path.relative(WEB_ROOT, p).replaceAll("\\", "/")
const lineOf = (sf: ts.SourceFile, node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
const parseTs = (file: string, source: string) =>
  ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)

function listProjectFiles() {
  const cssFiles: string[] = []
  const tsFiles: string[] = []
  for (const root of SCAN_ROOTS) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue
      const full = path.join(entry.parentPath, entry.name)
      if (SKIP_DIR_RE.test(path.relative(root, full).replaceAll("\\", "/"))) continue
      if (entry.name.endsWith(".css")) cssFiles.push(full)
      else if (/\.(?:ts|tsx)$/.test(entry.name) && !SKIP_FILE_RE.test(entry.name)) tsFiles.push(full)
    }
  }
  return { cssFiles: cssFiles.sort(), tsFiles: tsFiles.sort() }
}

function parseCssFile(cssText: string) {
  const nonInheritingProps: string[] = []
  const keyframeProps = new Map<string, Set<string>>()
  const rules: Array<{ selectors: string[]; decls: CssDeclaration[]; kfName?: string }> = []

  const walk = (body: string, parents: string[]) => {
    let declBuf = ""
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
      const blockEnd = findClose(body, endIdx, "{", "}")
      const blockBody = body.slice(endIdx + 1, blockEnd - 1)
      i = blockEnd
      if (!seg) continue
      if (seg.startsWith("@")) {
        const propMatch = /^@property\s+(--[a-zA-Z0-9_-]+)/i.exec(seg)
        if (propMatch) {
          if (parseCssDecls(blockBody).findLast((d) => d.property === "inherits")?.value.toLowerCase() === "false") {
            nonInheritingProps.push(propMatch[1]!)
          }
          continue
        }
        const kfMatch = /^@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(seg)
        if (kfMatch) {
          const name = kfMatch[1]!.replace(/^["']|["']$/g, "")
          const props = keyframeProps.get(name) ?? new Set<string>()
          const kfDecls: CssDeclaration[] = []
          for (let pos = 0; pos < blockBody.length; ) {
            const open = blockBody.indexOf("{", pos)
            if (open === -1) break
            const close = findClose(blockBody, open, "{", "}")
            for (const d of parseCssDecls(blockBody.slice(open + 1, close - 1))) {
              kfDecls.push(d)
              if (d.property.startsWith("--")) props.add(d.property)
            }
            pos = close
          }
          keyframeProps.set(name, props)
          if (kfDecls.length > 0) rules.push({ selectors: [`@keyframes ${name}`], decls: kfDecls, kfName: name })
          continue
        }
        const utilMatch = /^@utility\s+([a-zA-Z0-9_-]+)/i.exec(seg)
        if (utilMatch) walk(blockBody, [`.${utilMatch[1]!}`])
        else if (!/^@font-face\b/i.test(seg)) walk(blockBody, parents)
        continue
      }
      const raw = splitTopLevel(seg, ",")
      walk(blockBody, parents.length ? parents.flatMap((ps) => raw.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`))) : raw)
    }
    if (declBuf.trim() && parents.length > 0) {
      const decls = parseCssDecls(declBuf)
      if (decls.length > 0) rules.push({ selectors: parents, decls })
    }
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

function isNullishExpr(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  return u.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(u) && u.text === "undefined") || ts.isVoidExpression(u)
}

function bindingHasName(binding: ts.BindingName, name: string): boolean {
  return ts.isIdentifier(binding)
    ? binding.text === name
    : binding.elements.some((el) => ts.isBindingElement(el) && bindingHasName(el.name, name))
}

function findScopedConst(fromNode: ts.Node, name: string): ScopedConst | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingHasName(p.name, name))) return undefined
    if (ts.isCatchClause(cur) && cur.variableDeclaration && bindingHasName(cur.variableDeclaration.name, name)) return undefined
    if ((ts.isForOfStatement(cur) || ts.isForInStatement(cur)) && ts.isVariableDeclarationList(cur.initializer)
      && cur.initializer.declarations.some((d) => bindingHasName(d.name, name))) return undefined
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur) && !ts.isCaseClause(cur) && !ts.isDefaultClause(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      const exported = Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) {
          return isConst && decl.initializer ? { decl, expr: unwrap(decl.initializer), exported } : undefined
        }
        if (bindingHasName(decl.name, name)) return undefined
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
    const parts = u.elements.map((el) =>
      ts.isSpreadElement(el) || ts.isOmittedExpression(el) ? null : resolveStaticStrings(el, el, depth + 1),
    )
    return parts.every(Boolean) ? parts.flatMap((p) => p!) : null
  }
  if (!ts.isIdentifier(u)) return null
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isForOfStatement(cur) && ts.isVariableDeclarationList(cur.initializer)) {
      const decl = cur.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && decl.name.text === u.text) {
        return resolveStaticStrings(cur.expression, cur, depth + 1)
      }
    }
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parameters[0]
      && ts.isIdentifier(cur.parameters[0].name) && cur.parameters[0].name.text === u.text
      && cur.parent && ts.isCallExpression(cur.parent) && ts.isPropertyAccessExpression(cur.parent.expression)
      && cur.parent.expression.name.text === "forEach") {
      return resolveStaticStrings(cur.parent.expression.expression, cur.parent, depth + 1)
    }
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => bindingHasName(p.name, u.text))) return null
  }
  const bound = findScopedConst(fromNode, u.text)?.expr
  return bound ? resolveStaticStrings(bound, bound, depth + 1) : null
}

function propKeyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression) ? name.expression.text : undefined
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
  const bound = findScopedConst(call, callee.text)?.expr
  return Boolean(bound && ts.isPropertyAccessExpression(bound) && bound.name.text === "registerProperty" && isCssNamespace(bound.expression))
}

function getRootStyleTarget(call: ts.CallExpression): "html" | "body" | null {
  const callee = unwrap(call.expression)
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "setProperty") return null
  const styleObj = unwrap(callee.expression)
  if (!ts.isPropertyAccessExpression(styleObj) || styleObj.name.text !== "style") return null
  const target = unwrap(styleObj.expression)
  if (!ts.isPropertyAccessExpression(target)) return null
  const kind = target.name.text === "body" ? "body" : target.name.text === "documentElement" ? "html" : null
  if (!kind) return null
  const doc = unwrap(target.expression)
  const isDoc = (ts.isIdentifier(doc) && /^(?:document|doc)$/.test(doc.text))
    || (ts.isPropertyAccessExpression(doc) && /^(?:document|ownerDocument|contentDocument)$/.test(doc.name.text))
  return isDoc ? kind : null
}

function collectNodeLiterals(node: ts.Node, out: string[] = [], usedDecls?: Set<ts.VariableDeclaration>, depth = 0): string[] {
  if (depth > 3) return out
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text)
  } else if (ts.isTemplateExpression(node)) {
    out.push(node.head.text)
    for (const span of node.templateSpans) {
      collectNodeLiterals(span.expression, out, usedDecls, depth)
      out.push(span.literal.text)
    }
  } else if (ts.isIdentifier(node)) {
    const bound = findScopedConst(node, node.text)
    if (bound) {
      if (!bound.exported) usedDecls?.add(bound.decl)
      collectNodeLiterals(bound.expr, out, usedDecls, depth + 1)
    }
  } else {
    ts.forEachChild(node, (child) => { collectNodeLiterals(child, out, usedDecls, depth) })
  }
  return out
}

function styleExprSetsProp(expr: ts.Expression, prop: string, fromNode: ts.Node, depth = 0): boolean {
  if (depth > 4) return false
  const u = unwrap(expr)
  if (ts.isObjectLiteralExpression(u)) {
    let sets = false
    for (const p of u.properties) {
      if (ts.isSpreadAssignment(p) && styleExprSetsProp(p.expression, prop, p, depth + 1)) {
        sets = true
      } else if (ts.isPropertyAssignment(p) && propKeyName(p.name) === prop) {
        const init = unwrap(p.initializer)
        const isEmpty = (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) && init.text.trim() === ""
        const isSelfRef = collectNodeLiterals(init).some((l) => extractCssVarReads(l, new Set([prop])).length > 0)
        sets = !isNullishExpr(init) && !isEmpty && !isSelfRef
      }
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
  const bound = ts.isIdentifier(u) ? findScopedConst(fromNode, u.text)?.expr : undefined
  return bound ? styleExprSetsProp(bound, prop, bound, depth + 1) : false
}

function isValueIdentifier(node: ts.Identifier): boolean {
  const p = node.parent
  if (!p) return false
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p)) && p.name === node) return false
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === node) return false
  if (ts.isBindingElement(p) && p.propertyName === node) return false
  return !ts.isTypeNode(p) && !ts.isImportSpecifier(p) && !ts.isExportSpecifier(p)
}

function auditNonInheritingCssProperties(input: ScanInput) {
  const nonInheritingProps = new Set<string>()
  const htmlWriters = new Set<string>()
  const bodyWriters = new Set<string>()
  const globalKeyframes = new Map<string, Set<string>>()
  const violations: string[] = []

  const parsedCss = input.cssFiles.map(({ file, source }) => {
    const parsed = parseCssFile(source)
    for (const prop of parsed.nonInheritingProps) nonInheritingProps.add(prop)
    for (const [kf, props] of parsed.keyframeProps) {
      const target = globalKeyframes.get(kf) ?? new Set<string>()
      for (const p of props) target.add(p)
      globalKeyframes.set(kf, target)
    }
    return { file, parsed }
  })

  for (const { file, source } of input.tsFiles) {
    if (!source.includes("registerProperty") && !source.includes("setProperty")) continue
    const sf = parseTs(file, source)
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isRegisterPropertyCall(node)) {
        const arg0 = node.arguments[0] ? unwrap(node.arguments[0]) : undefined
        const desc = arg0 && ts.isIdentifier(arg0) ? findScopedConst(node, arg0.text)?.expr : arg0
        if (!desc || !ts.isObjectLiteralExpression(desc)) {
          violations.push(`${file}:${lineOf(sf, node)} dynamic CSS.registerProperty()`)
        } else {
          const props = new Map<string, ts.Expression>()
          let hasSpread = false
          for (const p of desc.properties) {
            if (ts.isSpreadAssignment(p)) {
              hasSpread = true
            } else if (ts.isShorthandPropertyAssignment(p)) {
              props.set(p.name.text, p.name)
            } else if (ts.isPropertyAssignment(p)) {
              const k = propKeyName(p.name)
              if (k) props.set(k, p.initializer)
            }
          }
          const uInh = props.get("inherits") ? unwrap(props.get("inherits")!) : undefined
          const inhNode = uInh && ts.isIdentifier(uInh) ? findScopedConst(node, uInh.text)?.expr : uInh
          if (hasSpread || inhNode?.kind !== ts.SyntaxKind.TrueKeyword) {
            const names = props.get("name") ? resolveStaticStrings(props.get("name")!, node) : null
            if (!names?.length || names.some((n) => !n.startsWith("--"))) {
              violations.push(`${file}:${lineOf(sf, node)} unresolvable CSS.registerProperty()`)
            } else {
              for (const n of names) nonInheritingProps.add(n)
            }
          }
        }
      } else if (ts.isCallExpression(node) && node.arguments[0]) {
        const target = getRootStyleTarget(node)
        if (target) {
          const set = target === "html" ? htmlWriters : bodyWriters
          for (const n of resolveStaticStrings(node.arguments[0], node) ?? []) if (n.startsWith("--")) set.add(n)
        }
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
      const selfProvided = new Set<string>(rule.kfName ? (globalKeyframes.get(rule.kfName) ?? []) : [])
      for (const d of rule.decls) {
        if (d.property.startsWith("--") && !extractCssVarReads(stripQuotedStrings(d.value), nonInheritingProps).includes(d.property)) {
          selfProvided.add(d.property)
        }
        if (d.property === "animation" || d.property === "animation-name") {
          for (const token of d.value.split(/[\s,]+/)) {
            for (const p of globalKeyframes.get(token.replace(/^["']|["']$/g, "")) ?? []) selfProvided.add(p)
          }
        }
      }
      for (const d of rule.decls) {
        for (const prop of extractCssVarReads(stripQuotedStrings(d.value), nonInheritingProps)) {
          checkedCssReads += 1
          if (selfProvided.has(prop)) continue
          const allDirect = !rule.kfName && rule.selectors.every((sel) => {
            const tag = getSubjectTag(sel)
            return (tag === "html" && htmlWriters.has(prop)) || (tag === "body" && bodyWriters.has(prop))
          })
          if (!allDirect) violations.push(`${file} :: ${rule.selectors.join(", ")} -> ${prop}`)
        }
      }
    }
  }

  const propList = [...nonInheritingProps]
  for (const { file, source } of input.tsFiles) {
    if (!propList.some((p) => source.includes(p))) continue
    const sf = parseTs(file, source)
    const guardedInits = new Set<ts.Node>()
    const guardedConstDecls = new Set<ts.VariableDeclaration>()

    const visitJsx = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name) || !attr.initializer) continue
          const attrName = attr.name.text
          const isClass = attrName === "className" || attrName.endsWith("ClassName")
          const isStyle = attrName === "style" || attrName.endsWith("Style")
          if (!isClass && !isStyle) continue

          guardedInits.add(attr.initializer)
          const reads = new Set(collectNodeLiterals(attr.initializer, [], guardedConstDecls).flatMap((l) => extractCssVarReads(l, nonInheritingProps)))
          if (reads.size === 0) continue

          const pairedName = isStyle ? attrName : attrName === "className" ? "style" : `${attrName.slice(0, -"ClassName".length)}Style`
          const pairedAttr = node.attributes.properties.find(
            (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === pairedName,
          )
          const pairedExpr = pairedAttr?.initializer && ts.isJsxExpression(pairedAttr.initializer) ? pairedAttr.initializer.expression : undefined
          for (const prop of reads) {
            checkedJsxReads += 1
            if (!pairedExpr || !styleExprSetsProp(pairedExpr, prop, pairedAttr!)) {
              violations.push(`${file}:${lineOf(sf, attr)} <${node.tagName.getText(sf)}> ${attrName} -> ${prop} (missing ${pairedName})`)
            }
          }
        }
      }
      ts.forEachChild(node, visitJsx)
    }
    visitJsx(sf)

    const visitUnguarded = (node: ts.Node) => {
      if (guardedInits.has(node) || (ts.isVariableDeclaration(node) && guardedConstDecls.has(node))) return
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
        for (const prop of extractCssVarReads(node.text, nonInheritingProps)) violations.push(`${file}:${lineOf(sf, node)} unguarded ${prop}`)
        return
      }
      if (ts.isIdentifier(node) && isValueIdentifier(node)) {
        const bound = findScopedConst(node, node.text)
        if (bound && guardedConstDecls.has(bound.decl)) {
          for (const prop of new Set(collectNodeLiterals(bound.expr).flatMap((l) => extractCssVarReads(l, nonInheritingProps)))) {
            violations.push(`${file}:${lineOf(sf, node)} unguarded ${node.text} -> ${prop}`)
          }
        }
        return
      }
      ts.forEachChild(node, visitUnguarded)
    }
    visitUnguarded(sf)
  }

  return { nonInheritingProps, checkedCssReads, checkedJsxReads, violations }
}

describe("Non-inheriting CSS custom property static contract", () => {
  it("verifies every @property / CSS.registerProperty(inherits: false) consumer in web", () => {
    const { cssFiles, tsFiles } = listProjectFiles()
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)
    expect(tsFiles.length).toBeGreaterThanOrEqual(200)
    const report = auditNonInheritingCssProperties({
      cssFiles: cssFiles.map((f) => ({ file: relFromWeb(f), source: readFileSync(f, "utf8") })),
      tsFiles: tsFiles.map((f) => ({ file: relFromWeb(f), source: readFileSync(f, "utf8") })),
    })
    expect(report.violations).toEqual([])
    expect(report.nonInheritingProps.size).toBeGreaterThanOrEqual(4)
    expect([...report.nonInheritingProps]).toEqual(
      expect.arrayContaining(["--app-edge-fade-color", "--drawer-height", "--inbox-preview-fade-edge"]),
    )
    expect(report.nonInheritingProps.has("--stagger-delay")).toBe(false)
    expect(report.checkedCssReads).toBeGreaterThanOrEqual(3)
    expect(report.checkedJsxReads).toBeGreaterThanOrEqual(7)
  })

  it("catches portal/overlay drops, root/body mismatch, shared-const leakage, destructuring shadowing, self-cycles, and nested CSS rules accurately", () => {
    const modalSource = readFileSync(FULLSCREEN_MODAL_PATH, "utf8")
    const overlayStyleRe = /\boverlayStyle=\{[^}]+\}/
    expect(overlayStyleRe.test(modalSource)).toBe(true)
    expect(auditNonInheritingCssProperties({
      cssFiles: [],
      tsFiles: [
        { file: "src/theme-color-sync.tsx", source: readFileSync(THEME_SYNC_PATH, "utf8") },
        { file: "src/modal.tsx", source: modalSource.replace(overlayStyleRe, "") },
      ],
    }).violations).toEqual([
      expect.stringContaining("<DialogContent> overlayClassName -> --app-edge-fade-color (missing overlayStyle)"),
    ])

    const bad = auditNonInheritingCssProperties({
      cssFiles: [{
        file: "b.css",
        source: [
          '@property --p { syntax: "<color>"; inherits: false; initial-value: transparent; }',
          "@keyframes k0 { from { --o: 0; } to { --o: 1; } } @keyframes kBad { from { color: var(--p); } }",
          ".d { background: var(--p, #fff); } html[data-p] { background: var(--e); } :root { background: var(--e); }",
          "body .c { background: var(--e); } body::before { background: var(--e); } body { color: var(--f); }",
          "html, .leak { background: var(--e); } .wa { animation: k0 1s; color: var(--p); } .sc { --p: var(--p); }",
        ].join("\n"),
      }],
      tsFiles: [{
        file: "b.tsx",
        source: [
          'const V = ["--e", "--f"] as const; for (const name of V) CSS.registerProperty({ name, syntax: "*", inherits: false })',
          'doc.body.style.setProperty("--e", "#000"); card.body.style.setProperty("--f", "#000")',
          'export function dyn(x: string) { CSS.registerProperty({ name: x, syntax: "*", inherits: false }) }',
          'const outerS = { "--e": "#1" }; const sh = { "--e": "#1" }; export const EXP = "from-(--p)"',
          "export function Bad({ c, outerS }: { c?: string; outerS?: React.CSSProperties }) {",
          '  const s = c ? { "--e": c } : undefined; const [sh] = useState(undefined); const shared = "bg-(--e)"',
          '  return <div style={s}><div className="bg-(--e,var(--app-bg))" /><DialogContent style={s} overlayClassName="bg-(--e)" />',
          '    <div style={{ backgroundColor: "var(--p)" }} /><div style={{ "--p": "var(--p)" }} className="bg-(--p)" />',
          '    <div style={outerS} className="bg-(--e)" /><div style={sh} className="bg-(--e)" />',
          '    <div style={{ "--p": "#0" }} className={EXP} /><div style={s} className={shared} /><Modal slotProps={{ backdrop: { className: shared } }} /></div>',
          "}",
        ].join("\n"),
      }],
    })
    expect(bad.violations).toEqual([
      "b.tsx:3 unresolvable CSS.registerProperty()",
      "b.css :: @keyframes kBad -> --p",
      "b.css :: .d -> --p",
      "b.css :: html[data-p] -> --e",
      "b.css :: :root -> --e",
      "b.css :: body .c -> --e",
      "b.css :: body::before -> --e",
      "b.css :: body -> --f",
      "b.css :: html, .leak -> --e",
      "b.css :: .wa -> --p",
      "b.css :: .sc -> --p",
      "b.tsx:7 <div> className -> --e (missing style)",
      "b.tsx:7 <DialogContent> overlayClassName -> --e (missing overlayStyle)",
      "b.tsx:8 <div> style -> --p (missing style)",
      "b.tsx:8 <div> style -> --p (missing style)",
      "b.tsx:8 <div> className -> --p (missing style)",
      "b.tsx:9 <div> className -> --e (missing style)",
      "b.tsx:9 <div> className -> --e (missing style)",
      "b.tsx:4 unguarded --p",
      "b.tsx:10 unguarded shared -> --e",
    ])

    const good = auditNonInheritingCssProperties({
      cssFiles: [
        { file: "kf.css", source: '@property --a { syntax: "<percentage>"; inherits: false; initial-value: 0%; } @keyframes "sw" { from { --a: 0%; } to { --a: 100%; } }' },
        {
          file: "g.css",
          source: [
            '/* @property --cmt { inherits: false; } */ @property --ok { syntax: "<color>"; inherits: true; initial-value: red; }',
            '.u { color: var(--ok); } .sd { --a: 50%; mask-image: linear-gradient(transparent var(--a), black); }',
            '.sa { animation: "sw" 1s linear; mask-image: linear-gradient(transparent var(--a), black); }',
            ".ns { --a: 10%; @media (min-width: 640px) { --a: 20%; } mask-image: linear-gradient(transparent var(--a), black); }",
            '.str::before { content: "var(--a)"; } html[data-p], :root { background: var(--h, #fff); } html[data-s] body { background: var(--b, #fff); }',
          ].join("\n"),
        },
      ],
      tsFiles: [{
        file: "g.tsx",
        source: [
          'CSS.registerProperty({ name: "--b", syntax: "*", inherits: false }); CSS.registerProperty({ name: "--h", syntax: "*", inherits: false })',
          'CSS.registerProperty({ name: "--ok-js", syntax: "*", inherits: true })',
          'doc.body.style.setProperty("--b", "#1"); document.documentElement.style.setProperty("--h", "#2")',
          'export function Good({ c }: { c?: string }) { const s = c ? { "--b": c } : undefined; const cls = "bg-(--b,var(--app-bg))"',
          '  return <><div style={s} className={cls} /><DialogContent overlayStyle={{ ...s, opacity: 1 }} overlayClassName="bg-(--b)" />',
          '    <div style={{ "--a": "10%", opacity: "var(--a)" }} /><div className="bg-(--ok-js)" /></> }',
        ].join("\n"),
      }],
    })
    expect(good.violations).toEqual([])
  })
})
