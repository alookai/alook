import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const fsHooks: {
  onExistsSync?: (path: unknown) => void
  onReadFileSync?: (path: unknown) => void
} = vi.hoisted(() => ({}))

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    existsSync: ((path: Parameters<typeof actual.existsSync>[0]) => {
      const result = actual.existsSync(path)
      fsHooks.onExistsSync?.(path)
      return result
    }) as typeof actual.existsSync,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const result = actual.readFileSync(...args)
      fsHooks.onReadFileSync?.(args[0])
      return result
    }) as typeof actual.readFileSync,
  }
})
import {
  API_ROUTE_PREFIX,
  API_SUBPATH_PREFIXES,
  BLOG_ROUTE_PREFIXES,
  createZoneIngress,
  DEV_ZONE_HEADER,
  parsePortOffset,
  PUBLIC_SHARE_HOSTS,
  resolveZoneBackends,
  selectZone,
  selectZoneForRequest,
} from "./dev-zone-ingress.mjs"

const closers: Array<() => Promise<void>> = []

type ZoneBackendInput = {
  hostname: "127.0.0.1"
  port: number
  headers?: Record<string, string>
}

type ZoneBackendsInput = {
  main: ZoneBackendInput
  blog: ZoneBackendInput
  api?: ZoneBackendInput
}

type TestZoneIngressOptions = {
  hostname?: string
  port?: number
  backends?: ZoneBackendsInput
  qaFaultControlDir?: string
}

const createTestZoneIngress = createZoneIngress as (
  options?: TestZoneIngressOptions,
) => ReturnType<typeof createZoneIngress>

afterEach(async () => {
  fsHooks.onExistsSync = undefined
  fsHooks.onReadFileSync = undefined
  await Promise.all(closers.splice(0).map((close) => close()))
})

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  )
  return (server.address() as AddressInfo).port
}

describe("development zone selection", () => {
  it("matches the approved Cloudflare route prefixes exactly", () => {
    expect(API_ROUTE_PREFIX).toBe("/api")
    expect(API_SUBPATH_PREFIXES).toEqual(["/p/", "/auth/native/", "/c/preview/"])
    expect(PUBLIC_SHARE_HOSTS).toEqual(["alook.page", "alook.page.localhost"])
    expect(BLOG_ROUTE_PREFIXES).toEqual(["/blog", "/og/blog", "/guides", "/tutorials", "/usecases"])

    expect([
      "/api",
      "/api/health",
      "/api/blog",
      "/api/auth/session",
      "/api/community/users/me/read-state",
      "/api/community/channels/ch-1/attachments/att-1",
      "/api/community/pages/public-resolve",
      "/api/public/pages/tok1/viewer-token",
      "/api/internal/account-maintenance",
      "/api/daemon/heartbeat",
      "/api/daemon/latest-version",
      "/api/work/projects",
      "/api/ws/user",
      "/api/ws/token",
      "/p/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "/auth/native/start?attempt=native_1",
      "/auth/native/callback?attempt=native_1&kind=signin",
      "/c/preview/channels/c1/attachments/a1?preview=html",
    ].map((pathname) => selectZone(pathname))).toEqual(Array(18).fill("api"))

    expect([
      "/blog",
      "/blog/post?draft=1",
      "/blog-static/_next/app.js",
      "/blogger",
      "/og/blog/post",
    ].map((pathname) => selectZone(pathname))).toEqual(["blog", "blog", "blog", "blog", "blog"])
    expect(["/guides", "/guides/", "/guides?topic=coding"].map((pathname) => selectZone(pathname))).toEqual(["blog", "blog", "blog"])
    expect(selectZone("/guides-other")).toBe("blog")
    expect(["/tutorials", "/tutorials/", "/tutorials/codex-and-claude-code"].map((pathname) => selectZone(pathname))).toEqual(["blog", "blog", "blog"])
    expect([
      "/", "/Blog", "/og/Blog", "/api-docs", "/apiv2", "/community", "/_next/app.js",
      "/pricing", "/privacy", "/dpa", "/.well-known/security.txt", "/p", "/c/me", "/auth/other",
    ].map((pathname) => selectZone(pathname))).toEqual(
      Array(14).fill("main"),
    )

    expect(selectZoneForRequest({ url: "/robots.txt", headers: { host: "alook.page" } })).toBe("api")
    expect(selectZoneForRequest({ url: "/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", headers: { host: "alook.page.localhost:3000" } })).toBe("api")
    expect(selectZoneForRequest({ url: "/_att/tok.sig", headers: { host: "preview.alook.page.localhost:3000" } })).toBe("api")
    expect(selectZoneForRequest({ url: "/_att/tok.sig", headers: { host: "preview.alook.page" } })).toBe("api")
    expect(selectZoneForRequest({ url: "/robots.txt", headers: { host: "alook.ai" } })).toBe("main")
  })

  it("preserves HTTP behavior while dispatching to the selected backend", async () => {
    const makeBackend = (zone: string) =>
      http.createServer((request, response) => {
        const chunks: Buffer[] = []
        request.on("data", (chunk) => chunks.push(chunk))
        request.on("end", () => {
          response.writeHead(zone === "blog" ? 206 : 201, {
            "content-type": "application/json; charset=utf-8",
            location: `/${zone}-location`,
            "set-cookie": [`zone=${zone}; Path=/`, "shared=yes; Path=/"],
            "x-backend": zone,
          })
          response.end(
            JSON.stringify({
              body: Buffer.concat(chunks).toString(),
              host: request.headers.host,
              method: request.method,
              range: request.headers.range,
              url: request.url,
              forwardedHost: request.headers["x-forwarded-host"],
              forwardedProto: request.headers["x-forwarded-proto"],
            }),
          )
        })
      })

    const mainPort = await listen(makeBackend("main"))
    const blogPort = await listen(makeBackend("blog"))
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const response = await fetch(`http://127.0.0.1:${ingressPort}/blog/post?q=1`, {
      method: "POST",
      headers: { range: "bytes=2-4" },
      body: "payload",
      redirect: "manual",
    })

    expect(response.status).toBe(206)
    expect(response.headers.get("location")).toBe("/blog-location")
    expect(response.headers.getSetCookie()).toEqual([
      "zone=blog; Path=/",
      "shared=yes; Path=/",
    ])
    expect(await response.json()).toEqual({
      body: "payload",
      host: `127.0.0.1:${ingressPort}`,
      method: "POST",
      range: "bytes=2-4",
      url: "/blog/post?q=1",
      forwardedHost: `127.0.0.1:${ingressPort}`,
      forwardedProto: "https",
    })
  })

  it("forwards upgrade frames to the selected backend", async () => {
    const main = http.createServer()
    main.on("upgrade", (_request, socket, head) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n")
      if (head.length > 0) socket.write(head)
      socket.pipe(socket)
    })
    const mainPort = await listen(main)
    const blogPort = await listen(http.createServer())
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const result = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\nping`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("ping")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })

    expect(result).toContain("101 Switching Protocols")
    expect(result).toContain("ping")
  })

  it("dispatches /api/health to the api backend when configured and falls back to main when omitted", async () => {
    const makeHealthBackend = (owner: string) =>
      http.createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json", "x-owner": owner })
        response.end(JSON.stringify({ status: "ok" }))
      })

    const mainPort = await listen(makeHealthBackend("main"))
    const blogPort = await listen(makeHealthBackend("blog"))
    const apiPort = await listen(makeHealthBackend("api"))

    const withApi = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: apiPort },
      },
    })
    await withApi.listen()
    closers.push(() => withApi.close())
    const withApiPort = (withApi.server.address() as AddressInfo).port
    const apiRes = await fetch(`http://127.0.0.1:${withApiPort}/api/health`)
    expect(apiRes.status).toBe(200)
    expect(apiRes.headers.get("x-owner")).toBe("api")
    await expect(apiRes.json()).resolves.toEqual({ status: "ok" })

    const withoutApi = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
    })
    await withoutApi.listen()
    closers.push(() => withoutApi.close())
    const withoutApiPort = (withoutApi.server.address() as AddressInfo).port
    const fallbackRes = await fetch(`http://127.0.0.1:${withoutApiPort}/api/health`)
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.headers.get("x-owner")).toBe("main")
  })

  it("dispatches /api/* requests, /api/ws/token, and WebSocket upgrades directly to api", async () => {
    const makeOwnerBackend = (owner: string) => {
      const server = http.createServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json", "x-owner": owner })
        response.end(JSON.stringify({ owner, method: request.method, url: request.url }))
      })
      server.on("upgrade", (request, socket, head) => {
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Owner: ${owner}\r\nX-Path: ${request.url}\r\n\r\n`,
        )
        if (head.length > 0) socket.write(head)
        socket.pipe(socket)
      })
      return server
    }

    const mainPort = await listen(makeOwnerBackend("main"))
    const blogPort = await listen(makeOwnerBackend("blog"))
    const apiPort = await listen(makeOwnerBackend("api"))
    const ingress = createZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: apiPort },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const getAttachment = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments/a1`)
    expect(getAttachment.headers.get("x-owner")).toBe("api")

    const getThumbnail = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments/a1/thumbnail`)
    expect(getThumbnail.headers.get("x-owner")).toBe("api")

    const postAttachment = await fetch(`http://127.0.0.1:${ingressPort}/api/community/channels/c1/attachments`, {
      method: "POST",
    })
    expect(postAttachment.headers.get("x-owner")).toBe("api")

    const legacyDaemon = await fetch(`http://127.0.0.1:${ingressPort}/api/daemon/heartbeat`, {
      method: "POST",
    })
    expect(legacyDaemon.headers.get("x-owner")).toBe("api")

    const latestDaemon = await fetch(`http://127.0.0.1:${ingressPort}/api/daemon/latest-version`)
    expect(latestDaemon.headers.get("x-owner")).toBe("api")

    const wsToken = await fetch(`http://127.0.0.1:${ingressPort}/api/ws/token`)
    expect(wsToken.headers.get("x-owner")).toBe("api")

    const wsUpgrade = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("ws upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws/user?userId=u1 HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("hello")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })
    expect(wsUpgrade).toContain("101 Switching Protocols")
    expect(wsUpgrade).toContain("X-Owner: api")
    expect(wsUpgrade).toContain("X-Path: /api/ws/user?userId=u1")
  })

  it("supports shared-port single-runtime api dispatch via header while stripping client-supplied zone headers", async () => {
    const shared = http.createServer((request, response) => {
      const zone = request.headers[DEV_ZONE_HEADER] ?? "main"
      response.writeHead(200, { "content-type": "application/json", "x-resolved-zone": String(zone) })
      response.end(JSON.stringify({ zone, url: request.url }))
    })
    shared.on("upgrade", (request, socket, head) => {
      const zone = request.headers[DEV_ZONE_HEADER] ?? "main"
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nX-Resolved-Zone: ${zone}\r\n\r\n`,
      )
      if (head.length > 0) socket.write(head)
      socket.pipe(socket)
    })

    const sharedPort = await listen(shared)
    const blogPort = await listen(http.createServer())
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: sharedPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
        api: { hostname: "127.0.0.1", port: sharedPort, headers: { [DEV_ZONE_HEADER]: "api" } },
      },
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const apiRes = await fetch(`http://127.0.0.1:${ingressPort}/api/health`)
    expect(apiRes.headers.get("x-resolved-zone")).toBe("api")

    // A client attempting to spoof the internal dev-zone header on a main route must be stripped.
    const spoofedMain = await fetch(`http://127.0.0.1:${ingressPort}/community`, {
      method: "GET",
      headers: { [DEV_ZONE_HEADER]: "api" },
    })
    expect(spoofedMain.headers.get("x-resolved-zone")).toBe("main")

    const wsUpgrade = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: ingressPort })
      let received = ""
      socket.setTimeout(2_000, () => reject(new Error("shared-port ws upgrade timed out")))
      socket.on("connect", () => {
        socket.write(
          `GET /api/ws/user?userId=u2 HTTP/1.1\r\nHost: 127.0.0.1:${ingressPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nping`,
        )
      })
      socket.on("data", (chunk) => {
        received += chunk.toString()
        if (received.includes("ping")) {
          socket.end()
          resolve(received)
        }
      })
      socket.on("error", reject)
    })
    expect(wsUpgrade).toContain("101 Switching Protocols")
    expect(wsUpgrade).toContain("X-Resolved-Zone: api")
  })

  it("shifts backend ports deterministically by port offset", () => {
    expect(parsePortOffset()).toBe(0)
    expect(parsePortOffset("200")).toBe(200)
    expect(() => parsePortOffset("-5")).toThrow("Invalid E2E port offset")
    expect(resolveZoneBackends(200)).toEqual({
      main: { hostname: "127.0.0.1", port: 3201 },
      blog: { hostname: "127.0.0.1", port: 3202 },
      api: { hostname: "127.0.0.1", port: 8991 },
    })
  })
})

describe("QA upgrade delay fault injection", () => {
  it("delays /c and /c/... schema-update navigations once per fault id without delaying non-community routes", async () => {
    const controlDir = mkdtempSync(join(tmpdir(), "alook-dev-zone-ingress-"))
    closers.push(async () => {
      rmSync(controlDir, { recursive: true, force: true })
    })

    const mainPort = await listen(
      http.createServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ url: request.url }))
      }),
    )
    const blogPort = await listen(http.createServer())
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
      qaFaultControlDir: controlDir,
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port

    const writeFaults = (faults: Record<string, unknown>) => {
      writeFileSync(join(controlDir, "faults.json"), JSON.stringify(faults))
    }
    const readReceipt = () =>
      JSON.parse(readFileSync(join(controlDir, "fault-receipt.json"), "utf8")) as {
        id: string | null
        upgradeConsumed: boolean
        slowUpgradeNavigations: number
        slowUpgradeDelayMs: number
      }

    const delayMs = 80
    writeFaults({ id: "root-c-upgrade", upgradeDelayMs: delayMs })

    const changelogRes = await fetch(`http://127.0.0.1:${ingressPort}/changelog?__alook_schema_update=26:next`)
    expect(changelogRes.status).toBe(200)
    await expect(changelogRes.json()).resolves.toEqual({ url: "/changelog?__alook_schema_update=26:next" })
    expect(readReceipt()).toMatchObject({
      id: "root-c-upgrade",
      upgradeConsumed: false,
      slowUpgradeNavigations: 0,
      slowUpgradeDelayMs: 0,
    })

    const rootStartedAt = Date.now()
    const rootRes = await fetch(`http://127.0.0.1:${ingressPort}/c?__alook_schema_update=26:next`)
    const rootElapsedMs = Date.now() - rootStartedAt
    expect(rootRes.status).toBe(200)
    await expect(rootRes.json()).resolves.toEqual({ url: "/c?__alook_schema_update=26:next" })
    expect(rootElapsedMs).toBeGreaterThanOrEqual(60)
    const rootReceipt = readReceipt()
    expect(rootReceipt.id).toBe("root-c-upgrade")
    expect(rootReceipt.upgradeConsumed).toBe(true)
    expect(rootReceipt.slowUpgradeNavigations).toBe(1)
    expect(rootReceipt.slowUpgradeDelayMs).toBeGreaterThanOrEqual(60)

    const repeatRes = await fetch(`http://127.0.0.1:${ingressPort}/c?__alook_schema_update=26:next`)
    expect(repeatRes.status).toBe(200)
    expect(readReceipt().slowUpgradeNavigations).toBe(1)

    writeFaults({ id: "nested-c-upgrade", upgradeDelayMs: delayMs })

    const nestedStartedAt = Date.now()
    const nestedRes = await fetch(`http://127.0.0.1:${ingressPort}/c/srv/ch?__alook_schema_update=26:next`)
    const nestedElapsedMs = Date.now() - nestedStartedAt
    expect(nestedRes.status).toBe(200)
    await expect(nestedRes.json()).resolves.toEqual({ url: "/c/srv/ch?__alook_schema_update=26:next" })
    expect(nestedElapsedMs).toBeGreaterThanOrEqual(60)
    const nestedReceipt = readReceipt()
    expect(nestedReceipt.id).toBe("nested-c-upgrade")
    expect(nestedReceipt.upgradeConsumed).toBe(true)
    expect(nestedReceipt.slowUpgradeNavigations).toBe(1)
    expect(nestedReceipt.slowUpgradeDelayMs).toBeGreaterThanOrEqual(60)
  })

  it("handles faults.json disappearing mid-request without crashing and resets fault state on ENOENT", async () => {
    const controlDir = mkdtempSync(join(tmpdir(), "alook-dev-zone-ingress-race-"))
    closers.push(async () => {
      rmSync(controlDir, { recursive: true, force: true })
    })

    const mainPort = await listen(
      http.createServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ url: request.url }))
      }),
    )
    const blogPort = await listen(http.createServer())
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
      qaFaultControlDir: controlDir,
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port
    const faultsPath = join(controlDir, "faults.json")

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      writeFileSync(faultsPath, JSON.stringify({ id: "toctou-race", upgradeDelayMs: 60 }))
      fsHooks.onExistsSync = (path) => {
        if (String(path) === faultsPath) rmSync(faultsPath, { force: true })
      }
      const raceRes = await fetch(`http://127.0.0.1:${ingressPort}/c`, {
        signal: AbortSignal.timeout(2_000),
      })
      fsHooks.onExistsSync = undefined
      expect(raceRes.status).toBe(200)
      await expect(raceRes.json()).resolves.toEqual({ url: "/c" })
      expect(unhandled).toEqual([])

      writeFileSync(faultsPath, JSON.stringify({ id: "rearm-after-enoent", upgradeDelayMs: 60 }))
      const firstStartedAt = Date.now()
      const firstRes = await fetch(`http://127.0.0.1:${ingressPort}/c?__alook_schema_update=26:next`)
      expect(firstRes.status).toBe(200)
      expect(Date.now() - firstStartedAt).toBeGreaterThanOrEqual(45)

      rmSync(faultsPath, { force: true })
      const missingRes = await fetch(`http://127.0.0.1:${ingressPort}/c`)
      expect(missingRes.status).toBe(200)
      await expect(missingRes.json()).resolves.toEqual({ url: "/c" })

      writeFileSync(faultsPath, JSON.stringify({ id: "rearm-after-enoent", upgradeDelayMs: 60 }))
      const secondStartedAt = Date.now()
      const secondRes = await fetch(`http://127.0.0.1:${ingressPort}/c?__alook_schema_update=26:next`)
      expect(secondRes.status).toBe(200)
      expect(Date.now() - secondStartedAt).toBeGreaterThanOrEqual(45)
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  it("ignores ENOENT if qaFaultControlDir disappears before writing a fault receipt", async () => {
    const controlDir = mkdtempSync(join(tmpdir(), "alook-dev-zone-ingress-receipt-"))
    closers.push(async () => {
      rmSync(controlDir, { recursive: true, force: true })
    })

    const mainPort = await listen(
      http.createServer((request, response) => {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ url: request.url }))
      }),
    )
    const blogPort = await listen(http.createServer())
    const ingress = createTestZoneIngress({
      port: 0,
      backends: {
        main: { hostname: "127.0.0.1", port: mainPort },
        blog: { hostname: "127.0.0.1", port: blogPort },
      },
      qaFaultControlDir: controlDir,
    })
    await ingress.listen()
    closers.push(() => ingress.close())
    const ingressPort = (ingress.server.address() as AddressInfo).port
    const faultsPath = join(controlDir, "faults.json")

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on("unhandledRejection", onUnhandled)
    try {
      writeFileSync(faultsPath, JSON.stringify({ id: "disappearing-dir", upgradeDelayMs: 60 }))
      fsHooks.onReadFileSync = (path) => {
        if (String(path) === faultsPath) rmSync(controlDir, { recursive: true, force: true })
      }
      const res = await fetch(`http://127.0.0.1:${ingressPort}/c`, {
        signal: AbortSignal.timeout(2_000),
      })
      fsHooks.onReadFileSync = undefined
      expect(res.status).toBe(200)
      await expect(res.json()).resolves.toEqual({ url: "/c" })
      expect(unhandled).toEqual([])
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})
