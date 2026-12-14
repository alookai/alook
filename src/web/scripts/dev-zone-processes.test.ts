import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  createDevZoneRouterConfig,
  createPortOffsetWorkerConfigs,
  DEV_ZONE_HEADER,
  exactWorkerDevArgs,
  LOCAL_WORKER_ENDPOINTS,
  mainWorkerConfigPaths,
  parseWorkerPortOffset,
  resolveWorkerEndpoints,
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
    })
    try {
      expect(existsSync(configs.webConfigPath)).toBe(true)
      expect(existsSync(configs.apiConfigPath!)).toBe(true)
      const webVars = readFileSync(resolve(configs.dir, "web/.dev.vars"), "utf8")
      const apiVars = readFileSync(resolve(configs.dir, "api/.dev.vars"), "utf8")
      expect(webVars).toContain("BETTER_AUTH_URL=http://localhost:3100")
      expect(webVars).toContain("DEV_WS_DO_URL=http://localhost:3100")
      expect(apiVars).toContain("BETTER_AUTH_URL=http://localhost:3100")
      expect(apiVars).toContain("DEV_WS_DO_URL=http://localhost:3100")
    } finally {
      configs.cleanup()
    }
    expect(existsSync(configs.dir)).toBe(false)
  })
})
