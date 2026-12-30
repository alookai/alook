import { execFileSync } from "node:child_process"
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DEFAULT_HEAP_MB } from "../../../scripts/ci/runners/run-web-typecheck.mjs"
import {
  buildReleaseCommandEnv,
  describeRelease,
  describeWebOnlyRelease,
  materializeFromWebBundles,
  overlayRelease,
  readCachedPrevReleaseOut,
  resolvePrevReleaseTag,
  writeCachedPrevReleaseOut,
} from "./build-update-qa-releases"
import { assertPublicStaticInputs, validatePublicStaticManifest } from "./dev-zone-processes.mjs"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function fixtureRepo() {
  const root = mkdtempSync(resolve(tmpdir(), "update-qa-releases-"))
  roots.push(root)
  const write = (path: string, body = path) => { mkdirSync(dirname(resolve(root, "repo", path)), { recursive: true }); writeFileSync(resolve(root, "repo", path), body) }
  for (const path of ["src/web/wrangler.toml", "src/web/custom-worker.ts", "src/web/out/index.html", "src/web/blog/wrangler.toml", "src/web/blog/custom-worker.ts", "src/web/blog/out/blog.html", "src/web/blog/out/favicon.ico", "src/web/src/lib/shared.ts", ".git/HEAD", "node_modules/pkg/index.js"]) write(path)
  write("src/web/out/version.json", JSON.stringify({ buildId: "main-build", schemaVersion: 26 }))
  write("src/web/out/sw.js", 'new Serwist({ precacheEntries: [{ url: "/_next/static/main-build/_buildManifest.js", revision: null }] })')
  write("src/web/blog/out/BUILD_ID", "blog-build\n")
  for (const helper of ["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"]) {
    write(`src/web/out/_next/static/main-build/${helper}`)
    write(`src/web/blog/out/blog-static/_next/static/blog-build/${helper}`)
  }
  return { root, repo: resolve(root, "repo") }
}

describe("dual-build update QA release materialization", () => {
  it("seals build outputs as real copies, shares sources by symlink and emits a manifest the phase owner verifies", () => {
    const { root, repo } = fixtureRepo()
    const release = resolve(root, "N")
    overlayRelease(repo, release)
    for (const sealed of ["src/web/out/sw.js", "src/web/wrangler.toml", "src/web/blog/out/blog.html"]) expect(lstatSync(resolve(release, sealed)).isSymbolicLink(), sealed).toBe(false)
    for (const shared of ["src/web/src", "node_modules"]) expect(lstatSync(resolve(release, shared)).isSymbolicLink(), shared).toBe(true)
    expect(lstatSync(resolve(release, ".git"), { throwIfNoEntry: false })).toBeUndefined()

    const git = { head: "a".repeat(40), tree: "b".repeat(40) }
    const N = describeRelease(release, git)
    const PrevRelease = describeRelease(release, git, { tag: "v0.1.108" })
    expect(N).toMatchObject({ mainBuildId: "main-build", blogBuildId: "blog-build", schemaVersion: 26 })
    expect(PrevRelease).toMatchObject({ tag: "v0.1.108", mainBuildId: "main-build", schemaVersion: 26 })
    expect(N.assets.find(asset => asset.url === "/_next/static/main-build/_buildManifest.js")).toMatchObject({ zone: "main", precache: true, revision: null })
    expect(N.assets.some(asset => asset.url === "/favicon.ico" && asset.zone === "blog")).toBe(false)
    const owner = resolve(root, "owner")
    mkdirSync(owner)
    const manifest = validatePublicStaticManifest({ schema: 1, runId: "update-qa-fixture", controlDirectory: "phase", defaultRelease: "Nplus1", releases: { PrevRelease, N, Nplus1: describeRelease(repo, git) } }, owner)
    expect(() => assertPublicStaticInputs(manifest)).not.toThrow()
    writeFileSync(resolve(release, "src/web/out/index.html"), "changed after sealing")
    expect(() => assertPublicStaticInputs(manifest)).toThrow("Public static QA input changed: src/web/out/index.html")
  })

  it("auto-resolves the newest previous v*.*.* ancestor tag while skipping a tag at HEAD", () => {
    const repo = mkdtempSync(resolve(tmpdir(), "update-qa-tags-"))
    roots.push(repo)
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
    git("init")
    git("config", "user.name", "QA")
    git("config", "user.email", "qa@alook.invalid")
    writeFileSync(resolve(repo, "a.txt"), "1\n")
    git("add", "a.txt")
    git("commit", "-m", "v1")
    git("tag", "v0.1.107")
    writeFileSync(resolve(repo, "a.txt"), "2\n")
    git("add", "a.txt")
    git("commit", "-m", "v2")
    git("tag", "v0.1.108")
    writeFileSync(resolve(repo, "a.txt"), "3\n")
    git("add", "a.txt")
    git("commit", "-m", "v3")
    git("tag", "v0.1.109")

    expect(resolvePrevReleaseTag(repo)).toBe("v0.1.108")
    expect(resolvePrevReleaseTag(repo, "v0.1.107")).toBe("v0.1.107")
  })

  it("describes portable web-only static bundles without blog static export artifacts", () => {
    const { repo } = fixtureRepo()
    const git = { head: "c".repeat(40), tree: "d".repeat(40) }
    const entry = describeWebOnlyRelease(resolve(repo, "src/web/out"), "PrevRelease/out", git, { tag: "v0.1.108" })
    expect(entry).toMatchObject({
      dir: "PrevRelease/out",
      tag: "v0.1.108",
      mainBuildId: "main-build",
      schemaVersion: 26,
    })
    expect(entry.swSha256).toMatch(/^[a-f0-9]{64}$/)
  })

  it("reuses cached PrevRelease static export only when tag, head, tree, and required files match", () => {
    const { root, repo } = fixtureRepo()
    writeFileSync(resolve(repo, "src/web/out/c.html"), "<html></html>")
    const cacheDir = resolve(root, "prev-cache")
    const identity = { tag: "v0.1.109", head: "a".repeat(40), tree: "b".repeat(40) }
    writeCachedPrevReleaseOut(resolve(repo, "src/web/out"), cacheDir, identity)

    expect(readCachedPrevReleaseOut(cacheDir, identity)).toBe(cacheDir)
    expect(readCachedPrevReleaseOut(cacheDir, { ...identity, tag: "v0.1.110" })).toBeNull()
    expect(readCachedPrevReleaseOut(cacheDir, { ...identity, head: "f".repeat(40) })).toBeNull()
    rmSync(resolve(cacheDir, "index.html"))
    expect(readCachedPrevReleaseOut(cacheDir, identity)).toBeNull()
  })

  it("materializes verified update-qa manifest from shared web-only bundles and rejects tampered bytes or stale HEAD", () => {
    const { root, repo } = fixtureRepo()
    writeFileSync(resolve(repo, "src/web/out/c.html"), "<html></html>")
    const headIdentity = { head: "a".repeat(40), tree: "b".repeat(40) }
    const prevIdentity = { head: "c".repeat(40), tree: "d".repeat(40) }
    const bundlesDir = resolve(root, "bundles")
    for (const rel of ["PrevRelease", "N", "Nplus1"] as const) {
      const dst = resolve(bundlesDir, rel, "out")
      mkdirSync(resolve(dst, "_next/static/main-build"), { recursive: true })
      writeFileSync(resolve(dst, "index.html"), `<html>${rel}</html>`)
      writeFileSync(resolve(dst, "c.html"), `<html>${rel}</html>`)
      writeFileSync(resolve(dst, "version.json"), JSON.stringify({ buildId: "main-build", schemaVersion: 26 }))
      writeFileSync(resolve(dst, "sw.js"), `new Serwist({ precacheEntries: [{ url: "/_next/static/main-build/_buildManifest.js", revision: null }] }) // ${rel}`)
      for (const helper of ["_buildManifest.js", "_clientMiddlewareManifest.js", "_ssgManifest.js"]) {
        writeFileSync(resolve(dst, "_next/static/main-build", helper), helper)
      }
    }
    const bundleManifest = {
      schema: 1,
      mode: "web-only",
      runId: "desktop-web-bundles-fixture",
      releases: {
        PrevRelease: describeWebOnlyRelease(resolve(bundlesDir, "PrevRelease/out"), "PrevRelease/out", prevIdentity, { tag: "v0.1.109" }),
        N: describeWebOnlyRelease(resolve(bundlesDir, "N/out"), "N/out", headIdentity),
        Nplus1: describeWebOnlyRelease(resolve(bundlesDir, "Nplus1/out"), "Nplus1/out", headIdentity),
      },
    }
    writeFileSync(resolve(bundlesDir, "manifest.json"), `${JSON.stringify(bundleManifest)}\n`)

    const out = resolve(root, "update-qa")
    mkdirSync(out, { recursive: true })
    const materialized = materializeFromWebBundles(repo, bundlesDir, out, headIdentity)
    const owner = resolve(root, "owner")
    mkdirSync(owner)
    const validated = validatePublicStaticManifest(materialized, owner)
    expect(() => assertPublicStaticInputs(validated)).not.toThrow()
    expect(materialized.releases.PrevRelease.tag).toBe("v0.1.109")

    expect(() =>
      materializeFromWebBundles(repo, bundlesDir, resolve(root, "bad-head"), { head: "e".repeat(40), tree: headIdentity.tree }),
    ).toThrow("identity mismatch")

    writeFileSync(resolve(bundlesDir, "N/out/sw.js"), "tampered")
    expect(() => materializeFromWebBundles(repo, bundlesDir, resolve(root, "bad-sw"), headIdentity)).toThrow("sw.js sha256 mismatch")
  })

  it("applies the 6144 MiB default heap limit to PrevRelease/N/N+1 build subprocesses while preserving overrides", () => {
    expect(buildReleaseCommandEnv({}).NODE_OPTIONS).toBe(`--max-old-space-size=${DEFAULT_HEAP_MB}`)
    expect(buildReleaseCommandEnv({ NODE_OPTIONS: "--enable-source-maps" }).NODE_OPTIONS).toBe(
      `--enable-source-maps --max-old-space-size=${DEFAULT_HEAP_MB}`,
    )
    expect(buildReleaseCommandEnv({ NODE_OPTIONS: "--max-old-space-size=8192" }).NODE_OPTIONS).toBe(
      "--max-old-space-size=8192",
    )
  })
})
