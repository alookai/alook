import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"

export interface TestIdRegistryEntry {
  key: string
  kind: "static" | "dynamic"
  prefix: string
}

export interface CssPrefixMatch {
  file: string
  line: number
  prefix: string
  caseInsensitive: boolean
}

export interface CssTestIdPrefixCollision {
  file: string
  line: number
  prefix: string
  matchedEntries: TestIdRegistryEntry[]
}

const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "out", "storybook-static", ".audit-report"])

function extractStaticPrefixFromExpression(expr: ts.Expression): { kind: "static" | "dynamic"; prefix: string } | null {
  let current = expr
  while (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
  ) {
    current = current.expression
  }

  if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
    return { kind: "static", prefix: current.text }
  }
  if (ts.isTemplateExpression(current)) {
    return { kind: "dynamic", prefix: current.head.text }
  }
  if (ts.isArrowFunction(current) || ts.isFunctionExpression(current)) {
    if (!ts.isBlock(current.body)) {
      const inner = extractStaticPrefixFromExpression(current.body)
      return inner ? { kind: "dynamic", prefix: inner.prefix } : null
    }
    for (const stmt of current.body.statements) {
      if (ts.isReturnStatement(stmt) && stmt.expression) {
        const inner = extractStaticPrefixFromExpression(stmt.expression)
        return inner ? { kind: "dynamic", prefix: inner.prefix } : null
      }
    }
  }
  return null
}

function getPropertyKeyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text
  }
  return null
}

export function extractTestIdRegistryEntries(
  sourceText: string,
  fileName = "testids.ts",
  variableName = "tid",
): TestIdRegistryEntry[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true)
  const entries: TestIdRegistryEntry[] = []

  function visitObjectLiteral(obj: ts.ObjectLiteralExpression) {
    for (const prop of obj.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = getPropertyKeyName(prop.name)
        if (!key) continue
        const extracted = extractStaticPrefixFromExpression(prop.initializer)
        if (extracted && extracted.prefix.length > 0) {
          entries.push({ key, kind: extracted.kind, prefix: extracted.prefix })
        }
      } else if (ts.isGetAccessorDeclaration(prop) && prop.body) {
        const key = getPropertyKeyName(prop.name)
        if (!key) continue
        for (const stmt of prop.body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) {
            const extracted = extractStaticPrefixFromExpression(stmt.expression)
            if (extracted && extracted.prefix.length > 0) {
              entries.push({ key, kind: extracted.kind, prefix: extracted.prefix })
            }
            break
          }
        }
      } else if (ts.isMethodDeclaration(prop) && prop.body) {
        const key = getPropertyKeyName(prop.name)
        if (!key) continue
        for (const stmt of prop.body.statements) {
          if (ts.isReturnStatement(stmt) && stmt.expression) {
            const extracted = extractStaticPrefixFromExpression(stmt.expression)
            if (extracted && extracted.prefix.length > 0) {
              entries.push({ key, kind: "dynamic", prefix: extracted.prefix })
            }
            break
          }
        }
      }
    }
  }

  function visit(node: ts.Node) {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === variableName
      && node.initializer
    ) {
      let init = node.initializer
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) {
        init = init.expression
      }
      if (ts.isObjectLiteralExpression(init)) {
        visitObjectLiteral(init)
      }
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return entries
}

function maskCssCommentsPreservingNewlines(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
}

const DATA_TESTID_PREFIX_RE = /\[\s*data-testid\s*\^=\s*(?:"([^"]+)"|'([^']+)'|([^\s\]"']+))\s*(?:([is])\s*)?\]/gi

function countLineAtOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

export function extractCssDataTestIdPrefixSelectors(css: string, file: string): CssPrefixMatch[] {
  const masked = maskCssCommentsPreservingNewlines(css)
  const matches: CssPrefixMatch[] = []
  const seenPerLine = new Set<string>()
  DATA_TESTID_PREFIX_RE.lastIndex = 0

  let match: RegExpExecArray | null
  while ((match = DATA_TESTID_PREFIX_RE.exec(masked)) !== null) {
    const prefix = match[1] ?? match[2] ?? match[3] ?? ""
    if (!prefix) continue
    const line = countLineAtOffset(masked, match.index)
    const caseInsensitive = (match[4] ?? "").toLowerCase() === "i"
    const dedupeKey = `${line}:${prefix}:${caseInsensitive ? "i" : "s"}`
    if (seenPerLine.has(dedupeKey)) continue
    seenPerLine.add(dedupeKey)
    matches.push({ file, line, prefix, caseInsensitive })
  }

  return matches
}

export function findCssTestIdPrefixCollisions(
  stylesheets: ReadonlyArray<{ file: string; content: string }>,
  registryEntries: readonly TestIdRegistryEntry[],
): CssTestIdPrefixCollision[] {
  const collisions: CssTestIdPrefixCollision[] = []

  for (const sheet of stylesheets) {
    const selectors = extractCssDataTestIdPrefixSelectors(sheet.content, sheet.file)
    for (const sel of selectors) {
      const normalizedPrefix = sel.caseInsensitive ? sel.prefix.toLowerCase() : sel.prefix
      const matched = registryEntries.filter((entry) => {
        const entryPrefix = sel.caseInsensitive ? entry.prefix.toLowerCase() : entry.prefix
        return entryPrefix.startsWith(normalizedPrefix)
      })
      if (matched.length > 1) {
        collisions.push({
          file: sel.file,
          line: sel.line,
          prefix: sel.prefix,
          matchedEntries: matched,
        })
      }
    }
  }

  return collisions
}

export function collectCssFiles(rootDir: string, scanRoots: readonly string[]): Array<{ file: string; content: string }> {
  const files: Array<{ file: string; content: string }> = []

  function walk(dir: string) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        walk(resolve(dir, entry.name))
      } else if (entry.isFile() && entry.name.endsWith(".css")) {
        const abs = resolve(dir, entry.name)
        const rel = relative(rootDir, abs).replaceAll("\\", "/")
        files.push({ file: rel, content: readFileSync(abs, "utf8") })
      }
    }
  }

  for (const relRoot of scanRoots) {
    walk(resolve(rootDir, relRoot))
  }

  return files.sort((a, b) => a.file.localeCompare(b.file))
}

export function formatCollisionReport(collisions: readonly CssTestIdPrefixCollision[]): string {
  return collisions
    .map((collision) => {
      const targets = collision.matchedEntries
        .map((entry) => `${entry.key} (${entry.prefix}${entry.kind === "dynamic" ? "*" : ""})`)
        .join(", ")
      return `${collision.file}:${collision.line}: [data-testid^="${collision.prefix}"] collides across ${collision.matchedEntries.length} testids.ts entries [${targets}] — use an explicit data-slot attribute instead`
    })
    .join("\n")
}
