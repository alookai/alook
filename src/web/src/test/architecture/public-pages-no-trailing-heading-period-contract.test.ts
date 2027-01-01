import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

const PUBLIC_HEADING_TARGETS = [
  ...[
    "(auth)", "(home)", "(public-community)", "compare", "agents", "solutions", "tools", "pricing", "security",
    "download", "changelog", "contact", "demo", "privacy", "terms", "dpa",
    "discord-alternative", "multiplayer-ai", "chatgpt-group-chat", "claude-group-chat",
    "ai-team-chat", "slack-alternative",
  ].map((route) => `src/web/src/app/${route}`),
  ...[
    "compare", "agents", "solutions", "tools", "download", "home",
    "marketing", "pricing", "privacy", "terms", "dpa",
  ].map(
    (dir) => `src/web/src/components/${dir}`,
  ),
  "src/web/src/lib/compare.ts",
  "src/web/src/lib/compare-workspace-pages.ts",
  "src/web/src/lib/agents.ts",
  ...[
    "src/app/blog/(index)", "src/app/blog/[slug]", "src/app/blog/layout.tsx", "src/app/blog/blog-footer.tsx",
    "src/app/tutorials", "src/app/usecases", "src/components/blog",
  ].map((target) => `src/web/blog/${target}`),
]

const HEADING_TAGS = new Set(["h1", "h2", "h3", "HandAccent"])
const HEADING_FIELD_NAMES = new Set([
  "heroTitle", "verdictTitle", "tableTitle", "pillarsTitle", "ctaTitle",
  "closingHeading", "headline", "heading", "headingAccent", "headlineTail", "headlineAccent",
])
const SCOPED_HEADING_ARRAYS: Record<string, string> = {
  LANDING_GALLERY: "label",
  LANDING_VALUES: "title",
  features: "title",
}
const ALLOWED_TRAILING_EXT_RE = /\.(?:md|jsonc?|toml|tsx?|jsx?|css|ya?ml|txt|sh|html|xml|env)$/i

function hasForbiddenTrailingPeriod(text: string): boolean {
  const trimmed = text.replace(/\s+/g, " ").trim()
  if (!trimmed.endsWith(".")) return false
  if (trimmed.endsWith("...")) return false
  if (ALLOWED_TRAILING_EXT_RE.test(trimmed)) return false
  return true
}

function collectPublicFiles(target: string, files: string[] = []): string[] {
  const fullPath = resolve(REPO_ROOT, target)
  if (!existsSync(fullPath)) throw new Error(`Missing public contract target: ${target}`)
  if (statSync(fullPath).isFile()) { files.push(fullPath); return files }
  for (const entry of readdirSync(fullPath, { withFileTypes: true })) {
    const nextPath = join(fullPath, entry.name)
    if (entry.isDirectory()) collectPublicFiles(relative(REPO_ROOT, nextPath), files)
    else if (/\.tsx?$/.test(entry.name) && !/\.(?:test|spec|stories)\.tsx?$/.test(entry.name)) files.push(nextPath)
  }
  return files
}

const MESSAGES_EN_PATH = resolve(REPO_ROOT, "src/web/messages/en.json")

function loadMessageCatalog(): Readonly<Record<string, string>> {
  const raw = JSON.parse(readFileSync(MESSAGES_EN_PATH, "utf8")) as Record<string, unknown>
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k !== "$schema" && typeof v === "string") out[k] = v
  }
  return out
}

function extractStaticText(expr: ts.Expression, messages?: Readonly<Record<string, string>>): string | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  if (ts.isTemplateExpression(expr)) {
    const tail = expr.templateSpans[expr.templateSpans.length - 1]?.literal.text ?? ""
    return tail ? `\${expr}${tail}` : undefined
  }
  if (ts.isParenthesizedExpression(expr)) return extractStaticText(expr.expression, messages)
  if (
    messages
    && ts.isCallExpression(expr)
    && ts.isPropertyAccessExpression(expr.expression)
    && ts.isIdentifier(expr.expression.expression)
    && expr.expression.expression.text === "m"
  ) {
    const value = messages[expr.expression.name.text]
    if (typeof value === "string") return value
  }
  return undefined
}

function extractJsxText(children: ts.NodeArray<ts.JsxChild>, messages?: Readonly<Record<string, string>>): string {
  const parts: string[] = []
  for (const child of children) {
    if (ts.isJsxText(child)) {
      const text = child.text.replace(/\s+/g, " ")
      if (text.trim()) parts.push(text)
    } else if (ts.isJsxElement(child)) {
      const nested = extractJsxText(child.children, messages)
      if (nested) parts.push(nested)
    } else if (ts.isJsxFragment(child)) {
      const nested = extractJsxText(child.children, messages)
      if (nested) parts.push(nested)
    } else if (ts.isJsxExpression(child) && child.expression) {
      const lit = extractStaticText(child.expression, messages)
      if (lit !== undefined) parts.push(lit)
      else parts.push("${expr}")
    }
  }
  return parts.join("").replace(/\s+/g, " ").trim()
}

function getPropertyName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
  return undefined
}

function findTrailingHeadingPeriodViolations(
  filePath: string,
  content: string,
  messages?: Readonly<Record<string, string>>,
): string[] {
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  const violations: string[] = []
  const report = (node: ts.Node, label: string, value: string): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    violations.push(`${filePath}:${line} ${label} ends with trailing period: "${value}"`)
  }

  const checkHeadingValue = (node: ts.Node, label: string, expr: ts.Expression): void => {
    const staticText = extractStaticText(expr, messages)
    if (staticText && hasForbiddenTrailingPeriod(staticText)) {
      report(node, label, staticText)
    }
  }

  const visit = (node: ts.Node, scopedArray: string | null = null): void => {
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText(sf)
      if (HEADING_TAGS.has(tag)) {
        const text = extractJsxText(node.children, messages)
        if (hasForbiddenTrailingPeriod(text)) report(node, `<${tag}>`, text)
      }
    } else if (ts.isPropertyAssignment(node)) {
      const prop = getPropertyName(node.name)
      if (prop && HEADING_FIELD_NAMES.has(prop)) {
        checkHeadingValue(node, `field "${prop}"`, node.initializer)
      } else if (prop === "demoHeading" && ts.isObjectLiteralExpression(node.initializer)) {
        for (const member of node.initializer.properties) {
          if (ts.isPropertyAssignment(member) && getPropertyName(member.name) === "accent") {
            checkHeadingValue(member, 'field "demoHeading.accent"', member.initializer)
          }
        }
      } else if (scopedArray && prop === SCOPED_HEADING_ARRAYS[scopedArray]) {
        checkHeadingValue(node, `field "${scopedArray}[].${prop}"`, node.initializer)
      }
    }

    const nextScoped =
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text in SCOPED_HEADING_ARRAYS
        ? node.name.text
        : scopedArray
    ts.forEachChild(node, (child) => visit(child, nextScoped))
  }

  visit(sf)
  return violations
}

describe("public pages no trailing heading period contract", () => {
  it("forbids trailing periods on public h1/h2/h3, HandAccent, heading data fields, and changelog summaries", () => {
    const files = PUBLIC_HEADING_TARGETS.flatMap((target) => collectPublicFiles(target))
    const relPaths = files.map((file) => relative(REPO_ROOT, file).replaceAll("\\", "/"))
    expect(files.length).toBeGreaterThan(0)

    const messages = loadMessageCatalog()
    const violations = files.flatMap((file, i) =>
      findTrailingHeadingPeriodViolations(relPaths[i], readFileSync(file, "utf8"), messages),
    )

    const changelogPath = resolve(REPO_ROOT, "src/web/src/lib/changelog.json")
    const entries = JSON.parse(readFileSync(changelogPath, "utf8")) as Array<{ version: string; summary: string }>
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      if (hasForbiddenTrailingPeriod(entry.summary)) {
        violations.push(`src/web/src/lib/changelog.json (${entry.version}) summary ends with trailing period: "${entry.summary}"`)
      }
    }

    expect(violations).toEqual([])
  })

  it("catches trailing periods while allowing ellipsis, question marks, filenames, and clean headings", () => {
    const bad = findTrailingHeadingPeriodViolations("synthetic.tsx", `
      export const View = () => (
        <>
          <h1>Ship faster.</h1>
          <h2>Included on <HandAccent>every plan</HandAccent>.</h2>
          <h3>Skip the bloat.</h3>
          <p><HandAccent>Look inside.</HandAccent></p>
        </>
      )
      export const LANDING_GALLERY = [{ scene: "machine", label: "Keep everything local." }]
      export const LANDING_VALUES = [{ title: "Own your work." }]
      const features = [{ id: "automation", title: "Agents jump in." }]
      export const data = {
        headline: "Pick up where you left off.",
        demoHeading: { lead: "One shared room.", accent: "Humans and AI together." },
      }
    `)
    expect(bad).toHaveLength(9)
    expect(bad.some((msg) => msg.includes('LANDING_GALLERY[].label'))).toBe(true)
    expect(bad.some((msg) => msg.includes('LANDING_VALUES[].title'))).toBe(true)
    expect(bad.some((msg) => msg.includes('features[].title'))).toBe(true)

    const good = findTrailingHeadingPeriodViolations("clean.tsx", `
      export const View = () => (
        <>
          <h1>Agents and humans</h1>
          <h2>Wait for it...</h2>
          <h2>Ready to start?</h2>
          <h3>Edit AGENTS.md</h3>
          <h3>Validate settings.json</h3>
          <h3>Configure config.toml</h3>
          <h2>Included on <HandAccent>every plan</HandAccent></h2>
        </>
      )
      export const LANDING_GALLERY = [{ scene: "machine", label: "Keep everything local" }]
      export const LANDING_VALUES = [{ title: "Own your work" }]
      const features = [{ id: "automation", title: "Agents jump in" }]
      export const data = {
        headline: "Pick up where you left off",
        demoHeading: { lead: "One shared room.", accent: "Humans and AI together" },
      }
    `)
    expect(good).toEqual([])

    const paraglideBad = findTrailingHeadingPeriodViolations(
      "synthetic-paraglide.tsx",
      `
        export const View = () => <h2>{m.bad_title()}</h2>
        export const LANDING_VALUES = [{ title: m.bad_value() }]
      `,
      { bad_title: "Ship faster.", bad_value: "Own your work." },
    )
    expect(paraglideBad).toHaveLength(2)

    const paraglideGood = findTrailingHeadingPeriodViolations(
      "synthetic-paraglide-good.tsx",
      `
        export const View = () => <h2>{m.good_title()}</h2>
        export const LANDING_VALUES = [{ title: m.good_value() }]
      `,
      { good_title: "Ship faster", good_value: "Own your work" },
    )
    expect(paraglideGood).toEqual([])
  })
})
