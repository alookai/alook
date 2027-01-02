import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { createZoneIngress, ZONE_BACKENDS } from "./dev-zone-ingress.mjs"
import {
  createDevZoneRouterConfig,
  createLocalApiWorkerConfig,
  createLocalQueueWorkerConfig,
  createPortOffsetWorkerConfigs,
  DEV_ZONE_HEADER,
  exactWorkerDevArgs,
  LOCAL_WORKER_ENDPOINTS,
  mainWorkerConfigPaths,
  parseWorkerPortOffset,
  phaseStableWorkerDefinitions,
  resolveWorkerEndpoints,
  resolveZoneIngressBackends,
  workerDevArgs,
} from "./dev-zone-processes.mjs"

describe("development zone Worker processes", () => {
  it("assigns independent request, inspector, and persistence locations", () => {
    expect(LOCAL_WORKER_ENDPOINTS.main.port).not.toBe(LOCAL_WORKER_ENDPOINTS.blog.port)
    expect(LOCAL_WORKER_ENDPOINTS.main.inspectorPort).not.toBe(
      LOCAL_WORKER_ENDPOINTS.blog.inspectorPort,
    )
    expect(LOCAL_WORKER_ENDPOINTS.main.persistTo).not.toBe(
      LOCAL_WORKER_ENDPOINTS.blog.persistTo,
    )
    expect(LOCAL_WORKER_ENDPOINTS.ws.persistTo).toBe(LOCAL_WORKER_ENDPOINTS.main.persistTo)
  })

  it("passes both ports explicitly to Wrangler", () => {
    expect(workerDevArgs("blog/wrangler.toml", LOCAL_WORKER_ENDPOINTS.blog)).toEqual([
      "exec",
      "wrangler",
      "dev",
      "--config",
      "blog/wrangler.toml",
      "--local",
      "--persist-to",
      "blog/.wrangler/state",
      "--ip",
      "127.0.0.1",
      "--port",
      "3002",
      "--inspector-port",
      "9231",
      "--infer-origin-from-routes=false",
      "--show-interactive-dev-session=false",
    ])
  })

  it("keeps main, ws-do and queue consumer in one exact Wrangler runtime for E2E", () => {
    expect(exactWorkerDevArgs(
      "/wrangler/bin/wrangler.js",
      ["wrangler.toml", "../ws-do/wrangler.toml", "../queue-worker/wrangler.toml"],
      LOCAL_WORKER_ENDPOINTS.main,
    )).toEqual([
      "/wrangler/bin/wrangler.js",
      "dev",
      "--config",
      "wrangler.toml",
      "--config",
      "../ws-do/wrangler.toml",
      "--config",
      "../queue-worker/wrangler.toml",
      "--var",
      "NODE_ENV:development",
      "--local",
      "--persist-to",
      ".wrangler/state",
      "--ip",
      "127.0.0.1",
      "--port",
      "3001",
      "--inspector-port",
      "9229",
      "--infer-origin-from-routes=false",
      "--show-interactive-dev-session=false",
    ])
  })

  it("keeps main, api, ws-do and queue consumer in one exact Wrangler runtime when --with-api is enabled", () => {
    const router = createDevZoneRouterConfig()
    try {
      expect(existsSync(router.configPath)).toBe(true)
      const configText = readFileSync(router.configPath, "utf8")
      expect(configText).toContain('service = "alook-web"')
      expect(configText).toContain('service = "alook-api"')
      expect(DEV_ZONE_HEADER).toBe("x-alook-dev-zone")

      const resolveMainWorkerConfigs = mainWorkerConfigPaths as (options?: {
        withWsDo?: boolean
        withApi?: boolean
        routerConfigPath?: string
        webConfigPath?: string
        apiConfigPath?: string
      }) => string[]
      const configs = resolveMainWorkerConfigs({
        withWsDo: true,
        withApi: true,
        routerConfigPath: router.configPath,
      })
      expect(configs).toEqual([
        router.configPath,
        "wrangler.toml",
        "../api/wrangler.toml",
        "../ws-do/wrangler.toml",
        "../queue-worker/wrangler.toml",
      ])
      expect(exactWorkerDevArgs("/wrangler/bin/wrangler.js", configs, LOCAL_WORKER_ENDPOINTS.main)).toEqual([
        "/wrangler/bin/wrangler.js",
        "dev",
        "--config",
        router.configPath,
        "--config",
        "wrangler.toml",
        "--config",
        "../api/wrangler.toml",
        "--config",
        "../ws-do/wrangler.toml",
        "--config",
        "../queue-worker/wrangler.toml",
        "--var",
        "NODE_ENV:development",
        "--local",
        "--persist-to",
        ".wrangler/state",
        "--ip",
        "127.0.0.1",
        "--port",
        "3001",
        "--inspector-port",
        "9229",
        "--infer-origin-from-routes=false",
        "--show-interactive-dev-session=false",
      ])
      const apiOnlyConfigs = resolveMainWorkerConfigs({
        withWsDo: false,
        withApi: true,
        routerConfigPath: router.configPath,
      })
      expect(exactWorkerDevArgs("/wrangler/bin/wrangler.js", apiOnlyConfigs, LOCAL_WORKER_ENDPOINTS.main)).toContain(
        "NODE_ENV:development",
      )
    } finally {
      router.cleanup()
    }
    expect(existsSync(router.dir)).toBe(false)
  })

  it("shifts request, inspector, and persistence endpoints cleanly for non-zero port offsets", () => {
    expect(parseWorkerPortOffset(undefined)).toBe(0)
    expect(parseWorkerPortOffset("100")).toBe(100)
    expect(() => parseWorkerPortOffset("-1")).toThrow("Invalid E2E port offset")
    expect(() => parseWorkerPortOffset("3.5")).toThrow("Invalid E2E port offset")

    const offsetEndpoints = resolveWorkerEndpoints(100)
    expect(offsetEndpoints.main).toEqual({
      port: 3101,
      inspectorPort: 9329,
      persistTo: ".wrangler/state-e2e-100",
    })
    expect(offsetEndpoints.blog).toEqual({
      port: 3102,
      inspectorPort: 9331,
      persistTo: "blog/.wrangler/state-e2e-100",
    })
    expect(offsetEndpoints.ws).toEqual({
      port: 8889,
      inspectorPort: 9330,
      persistTo: ".wrangler/state-e2e-100",
    })

    const configs = createPortOffsetWorkerConfigs({
      webDir: resolve(import.meta.dirname, ".."),
      apiDir: resolve(import.meta.dirname, "../../api"),
      portOffset: 100,
      apiEnvOverrides: { RATE_LIMIT_MAX_MULTIPLIER: "100" },
    })
    try {
      expect(existsSync(configs.webConfigPath)).toBe(true)
      expect(existsSync(configs.apiConfigPath!)).toBe(true)
      const apiConfigText = readFileSync(configs.apiConfigPath!, "utf8")
      expect(apiConfigText).not.toContain("[[routes]]")
      expect(apiConfigText).not.toContain('pattern = "alook.ai/api/*"')
      expect(apiConfigText).toContain('name = "alook-api"')
      const webVars = readFileSync(resolve(configs.dir, "web/.dev.vars"), "utf8")
      const apiVars = readFileSync(resolve(configs.dir, "api/.dev.vars"), "utf8")
      expect(webVars).toContain("BETTER_AUTH_URL=http://localhost:3100")
      expect(webVars).toContain("DEV_WS_DO_URL=http://localhost:3100")
      expect(apiVars).toContain("BETTER_AUTH_URL=http://localhost:3100")
      expect(apiVars).toContain("DEV_WS_DO_URL=http://localhost:3100")
      expect(apiVars).toContain("RATE_LIMIT_MAX_MULTIPLIER=100")
    } finally {
      configs.cleanup()
    }
    expect(existsSync(configs.dir)).toBe(false)

    const localApi = createLocalApiWorkerConfig({
      apiDir: resolve(import.meta.dirname, "../../api"),
      envOverrides: { RATE_LIMIT_MAX_MULTIPLIER: "100" },
    })
    try {
      expect(existsSync(localApi.configPath)).toBe(true)
      const localApiText = readFileSync(localApi.configPath, "utf8")
      expect(localApiText).not.toContain("[[routes]]")
      expect(localApiText).not.toContain('pattern = "alook.ai/api/*"')
      expect(localApiText).toContain('name = "alook-api"')
      expect(readFileSync(resolve(localApi.dir, ".dev.vars"), "utf8")).toContain(
        "RATE_LIMIT_MAX_MULTIPLIER=100",
      )
    } finally {
      localApi.cleanup()
    }
    expect(existsSync(localApi.dir)).toBe(false)
  })

  it("keeps every D1 writer in one stable process and routes /api/* to it in public-static-qa manifest mode", async () => {
    const runtimeRoot = "/tmp/alook-runtime-root"
    const expectedPersistTo = resolve(runtimeRoot, "src/web/.wrangler/state")
    const stable = phaseStableWorkerDefinitions("/wrangler/bin/wrangler.js", runtimeRoot, { routerConfigPath: "/tmp/router/wrangler.toml" })

    expect(stable).toEqual([
      {
        label: "stable API/WS/queue",
        command: process.execPath,
        args: exactWorkerDevArgs(
          "/wrangler/bin/wrangler.js",
          ["/tmp/router/wrangler.toml", "../api/wrangler.toml", "../ws-do/wrangler.toml", "../queue-worker/wrangler.toml"],
          { port: 8789, inspectorPort: 9230, persistTo: expectedPersistTo },
        ),
      },
    ])
    const stableRouter = createDevZoneRouterConfig(undefined, "alook-ws-do")
    try { expect(readFileSync(stableRouter.configPath, "utf8")).toContain('service = "alook-ws-do"') } finally { stableRouter.cleanup() }
    const offset = resolveWorkerEndpoints(20_000, { mainPersistTo: "/tmp/offset-state" })
    expect(phaseStableWorkerDefinitions("/wrangler/bin/wrangler.js", runtimeRoot, { routerConfigPath: "/tmp/router/wrangler.toml", apiConfigPath: "/tmp/api/wrangler.toml", endpoints: offset })[0]!.args)
      .toEqual(exactWorkerDevArgs("/wrangler/bin/wrangler.js", ["/tmp/router/wrangler.toml", "/tmp/api/wrangler.toml", "../ws-do/wrangler.toml", "../queue-worker/wrangler.toml"], { port: 28_789, inspectorPort: 29_230, persistTo: "/tmp/offset-state" }))

    const manifestBackends = resolveZoneIngressBackends({
      workerMode: true,
      devZoneRouter: false,
      manifest: true,
      zoneBackends: ZONE_BACKENDS,
    })
    expect(manifestBackends).toEqual({
      main: ZONE_BACKENDS.main,
      blog: ZONE_BACKENDS.blog,
      api: { ...ZONE_BACKENDS.api, headers: { [DEV_ZONE_HEADER]: "api" } },
    })

    const hitBy = new Map<string, string>()
    const startStub = (zone: string) =>
      new Promise<{ server: http.Server; port: number }>((resolveServer) => {
        const server = http.createServer((req, res) => {
          hitBy.set(`${req.method} ${req.url}`, zone)
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ zone }))
        })
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address() as { port: number }
          resolveServer({ server, port: addr.port })
        })
      })

    const [mainStub, blogStub, apiStub] = await Promise.all([
      startStub("main"),
      startStub("blog"),
      startStub("api"),
    ])
    const ingress = createZoneIngress({
      port: 0,
      backends: resolveZoneIngressBackends({
        workerMode: true,
        devZoneRouter: false,
        manifest: true,
        zoneBackends: {
          main: { hostname: "127.0.0.1", port: mainStub.port },
          blog: { hostname: "127.0.0.1", port: blogStub.port },
          api: { hostname: "127.0.0.1", port: apiStub.port },
        },
      }),
    })
    try {
      const addr = await ingress.listen()
      const base = `http://127.0.0.1:${addr.port}`
      for (const [method, path] of [
        ["GET", "/api/auth/get-session"],
        ["GET", "/api/ws/token?refresh=1"],
        ["GET", "/api/community/servers"],
        ["POST", "/api/community/channels/ch-1/messages"],
      ] as const) {
        const res = await fetch(`${base}${path}`, { method })
        expect(res.status).toBe(200)
        expect(await res.json()).toEqual({ zone: "api" })
        expect(hitBy.get(`${method} ${path}`)).toBe("api")
      }
      const home = await fetch(`${base}/`)
      expect(await home.json()).toEqual({ zone: "main" })
      const blog = await fetch(`${base}/blog`)
      expect(await blog.json()).toEqual({ zone: "blog" })
    } finally {
      await ingress.close()
      await Promise.all([
        new Promise((r) => mainStub.server.close(r)),
        new Promise((r) => blogStub.server.close(r)),
        new Promise((r) => apiStub.server.close(r)),
      ])
    }
  })

  it("has no unbound identifiers in dev-zone scripts and flags a missing resolveWorkerEndpoints import", () => {
    const rootRequire = createRequire(resolve(import.meta.dirname, "../../../package.json"))
    const oxlintBin = join(dirname(rootRequire.resolve("oxlint/package.json")), "bin/oxlint")
    const entryPath = resolve(import.meta.dirname, "dev-zones.mjs")
    const scriptPaths = [
      entryPath,
      resolve(import.meta.dirname, "dev-zone-processes.mjs"),
      resolve(import.meta.dirname, "dev-zone-ingress.mjs"),
    ]
    const tempDir = mkdtempSync(join(tmpdir(), "dev-zones-no-undef-"))
    try {
      const configPath = join(tempDir, "oxlint.no-undef.json")
      writeFileSync(
        configPath,
        JSON.stringify({
          env: { node: true, es2024: true },
          categories: { correctness: "off" },
          rules: { "no-undef": "error" },
        }),
      )
      const runNoUndef = (targets: string[]) => {
        const result = spawnSync(
          process.execPath,
          [oxlintBin, "-c", configPath, "--format", "json", ...targets],
          { encoding: "utf8" },
        )
        expect(result.error).toBeUndefined()
        expect(result.signal).toBeNull()
        const parsed = JSON.parse(result.stdout) as {
          diagnostics?: Array<{ code?: string; message?: string; filename?: string }>
        }
        return { status: result.status, diagnostics: parsed.diagnostics ?? [] }
      }

      const clean = runNoUndef(scriptPaths)
      expect(clean.status).toBe(0)
      expect(clean.diagnostics).toEqual([])

      const originalSource = readFileSync(entryPath, "utf8")
      const importLinePattern = /^[ \t]*resolveWorkerEndpoints[ \t]*,[ \t]*\r?\n/m
      for (const [label, eol] of [
        ["lf", "\n"],
        ["crlf", "\r\n"],
      ] as const) {
        const normalized = originalSource.replaceAll(/\r?\n/g, eol)
        const strippedSource = normalized.replace(importLinePattern, "")
        expect(strippedSource).not.toBe(normalized)
        const mutatedPath = join(tempDir, `dev-zones-${label}.mjs`)
        writeFileSync(mutatedPath, strippedSource)

        const negative = runNoUndef([mutatedPath])
        expect(negative.status).not.toBe(0)
        expect(
          negative.diagnostics.some(
            (diag) =>
              diag.code?.includes("no-undef") === true
              && diag.message?.includes("resolveWorkerEndpoints") === true,
          ),
        ).toBe(true)
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
    expect(existsSync(tempDir)).toBe(false)
  })

  it("creates an isolated local queue-worker config with NODE_ENV=development and inherited dev vars", () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "alook-queue-worker-test-"))
    try {
      const queueDir = join(tempRoot, "queue-worker")
      const fallbackDir = join(tempRoot, "api")
      mkdirSync(queueDir, { recursive: true })
      mkdirSync(fallbackDir, { recursive: true })
      writeFileSync(
        join(queueDir, "wrangler.toml"),
        'name = "alook-queue-worker"\nmain = "src/index.ts"\n',
        "utf8",
      )
      writeFileSync(
        join(fallbackDir, ".dev.vars"),
        [
          "# comment line",
          "ENCRYPTION_KEY=fallback-key-32-bytes-long!!!!!!!",
          "MEDIA_SIGNING_SECRET=fallback-media-secret",
          "ALOOK_PUBLIC_URL=http://localhost:3000",
          "IGNORED_KEY=nope",
          "",
        ].join("\n"),
        "utf8",
      )

      const cfg = createLocalQueueWorkerConfig({
        queueWorkerDir: queueDir,
        fallbackDevVarsDirs: [fallbackDir],
        parentDir: tempRoot,
        envOverrides: { ALOOK_PUBLIC_URL: "http://localhost:3100" },
      })
      try {
        const toml = readFileSync(cfg.configPath, "utf8")
        expect(toml).toContain('name = "alook-queue-worker"')
        expect(toml).toContain("src/index.ts")
        const devVars = readFileSync(join(cfg.dir, ".dev.vars"), "utf8")
        expect(devVars).toContain("NODE_ENV=development")
        expect(devVars).toContain("ENCRYPTION_KEY=fallback-key-32-bytes-long!!!!!!!")
        expect(devVars).toContain("MEDIA_SIGNING_SECRET=fallback-media-secret")
        expect(devVars).toContain("ALOOK_PUBLIC_URL=http://localhost:3100")
        expect(devVars).not.toContain("IGNORED_KEY")

        const configs = mainWorkerConfigPaths({
          withWsDo: true,
          queueWorkerConfigPath: cfg.configPath,
        })
        expect(configs).toEqual([
          "wrangler.toml",
          "../ws-do/wrangler.toml",
          cfg.configPath,
        ])
      } finally {
        cfg.cleanup()
        cfg.cleanup()
      }
      expect(existsSync(cfg.dir)).toBe(false)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})
