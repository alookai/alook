import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { buildTypecheckEnv } from "../../../scripts/ci/runners/run-web-typecheck.mjs"
import { builtPrecacheEntries } from "./dev-zone-processes.mjs"
import { publicRuntimeAssetKind } from "../src/lib/service-worker/public-cache"

const LAZY_CHUNK_SOURCE = "src/web/src/components/community/settings/user-settings.tsx"
const SEALED = ["src/web/out", "src/web/wrangler.toml", "src/web/custom-worker.ts", "src/web/blog/wrangler.toml", "src/web/blog/custom-worker.ts", "src/web/blog/out"]
const UNSHARED = new Set([".git", ".wrangler", ".next", ".turbo", "e2e-service-logs", "test-results"])
const REQUIRED_INPUTS = ["src/web/wrangler.toml", "src/web/blog/wrangler.toml", "src/web/custom-worker.ts", "src/web/blog/custom-worker.ts", "src/web/blog/out/blog.html", "src/web/out/index.html", "src/web/out/sw.js"]

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile()).map(entry => resolve(entry.parentPath, entry.name))

export function overlayRelease(repo: string, target: string, path = "", skipSealed?: ReadonlySet<string>) {
  mkdirSync(resolve(target, path), { recursive: true })
  for (const entry of readdirSync(resolve(repo, path))) {
    const child = path ? `${path}/${entry}` : entry
    if (UNSHARED.has(entry) || skipSealed?.has(child)) continue
    if (SEALED.includes(child)) cpSync(resolve(repo, child), resolve(target, child), { recursive: true })
    else if (SEALED.some(sealed => sealed.startsWith(`${child}/`))) overlayRelease(repo, target, child, skipSealed)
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
  const assets = [...catalogue("main", resolve(web, "out"), () => true), ...catalogue("blog", resolve(web, "blog/out"), url => /^\/blog(?:-static)?\//.test(url))]
  const inputs = [...new Set([...REQUIRED_INPUTS, ...assets.map(asset => asset.path)])].map(path => {
    const bytes = readFileSync(resolve(root, path))
    return { path, bytes: bytes.length, sha256: sha256(bytes) }
  })
  const versionInfo = JSON.parse(readFileSync(resolve(web, "out/version.json"), "utf8")) as { buildId: string; schemaVersion?: number }
  return { root, ...git, ...(meta.tag ? { tag: meta.tag } : {}), swSha256: sha256(sw), inputs, assets,
    mainBuildId: versionInfo.buildId,
    ...(typeof versionInfo.schemaVersion === "number" ? { schemaVersion: versionInfo.schemaVersion } : {}),
    blogBuildId: readFileSync(resolve(web, "blog/out/BUILD_ID"), "utf8").trim() }
}

const PREV_IDENTITY_FILE = ".prev-identity.json"
const REQUIRED_WEB_OUT_FILES = ["index.html", "c.html", "sw.js", "version.json"] as const
const SKIP_WEB_OUT = new Set(["src/web/out"])

function copyWebOut(srcOut: string, dstOut: string) {
  rmSync(dstOut, { recursive: true, force: true })
  mkdirSync(dstOut, { recursive: true })
  for (const entry of readdirSync(srcOut)) {
    if (entry === PREV_IDENTITY_FILE) continue
    cpSync(resolve(srcOut, entry), resolve(dstOut, entry), { recursive: true })
  }
}

export function readCachedPrevReleaseOut(
  cacheDir: string,
  expected: { tag: string; head: string; tree: string },
): string | null {
  const identityPath = resolve(cacheDir, PREV_IDENTITY_FILE)
  if (!existsSync(identityPath)) return null
  try {
    const stored = JSON.parse(readFileSync(identityPath, "utf8")) as { tag?: string; head?: string; tree?: string }
    if (stored.tag !== expected.tag || stored.head !== expected.head || stored.tree !== expected.tree) return null
    if (!REQUIRED_WEB_OUT_FILES.every(file => existsSync(resolve(cacheDir, file)))) return null
    return cacheDir
  } catch {
    return null
  }
}

export function writeCachedPrevReleaseOut(
  srcOut: string,
  cacheDir: string,
  identity: { tag: string; head: string; tree: string },
) {
  copyWebOut(srcOut, cacheDir)
  writeFileSync(resolve(cacheDir, PREV_IDENTITY_FILE), `${JSON.stringify(identity)}\n`)
}

type WebBundleEntry = {
  dir: string
  head: string
  tree: string
  tag?: string
  swSha256: string
  mainBuildId: string
  schemaVersion?: number
}

function materializeOverlayRelease(
  repo: string,
  target: string,
  srcOut: string,
  git: { head: string; tree: string },
  meta: { tag?: string } = {},
) {
  overlayRelease(repo, target, "", SKIP_WEB_OUT)
  copyWebOut(srcOut, resolve(target, "src/web/out"))
  return describeRelease(target, git, meta)
}

export function materializeFromWebBundles(
  repo: string,
  bundlesDir: string,
  out: string,
  expectedHead: { head: string; tree: string },
) {
  const bundleManifestPath = resolve(bundlesDir, "manifest.json")
  if (!existsSync(bundleManifestPath)) throw new Error(`Web bundle manifest not found: ${bundleManifestPath}`)
  const bundleManifest = JSON.parse(readFileSync(bundleManifestPath, "utf8")) as {
    schema?: number
    mode?: string
    releases?: Record<"PrevRelease" | "N" | "Nplus1", WebBundleEntry>
  }
  if (bundleManifest.schema !== 1 || bundleManifest.mode !== "web-only" || !bundleManifest.releases) {
    throw new Error(`Invalid web-only bundle manifest: ${bundleManifestPath}`)
  }

  const materialize = (name: "PrevRelease" | "N" | "Nplus1") => {
    const entry = bundleManifest.releases![name]
    if (!entry?.dir) throw new Error(`Missing release ${name} in ${bundleManifestPath}`)
    if (name !== "PrevRelease" && (entry.head !== expectedHead.head || entry.tree !== expectedHead.tree)) {
      throw new Error(`Bundle ${name} identity mismatch: expected ${expectedHead.head}/${expectedHead.tree}, got ${entry.head}/${entry.tree}`)
    }
    const srcOut = resolve(bundlesDir, entry.dir)
    for (const file of REQUIRED_WEB_OUT_FILES) {
      if (!existsSync(resolve(srcOut, file))) throw new Error(`Bundle ${name} missing ${file} in ${srcOut}`)
    }
    const swHash = sha256(readFileSync(resolve(srcOut, "sw.js")))
    if (swHash !== entry.swSha256) {
      throw new Error(`Bundle ${name} sw.js sha256 mismatch: expected ${entry.swSha256}, got ${swHash}`)
    }
    const target = resolve(out, name)
    return materializeOverlayRelease(repo, target, srcOut, { head: entry.head, tree: entry.tree }, entry.tag ? { tag: entry.tag } : {})
  }

  const manifest = {
    schema: 1,
    runId: `update-qa-${Date.now()}`,
    controlDirectory: "update-qa-phase",
    defaultRelease: "Nplus1",
    releases: {
      PrevRelease: materialize("PrevRelease"),
      N: materialize("N"),
      Nplus1: materialize("Nplus1"),
    },
  }
  writeFileSync(resolve(out, "manifest.json"), `${JSON.stringify(manifest)}\n`)
  return manifest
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

function readFlagValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  if (!value) throw new Error(`${flag} requires a value`)
  return value
}

export function buildReleaseCommandEnv(
  baseEnv: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  return buildTypecheckEnv(baseEnv as NodeJS.ProcessEnv)
}

function main() {
  const outArg = readFlagValue("--out")
  if (!outArg) throw new Error("Usage: build-update-qa-releases --out <scratch directory> [--prev-tag <tag>] [--prev-out <dir>] [--from-web-bundles <dir>] [--web-only]")
  const explicitPrevTag = readFlagValue("--prev-tag")
  const prevOutArg = readFlagValue("--prev-out")
  const fromBundlesArg = readFlagValue("--from-web-bundles")
  const webOnly = process.argv.includes("--web-only")
  const out = resolve(outArg)
  const repo = fileURLToPath(new URL("../../../", import.meta.url))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const build = (script: string, cwd = repo) =>
    execFileSync("pnpm", ["--filter", "@alook/web", "run", script], {
      cwd,
      stdio: "inherit",
      env: buildReleaseCommandEnv(),
    })
  const identity = { head: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") }

  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })

  if (fromBundlesArg) {
    if (!existsSync(resolve(repo, "src/web/blog/out/blog.html"))) build("build:blog")
    materializeFromWebBundles(repo, resolve(fromBundlesArg), out, identity)
    console.log(resolve(out, "manifest.json"))
    return
  }

  if (git("status", "--porcelain", "--", LAZY_CHUNK_SOURCE)) throw new Error(`${LAZY_CHUNK_SOURCE} must be clean`)
  if (!webOnly && !existsSync(resolve(repo, "src/web/blog/out/blog.html"))) build("build:blog")

  const prevTag = resolvePrevReleaseTag(repo, explicitPrevTag)
  const prevIdentity = { head: git("rev-parse", `${prevTag}^{commit}`), tree: git("rev-parse", `${prevTag}^{tree}`) }
  const prevOut = resolve(out, "PrevRelease")
  const prevCacheDir = prevOutArg ? resolve(prevOutArg) : undefined
  const cachedPrevOut = prevCacheDir ? readCachedPrevReleaseOut(prevCacheDir, { tag: prevTag, ...prevIdentity }) : null
  const finalizePrevRelease = (srcOut: string) => {
    if (webOnly) {
      const targetDir = resolve(prevOut, "out")
      copyWebOut(srcOut, targetDir)
      return describeWebOnlyRelease(targetDir, "PrevRelease/out", prevIdentity, { tag: prevTag })
    }
    return materializeOverlayRelease(repo, prevOut, srcOut, prevIdentity, { tag: prevTag })
  }
  let prevRelease: ReturnType<typeof finalizePrevRelease>

  if (cachedPrevOut) {
    console.log(`Reusing cached PrevRelease (${prevTag} / ${prevIdentity.head.slice(0, 9)}) from ${cachedPrevOut}`)
    prevRelease = finalizePrevRelease(cachedPrevOut)
  } else {
    const prevSrc = resolve(out, "prev-src")
    try {
      execFileSync("git", ["worktree", "add", "--detach", prevSrc, prevTag], { cwd: repo, stdio: "inherit" })
      execFileSync("pnpm", ["install", "--filter", ".", "--filter", "@alook/web...", "--prefer-offline", "--frozen-lockfile", "--ignore-scripts"], { cwd: prevSrc, stdio: "inherit" })
      build("build", prevSrc)
      const builtPrevOut = resolve(prevSrc, "src/web/out")
      if (prevCacheDir) writeCachedPrevReleaseOut(builtPrevOut, prevCacheDir, { tag: prevTag, ...prevIdentity })
      prevRelease = finalizePrevRelease(builtPrevOut)
    } finally {
      try { execFileSync("git", ["worktree", "remove", "--force", prevSrc], { cwd: repo, stdio: "ignore" }) } catch {}
      rmSync(prevSrc, { recursive: true, force: true })
      try { execFileSync("git", ["worktree", "prune"], { cwd: repo, stdio: "ignore" }) } catch {}
    }
  }

  const source = resolve(repo, LAZY_CHUNK_SOURCE), original = readFileSync(source)
  try {
    writeFileSync(source, `${original}\nReflect.set(globalThis, "__alookUpdateQaRelease", "N")\n`)
    build("build")
  } finally { writeFileSync(source, original) }
  if (webOnly) {
    const nOut = resolve(out, "N/out")
    const nplus1Out = resolve(out, "Nplus1/out")
    copyWebOut(resolve(repo, "src/web/out"), nOut)
    build("build")
    copyWebOut(resolve(repo, "src/web/out"), nplus1Out)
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
