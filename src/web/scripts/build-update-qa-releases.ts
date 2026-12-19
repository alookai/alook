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

export function describeRelease(root: string, git: { head: string; tree: string }) {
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
  return { root, ...git, swSha256: sha256(sw), inputs, assets,
    mainBuildId: JSON.parse(readFileSync(resolve(web, "out/version.json"), "utf8")).buildId as string,
    blogBuildId: readFileSync(resolve(web, "blog/.open-next/assets/BUILD_ID"), "utf8").trim() }
}

function main() {
  const outFlag = process.argv.indexOf("--out")
  if (outFlag === -1 || !process.argv[outFlag + 1]) throw new Error("Usage: build-update-qa-releases --out <scratch directory>")
  const out = resolve(process.argv[outFlag + 1]!)
  const repo = fileURLToPath(new URL("../../../", import.meta.url))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
  const build = (script: string) => execFileSync("pnpm", ["--filter", "@alook/web", "run", script], { cwd: repo, stdio: "inherit" })
  if (git("status", "--porcelain", "--", LAZY_CHUNK_SOURCE)) throw new Error(`${LAZY_CHUNK_SOURCE} must be clean`)
  rmSync(out, { recursive: true, force: true })
  if (!existsSync(resolve(repo, "src/web/blog/.open-next/worker.js"))) build("build:blog")
  const source = resolve(repo, LAZY_CHUNK_SOURCE), original = readFileSync(source)
  try {
    writeFileSync(source, `${original}\nReflect.set(globalThis, "__alookUpdateQaRelease", "N")\n`)
    build("build")
  } finally { writeFileSync(source, original) }
  overlayRelease(repo, resolve(out, "N"))
  build("build")
  const identity = { head: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") }
  const manifest = { schema: 1, runId: `update-qa-${Date.now()}`, controlDirectory: "update-qa-phase", defaultRelease: "Nplus1",
    releases: { N: describeRelease(resolve(out, "N"), identity), Nplus1: describeRelease(repo, identity) } }
  writeFileSync(resolve(out, "manifest.json"), `${JSON.stringify(manifest)}\n`)
  console.log(resolve(out, "manifest.json"))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
