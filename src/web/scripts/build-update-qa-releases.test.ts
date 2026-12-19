import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { describeRelease, overlayRelease } from "./build-update-qa-releases"
import { assertPublicStaticInputs, validatePublicStaticManifest } from "./dev-zone-processes.mjs"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixtureRepo() {
  const root = mkdtempSync(resolve(tmpdir(), "update-qa-releases-"))
  roots.push(root)
  const write = (path: string, body = path) => { mkdirSync(dirname(resolve(root, "repo", path)), { recursive: true }); writeFileSync(resolve(root, "repo", path), body) }
  for (const path of ["src/web/wrangler.toml", "src/web/custom-worker.ts", "src/web/out/index.html", "src/web/blog/wrangler.toml", "src/web/blog/custom-worker.ts", "src/web/blog/.open-next/worker.js", "src/web/blog/.open-next/assets/favicon.ico", "src/web/src/lib/shared.ts", ".git/HEAD", "node_modules/pkg/index.js"]) write(path)
  write("src/web/out/version.json", JSON.stringify({ buildId: "main-build" }))
  write("src/web/out/sw.js", 'new Serwist({ precacheEntries: [{ url: "/_next/static/main-build/_buildManifest.js", revision: null }] })')
  write("src/web/blog/.open-next/assets/BUILD_ID", "blog-build\n")
  for (const helper of ["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"]) {
    write(`src/web/out/_next/static/main-build/${helper}`)
    write(`src/web/blog/.open-next/assets/blog-static/_next/static/blog-build/${helper}`)
  }
  return { root, repo: resolve(root, "repo") }
}

describe("dual-build update QA release materialization", () => {
  it("seals build outputs as real copies, shares sources by symlink and emits a manifest the phase owner verifies", () => {
    const { root, repo } = fixtureRepo()
    const release = resolve(root, "N")
    overlayRelease(repo, release)
    for (const sealed of ["src/web/out/sw.js", "src/web/wrangler.toml", "src/web/blog/.open-next/worker.js"]) expect(lstatSync(resolve(release, sealed)).isSymbolicLink(), sealed).toBe(false)
    for (const shared of ["src/web/src", "node_modules"]) expect(lstatSync(resolve(release, shared)).isSymbolicLink(), shared).toBe(true)
    expect(lstatSync(resolve(release, ".git"), { throwIfNoEntry: false })).toBeUndefined()

    const git = { head: "a".repeat(40), tree: "b".repeat(40) }
    const N = describeRelease(release, git)
    expect(N).toMatchObject({ mainBuildId: "main-build", blogBuildId: "blog-build" })
    expect(N.assets.find(asset => asset.url === "/_next/static/main-build/_buildManifest.js")).toMatchObject({ zone: "main", precache: true, revision: null })
    expect(N.assets.some(asset => asset.url === "/favicon.ico" && asset.zone === "blog")).toBe(false)
    const owner = resolve(root, "owner")
    mkdirSync(owner)
    const manifest = validatePublicStaticManifest({ schema: 1, runId: "update-qa-fixture", controlDirectory: "phase", defaultRelease: "Nplus1", releases: { N, Nplus1: describeRelease(repo, git) } }, owner)
    expect(() => assertPublicStaticInputs(manifest)).not.toThrow()
    writeFileSync(resolve(release, "src/web/out/index.html"), "changed after sealing")
    expect(() => assertPublicStaticInputs(manifest)).toThrow("Public static QA input changed: src/web/out/index.html")
  })
})
