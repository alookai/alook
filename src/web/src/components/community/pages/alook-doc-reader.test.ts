import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const pagesDir = resolve(import.meta.dirname)

describe("AlookDocReader offscreen layout containment", () => {
  it("defers offscreen block layout in read mode without touching edit mode", () => {
    const css = readFileSync(resolve(pagesDir, "alook-doc-editorial.module.css"), "utf8")
    expect(css).toMatch(
      /\.readerProse\s*>\s*:nth-child\(n\s*\+\s*20\)\s*\{[^}]*content-visibility:\s*auto;[^}]*contain-intrinsic-block-size:\s*auto\s+[^;]+;/s,
    )

    const readerSource = readFileSync(resolve(pagesDir, "alook-doc-reader.tsx"), "utf8")
    expect(readerSource).toContain("styles.readerProse")

    const editorSource = readFileSync(resolve(pagesDir, "alook-doc-editor.tsx"), "utf8")
    expect(editorSource).not.toContain("styles.readerProse")
  })

  it("keeps wide doc tables horizontally scrollable without crushing headers or inline code cells", () => {
    const css = readFileSync(resolve(pagesDir, "alook-doc-editorial.module.css"), "utf8")
    expect(css).toMatch(/\.tableScroll,[\s\S]*?\.tableWrapper\)\s*\{[^}]*overflow-x:\s*auto;/s)
    expect(css).toMatch(/\.prose table\s*\{[^}]*width:\s*max-content;[^}]*min-width:\s*100%;/s)
    expect(css).toMatch(/\.prose th,\s*\.prose td\s*\{[^}]*overflow-wrap:\s*break-word;[^}]*word-break:\s*normal;/s)
    expect(css).toMatch(/\.prose th\s*\{[^}]*white-space:\s*nowrap;/s)
    expect(css).toMatch(/\.prose td code\s*\{[^}]*white-space:\s*nowrap;/s)
  })
})
