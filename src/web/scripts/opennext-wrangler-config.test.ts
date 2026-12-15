import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { lockedDependency, parsePnpmLock, projectDependencies } from "../../../scripts/ci/runners/pnpm-lock.mjs"
import { matchesWorkerFirst, parseRunWorkerFirstRules } from "./verify-blog-dry-run"

type PackageJson = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  pnpm?: { patchedDependencies?: Record<string, string> }
}

const repositoryRoot = new URL("../../../", import.meta.url)

function readRepositoryFile(path: string): string {
  return readFileSync(new URL(path, repositoryRoot), "utf8")
}

function readPackage(path: string): PackageJson {
  return JSON.parse(readRepositoryFile(path)) as PackageJson
}

function dependency(path: string, name: string): string | undefined {
  const manifest = readPackage(path)
  return manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]
}

function bindingNames(toml: string): string[] {
  return [...toml.matchAll(/^binding\s*=\s*"([^"]+)"$/gm)].map((match) => match[1])
}

describe("OpenNext and Wrangler refresh", () => {
  it("uses one exact Wrangler dependency identity across the workspace", () => {
    const manifests = [
      "package.json",
      "src/app/package.json",
      "src/email-worker/package.json",
      "src/queue-worker/package.json",
      "src/web/package.json",
      "src/ws-do/package.json",
    ]
    const wranglerVersion = dependency(manifests[0], "wrangler")
    expect(wranglerVersion).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)

    for (const manifest of manifests) {
      expect(dependency(manifest, "wrangler"), manifest).toBe(wranglerVersion)
    }
    expect(dependency("src/web/package.json", "wrangler-e2e")).toBeUndefined()
  })

  it("tracks OpenNext resolutions without adapter patches and keeps one Workers types range", () => {
    const lock = parsePnpmLock(readRepositoryFile("pnpm-lock.yaml"))
    const selected = lockedDependency(lock, "src/web", "@opennextjs/cloudflare")
    expect(selected.specifier).toBe(dependency("src/web/package.json", "@opennextjs/cloudflare"))
    const requireFromWeb = createRequire(new URL("src/web/package.json", repositoryRoot))
    const cloudflareRoot = join(dirname(requireFromWeb.resolve("@opennextjs/cloudflare")), "../..")
    const installed = JSON.parse(readFileSync(join(cloudflareRoot, "package.json"), "utf8")) as { version: string; dependencies: Record<string, string> }
    expect(selected.version.split("(")[0]).toBe(installed.version)
    const requireFromCloudflare = createRequire(join(cloudflareRoot, "package.json"))
    const aws = JSON.parse(readFileSync(join(dirname(requireFromCloudflare.resolve("@opennextjs/aws/index.js")), "../package.json"), "utf8")) as { version: string }
    const projection = projectDependencies(lock, [{ importer: "src/web", name: "@opennextjs/cloudflare" }])
    expect(Object.keys(projection)).toContain(`package:@opennextjs/aws@${aws.version}`)
    expect(installed.dependencies["@opennextjs/aws"]).toBeTruthy()
    const rootManifest = readPackage("package.json")
    const patches = rootManifest.pnpm?.patchedDependencies ?? {}
    expect(Object.keys(patches).filter((identity) => identity.startsWith("@opennextjs/cloudflare@"))).toEqual([])
    for (const [identity, path] of Object.entries(patches)) {
      expect(lock.packages.has(identity), identity).toBe(true)
      expect(lock.patches.get(identity), identity).toContain(`path: ${path}`)
      expect(existsSync(new URL(path, repositoryRoot)), path).toBe(true)
      expect(fileURLToPath(new URL(path, repositoryRoot))).toMatch(/\.patch$/)
    }

    const workerManifests = [
      "src/email-worker/package.json",
      "src/shared/package.json",
      "src/queue-worker/package.json",
      "src/ws-do/package.json",
    ]
    const workersTypesRange = dependency(workerManifests[0], "@cloudflare/workers-types")
    expect(workersTypesRange).toMatch(/^\^5\.\d{8}\.\d+$/)
    for (const manifest of workerManifests) {
      expect(dependency(manifest, "@cloudflare/workers-types"), manifest)
        .toBe(workersTypesRange)
    }

  })

  it("minifies the Web Worker with keep_names disabled and bundling enabled", () => {
    const webTopLevel = readRepositoryFile("src/web/wrangler.toml").split(/^[ \t]*\[/m)[0]
    expect(webTopLevel.match(/^[ \t]*minify[ \t]*=.*$/gm)).toEqual(["minify = true"])
    expect(webTopLevel.match(/^[ \t]*keep_names[ \t]*=.*$/gm)).toEqual(["keep_names = false"])
    expect(webTopLevel).not.toMatch(/^[ \t]*no_bundle[ \t]*=[ \t]*true\b/m)
  })

  it("minifies Blog, WS-DO, and Queue Workers while preserving Blog keep_names = false", () => {
    const blogTopLevel = readRepositoryFile("src/web/blog/wrangler.toml").split(/^[ \t]*\[/m)[0]
    expect(blogTopLevel.match(/^[ \t]*minify[ \t]*=.*$/gm)).toEqual(["minify = true"])
    expect(blogTopLevel.match(/^[ \t]*keep_names[ \t]*=.*$/gm)).toEqual(["keep_names = false"])
    expect(blogTopLevel).not.toMatch(/^[ \t]*no_bundle[ \t]*=[ \t]*true\b/m)

    for (const path of ["src/ws-do/wrangler.toml", "src/queue-worker/wrangler.toml"]) {
      const topLevel = readRepositoryFile(path).split(/^[ \t]*\[/m)[0]
      expect(topLevel.match(/^[ \t]*minify[ \t]*=.*$/gm), path).toEqual(["minify = true"])
      expect(topLevel, path).not.toMatch(/^[ \t]*no_bundle[ \t]*=[ \t]*true\b/m)
    }
  })

  it("enables strict public global fetch without forbidden module registry flags", () => {
    const expectedFlags: Record<string, string> = {
      "src/web/wrangler.toml":
        'compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public", "enable_request_signal"]',
      "src/web/blog/wrangler.toml":
        'compatibility_flags = ["nodejs_compat", "global_fetch_strictly_public"]',
    }
    for (const [path, expected] of Object.entries(expectedFlags)) {
      const toml = readRepositoryFile(path)
      expect(toml.match(/^compatibility_flags\s*=.*$/gm), path).toEqual([expected])
      expect(toml.match(/global_fetch_strictly_public/g), path).toHaveLength(1)
      expect(toml, path).not.toContain("new_module_registry")
    }
  })

  it("keeps the Web queue wiring and the Blog ASSETS-only contract", () => {
    const webToml = readRepositoryFile("src/web/wrangler.toml")
    const webProdToml = webToml.split(/^[ \t]*\[env\./m)[0]
    expect(webProdToml.match(/name\s*=\s*"NEXT_CACHE_DO_QUEUE"/g)).toHaveLength(1)
    expect(webProdToml).toMatch(/name\s*=\s*"NEXT_CACHE_DO_QUEUE"\nclass_name\s*=\s*"DOQueueHandler"/)
    expect(webProdToml).toContain('new_sqlite_classes = ["DOQueueHandler"]')
    expect(webProdToml).toContain('binding = "WORKER_SELF_REFERENCE"')
    expect(webProdToml).toContain('binding = "WS_DO_WORKER"')
    expect(webProdToml).toContain('binding = "BLOG_WORKER"')
    expect(webToml).not.toContain("NEXT_TAG_CACHE_D1")

    const blogToml = readRepositoryFile("src/web/blog/wrangler.toml")
    expect(bindingNames(blogToml)).toEqual(["ASSETS"])
    for (const path of ["blog", "guides", "tutorials", "usecases", "og/blog"]) {
      expect(blogToml).toContain(`pattern = "alook.ai/${path}*"`)
    }
    expect(blogToml).toContain('html_handling = "none"')
    expect(blogToml).toContain('not_found_handling = "none"')
    expect(blogToml).not.toMatch(/^run_worker_first\s*=\s*true\s*$/m)
    const runWorkerFirst = parseRunWorkerFirstRules(blogToml)
    expect(runWorkerFirst).not.toBeNull()
    expect(runWorkerFirst!).toContain("/*")
    for (const rule of runWorkerFirst!) {
      expect(rule.match(/\*/g)?.length ?? 0, rule).toBeLessThanOrEqual(1)
    }
    for (const workerRoute of [
      "/blog",
      "/blog/",
      "/blog/introducing-alook",
      "/blog/ai-team-vs-ai-tools",
      "/blog/ai-agent-team",
      "/blog/feed.xml",
      "/tutorials",
      "/tutorials/codex-and-claude-code",
      "/usecases",
      "/usecases/ask-teammates-seo-bot",
      "/guides",
      "/og/blog/ai-agent-identity",
      "/internal/blog-discovery",
      "/cdn-cgi/_next_cache/build-id/blog.cache",
    ]) {
      expect(matchesWorkerFirst(runWorkerFirst!, workerRoute), workerRoute).toBe(true)
    }
    for (const staticAsset of [
      "/_next/static/chunks/app.js",
      "/blog-static/_next/static/chunks/app.js",
      "/blog/_generated/abcd1234-480.webp",
      "/blog/introducing-alook/hero.webp",
      "/blog/claude-code-memory/test-record.md",
      "/usecases/ask-teammates-seo-bot/hero-20261117-comic.webp",
      "/fonts/dm-sans-600.ttf",
      "/alook.svg",
      "/apple-touch-icon.png",
      "/icon-192.png",
      "/favicon.ico",
      "/manifest.json",
    ]) {
      expect(matchesWorkerFirst(runWorkerFirst!, staticAsset), staticAsset).toBe(false)
    }
    for (const forbidden of [
      "NEXT_CACHE_DO_QUEUE",
      "NEXT_TAG_CACHE_D1",
      "NEXT_INC_CACHE_R2_BUCKET",
      "WORKER_SELF_REFERENCE",
      "BLOG_WORKER",
    ]) {
      expect(blogToml).not.toContain(forbidden)
    }
  })

  it("pins explicit US-West placement only on the DB-backed Web Worker while keeping static assets at the edge", () => {
    const webToml = readRepositoryFile("src/web/wrangler.toml")
    expect(webToml.match(/^\[placement\]\s*$/gm)).toHaveLength(1)
    expect(webToml).toMatch(/^\[placement\]\nregion\s*=\s*"aws:us-west-1"\s*$/m)
    expect(webToml).not.toMatch(/^[ \t]*mode\s*=\s*"smart"\s*$/m)
    expect(webToml).not.toMatch(/^[ \t]*run_worker_first\s*=/m)

    const blogToml = readRepositoryFile("src/web/blog/wrangler.toml")
    expect(blogToml).not.toMatch(/^\[placement\]\s*$/m)
  })

  it("enables 5% sampled tracing across web, ws-do, and queue-worker", () => {
    for (const path of [
      "src/web/wrangler.toml",
      "src/ws-do/wrangler.toml",
      "src/queue-worker/wrangler.toml",
    ]) {
      const toml = readRepositoryFile(path)
      expect(toml, path).toMatch(/^\[observability\.traces\]\nenabled = true\nhead_sampling_rate = 0\.05$/m)
    }
  })

  describe("Cloudflare [env.staging] isolation", () => {
    function splitStagingSection(toml: string): { prod: string; staging: string } {
      const match = /^[ \t]*\[env\.staging\]/m.exec(toml)
      expect(match).not.toBeNull()
      const start = match!.index
      const afterStart = toml.slice(start)
      const nextEnv = /^[ \t]*\[(?:\[)?env\.(?!staging(?:\.|\]))/m.exec(afterStart)
      const staging = nextEnv ? afterStart.slice(0, nextEnv.index) : afterStart
      return { prod: toml.slice(0, start), staging }
    }

    function readTableEntries(toml: string, header: string): Array<Record<string, string>> {
      const entries: Array<Record<string, string>> = []
      let active: Record<string, string> | null = null
      for (const rawLine of toml.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, "").trim()
        if (!line) continue
        if (line.startsWith("[")) {
          if (line === header) {
            active = {}
            entries.push(active)
          } else {
            active = null
          }
          continue
        }
        if (!active) continue
        const kv = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line)
        if (kv) active[kv[1]] = kv[2].trim()
      }
      return entries
    }

    const FORBIDDEN_PROD_LITERALS = [
      '"1593b87c-d8a8-4cdf-b6c0-c80d94442654"',
      '"alook-app"',
      '"3aaa92b4c2c74185b888977e5552e9bf"',
      '"alook-next-cache"',
      '"alook-community-media"',
      '"alook-emails"',
      '"alook-bug-reports"',
      '"alook-queue"',
      '"alook-queue-dlq"',
      '"alook-web"',
      '"alook-api"',
      '"alook.ai/api/*"',
      '"alook.ai/p/*"',
      '"alook.ai/auth/native/*"',
      '"alook.ai/c/preview/*"',
      '"alook.page/*"',
      '"alook-ws-do"',
      '"alook-queue-worker"',
      '"alook-blog"',
      '"alook-email-worker"',
      '"alook-page-host"',
      "alook.page",
    ] as const

    it("blocks production IDs, buckets, queues, and service names from leaking into [env.staging]", () => {
      for (const path of [
        "src/ws-do/wrangler.toml",
        "src/queue-worker/wrangler.toml",
        "src/web/wrangler.toml",
        "src/api/wrangler.toml",
      ]) {
        const { staging } = splitStagingSection(readRepositoryFile(path))
        for (const forbidden of FORBIDDEN_PROD_LITERALS) {
          expect(staging, `${path} [env.staging] must not reference ${forbidden}`).not.toContain(forbidden)
        }
      }
    })

    it("isolates ws-do [env.staging] onto staging D1 and DO namespaces", () => {
      const { staging } = splitStagingSection(readRepositoryFile("src/ws-do/wrangler.toml"))
      expect(readTableEntries(staging, "[env.staging]")).toEqual([
        {
          name: '"alook-ws-do-staging"',
          workers_dev: "false",
          preview_urls: "false",
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.d1_databases]]")).toEqual([
        {
          binding: '"DB"',
          database_id: '"e0740361-1859-494d-8b21-9e0279e549c2"',
          database_name: '"alook-app-staging"',
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.durable_objects.bindings]]")).toEqual([
        { name: '"WS_DO"', class_name: '"WebSocketDurableObject"' },
        { name: '"RATE_LIMIT_DO"', class_name: '"RateLimitDurableObject"' },
        { name: '"OWNER_SCHEDULE_DO"', class_name: '"OwnerScheduleDurableObject"' },
      ])
    })

    it("isolates queue-worker [env.staging] onto staging queues, D1, and ws-do service", () => {
      const { staging } = splitStagingSection(readRepositoryFile("src/queue-worker/wrangler.toml"))
      expect(readTableEntries(staging, "[env.staging]")).toEqual([
        {
          name: '"alook-queue-worker-staging"',
          workers_dev: "false",
          preview_urls: "false",
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.services]]")).toEqual([
        { binding: '"WS_DO_WORKER"', service: '"alook-ws-do-staging"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.d1_databases]]")).toEqual([
        {
          binding: '"DB"',
          database_id: '"e0740361-1859-494d-8b21-9e0279e549c2"',
          database_name: '"alook-app-staging"',
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.queues.producers]]")).toEqual([
        { binding: '"TASK_QUEUE"', queue: '"alook-queue-staging"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.queues.consumers]]")).toEqual([
        {
          queue: '"alook-queue-staging"',
          max_batch_size: "25",
          max_batch_timeout: "0",
          max_concurrency: "10",
          max_retries: "3",
          dead_letter_queue: '"alook-queue-staging-dlq"',
        },
        {
          queue: '"alook-queue-staging-dlq"',
          max_batch_size: "10",
          max_concurrency: "1",
          max_retries: "1",
        },
      ])
    })

    it("isolates web [env.staging] with staging.alook.ai, staging resources, multiplier=100, omitted optional bindings, and no cron", () => {
      const { prod, staging } = splitStagingSection(readRepositoryFile("src/web/wrangler.toml"))
      expect(prod).not.toContain("RATE_LIMIT_MAX_MULTIPLIER")

      expect(readTableEntries(staging, "[env.staging]")).toEqual([
        {
          name: '"alook-web-staging"',
          workers_dev: "false",
          preview_urls: "false",
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.routes]]")).toEqual([
        { pattern: '"staging.alook.ai"', custom_domain: "true" },
      ])
      expect(readTableEntries(staging, "[env.staging.placement]")).toEqual([
        { region: '"aws:us-west-1"' },
      ])
      expect(readTableEntries(staging, "[env.staging.version_metadata]")).toEqual([
        { binding: '"CF_VERSION_METADATA"' },
      ])
      expect(readTableEntries(staging, "[env.staging.assets]")).toEqual([
        { directory: '".open-next/assets"', binding: '"ASSETS"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.services]]")).toEqual([
        { binding: '"WORKER_SELF_REFERENCE"', service: '"alook-web-staging"' },
        { binding: '"WS_DO_WORKER"', service: '"alook-ws-do-staging"' },
        { binding: '"QUEUE_WORKER"', service: '"alook-queue-worker-staging"' },
      ])
      for (const omitted of ["BLOG_WORKER", "EMAIL_WORKER", "ALOOK_PAGE_HOST"]) {
        expect(staging).not.toContain(omitted)
      }
      expect(readTableEntries(staging, "[[env.staging.d1_databases]]")).toEqual([
        {
          binding: '"DB"',
          database_id: '"e0740361-1859-494d-8b21-9e0279e549c2"',
          database_name: '"alook-app-staging"',
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.kv_namespaces]]")).toEqual([
        {
          binding: '"CACHE_KV"',
          id: '"7d61a5184cc64cb4b43f7f9770470f19"',
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.r2_buckets]]")).toEqual([
        { binding: '"NEXT_INC_CACHE_R2_BUCKET"', bucket_name: '"alook-next-cache-staging"' },
        { binding: '"EMAIL_BUCKET"', bucket_name: '"alook-emails-staging"' },
        { binding: '"COMMUNITY_MEDIA"', bucket_name: '"alook-community-media-staging"' },
        { binding: '"BUG_REPORTS"', bucket_name: '"alook-bug-reports-staging"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.durable_objects.bindings]]")).toEqual([
        { name: '"NEXT_CACHE_DO_QUEUE"', class_name: '"DOQueueHandler"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.queues.producers]]")).toEqual([
        { binding: '"TASK_QUEUE"', queue: '"alook-queue-staging"' },
      ])
      const stagingVars = readTableEntries(staging, "[env.staging.vars]")
      expect(stagingVars).toHaveLength(1)
      expect(stagingVars[0]).toMatchObject({
        BLOG_DISCOVERY_REQUIRED: '"false"',
        RATE_LIMIT_MAX_MULTIPLIER: '"100"',
      })
      expect(stagingVars[0]).not.toHaveProperty("ALOOK_PUBLIC_SHARE_ORIGIN")
      expect(readTableEntries(staging, "[env.staging.triggers]")).toEqual([
        { crons: "[]" },
      ])
    })

    it("isolates api [env.staging] with staging routes while enforcing prod routes, staging resources, multiplier=100, omitted optional bindings, and no cron", () => {
      const { prod, staging } = splitStagingSection(readRepositoryFile("src/api/wrangler.toml"))
      expect(prod).not.toContain("RATE_LIMIT_MAX_MULTIPLIER")
      expect(readTableEntries(prod, "[[routes]]")).toEqual([
        { pattern: '"alook.ai/api/*"', zone_name: '"alook.ai"' },
        { pattern: '"alook.ai/p/*"', zone_name: '"alook.ai"' },
        { pattern: '"alook.ai/auth/native/*"', zone_name: '"alook.ai"' },
        { pattern: '"alook.ai/c/preview/*"', zone_name: '"alook.ai"' },
        { pattern: '"alook.page/*"', zone_name: '"alook.page"' },
      ])
      expect(prod).not.toMatch(/^[ \t]*routes[ \t]*=/m)
      expect(readTableEntries(prod, "[triggers]")).toEqual([
        { crons: '["17 * * * *"]' },
      ])

      expect(readTableEntries(staging, "[env.staging]")).toEqual([
        {
          name: '"alook-api-staging"',
          workers_dev: "false",
          preview_urls: "false",
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.routes]]")).toEqual([
        { pattern: '"staging.alook.ai/api/*"', zone_name: '"alook.ai"' },
        { pattern: '"staging.alook.ai/p/*"', zone_name: '"alook.ai"' },
        { pattern: '"staging.alook.ai/auth/native/*"', zone_name: '"alook.ai"' },
        { pattern: '"staging.alook.ai/c/preview/*"', zone_name: '"alook.ai"' },
      ])
      expect(readTableEntries(staging, "[env.staging.placement]")).toEqual([
        { region: '"aws:us-west-1"' },
      ])
      expect(readTableEntries(staging, "[env.staging.version_metadata]")).toEqual([
        { binding: '"CF_VERSION_METADATA"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.d1_databases]]")).toEqual([
        {
          binding: '"DB"',
          database_id: '"e0740361-1859-494d-8b21-9e0279e549c2"',
          database_name: '"alook-app-staging"',
        },
      ])
      expect(readTableEntries(staging, "[[env.staging.r2_buckets]]")).toEqual([
        { binding: '"EMAIL_BUCKET"', bucket_name: '"alook-emails-staging"' },
        { binding: '"COMMUNITY_MEDIA"', bucket_name: '"alook-community-media-staging"' },
        { binding: '"BUG_REPORTS"', bucket_name: '"alook-bug-reports-staging"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.services]]")).toEqual([
        { binding: '"WS_DO_WORKER"', service: '"alook-ws-do-staging"' },
        { binding: '"QUEUE_WORKER"', service: '"alook-queue-worker-staging"' },
      ])
      for (const omitted of ["EMAIL_WORKER", "ALOOK_PAGE_HOST"]) {
        expect(staging).not.toContain(omitted)
      }
      expect(readTableEntries(staging, "[[env.staging.queues.producers]]")).toEqual([
        { binding: '"TASK_QUEUE"', queue: '"alook-queue-staging"' },
      ])
      expect(readTableEntries(staging, "[[env.staging.kv_namespaces]]")).toEqual([
        {
          binding: '"CACHE_KV"',
          id: '"7d61a5184cc64cb4b43f7f9770470f19"',
        },
      ])
      const stagingVars = readTableEntries(staging, "[env.staging.vars]")
      expect(stagingVars).toHaveLength(1)
      expect(stagingVars[0]).toMatchObject({
        RATE_LIMIT_MAX_MULTIPLIER: '"100"',
      })
      expect(stagingVars[0]).not.toHaveProperty("ALOOK_PUBLIC_SHARE_ORIGIN")
      expect(readTableEntries(staging, "[env.staging.triggers]")).toEqual([
        { crons: "[]" },
      ])
    })
  })
})
