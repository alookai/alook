import { existsSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
  createDevZoneRouterConfig,
  DEV_ZONE_HEADER,
  exactWorkerDevArgs,
  LOCAL_WORKER_ENDPOINTS,
  mainWorkerConfigPaths,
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
})
