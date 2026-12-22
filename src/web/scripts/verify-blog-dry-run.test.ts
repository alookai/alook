import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  blogDryRunWranglerArgs,
  matchesWorkerFirst,
  parseRunWorkerFirstRules,
  parseWranglerBindings,
  verifyBlogDryRunEvidence,
} from "./verify-blog-dry-run"

const validBlogWranglerToml = `[assets]
directory = "out"
binding = "ASSETS"
html_handling = "none"
not_found_handling = "none"
run_worker_first = [
  "/*",
  "!/_next/static/*",
  "!/blog-static/_next/static/*",
  "!/blog/_generated/*",
  "!/blog/*.webp",
  "!/usecases/*.webp",
  "!/fonts/*",
  "!/alook.svg",
  "!/favicon.ico",
]`

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "alook-blog-dry-run-test-"))
  const outdir = join(root, "dry-run")
  const blogOutDir = join(root, "out")
  mkdirSync(join(blogOutDir, "_internal"), { recursive: true })
  mkdirSync(outdir)
  writeFileSync(join(outdir, "custom-worker.js"), "export default {}")
  writeFileSync(join(blogOutDir, "blog.html"), "<html></html>")
  writeFileSync(join(blogOutDir, "404.html"), "<html></html>")
  writeFileSync(join(blogOutDir, "BUILD_ID"), "build-1\n")
  writeFileSync(join(blogOutDir, ".assetsignore"), "_internal/\nBUILD_ID\n")
  writeFileSync(join(blogOutDir, "_internal/blog-build-id.js"), 'export function getBlogBuildId() { return "build-1" }\n')
  writeFileSync(join(blogOutDir, "_internal/blog-discovery-manifest.js"), 'export function getBlogDiscoveryManifestJson() { return "{}" }\n')
  writeFileSync(join(blogOutDir, "_internal/blog-og-routes.js"), 'export function getBlogIndexOgRoutes() { return { openGraphPath: "/blog/opengraph-image-a", twitterPath: "/blog/twitter-image-a" } }\n')
  return { outdir, blogOutDir }
}

const successfulOutput = `Your Worker has access to the following bindings:
Binding            Resource
env.ASSETS         Assets

--dry-run: exiting now.`

describe("Blog Wrangler dry-run verifier", () => {
  it("passes --keep-vars and --strict to match Cloudflare Workers Builds deploy flags", () => {
    expect(blogDryRunWranglerArgs("/tmp/blog-dry-run")).toEqual([
      "exec",
      "wrangler",
      "deploy",
      "--dry-run",
      "--config",
      "blog/wrangler.toml",
      "--keep-vars",
      "--strict",
      "--outdir",
      "/tmp/blog-dry-run",
    ])
  })

  it("parses and accepts the assets-only inventory with narrowed run_worker_first", () => {
    expect(parseWranglerBindings(successfulOutput)).toEqual(["ASSETS"])
    const rules = parseRunWorkerFirstRules(validBlogWranglerToml)
    expect(rules).toContain("/*")
    expect(matchesWorkerFirst(rules!, "/blog/introducing-alook")).toBe(true)
    expect(matchesWorkerFirst(rules!, "/blog-static/_next/static/chunks/app.js")).toBe(false)
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: validBlogWranglerToml,
    })).not.toThrow()
  })

  it.each(["NEXT_TAG_CACHE_D1", "NEXT_INC_CACHE_R2_BUCKET", "BLOG_WORKER"])(
    "rejects the unexpected %s binding",
    (binding) => {
      expect(() => verifyBlogDryRunEvidence({
        ...fixture(),
        output: successfulOutput.replace("env.ASSETS         Assets", `env.ASSETS Assets\nenv.${binding} Service`),
        wranglerToml: validBlogWranglerToml,
      })).toThrow()
    },
  )

  it("rejects missing or blanket boolean run_worker_first", () => {
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: '[assets]\ndirectory = "out"\nbinding = "ASSETS"\nhtml_handling = "none"\nnot_found_handling = "none"',
    })).toThrow("narrowed run_worker_first")
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: '[assets]\ndirectory = "out"\nbinding = "ASSETS"\nhtml_handling = "none"\nnot_found_handling = "none"\nrun_worker_first = true',
    })).toThrow("narrowed run_worker_first")
  })

  it("rejects overly broad exclusions that bypass the Worker for /blog routes or fail to exclude static chunks", () => {
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: validBlogWranglerToml.replace('"!/blog/*.webp",', '"!/blog/*",'),
    })).toThrow("Blog Worker must run first for /blog/introducing-alook")
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: validBlogWranglerToml.replace('  "!/blog-static/_next/static/*",\n', ""),
    })).toThrow("Blog static asset must bypass Worker")
  })

  it("rejects missing html_handling or not_found_handling none settings", () => {
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: validBlogWranglerToml.replace('html_handling = "none"\n', ""),
    })).toThrow('html_handling = "none"')
    expect(() => verifyBlogDryRunEvidence({
      ...fixture(),
      output: successfulOutput,
      wranglerToml: validBlogWranglerToml.replace('not_found_handling = "none"\n', ""),
    })).toThrow('not_found_handling = "none"')
  })
})
