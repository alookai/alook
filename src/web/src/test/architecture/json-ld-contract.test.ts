import { readdirSync, readFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTsFixture, unwrapTsExpression, walkProductionTs } from "./ts-scan-utils"

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))
const WEB_SRC_DIR = resolve(REPO_ROOT, "src/web/src")
const BLOG_SRC_DIR = resolve(REPO_ROOT, "src/web/blog/src")
const BLOG_CONTENT_DIR = resolve(REPO_ROOT, "src/web/blog/src/content")

function getPropName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text
  return undefined
}

function getJsxAttr(attrs: ts.JsxAttributes, attrName: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === attrName) return prop
  }
  return undefined
}

function isJsonLdScriptTag(opening: ts.JsxOpeningLikeElement): boolean {
  if (!ts.isIdentifier(opening.tagName) || opening.tagName.text !== "script") return false
  const typeAttr = getJsxAttr(opening.attributes, "type")
  if (!typeAttr?.initializer) return false
  if (ts.isStringLiteral(typeAttr.initializer)) return typeAttr.initializer.text === "application/ld+json"
  if (ts.isJsxExpression(typeAttr.initializer) && typeAttr.initializer.expression) {
    const expr = unwrapTsExpression(typeAttr.initializer.expression)
    return (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) && expr.text === "application/ld+json"
  }
  return false
}

function isJsonStringifyCall(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (!ts.isCallExpression(unwrapped)) return false
  const callee = unwrapped.expression
  if (ts.isPropertyAccessExpression(callee)) {
    if (ts.isIdentifier(callee.expression) && callee.expression.text === "JSON" && callee.name.text === "stringify") {
      return true
    }
    // Catch JSON.stringify(...).replace(...)
    if (isJsonStringifyCall(callee.expression)) return true
  }
  return false
}

function isArrayShapedExpr(expr: ts.Expression): boolean {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isArrayLiteralExpression(unwrapped)) return true
  if (ts.isIdentifier(unwrapped) && unwrapped.text === "siteStructuredData") return true
  if (ts.isConditionalExpression(unwrapped)) {
    return isArrayShapedExpr(unwrapped.whenTrue) || isArrayShapedExpr(unwrapped.whenFalse)
  }
  return false
}

function hasStaticStringContext(obj: ts.ObjectLiteralExpression): boolean {
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) return true
    if (ts.isPropertyAssignment(prop) && getPropName(prop.name) === "@context") {
      const init = unwrapTsExpression(prop.initializer)
      if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
        return init.text.trim().length > 0
      }
      return true
    }
  }
  return false
}

const JSON_LD_PREFILTER_RE = /serializeJsonLd|<\s*script\b/

export function findJsonLdContractViolations(filePath: string, content: string): string[] {
  if (!JSON_LD_PREFILTER_RE.test(content)) return []
  const sf = parseTsFixture(content, filePath)
  const violations: string[] = []
  const localConstInits = new Map<string, ts.Expression>()

  const report = (node: ts.Node, message: string): void => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    violations.push(`${filePath}:${line} ${message}`)
  }

  const collectDecls = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      localConstInits.set(node.name.text, node.initializer)
    }
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  const checkSerializedExpr = (node: ts.Node, expr: ts.Expression): void => {
    const unwrapped = unwrapTsExpression(expr)
    if (isJsonStringifyCall(unwrapped)) {
      report(node, 'JSON-LD script must use serializeJsonLd(...) instead of raw JSON.stringify(...)')
      return
    }
    if (ts.isCallExpression(unwrapped) && ts.isIdentifier(unwrapped.expression)) {
      const callee = unwrapped.expression.text
      if (callee === "serializeJsonLd" || callee === "buildRootPillarSchema") return
    }
    if (ts.isIdentifier(unwrapped)) {
      const init = localConstInits.get(unwrapped.text)
      if (init) {
        if (isJsonStringifyCall(init)) {
          report(node, `JSON-LD variable "${unwrapped.text}" uses raw JSON.stringify(...) instead of serializeJsonLd(...)`)
        }
        return
      }
      // Component prop (e.g., schemaJson: string) passed from a caller checked by serializeJsonLd rules.
      return
    }
    report(node, "JSON-LD script __html must come from serializeJsonLd(...)")
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "serializeJsonLd") {
      const arg = node.arguments[0]
      if (!arg) {
        report(node, "serializeJsonLd() requires a top-level schema object argument")
      } else {
        const unwrapped = unwrapTsExpression(arg)
        if (isArrayShapedExpr(unwrapped)) {
          report(node, "serializeJsonLd() must not receive a top-level array")
        } else if (ts.isObjectLiteralExpression(unwrapped) && !hasStaticStringContext(unwrapped)) {
          report(node, 'serializeJsonLd() object literal is missing a non-empty string "@context"')
        }
      }
    }

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (isJsonLdScriptTag(node)) {
        const htmlAttr = getJsxAttr(node.attributes, "dangerouslySetInnerHTML")
        if (!htmlAttr?.initializer || !ts.isJsxExpression(htmlAttr.initializer) || !htmlAttr.initializer.expression) {
          report(node, "JSON-LD script must pass serialized object via dangerouslySetInnerHTML")
        } else {
          const obj = unwrapTsExpression(htmlAttr.initializer.expression)
          if (!ts.isObjectLiteralExpression(obj)) {
            report(node, "JSON-LD script dangerouslySetInnerHTML must be an object literal with __html")
          } else {
            const htmlProp = obj.properties.find(
              (prop): prop is ts.PropertyAssignment => ts.isPropertyAssignment(prop) && getPropName(prop.name) === "__html",
            )
            if (!htmlProp) report(node, "JSON-LD script dangerouslySetInnerHTML is missing __html")
            else checkSerializedExpr(htmlProp, htmlProp.initializer)
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

function validateMdxJsonLdExports(contentDir: string): string[] {
  const violations: string[] = []
  for (const file of readdirSync(contentDir).filter((name) => name.endsWith(".mdx")).sort()) {
    const fullPath = join(contentDir, file)
    const relPath = relative(REPO_ROOT, fullPath).replaceAll("\\", "/")
    const source = readFileSync(fullPath, "utf8")
    const match = source.match(/export\s+const\s+jsonLd\s*=\s*(\[|\{)/)
    if (!match || match.index === undefined) continue
    const start = source.indexOf(match[1], match.index)
    const sf = parseTsFixture(`const __jsonLd = ${source.slice(start)}`, `${file}.ts`)
    const stmt = sf.statements[0]
    if (!stmt || !ts.isVariableStatement(stmt)) {
      violations.push(`${relPath}: unable to parse export const jsonLd`)
      continue
    }
    const init = stmt.declarationList.declarations[0]?.initializer
    if (!init) {
      violations.push(`${relPath}: missing export const jsonLd initializer`)
      continue
    }
    const unwrapped = unwrapTsExpression(init)
    const items = ts.isArrayLiteralExpression(unwrapped) ? [...unwrapped.elements] : [unwrapped]
    for (const item of items) {
      if (!ts.isObjectLiteralExpression(item)) {
        violations.push(`${relPath}: export const jsonLd entries must be object literals`)
      } else if (!hasStaticStringContext(item)) {
        violations.push(`${relPath}: export const jsonLd entry is missing a non-empty string "@context"`)
      }
    }
  }
  return violations
}

describe("JSON-LD top-level object contract", () => {
  it("enforces serializeJsonLd and top-level objects with @context across Web, Blog, and MDX content", () => {
    const webFiles = walkProductionTs(WEB_SRC_DIR, [], REPO_ROOT)
    const blogFiles = walkProductionTs(BLOG_SRC_DIR, [], REPO_ROOT)
    const allFiles = [...webFiles, ...blogFiles]
    expect(allFiles.length).toBeGreaterThan(0)

    const violations = [
      ...allFiles.flatMap((relPath) =>
        findJsonLdContractViolations(relPath, readFileSync(resolve(REPO_ROOT, relPath), "utf8")),
      ),
      ...validateMdxJsonLdExports(BLOG_CONTENT_DIR),
    ]
    expect(violations).toEqual([])
  })

  it("rejects raw JSON.stringify, top-level arrays, and missing @context while allowing valid emitters", () => {
    const bad = findJsonLdContractViolations("synthetic-bad.tsx", `
      const rawVar = JSON.stringify({ "@context": "https://schema.org", "@type": "WebPage" })
      export const Bad = ({ jsonLd }: { jsonLd: unknown }) => (
        <>
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(siteStructuredData) }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(Array.isArray(jsonLd) ? jsonLd : [jsonLd]) }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: rawVar }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd([{ "@context": "https://schema.org", "@type": "FAQPage" }]) }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd({ "@type": "WebPage" }) }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(siteStructuredData) }} />
        </>
      )
    `)
    expect(bad).toHaveLength(6)

    const good = findJsonLdContractViolations("synthetic-good.tsx", `
      const schemaJson = serializeJsonLd({ "@context": "https://schema.org", "@type": "WebPage", name: "Ok" })
      export const Good = ({ siteStructuredData, propJson }: { siteStructuredData: Array<{ "@context": string; "@type": string }>; propJson: string }) => (
        <>
          {siteStructuredData.map((schema) => (
            <script key={schema["@type"]} type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(schema) }} />
          ))}
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: schemaJson }} />
          <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: propJson }} />
        </>
      )
    `)
    expect(good).toEqual([])
  })

  it("catches escaped JSON-LD type literals while skipping plain non-JSON-LD modules", () => {
    const escapedSlash = findJsonLdContractViolations(
      "synthetic-escaped-slash.tsx",
      `export const EscapedSlash = () => (
        <script
          type={"application\\/ld+json"}
          dangerouslySetInnerHTML={{ __html: JSON.stringify({ "@context": "https://schema.org" }) }}
        />
      )`,
    )
    expect(escapedSlash).toHaveLength(1)
    expect(escapedSlash[0]).toContain("serializeJsonLd")

    const escapedUnicode = findJsonLdContractViolations(
      "synthetic-escaped-unicode.tsx",
      `export const EscapedUnicode = () => (
        <script
          type={"application/ld\\u002bjson"}
          dangerouslySetInnerHTML={{ __html: JSON.stringify({ "@context": "https://schema.org" }) }}
        />
      )`,
    )
    expect(escapedUnicode).toHaveLength(1)
    expect(escapedUnicode[0]).toContain("serializeJsonLd")

    const escapedTemplate = findJsonLdContractViolations(
      "synthetic-escaped-template.tsx",
      "export const EscapedTemplate = () => (\n"
        + "  <script\n"
        + "    type={`application\\/ld\\u002bjson`}\n"
        + "    dangerouslySetInnerHTML={{ __html: JSON.stringify({ \"@context\": \"https://schema.org\" }) }}\n"
        + "  />\n"
        + ")",
    )
    expect(escapedTemplate).toHaveLength(1)
    expect(escapedTemplate[0]).toContain("serializeJsonLd")

    const plainModule = findJsonLdContractViolations(
      "synthetic-plain.tsx",
      `export function PlainCard({ title }: { title: string }) {
        return <section><h2>{title}</h2></section>
      }`,
    )
    expect(plainModule).toEqual([])
  })
})
