import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { builtPrecacheEntries } from "./dev-zone-processes.mjs"
import { publicRuntimeAssetKind } from "../src/lib/service-worker/public-cache"

const LAZY_CHUNK_SOURCE = "src/web/src/components/community/shell/shell-overlays-bundle.ts"
const SEALED = ["src/web/out", "src/web/wrangler.toml", "src/web/custom-worker.ts", "src/web/blog/wrangler.toml", "src/web/blog/custom-worker.ts", "src/web/blog/.open-next"]
const UNSHARED = new Set([".git", ".wrangler", ".next", ".turbo", "e2e-service-logs", "test-results"])
const REQUIRED_INPUTS = ["src/web/wrangler.toml", "src/web/blog/wrangler.toml", "src/web/custom-worker.ts", "src/web/blog/custom-worker.ts", "src/web/blog/.open-next/worker.js", "src/web/out/index.html", "src/web/out/sw.js"]

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile()).map(entry => resolve(entry.parentPath, entry.name))

export function overlayRelease(repo: string, target: string, path = "") {
  mkdirSync(resolve(target, path), { recursive: true })
  for (const entry of readdirSync(resolve(repo, path))) {
    const child = path ? `${path}/${entry}` : entry
    if (UNSHARED.has(entry)) continue
    if (SEALED.includes(child)) cpSync(resolve(repo, child), resolve(target, child), { recursive: true })
    else if (SEALED.some(sealed => sealed.startsWith(`${child}/`))) overlayRelease(repo, target, child)
    else symlinkSync(resolve(repo, child), resolve(target, child))
  }
}

export function describeRelease(root: string, git: { head: string; tree: string }, meta: { tag?: string } = {}) {
  const web = resolve(root, "src/web")
  const sw = readFileSync(resolve(web, "out/sw.js"))
  const precache = new Map(builtPrecacheEntries(sw.toString("utf8")).map(entry => [entry.url, entry.revision]))
  const catalogue = (zone: "main" | "blog", dir: string, include: (url: string) => boolean) => files(dir).flatMap(file => {
    const url = `/${relative(dir, file).replaceAll("\\", "/")}`
    if (!include(url) || /[?#]/.test(url)) return []
    const bytes = readFileSync(file), kind = publicRuntimeAssetKind(url)
    return [{ url, path: relative(root, file).replaceAll("\\", "/"), zone, bytes: bytes.length, sha256: sha256(bytes),
      ...(kind && kind !== "assets" ? { kind } : {}), ...(precache.has(url) ? { precache: true, revision: precache.get(url) } : {}) }]
  })
  const assets = [...catalogue("main", resolve(web, "out"), () => true), ...catalogue("blog", resolve(web, "blog/.open-next/assets"), url => /^\/blog(?:-static)?\//.test(url))]
  const inputs = [...new Set([...REQUIRED_INPUTS, ...assets.map(asset => asset.path)])].map(path => {
    const bytes = readFileSync(resolve(root, path))
    return { path, bytes: bytes.length, sha256: sha256(bytes) }
  })
  const versionInfo = JSON.parse(readFileSync(resolve(web, "out/version.json"), "utf8")) as { buildId: string; schemaVersion?: number }
  return { root, ...git, ...(meta.tag ? { tag: meta.tag } : {}), swSha256: sha256(sw), inputs, assets,
    mainBuildId: versionInfo.buildId,
    ...(typeof versionInfo.schemaVersion === "number" ? { schemaVersion: versionInfo.schemaVersion } : {}),
    blogBuildId: readFileSync(resolve(web, "blog/.open-next/assets/BUILD_ID"), "utf8").trim() }
}

const WEB_ONLY_ENTRIES = ["c.html", "c.txt", "c", "sw.js", "version.json", "favicon.ico", "community-shell", "_next/static"]

function copyWebOnlyOut(srcOut: string, dstOut: string) {
  mkdirSync(dstOut, { recursive: true })
  for (const entry of WEB_ONLY_ENTRIES) {
    const src = resolve(srcOut, entry)
    if (existsSync(src)) cpSync(src, resolve(dstOut, entry), { recursive: true })
  }
}

export function describeWebOnlyRelease(
  outDir: string,
  relativeDir: string,
  git: { head: string; tree: string },
  meta: { tag?: string } = {},
) {
  const sw = readFileSync(resolve(outDir, "sw.js"))
  const versionInfo = JSON.parse(readFileSync(resolve(outDir, "version.json"), "utf8")) as {
    buildId: string
    schemaVersion?: number
  }
  return {
    dir: relativeDir,
    ...git,
    ...(meta.tag ? { tag: meta.tag } : {}),
    swSha256: sha256(sw),
    mainBuildId: versionInfo.buildId,
    ...(typeof versionInfo.schemaVersion === "number" ? { schemaVersion: versionInfo.schemaVersion } : {}),
  }
}

export function resolvePrevReleaseTag(repo: string, explicitTag?: string): string {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  if (explicitTag) {
    git("rev-parse", "--verify", `${explicitTag}^{commit}`)
    return explicitTag
  }
  const head = git("rev-parse", "HEAD")
  const tags = git("tag", "--list", "v*.*.*", "--sort=-v:refname").split(/\r?\n/).filter(Boolean)
  const candidates = tags.filter(tag => {
    try { return git("rev-parse", `${tag}^{commit}`) !== head } catch { return false }
  })
  for (const tag of candidates) {
    try {
      execFileSync("git", ["merge-base", "--is-ancestor", tag, "HEAD"], { cwd: repo, stdio: "ignore" })
      return tag
    } catch {}
  }
  if (candidates.length > 0) return candidates[0]!
  throw new Error("No previous v*.*.* release tag found; pass --prev-tag <tag> or fetch release tags")
}

function main() {
  const outFlag = process.argv.indexOf("--out")
  if (outFlag === -1 || !process.argv[outFlag + 1]) throw new Error("Usage: build-update-qa-releases --out <scratch directory> [--prev-tag <tag>] [--web-only]")
  const prevTagFlag = process.argv.indexOf("--prev-tag")
  const explicitPrevTag = prevTagFlag !== -1 ? process.argv[prevTagFlag + 1] : undefined
  if (prevTagFlag !== -1 && !explicitPrevTag) throw new Error("--prev-tag requires a tag value")
  const webOnly = process.argv.includes("--web-only")
  const out = resolve(process.argv[outFlag + 1]!)
  const repo = fileURLToPath(new URL("../../../", import.meta.url))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const build = (script: string, cwd = repo) => execFileSync("pnpm", ["--filter", "@alook/web", "run", script], { cwd, stdio: "inherit" })
  if (git("status", "--porcelain", "--", LAZY_CHUNK_SOURCE)) throw new Error(`${LAZY_CHUNK_SOURCE} must be clean`)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  if (!webOnly && !existsSync(resolve(repo, "src/web/blog/.open-next/worker.js"))) build("build:blog")

  const prevTag = resolvePrevReleaseTag(repo, explicitPrevTag)
  const prevSrc = resolve(out, "prev-src")
  const prevOut = resolve(out, "PrevRelease")
  let prevRelease: ReturnType<typeof describeRelease> | ReturnType<typeof describeWebOnlyRelease>
  try {
    execFileSync("git", ["worktree", "add", "--detach", prevSrc, prevTag], { cwd: repo, stdio: "inherit" })
    execFileSync("pnpm", ["install", "--filter", ".", "--filter", "@alook/web...", "--prefer-offline", "--frozen-lockfile", "--ignore-scripts"], { cwd: prevSrc, stdio: "inherit" })
    build("build", prevSrc)
    const prevIdentity = { head: git("rev-parse", `${prevTag}^{commit}`), tree: git("rev-parse", `${prevTag}^{tree}`) }
    if (webOnly) {
      const targetDir = resolve(prevOut, "out")
      copyWebOnlyOut(resolve(prevSrc, "src/web/out"), targetDir)
      prevRelease = describeWebOnlyRelease(targetDir, "PrevRelease/out", prevIdentity, { tag: prevTag })
    } else {
      overlayRelease(repo, prevOut)
      rmSync(resolve(prevOut, "src/web/out"), { recursive: true, force: true })
      cpSync(resolve(prevSrc, "src/web/out"), resolve(prevOut, "src/web/out"), { recursive: true })
      prevRelease = describeRelease(prevOut, prevIdentity, { tag: prevTag })
    }
  } finally {
    try { execFileSync("git", ["worktree", "remove", "--force", prevSrc], { cwd: repo, stdio: "ignore" }) } catch {}
    rmSync(prevSrc, { recursive: true, force: true })
    try { execFileSync("git", ["worktree", "prune"], { cwd: repo, stdio: "ignore" }) } catch {}
  }

  const source = resolve(repo, LAZY_CHUNK_SOURCE), original = readFileSync(source)
  try {
    writeFileSync(source, `${original}\nReflect.set(globalThis, "__alookUpdateQaRelease", "N")\n`)
    build("build")
  } finally { writeFileSync(source, original) }
  const identity = { head: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") }
  if (webOnly) {
    const nOut = resolve(out, "N/out")
    const nplus1Out = resolve(out, "Nplus1/out")
    copyWebOnlyOut(resolve(repo, "src/web/out"), nOut)
    build("build")
    copyWebOnlyOut(resolve(repo, "src/web/out"), nplus1Out)
    const manifest = {
      schema: 1,
      mode: "web-only",
      runId: `desktop-web-bundles-${Date.now()}`,
      releases: {
        PrevRelease: prevRelease,
        N: describeWebOnlyRelease(nOut, "N/out", identity),
        Nplus1: describeWebOnlyRelease(nplus1Out, "Nplus1/out", identity),
      },
    }
    writeFileSync(resolve(out, "manifest.json"), `${JSON.stringify(manifest)}\n`)
    console.log(resolve(out, "manifest.json"))
    return
  }

  overlayRelease(repo, resolve(out, "N"))
  build("build")
  const manifest = { schema: 1, runId: `update-qa-${Date.now()}`, controlDirectory: "update-qa-phase", defaultRelease: "Nplus1",
    releases: { PrevRelease: prevRelease, N: describeRelease(resolve(out, "N"), identity), Nplus1: describeRelease(repo, identity) } }
  writeFileSync(resolve(out, "manifest.json"), `${JSON.stringify(manifest)}\n`)
  console.log(resolve(out, "manifest.json"))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
