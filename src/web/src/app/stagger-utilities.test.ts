import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compile } from "@tailwindcss/node"
import { describe, expect, it } from "vitest"

const here = dirname(fileURLToPath(import.meta.url))
const webGlobalsPath = resolve(here, "globals.css")
const publicUtilitiesPath = resolve(here, "public-utilities.css")
const communityUtilitiesPath = resolve(here, "community-utilities.css")
const communityGlobalsPath = resolve(here, "community-globals.css")
const blogGlobalsPath = resolve(here, "../../blog/src/app/globals.css")
const blogUtilitiesPath = resolve(here, "../../blog/src/app/blog/blog-utilities.css")
const guidesUtilitiesPath = resolve(here, "../../blog/src/app/guides-utilities.css")
const req = createRequire(import.meta.url)
const lightningcss = req(
  req.resolve("lightningcss", { paths: [req.resolve("@tailwindcss/node")] }),
) as {
  transform: (opts: { filename: string; code: Buffer; minify: boolean }) => { code: Buffer }
}

async function compileCss(cssPath: string, candidates: string[]) {
  const source = readFileSync(cssPath, "utf8")
  const compiler = await compile(source, {
    base: dirname(cssPath),
    onDependency() {},
  })
  const built = compiler.build(candidates)
  const minified = lightningcss.transform({
    filename: cssPath,
    code: Buffer.from(built),
    minify: true,
  }).code.toString()
  return { built, minified }
}

describe("Tailwind v4 sibling-index() stagger utilities", () => {
  it("compiles @property, stagger-enter, stagger-fade, stagger-token-bar, and refactored sites in web globals.css", async () => {
    const candidates = [
      "stagger-enter",
      "stagger-fade",
      "stagger-token-bar",
    ]
    const [globalsOut, publicOut, communityUtilOut] = await Promise.all([
      compileCss(webGlobalsPath, candidates),
      compileCss(publicUtilitiesPath, candidates),
      compileCss(communityUtilitiesPath, candidates),
    ])
    const built = `${globalsOut.built}\n${publicOut.built}`
    const minified = `${globalsOut.minified}\n${publicOut.minified}`

    expect(minified).toContain('@property --stagger-delay{syntax:"<time>";inherits:true;initial-value:0s}')
    expect(communityUtilOut.built).toContain(".stagger-enter {")
    expect(communityUtilOut.built).toContain(".stagger-fade {")
    expect(communityUtilOut.built).toContain(".stagger-token-bar {")

    const enterBlock = built.slice(built.indexOf(".stagger-enter {"))
    expect(enterBlock).toContain("alook-stagger-enter")
    expect(enterBlock).toContain("backwards")
    expect(enterBlock).toContain("animation-delay: 0ms")
    expect(enterBlock).toContain("@supports (animation-delay: calc(sibling-index() * 1ms))")
    expect(enterBlock).toContain("min(calc((sibling-index() - 1) * var(--stagger-step, 24ms)), var(--stagger-max, 120ms))")
    expect(enterBlock).toContain("@media (prefers-reduced-motion: reduce)")
    expect(minified).toContain(".stagger-enter{")
    expect(minified).toContain("@supports (animation-delay:calc(sibling-index() * 1ms))")

    const fadeIdx = built.indexOf(".stagger-fade {")
    expect(fadeIdx).toBeGreaterThan(-1)
    const fadeBlock = built.slice(fadeIdx, fadeIdx + 600)
    expect(fadeBlock).toContain("alook-menu-item-fade 140ms ease-out backwards")
    expect(fadeBlock).toContain("animation-delay: 0ms")
    expect(fadeBlock).toContain("min(calc((sibling-index() - 1) * var(--stagger-step, 18ms)), var(--stagger-max, 90ms))")
    expect(fadeBlock).toContain("animation: none")
    expect(minified).toContain(".stagger-fade{")

    const tokenIdx = built.indexOf(".stagger-token-bar {")
    expect(tokenIdx).toBeGreaterThan(-1)
    const tokenBlock = built.slice(tokenIdx, tokenIdx + 400)
    expect(tokenBlock).toContain("--stagger-delay: 0ms")
    expect(tokenBlock).toContain("--stagger-delay: min(calc((sibling-index() - 1) * 4ms), 80ms)")

    const riseIdx = built.indexOf(".animate-token-bar-rise {")
    expect(riseIdx).toBeGreaterThan(-1)
    const riseBlock = built.slice(riseIdx, riseIdx + 260)
    expect(riseBlock).toContain("backwards")
    expect(riseBlock).toContain("animation-delay: var(--stagger-delay, 0ms)")

    expect(built).not.toContain('[data-alook-menu-items] > [data-slot*="item"]:nth-child(')
    expect(built).toContain('animation: alook-menu-item-fade 140ms ease-out backwards;')
    expect(built).toContain("animation-delay: min(calc((sibling-index() - 1) * 18ms), 90ms)")

    const communityBuilt = await compileCss(communityGlobalsPath, [])
    const workingBarIdx = communityBuilt.built.indexOf(".following-bots-working-bar {")
    expect(workingBarIdx).toBeGreaterThan(-1)
    const workingBarBlock = communityBuilt.built.slice(workingBarIdx, workingBarIdx + 650)
    expect(workingBarBlock).toContain("@supports (animation-delay: calc(sibling-index() * 1ms))")
    expect(workingBarBlock).toContain("animation-delay: calc((sibling-index() - 1) * 180ms)")
    expect(workingBarBlock).toContain("@supports not (animation-delay: calc(sibling-index() * 1ms))")
    expect(workingBarBlock).toContain(".following-bots-working-bar:nth-child(2)")
    expect(workingBarBlock).toContain(".following-bots-working-bar:nth-child(3)")
  })

  it("emits .stagger-enter in compiled blog and guides stylesheets for /tutorials and /blog", async () => {
    const [globalsOut, guidesOut, blogOut] = await Promise.all([
      compileCss(blogGlobalsPath, ["stagger-enter"]),
      compileCss(guidesUtilitiesPath, ["stagger-enter"]),
      compileCss(blogUtilitiesPath, ["stagger-enter"]),
    ])
    const built = `${globalsOut.built}\n${guidesOut.built}`
    const minified = `${globalsOut.minified}\n${guidesOut.minified}`
    expect(built).toContain(".stagger-enter {")
    expect(built).toContain("@keyframes alook-stagger-enter")
    expect(minified).toContain(".stagger-enter{")
    expect(minified).toContain("@supports (animation-delay:calc(sibling-index() * 1ms))")
    expect(blogOut.built).toContain(".stagger-enter {")
  })
})
