import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { LIVE_PREVIEW_WS_CHUNK_BYTES, guardInternalWorkerHttpRequest } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { handleStaticPageHostRequest } from "../../../page-host/src/static-host.mjs"
import {
  clearLivePreviewsOnMachineOffline,
  createLivePreviewMachineState,
  handleLivePreviewUplinkFrame,
  handleMachineLivePreviewFetch,
  relayLivePreviewToMachine,
} from "./machine-live-preview"
import { handleMachineControlFetch } from "./machine-control"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"

const OWNER = "owner_1"
const PREVIEW_ID = "lp_0123456789abcdef01234567"
const DO_NAME = "0123456789abcdef0123456789abcdef"

function makeStorageBacking() {
  const store = new Map<string, unknown>()
  const storage = {
    get: vi.fn(async (key: string) => store.get(key)),
    put: vi.fn(async (key: string, value: unknown) => { store.set(key, structuredClone(value)) }),
    delete: vi.fn(async (key: string) => store.delete(key)),
  }
  return { store, storage }
}

function makeContext(storage = makeStorageBacking().storage, withDb = true) {
  return {
    livePreviewState: createLivePreviewMachineState(),
    ctx: { storage },
    ...(withDb ? { env: { DB: {} as D1Database } } : {}),
  } as unknown as WsDurableContext
}

function makeWsMock() {
  const sent: Array<Record<string, unknown>> = []
  const ws = { send: vi.fn((raw: string) => { sent.push(JSON.parse(raw) as Record<string, unknown>) }) } as unknown as WebSocket
  return { ws, sent }
}

describe("ws-do machine-live-preview relay", () => {
  const identity: CommunityMachineIdentity = { userId: OWNER, machineId: "mach_1", credentialHash: "h" }
  let capacitySpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    capacitySpy = vi.spyOn(queries.productPlan, "getPageCapacitySummary").mockResolvedValue({
      plan: { id: "free", displayName: "Free" },
      isFounder: false,
      ownedCount: 0,
      limit: 8,
    })
  })

  afterEach(() => {
    capacitySpy.mockRestore()
  })

  it("persists previews and burned ticket jtis across DO hibernation", async () => {
    const { storage } = makeStorageBacking()
    const ctx1 = makeContext(storage)

    await handleLivePreviewUplinkFrame(ctx1, {
      type: "live_preview:register",
      previewId: PREVIEW_ID,
      port: 3000,
      title: "App",
      expiresAt: Date.now() + 60_000,
    }, identity)

    const ex1 = await handleMachineLivePreviewFetch(
      ctx1,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "ticket_jti_12345678", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(ex1?.status).toBe(200)

    const ctxAfterWake = makeContext(storage)

    const exAfterWake = await handleMachineLivePreviewFetch(
      ctxAfterWake,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "ticket_jti_fresh_999", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(exAfterWake?.status).toBe(200)
    expect(await exAfterWake?.json()).toMatchObject({ previewId: PREVIEW_ID, title: "App" })

    const replayAfterWake = await handleMachineLivePreviewFetch(
      ctxAfterWake,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "ticket_jti_12345678", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(replayAfterWake?.status).toBe(403)
  })

  it("chunks >1 MiB request bodies below the Cloudflare WS frame limit and preserves previews on ws.send failure", async () => {
    const ctx = makeContext()
    await handleLivePreviewUplinkFrame(ctx, {
      type: "live_preview:register",
      previewId: PREVIEW_ID,
      port: 3000,
      title: "App",
      expiresAt: Date.now() + 60_000,
    }, identity)

    const bigBody = Buffer.alloc(1_200_000, 0x61).toString("base64")
    const sentFrames: string[] = []
    const proxyPromise = handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "POST", path: "/upload", headers: [], bodyBase64: bigBody }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      (frames) => {
        const list = typeof frames === "string" ? [frames] : [...frames]
        sentFrames.push(...list)
        const first = JSON.parse(list[0]!) as { requestId: string }
        queueMicrotask(() => {
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res",
            requestId: first.requestId,
            status: 200,
            headers: [["content-type", "text/plain"]],
            bodyBase64: Buffer.from("ok").toString("base64"),
            done: true,
          }, identity)
        })
        return { sent: 1, unsupported: 0, failed: 0 }
      },
    )
    const okRes = await proxyPromise
    expect(okRes?.status).toBe(200)
    expect(sentFrames.length).toBeGreaterThan(5)
    for (const raw of sentFrames) expect(Buffer.byteLength(raw, "utf8")).toBeLessThan(320 * 1024)
    const firstFrame = JSON.parse(sentFrames[0]!) as { type: string; done: boolean; bodyBase64: string }
    const lastFrame = JSON.parse(sentFrames.at(-1)!) as { type: string; done: boolean }
    expect(firstFrame.type).toBe("live_preview:http_req")
    expect(firstFrame.done).toBe(false)
    expect(Buffer.from(firstFrame.bodyBase64, "base64").byteLength).toBe(LIVE_PREVIEW_WS_CHUNK_BYTES)
    expect(lastFrame.type).toBe("live_preview:http_req_chunk")
    expect(lastFrame.done).toBe(true)

    const sendFailRes = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "GET", path: "/boom", headers: [] }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      () => ({ sent: 0, unsupported: 0, failed: 1 }),
    )
    expect(sendFailRes?.status).toBe(502)

    const stillAlive = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "ticket_jti_still_alive", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(stillAlive?.status).toBe(200)
  })

  it("handles 204/205 null-body, <200 status and invalid response headers without deadlocking, mid-stream aborts, out-of-order chunks, and offline 410", async () => {
    const ctx = makeContext()
    await handleLivePreviewUplinkFrame(ctx, {
      type: "live_preview:register",
      previewId: PREVIEW_ID,
      port: 3000,
      title: "App",
      expiresAt: Date.now() + 60_000,
    }, identity)

    const badPath = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "GET", path: `/${"a".repeat(5000)}`, headers: [] }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(badPath?.status).toBe(400)

    const sentCancels: string[] = []
    for (const nullStatus of [204, 205]) {
      const res = await handleMachineLivePreviewFetch(
        ctx,
        new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
          body: JSON.stringify({ method: "DELETE", path: `/status-${nullStatus}`, headers: [] }),
        }),
        new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
        (frames) => {
          const list = typeof frames === "string" ? [frames] : [...frames]
          const parsed = JSON.parse(list[0]!) as { type: string; requestId: string }
          if (parsed.type === "live_preview:http_cancel") {
            sentCancels.push(parsed.requestId)
            return { sent: 1, unsupported: 0, failed: 0 }
          }
          queueMicrotask(() => {
            void handleLivePreviewUplinkFrame(ctx, {
              type: "live_preview:http_res",
              requestId: parsed.requestId,
              status: nullStatus,
              headers: [],
              bodyBase64: Buffer.from("ignored").toString("base64"),
              done: false,
            }, identity)
          })
          return { sent: 1, unsupported: 0, failed: 0 }
        },
      )
      expect(res?.status).toBe(nullStatus)
      expect(ctx.livePreviewState?.pending.size).toBe(0)
    }
    expect(sentCancels).toHaveLength(2)

    // Informational <200 status and invalid response headers must settle immediately with 502 instead of hanging
    const invalidFrames: Array<Record<string, unknown>> = [
      { status: 103, headers: [], done: true },
      { status: 200, headers: [["bad header name", "val"]], done: true },
      { status: 200, headers: [["x-non-bytestring", "bad\u0100value"]], done: false },
    ]
    for (const badFrame of invalidFrames) {
      const res = await handleMachineLivePreviewFetch(
        ctx,
        new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
          body: JSON.stringify({ method: "GET", path: "/bad-res", headers: [] }),
        }),
        new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
        (frames) => {
          const list = typeof frames === "string" ? [frames] : [...frames]
          const parsed = JSON.parse(list[0]!) as { type: string; requestId: string }
          if (parsed.type === "live_preview:http_cancel") return { sent: 1, unsupported: 0, failed: 0 }
          queueMicrotask(() => {
            void handleLivePreviewUplinkFrame(ctx, {
              type: "live_preview:http_res",
              requestId: parsed.requestId,
              ...badFrame,
            }, identity)
          })
          return { sent: 1, unsupported: 0, failed: 0 }
        },
      )
      expect(res?.status).toBe(502)
      expect(ctx.livePreviewState?.pending.size).toBe(0)
      expect(ctx.livePreviewState?.inFlightBytes).toBe(0)
    }

    const abortedRes = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "GET", path: "/oversized", headers: [] }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      (frames) => {
        const list = typeof frames === "string" ? [frames] : [...frames]
        const req = JSON.parse(list[0]!) as { requestId: string }
        queueMicrotask(() => {
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res",
            requestId: req.requestId,
            status: 200,
            headers: [["content-type", "application/octet-stream"]],
            bodyBase64: Buffer.from("partial").toString("base64"),
            done: false,
          }, identity)
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res_chunk",
            requestId: req.requestId,
            seq: 1,
            bodyBase64: "",
            done: true,
            error: "Upstream response exceeds 4 MiB limit",
          }, identity)
        })
        return { sent: 1, unsupported: 0, failed: 0 }
      },
    )
    await expect(abortedRes?.text()).rejects.toThrow(/exceeds 4 MiB limit/i)
    expect(ctx.livePreviewState?.pending.size).toBe(0)
    expect(ctx.livePreviewState?.inFlightBytes).toBe(0)

    const outOfOrderRes = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "GET", path: "/ooo", headers: [] }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      (frames) => {
        const list = typeof frames === "string" ? [frames] : [...frames]
        const parsed = JSON.parse(list[0]!) as { type: string; requestId: string }
        if (parsed.type === "live_preview:http_cancel") {
          sentCancels.push(parsed.requestId)
          return { sent: 1, unsupported: 0, failed: 0 }
        }
        queueMicrotask(() => {
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res",
            requestId: parsed.requestId,
            status: 200,
            headers: [],
            bodyBase64: Buffer.from("a").toString("base64"),
            done: false,
          }, identity)
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res_chunk",
            requestId: parsed.requestId,
            seq: 9,
            bodyBase64: Buffer.from("b").toString("base64"),
            done: true,
          }, identity)
        })
        return { sent: 1, unsupported: 0, failed: 0 }
      },
    )
    await expect(outOfOrderRes?.text()).rejects.toThrow(/Out-of-order/i)
    expect(ctx.livePreviewState?.pending.size).toBe(0)

    await clearLivePreviewsOnMachineOffline(ctx)
    const afterDrop = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "ticket_jti_after_drop", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 0, unsupported: 0, failed: 0 }),
    )
    expect(afterDrop?.status).toBe(410)
  })

  it("sweeps expired closedIds after 24h TTL and deletes empty DO storage", async () => {
    const { store, storage } = makeStorageBacking()
    const expiredAt = Date.now() - 1000
    store.set("live-preview-state", {
      previews: {},
      closedIds: { [PREVIEW_ID]: expiredAt },
      jtis: {},
    })

    const ctx = makeContext(storage)
    const res = await handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "jti_after_ttl_sweep", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    expect(res?.status).toBe(404)
    expect(storage.delete).toHaveBeenCalledWith("live-preview-state")
    expect(store.has("live-preview-state")).toBe(false)
  })

  it("delivers http_req to exactly 1 authenticated livePreview socket and sends http_cancel on partial multi-frame failure", async () => {
    const { storage } = makeStorageBacking()
    const makeSock = (sendImpl: (frame: string) => void, connectedAt: number) => ({
      deserializeAttachment: () => ({
        type: "community-machine",
        machineId: "mach_1",
        userId: OWNER,
        authenticated: true,
        livePreview: true,
        connectedAt,
      }),
      send: vi.fn(sendImpl),
    })

    const receivedA: string[] = []
    const receivedB: string[] = []
    const sockets: unknown[] = []
    const ctx = {
      livePreviewState: createLivePreviewMachineState(),
      ctx: { storage, getWebSockets: () => sockets },
      env: { DB: {} as D1Database },
    } as unknown as WsDurableContext
    const respondOnSend = (bucket: string[]) => (raw: string) => {
      bucket.push(raw)
      const parsed = JSON.parse(raw) as { type: string; requestId?: string }
      if (parsed.type === "live_preview:http_req" && parsed.requestId) {
        queueMicrotask(() => {
          void handleLivePreviewUplinkFrame(ctx, {
            type: "live_preview:http_res",
            requestId: parsed.requestId,
            status: 200,
            headers: [],
            done: true,
          }, identity)
        })
      }
    }
    sockets.push(makeSock(respondOnSend(receivedA), 1000), makeSock(respondOnSend(receivedB), 2000))

    await handleLivePreviewUplinkFrame(ctx, {
      type: "live_preview:register",
      previewId: PREVIEW_ID,
      port: 3000,
      title: "App",
      expiresAt: Date.now() + 60_000,
    }, identity)

    const dummyHooks = {
      recordPendingRestarts: async () => {},
      clearRuntimeErrorOverlay: async () => {},
      fanOutMachineUpdated: async () => {},
    }
    const res = await handleMachineControlFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "POST", path: "/submit", headers: [] }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      dummyHooks,
    )
    expect(res?.status).toBe(200)
    expect(receivedA.length + receivedB.length).toBe(1)

    const partialFrames: Array<{ type: string; requestId?: string }> = []
    const flakySock = makeSock((raw) => {
      const parsed = JSON.parse(raw) as { type: string; requestId?: string; seq?: number }
      if (parsed.type === "live_preview:http_req_chunk" && parsed.seq === 1) {
        throw new Error("ws buffer closed")
      }
      partialFrames.push(parsed)
    }, 3000)
    ;(ctx.ctx as unknown as { getWebSockets: () => unknown[] }).getWebSockets = () => [flakySock]

    const bigBody = Buffer.alloc(LIVE_PREVIEW_WS_CHUNK_BYTES + 4096, 0x62).toString("base64")
    const failRes = await handleMachineControlFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/proxy`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ method: "POST", path: "/upload", headers: [], bodyBase64: bigBody }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/proxy`),
      dummyHooks,
    )
    expect(failRes?.status).toBe(502)
    expect(partialFrames.map((f) => f.type)).toEqual(["live_preview:http_req", "live_preview:http_cancel"])
    expect(partialFrames[1]!.requestId).toBe(partialFrames[0]!.requestId)
  })

  it("coalesces concurrent hydrate() calls so both callers see persisted previews", async () => {
    const { store, storage } = makeStorageBacking()
    store.set("live-preview-state", {
      previews: { [PREVIEW_ID]: { ownerUserId: OWNER, port: 3000, title: "Persisted", expiresAt: Date.now() + 60_000 } },
      closedIds: {},
      jtis: {},
    })
    let releaseGet!: () => void
    storage.get.mockImplementationOnce(
      () => new Promise((resolve) => { releaseGet = () => resolve(store.get("live-preview-state")) }),
    )
    const ctx = makeContext(storage)

    const p1 = handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "jti_hydrate_1", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    const p2 = handleMachineLivePreviewFetch(
      ctx,
      new Request(`http://internal/live-preview/${PREVIEW_ID}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER },
        body: JSON.stringify({ jti: "jti_hydrate_2", exp: Date.now() + 30_000 }),
      }),
      new URL(`http://internal/live-preview/${PREVIEW_ID}/exchange`),
      () => ({ sent: 1, unsupported: 0, failed: 0 }),
    )
    releaseGet()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1?.status).toBe(200)
    expect(r2?.status).toBe(200)
    expect(storage.get).toHaveBeenCalledTimes(1)
  })

  it("bypasses D1 completely when x-alook-do-name cookie hint hits the target DO", async () => {
    const dbPrepare = vi.fn(() => { throw new Error("D1 must not be queried on cookie doName hit") })
    const stubFetch = vi.fn(async () => Response.json({ ok: true }))
    const idFromName = vi.fn((name: string) => name as unknown as DurableObjectId)
    const env = {
      DB: { prepare: dbPrepare } as unknown as D1Database,
      WS_DO: { idFromName, get: vi.fn(() => ({ fetch: stubFetch })) } as unknown as DurableObjectNamespace,
    }

    const res = await relayLivePreviewToMachine(
      env,
      "mach_1",
      `/live-preview/${PREVIEW_ID}/proxy`,
      new Request("https://ws-do.internal/proxy", {
        method: "POST",
        headers: { "content-type": "application/json", "x-alook-owner-id": OWNER, "x-alook-do-name": DO_NAME },
        body: JSON.stringify({ method: "GET", path: "/", headers: [] }),
      }),
    )
    expect(res.status).toBe(200)
    expect(idFromName).toHaveBeenCalledWith(`community-machine:${DO_NAME}`)
    expect(dbPrepare).not.toHaveBeenCalled()
  })

  it("integrates real page-host ticket exchange, DO hibernation, and proxied response across ws-do", async () => {
    const serviceKey = "test-ws-do-page-host-service-key-32bytes"
    const internalToken = "test-ws-do-page-host-internal-token"
    const { storage } = makeStorageBacking()
    let doContext = makeContext(storage)

    await handleLivePreviewUplinkFrame(doContext, {
      type: "live_preview:register",
      previewId: PREVIEW_ID,
      port: 3000,
      title: "Cross-Package App",
      expiresAt: Date.now() + 300_000,
    }, identity)

    const pageHostEnv = {
      PAGES_BUCKET: {
        async get() { return null },
        async put() {},
        async delete() {},
        async list() { return { objects: [], truncated: false } },
      },
      ALOOK_PAGE_SERVICE_KEY: serviceKey,
      ALOOK_INTERNAL_TOKEN: internalToken,
      ALOOK_PAGE_ORIGIN: "https://page.alook.ai",
      ALOOK_CONTENT_ORIGIN: "https://{id}.alook.page",
      ALOOK_WEB_ORIGIN: "https://alook.ai",
      ALOOK_PUBLIC_SHARE_ORIGIN: "https://alook.page",
      ALOOK_EMBED_ORIGINS: "[\"https://alook.ai\",\"https://alook.page\"]",
      WS_DO_WORKER: {
        async fetch(request: Request) {
          const blocked = await guardInternalWorkerHttpRequest(request, {
            internalToken,
            requireJson: request.method === "POST",
          })
          if (blocked) return blocked
          const url = new URL(request.url)
          const m = /^\/community-machine\/by-id\/([^/]+)(\/live-preview\/.+)$/.exec(url.pathname)
          if (!m || m[1] !== "mach_1") return Response.json({ error: "not found" }, { status: 404 })
          const res = await handleMachineLivePreviewFetch(
            doContext,
            request,
            new URL(`http://internal${m[2]}`),
            (frames) => {
              const list = typeof frames === "string" ? [frames] : [...frames]
              const parsed = JSON.parse(list[0]!) as { requestId: string }
              queueMicrotask(() => {
                void handleLivePreviewUplinkFrame(doContext, {
                  type: "live_preview:http_res",
                  requestId: parsed.requestId,
                  status: 200,
                  headers: [["content-type", "text/html; charset=utf-8"]],
                  bodyBase64: Buffer.from("<h1>Hibernation OK</h1>").toString("base64"),
                  done: true,
                }, identity)
              })
              return { sent: 1, unsupported: 0, failed: 0 }
            },
          )
          if (!res) return Response.json({ error: "not found" }, { status: 404 })
          if (m[2].endsWith("/exchange") && res.ok) {
            const headers = new Headers(res.headers)
            headers.set("x-alook-do-name", DO_NAME)
            return new Response(res.body, { status: res.status, headers })
          }
          return res
        },
      },
    }

    const ticketRes = await handleStaticPageHostRequest(
      new Request("https://page.alook.ai/alook/live-preview/ticket", {
        method: "POST",
        headers: { authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
        body: JSON.stringify({ previewId: PREVIEW_ID, machineId: "mach_1", ownerUserId: OWNER }),
      }),
      pageHostEnv,
    )
    expect(ticketRes.status).toBe(200)
    const { authUrl, contentOrigin } = (await ticketRes.json()) as { authUrl: string; contentOrigin: string }

    const authRes = await handleStaticPageHostRequest(new Request(authUrl), pageHostEnv)
    expect(authRes.status).toBe(200)
    const cookie = (authRes.headers.get("set-cookie") ?? "").split(";")[0]!

    // Replay after ticket burn fails closed
    expect((await handleStaticPageHostRequest(new Request(authUrl), pageHostEnv)).status).toBe(403)

    // Simulate DO hibernation and verify live request still succeeds via persisted storage
    doContext = makeContext(storage)
    const liveRes = await handleStaticPageHostRequest(
      new Request(`${contentOrigin}/`, { headers: { cookie, "sec-fetch-site": "same-origin" } }),
      pageHostEnv,
    )
    expect(liveRes.status).toBe(200)
    expect(await liveRes.text()).toBe("<h1>Hibernation OK</h1>")
  })

  it("enforces native Alook Page quota SSOT (pages.max), supports per-port in-place dedup, and fails closed on entitlement/DB errors", async () => {
    const ctx = makeContext()
    const { ws, sent } = makeWsMock()

    // Owned 6 static pages + 2 live previews = 8/8 (Free limit)
    capacitySpy.mockResolvedValue({ plan: { id: "free", displayName: "Free" }, isFounder: false, ownedCount: 6, limit: 8 })

    const id1 = "lp_111111111111111111111111"
    const id2 = "lp_222222222222222222222222"
    const id3 = "lp_333333333333333333333333"
    const id2Replacement = "lp_444444444444444444444444"

    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id1, port: 3001, title: "App 1", expiresAt: Date.now() + 60_000 }, identity, ws)
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id2, port: 3002, title: "App 2", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent.slice(0, 2)).toEqual([
      { type: "live_preview:register_result", previewId: id1, ok: true },
      { type: "live_preview:register_result", previewId: id2, ok: true },
    ])

    // 3rd distinct port hits 8/8 limit -> rejected with 409 PAGE_LIMIT_REACHED
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id3, port: 3003, title: "App 3", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent[2]).toEqual({
      type: "live_preview:register_result",
      previewId: id3,
      ok: false,
      status: 409,
      code: "PAGE_LIMIT_REACHED",
      error: "Page limit reached (8/8). Close an active Live Preview or delete an existing Page first.",
    })
    expect(ctx.livePreviewState?.previews.has(id3)).toBe(false)

    // Same previewId refresh at 8/8 succeeds without consuming another slot
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id1, port: 3001, title: "App 1 Updated", expiresAt: Date.now() + 120_000 }, identity, ws)
    expect(sent[3]).toEqual({ type: "live_preview:register_result", previewId: id1, ok: true })
    expect(ctx.livePreviewState?.previews.get(id1)?.title).toBe("App 1 Updated")

    // Different previewId on SAME port 3002 at 8/8 replaces in-place without consuming another slot
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id2Replacement, port: 3002, title: "App 2 Replaced", expiresAt: Date.now() + 120_000 }, identity, ws)
    expect(sent[4]).toEqual({ type: "live_preview:register_result", previewId: id2Replacement, ok: true })
    expect(ctx.livePreviewState?.previews.has(id2)).toBe(false)
    expect(ctx.livePreviewState?.previews.has(id2Replacement)).toBe(true)
    expect(ctx.livePreviewState?.previews.size).toBe(2)

    // Closing one frees a slot so port 3003 now succeeds
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:close", previewId: id1 }, identity, ws)
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: id3, port: 3003, title: "App 3", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent[5]).toEqual({ type: "live_preview:register_result", previewId: id3, ok: true })

    // Higher plan entitlement allows >8 concurrent previews (no hardcoded 8 cap)
    capacitySpy.mockResolvedValue({ plan: { id: "pro", displayName: "Pro" }, isFounder: false, ownedCount: 0, limit: 20 })
    for (let i = 0; i < 10; i += 1) {
      const pid = `lp_${String(i).padStart(24, "a")}`
      await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: pid, port: 4100 + i, title: `Pro ${i}`, expiresAt: Date.now() + 60_000 }, identity, ws)
      expect(sent.at(-1)).toEqual({ type: "live_preview:register_result", previewId: pid, ok: true })
    }
    expect(ctx.livePreviewState?.previews.size).toBe(12)

    // ProductEntitlementUnavailableError fails closed with 503 PAGE_LIMIT_UNAVAILABLE
    capacitySpy.mockRejectedValueOnce(new queries.productPlan.ProductEntitlementUnavailableError("pages.max", "plan_unavailable"))
    const idUnavail = "lp_555555555555555555555555"
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: idUnavail, port: 5001, title: "Unavail", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent.at(-1)).toMatchObject({ type: "live_preview:register_result", previewId: idUnavail, ok: false, status: 503, code: "PAGE_LIMIT_UNAVAILABLE" })
    expect(ctx.livePreviewState?.previews.has(idUnavail)).toBe(false)

    // Missing DB on context also fails closed with 503 PAGE_LIMIT_UNAVAILABLE
    const bareCtx = makeContext(undefined, false)
    const idNoDb = "lp_666666666666666666666666"
    await handleLivePreviewUplinkFrame(bareCtx, { type: "live_preview:register", previewId: idNoDb, port: 5002, title: "NoDB", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent.at(-1)).toMatchObject({ type: "live_preview:register_result", previewId: idNoDb, ok: false, status: 503, code: "PAGE_LIMIT_UNAVAILABLE" })
    expect(bareCtx.livePreviewState?.previews.has(idNoDb)).toBe(false)
  })

  it("blocks disconnect resurrection, caps concurrent registers and DO storage count, and rolls back on persist failure", async () => {
    const { storage } = makeStorageBacking()
    const ctx = makeContext(storage)
    const sent: Array<Record<string, unknown>> = []
    const ws = { readyState: 1, send: (raw: string) => { sent.push(JSON.parse(raw)) } } as unknown as WebSocket

    // 1. Disconnect during await getPageCapacitySummary must NOT resurrect a zombie preview
    let releaseCap!: () => void
    const capEntered = new Promise<void>((resolve) => {
      capacitySpy.mockImplementationOnce(() => {
        resolve()
        return new Promise((r) => {
          releaseCap = () => r({ plan: { id: "free", displayName: "Free" }, isFounder: false, ownedCount: 0, limit: 8 })
        })
      })
    })
    const zombieId = "lp_777777777777777777777777"
    const pendingReg = handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: zombieId, port: 6001, title: "Zombie", expiresAt: Date.now() + 60_000 }, identity, ws)
    await capEntered
    await clearLivePreviewsOnMachineOffline(ctx)
    releaseCap()
    await pendingReg
    expect(ctx.livePreviewState?.previews.size).toBe(0)
    expect(sent).toHaveLength(0)

    // 2. Concurrent live_preview:register burst > 8 is rejected with 429 TOO_MANY_REGISTERS
    const releases: Array<() => void> = []
    capacitySpy.mockImplementation(() => new Promise((r) => {
      releases.push(() => r({ plan: { id: "pro", displayName: "Pro" }, isFounder: false, ownedCount: 0, limit: 100 }))
    }))
    const burst = Array.from({ length: 9 }, (_, i) =>
      handleLivePreviewUplinkFrame(ctx, {
        type: "live_preview:register",
        previewId: `lp_${String(i).padStart(24, "b")}`,
        port: 6100 + i,
        title: `Burst ${i}`,
        expiresAt: Date.now() + 60_000,
      }, identity, ws),
    )
    for (let i = 0; i < 20 && releases.length < 8; i += 1) await Promise.resolve()
    for (const r of releases) r()
    await Promise.all(burst)
    expect(sent.some((m) => m.code === "TOO_MANY_REGISTERS" && m.status === 429)).toBe(true)

    // 3. persist() failure rolls back state.previews and replies 503 LIVE_PREVIEW_STORAGE_UNAVAILABLE
    capacitySpy.mockResolvedValue({ plan: { id: "pro", displayName: "Pro" }, isFounder: false, ownedCount: 0, limit: 100 })
    storage.put.mockRejectedValueOnce(new Error("DO storage quota exceeded"))
    const failPersistId = "lp_888888888888888888888888"
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: failPersistId, port: 6200, title: "PersistFail", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent.at(-1)).toMatchObject({ type: "live_preview:register_result", previewId: failPersistId, ok: false, status: 503, code: "LIVE_PREVIEW_STORAGE_UNAVAILABLE" })
    expect(ctx.livePreviewState?.previews.has(failPersistId)).toBe(false)

    // 4. Hard DO single-KV safety cap (64) rejects the 65th distinct port cleanly
    await clearLivePreviewsOnMachineOffline(ctx)
    for (let i = 0; i < 64; i += 1) {
      await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: `lp_${String(i).padStart(24, "c")}`, port: 7000 + i, title: `Cap ${i}`, expiresAt: Date.now() + 60_000 }, identity, ws)
    }
    const overflowId = "lp_999999999999999999999999"
    await handleLivePreviewUplinkFrame(ctx, { type: "live_preview:register", previewId: overflowId, port: 7100, title: "Cap 65", expiresAt: Date.now() + 60_000 }, identity, ws)
    expect(sent.at(-1)).toMatchObject({ type: "live_preview:register_result", previewId: overflowId, ok: false, status: 429, code: "LIVE_PREVIEW_STORAGE_LIMIT" })
    expect(ctx.livePreviewState?.previews.size).toBe(64)
  })
})
