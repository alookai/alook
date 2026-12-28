import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  BLOG_ASSET_PREFIX,
  BLOG_ROUTE_GROUP_BUDGETS,
  verifyBlogBuildBudgets,
  type BlogRouteGroupBudget,
} from "./verify-blog-budget"

const tempDirs: string[] = []

function makeBlogFixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "alook-blog-budget-"))
  tempDirs.push(root)
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, content, "utf8")
  }
  return root
}

function htmlWithAssets(cssFiles: string[], jsFiles: string[]): string {
  const links = cssFiles
    .map((f) => `<link rel="stylesheet" href="${BLOG_ASSET_PREFIX}/_next/static/chunks/${f}" />`)
    .join("")
  const scripts = jsFiles
    .map((f) => `<script src="${BLOG_ASSET_PREFIX}/_next/static/chunks/${f}"></script>`)
    .join("")
  return `<!doctype html><html><head>${links}</head><body>${scripts}</body></html>`
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("verifyBlogBuildBudgets", () => {
  it("locks /blog/[slug], /usecases/[slug], and /tutorials/[slug] CSS raw ceilings at <= 450 KiB", () => {
    for (const label of ["/blog/[slug]", "/usecases/[slug]", "/tutorials/[slug]"]) {
      const group = BLOG_ROUTE_GROUP_BUDGETS.find((g) => g.label === label)
      expect(group, `missing budget for ${label}`).toBeDefined()
      expect(group!.maxCssRawBytes).toBeLessThanOrEqual(450 * 1024)
      expect(group!.forbiddenInitialJsSubstrings).toContain("tiptap")
      expect(group!.forbiddenInitialJsSubstrings).toContain("$ZodError")
      expect(group!.forbiddenInitialCssSubstrings).toContain(".tiptap")
      expect(group!.forbiddenInitialCssSubstrings).toContain(".katex")
    }
  })

  it("passes when all exported public routes stay within CSS/JS budgets and have zero forbidden markers", () => {
    const root = makeBlogFixture({
      "out/_next/static/chunks/app.css": "body{margin:0}",
      "out/_next/static/chunks/app.js": "console.log('ok')",
      "out/blog.html": htmlWithAssets(["app.css"], ["app.js"]),
      "out/blog/sample.html": htmlWithAssets(["app.css"], ["app.js"]),
      "out/usecases.html": htmlWithAssets(["app.css"], ["app.js"]),
      "out/tutorials.html": htmlWithAssets(["app.css"], ["app.js"]),
      "out/usecases/sample.html": htmlWithAssets(["app.css"], ["app.js"]),
      "out/tutorials/sample.html": htmlWithAssets(["app.css"], ["app.js"]),
    })

    const measurements = verifyBlogBuildBudgets(root)
    expect(measurements.map((m) => m.route)).toEqual([
      "/blog",
      "/blog/sample",
      "/usecases",
      "/tutorials",
      "/usecases/sample",
      "/tutorials/sample",
    ])
  })

  it("fails closed when an exported page references 0 CSS stylesheets or 0 JS chunks", () => {
    const root = makeBlogFixture({
      "out/_next/static/chunks/app.css": "body{margin:0}",
      "out/_next/static/chunks/app.js": "console.log('ok')",
      "out/usecases/no-js.html": htmlWithAssets(["app.css"], []),
      "out/tutorials/no-css.html": htmlWithAssets([], ["app.js"]),
    })
    const usecasesGroup = BLOG_ROUTE_GROUP_BUDGETS.find((g) => g.label === "/usecases/[slug]")!
    const tutorialsGroup = BLOG_ROUTE_GROUP_BUDGETS.find((g) => g.label === "/tutorials/[slug]")!

    expect(() => verifyBlogBuildBudgets(root, [usecasesGroup])).toThrow(/expected >= 1 JS chunk/)
    expect(() => verifyBlogBuildBudgets(root, [tutorialsGroup])).toThrow(/expected >= 1 CSS stylesheet/)
  })

  it("fails immediately when a /usecases/[slug] page leaks forbidden /c JS or CSS markers", () => {
    const root = makeBlogFixture({
      "out/_next/static/chunks/app.css": "body{margin:0}.tiptap{padding:0}",
      "out/_next/static/chunks/app.js": "function $ZodError(){return 'ProseMirror'}",
      "out/usecases/leaked.html": htmlWithAssets(["app.css"], ["app.js"]),
    })
    const groups: BlogRouteGroupBudget[] = [
      BLOG_ROUTE_GROUP_BUDGETS.find((g) => g.label === "/usecases/[slug]")!,
    ]

    expect(() => verifyBlogBuildBudgets(root, groups)).toThrow(
      /forbidden initial JS leaked:.*ProseMirror.*\$ZodError[\s\S]*forbidden initial CSS leaked:.*\.tiptap/,
    )
  })

  it("fails when CSS raw, CSS gzip, CSS file count, JS raw, JS gzip, or JS chunk count exceed limits", () => {
    const bigCss = `.a{content:"${"x".repeat(4096)}"}`
    const bigJs = `window.__x="${"y".repeat(4096)}"`
    const root = makeBlogFixture({
      "out/_next/static/chunks/a.css": bigCss,
      "out/_next/static/chunks/b.css": bigCss,
      "out/_next/static/chunks/a.js": bigJs,
      "out/_next/static/chunks/b.js": bigJs,
      "out/tutorials/heavy.html": htmlWithAssets(["a.css", "b.css"], ["a.js", "b.js"]),
    })
    const tightGroup: BlogRouteGroupBudget = {
      label: "/tutorials/[slug]",
      target: { kind: "dir", relDir: "tutorials", minCount: 1 },
      maxCssFileCount: 1,
      maxCssRawBytes: 100,
      maxCssGzipBytes: 10,
      maxJsChunkCount: 1,
      maxJsRawBytes: 100,
      maxJsGzipBytes: 10,
      forbiddenInitialJsSubstrings: [],
      forbiddenInitialCssSubstrings: [],
    }

    expect(() => verifyBlogBuildBudgets(root, [tightGroup])).toThrow(
      /CSS file count 2 > 1[\s\S]*CSS raw[\s\S]*CSS gzip[\s\S]*JS chunk count 2 > 1[\s\S]*JS raw[\s\S]*JS gzip/,
    )
  })

  it("throws clear errors when an exported HTML file, directory, or minimum route count is missing", () => {
    const emptyRoot = makeBlogFixture({ "out/usecases/.keep": "" })
    const fileGroup: BlogRouteGroupBudget = BLOG_ROUTE_GROUP_BUDGETS[0]!
    const dirGroup: BlogRouteGroupBudget = BLOG_ROUTE_GROUP_BUDGETS[4]!
    const missingDirGroup: BlogRouteGroupBudget = BLOG_ROUTE_GROUP_BUDGETS[5]!

    expect(() => verifyBlogBuildBudgets(emptyRoot, [fileGroup])).toThrow(/missing exported HTML/)
    expect(() => verifyBlogBuildBudgets(emptyRoot, [dirGroup])).toThrow(/exported 0 HTML files/)
    expect(() => verifyBlogBuildBudgets(emptyRoot, [missingDirGroup])).toThrow(/missing exported directory/)
  })
})
