import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { createZoneIngress, ZONE_BACKENDS } from "./dev-zone-ingress.mjs"
import {
  createDevZoneRouterConfig,
  createLocalApiWorkerConfig,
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
    expect(LOCAL_WORKER_ENDPOINTS.main.port).not.toBe(LOCAL_WORKER_ENDPOINTS.api.port)
    expect(LOCAL_WORKER_ENDPOINTS.blog.port).not.toBe(LOCAL_WORKER_ENDPOINTS.api.port)
    expect(LOCAL_WORKER_ENDPOINTS.main.inspectorPort).not.toBe(
      LOCAL_WORKER_ENDPOINTS.blog.inspectorPort,
    )
    expect(LOCAL_WORKER_ENDPOINTS.main.inspectorPort).not.toBe(
      LOCAL_WORKER_ENDPOINTS.api.inspectorPort,
    )
    expect(LOCAL_WORKER_ENDPOINTS.blog.inspectorPort).not.toBe(
      LOCAL_WORKER_ENDPOINTS.api.inspectorPort,
    )
    expect(LOCAL_WORKER_ENDPOINTS.main.persistTo).not.toBe(
      LOCAL_WORKER_ENDPOINTS.blog.persistTo,
    )
    expect(LOCAL_WORKER_ENDPOINTS.api.persistTo).toBe(LOCAL_WORKER_ENDPOINTS.main.persistTo)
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

      const configs = mainWorkerConfigPaths({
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
    expect(offsetEndpoints.api).toEqual({
      port: 8891,
      inspectorPort: 9333,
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

  it("spawns alook-api on :8791 sharing web state and routes /api/* to it in public-static-qa manifest mode", async () => {
    const runtimeRoot = "/tmp/alook-runtime-root"
    const expectedPersistTo = resolve(runtimeRoot, "src/web/.wrangler/state")
    const stable = phaseStableWorkerDefinitions("/wrangler/bin/wrangler.js", runtimeRoot)

    expect(stable).toEqual([
      {
        label: "stable WS/queue",
        command: process.execPath,
        args: exactWorkerDevArgs(
          "/wrangler/bin/wrangler.js",
          ["../ws-do/wrangler.toml", "../queue-worker/wrangler.toml"],
          { port: 8789, inspectorPort: 9230, persistTo: expectedPersistTo },
        ),
      },
      {
        label: "stable API",
        command: process.execPath,
        args: exactWorkerDevArgs(
          "/wrangler/bin/wrangler.js",
          ["../api/wrangler.toml"],
          { ...LOCAL_WORKER_ENDPOINTS.api, persistTo: expectedPersistTo },
        ),
      },
    ])

    const manifestBackends = resolveZoneIngressBackends({
      workerMode: true,
      devZoneRouter: false,
      manifest: true,
      zoneBackends: ZONE_BACKENDS,
    })
    expect(manifestBackends).toEqual({
      main: ZONE_BACKENDS.main,
      blog: ZONE_BACKENDS.blog,
      api: ZONE_BACKENDS.api,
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

  it("aligns LOCAL_WORKER_ENDPOINTS.api.port (8791) with phaseStableWorkerDefinitions", () => {
    expect(LOCAL_WORKER_ENDPOINTS.api.port).toBe(8791)
    const stable = phaseStableWorkerDefinitions("/wrangler/bin/wrangler.js", "/tmp/alook-runtime-root")
    const apiWorker = stable.find((entry) => entry.label === "stable API")
    expect(apiWorker).toBeDefined()
    const portFlagIndex = apiWorker!.args.indexOf("--port")
    expect(portFlagIndex).toBeGreaterThan(-1)
    expect(apiWorker!.args[portFlagIndex + 1]).toBe(String(LOCAL_WORKER_ENDPOINTS.api.port))
  })

  it("has no unbound identifiers in dev-zone scripts and flags a missing LOCAL_WORKER_ENDPOINTS import", () => {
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
      const importLinePattern = /^[ \t]*LOCAL_WORKER_ENDPOINTS[ \t]*,[ \t]*\r?\n/m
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
              && diag.message?.includes("LOCAL_WORKER_ENDPOINTS") === true,
          ),
        ).toBe(true)
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
    expect(existsSync(tempDir)).toBe(false)
  })
})
