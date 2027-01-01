import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../../..", import.meta.url)))

const PUBLIC_ENTRY_TARGETS = [
  ...[
    "(home)", "compare", "agents", "solutions", "tools", "pricing", "security", "download", "changelog",
    "contact", "privacy", "terms", "dpa", "discord-alternative", "multiplayer-ai",
    "chatgpt-group-chat", "claude-group-chat", "ai-team-chat", "slack-alternative",
  ].map((route) => `src/web/src/app/${route}`),
  ...[
    "compare", "agents", "solutions", "tools", "download", "home",
    "marketing", "pricing", "privacy", "terms", "dpa",
  ].map(
    (dir) => `src/web/src/components/${dir}`,
  ),
  ...[
    "src/app/blog/(index)", "src/app/blog/layout.tsx", "src/app/blog/blog-footer.tsx",
    "src/app/tutorials", "src/app/usecases", "src/components/blog", "next.config.ts",
  ].map((target) => `src/web/blog/${target}`),
]

const FORBIDDEN_SCREENSHOT_RE =
  /(?:alook-demo|alook-team-demo|alook-ui-|alook-readme-ui|alook-discussion|machines-ui-|pricing-example-|-screenshot\.(?:png|webp|jpe?g))/i
const RASTER_ASSET_RE = /\.(?:png|webp|jpe?g)(?:$|[?#\s,])/i
const ALLOWED_RASTER_PATTERNS = [
  /^\/landing\/(?:posters|values|people)\/(?:[a-z0-9_.-]|\$\{expr\})+\.(?:webp|png|jpe?g)$/i,
  /^\/download\/testflight\.png$/,
  /^\/contact\/gus-photo\.jpeg$/,
  /^https:\/\/pbs\.twimg\.com\/profile_images\/\d+\/[A-Za-z0-9_-]+\.jpg$/,
]

function collectPublicFiles(target: string, files: string[] = []): string[] {
  const fullPath = resolve(REPO_ROOT, target)
  if (!existsSync(fullPath)) throw new Error(`Missing public contract target: ${target}`)
  if (statSync(fullPath).isFile()) { files.push(fullPath); return files }
  for (const entry of readdirSync(fullPath, { withFileTypes: true })) {
    const nextPath = join(fullPath, entry.name)
    if (entry.isDirectory()) collectPublicFiles(relative(REPO_ROOT, nextPath), files)
    else if (/\.tsx?$/.test(entry.name) && !/\.(?:test|stories)\.tsx?$/.test(entry.name)) files.push(nextPath)
  }
  return files
}

function findPublicScreenshotViolations(filePath: string, content: string): string[] {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    const value = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map((span) => `\${expr}${span.literal.text}`).join("")
        : undefined
    if (value) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      if (value !== "alook-demo-ready" && FORBIDDEN_SCREENSHOT_RE.test(value)) {
        violations.push(`${filePath}:${line} forbidden static screenshot "${value}"`)
      } else if (RASTER_ASSET_RE.test(value) && (value.includes("..") || !ALLOWED_RASTER_PATTERNS.some((re) => re.test(value)))) {
        violations.push(`${filePath}:${line} unapproved raster asset "${value}"`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

describe("public entry pages no static product screenshots contract", () => {
  it("blocks static product screenshots and unapproved raster assets across all public entry routes", () => {
    const files = PUBLIC_ENTRY_TARGETS.flatMap((target) => collectPublicFiles(target))
    const relPaths = files.map((file) => relative(REPO_ROOT, file).replaceAll("\\", "/"))
    expect(files.length).toBeGreaterThan(0)
    expect(relPaths.some((file) => file.includes("/blog/src/content/") || file.endsWith(".mdx"))).toBe(false)
    expect(files.flatMap((file, i) => findPublicScreenshotViolations(relPaths[i], readFileSync(file, "utf8")))).toEqual([])
  })

  it("catches synthetic static screenshots and unapproved raster paths while allowing approved editorial assets", () => {
    const forbidden = findPublicScreenshotViolations("synthetic.tsx", `
      export const a = <img src="/blog/multiplayer-ai/alook-demo.png" />
      await prepareBlogImages(__dirname, { extraSources: ["/landing/posters/alook-team-demo.webp"] })
      export const b = ["/x/alook-ui-dark.png", "/x/alook-readme-ui.png", "/x/alook-discussion.png", "/x/machines-ui-1.png", "/x/pricing-example-pro.png", "/x/hero-screenshot.jpeg"]
    `)
    expect(forbidden).toHaveLength(8)
    expect(forbidden.every((entry) => entry.includes("forbidden static screenshot"))).toBe(true)

    const unapproved = findPublicScreenshotViolations("sneak.tsx", `
      export const a = "/compare/new-product-capture.webp"
      export const b = \`/blog/\${slug}/new-capture.png\`
      export const c = "/landing/posters/../blog/hero.webp"
    `)
    expect(unapproved).toHaveLength(3)
    expect(unapproved.every((entry) => entry.includes("unapproved raster asset"))).toBe(true)

    expect(findPublicScreenshotViolations("approved.tsx", `
      export const ok = ["/landing/posters/mobile.webp", \`/landing/posters/\${scene}-dark.webp\`, "/landing/values/context.webp", "/landing/people/lin.webp", "/download/testflight.png", "/contact/gus-photo.jpeg", "https://pbs.twimg.com/profile_images/1816185267037859840/Fd18CH0v.jpg", "alook-demo-ready"]
    `)).toEqual([])
  })
})
